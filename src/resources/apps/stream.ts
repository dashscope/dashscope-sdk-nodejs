/**
 * App completion stream (anchor apps.py AppStream / _sse_frames /
 * _raise_frame_error). Framing is line-based like the job-event plane:
 * every `data:` line dispatches immediately, `event:error` flips the
 * error flag and an error frame ends the stream. The shared job-line
 * decoder is reused; the apps wire carries no `status:` lines.
 *
 * Node has no compat mode: an error frame always raises. Non-JSON data
 * frames degrade to an empty AppCompletion instead of raising. The
 * wrapper keeps the envelope's raw headers and an idempotent close().
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString, optErrorCode } from '../../core/json.js';
import { pythonTruthy } from '../../core/pageEnvelope.js';
import type { ByteStream, StreamResponse } from '../../core/request.js';
import { decodeJobLines, tryJson } from '../jobEvents.js';
import { parseAppFrame, type AppCompletion } from './codec.js';

/**
 * Error for one `event:error` frame: a business failure on an HTTP 200
 * stream (anchor error_from_business_code). The request id comes from
 * the frame body's top level only; headers stay empty.
 */
function appFrameError(data: string): DashScopeError {
  const body = tryJson(data);
  const bag = isRecord(body) ? body : {};
  const rawMessage = bag['message'];
  const message = pythonTruthy(rawMessage) ? String(rawMessage) : data;
  const code = optErrorCode(bag, 'code');
  // Tolerant read: a drifted request_id must not mask the frame error.
  const rawId = bag['request_id'];
  const requestId = isString(rawId) && rawId !== '' ? rawId : undefined;
  return new DashScopeError(message, {
    kind: 'service',
    status: 200,
    ...(code !== undefined ? { code } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    body,
    headers: {},
  });
}

/** Frames of one opened app stream; the decoder always releases it. */
export async function* appEvents(
  response: StreamResponse,
): AsyncGenerator<AppCompletion, void, undefined> {
  for await (const line of decodeJobLines(response.stream)) {
    if (line.isError) throw appFrameError(line.data);
    yield parseAppFrame(tryJson(line.data));
  }
}

/**
 * Typed iterator over app completion events. The envelope's raw HTTP
 * headers sit here, not on the events; close() releases the response
 * even before the first event is read.
 */
export class AppStream implements AsyncIterable<AppCompletion> {
  #inner: AsyncGenerator<AppCompletion, void, undefined>;
  #source: ByteStream;
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    inner: AsyncGenerator<AppCompletion, void, undefined>,
    source: ByteStream,
    headers: Readonly<Record<string, string>>,
  ) {
    this.#inner = inner;
    this.#source = source;
    this.headers = headers;
  }

  [Symbol.asyncIterator](): AsyncIterator<AppCompletion> {
    return this.#inner;
  }

  /** The text of each event that carries one; empty texts are skipped. */
  async *textStream(): AsyncGenerator<string, void, undefined> {
    for await (const event of this.#inner) {
      if (isString(event.text) && event.text !== '') yield event.text;
    }
  }

  /** Release the underlying response immediately; idempotent. */
  close(): void {
    this.#source.destroy();
    void this.#inner.return(undefined);
  }
}