/**
 * Streaming HTTP synthesis (anchor http_tts.py HttpSynthesisStream /
 * _iter_audio_sse). Standard SSE framing — blank-line dispatch, joined
 * multi-line data, `event:error` and `status:` fields — with the final
 * part retained even when the service omits the trailing blank line.
 * A 200 JSON envelope is a service failure, never an empty success.
 *
 * Node has no compat mode: an error frame always raises. The wrapper
 * keeps the envelope's raw headers and an idempotent close(), mirroring
 * the anchor stream surface; iteration itself is a single async
 * generator (for await).
 */
import { DashScopeError } from '../../../core/errors.js';
import { isRecord, optErrorCode } from '../../../core/json.js';
import { pythonTruthy } from '../../../core/pageEnvelope.js';
import type { ByteStream, StreamResponse } from '../../../core/request.js';
import { decodeSse } from '../../../transport/sse/decoder.js';
import {
  audioRequestId,
  assertAudioBusinessError,
  nonEmptyString,
  tryAudioJson,
} from '../shared.js';
import { parseSynthesisChunk, type HttpSynthesisChunk } from './codec.js';

/** Read a byte stream fully as UTF-8 text; always releases the stream. */
async function readStreamText(stream: ByteStream): Promise<string> {
  const decoder = new TextDecoder('utf-8');
  let text = '';
  try {
    for await (const chunk of stream) {
      text += decoder.decode(chunk, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    stream.destroy();
  }
}

/**
 * Error for one error frame. `status:` absent: a business failure on an
 * HTTP 200 stream (kind service); present: the mapped HTTP status (kind
 * http) with the compatible `error` nest supplying code/type/message.
 * The request id follows the audio-local precedence, headers included.
 */
function audioStreamError(
  status: number | undefined,
  data: string,
  headers: Readonly<Record<string, string>>,
): DashScopeError {
  const body = tryAudioJson(data);
  const bag = isRecord(body) ? body : {};
  const rawMessage = bag['message'];
  let message = pythonTruthy(rawMessage) ? String(rawMessage) : data;
  let code = optErrorCode(bag, 'code');
  if (status !== undefined) {
    const nested = isRecord(bag['error']) ? bag['error'] : undefined;
    if (nested !== undefined) {
      code = code ?? optErrorCode(nested, 'code') ?? optErrorCode(nested, 'type');
      if (!pythonTruthy(rawMessage) && pythonTruthy(nested['message'])) {
        message = String(nested['message']);
      }
    }
  }
  const requestId = audioRequestId(body, headers);
  return new DashScopeError(message, {
    kind: status !== undefined ? 'http' : 'service',
    status: status ?? 200,
    ...(code !== undefined ? { code } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    body,
    headers,
  });
}

/** Frames of one opened synthesis stream; the stream is always released. */
export async function* synthesisEvents(
  response: StreamResponse,
): AsyncGenerator<HttpSynthesisChunk, void, undefined> {
  const headerId = response.headers['x-request-id'] ?? '';
  const mediaType = (response.headers['content-type'] ?? '').split(';')[0] ?? '';
  const media = mediaType.trim().toLowerCase();
  try {
    if (media === 'application/json' || media.endsWith('+json')) {
      // A 200 JSON envelope is a service failure, not audio SSE; surface
      // it instead of yielding zero chunks silently.
      const text = await readStreamText(response.stream);
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch (cause) {
        throw new DashScopeError('response body is not valid JSON', {
          kind: 'protocol',
          status: response.status,
          requestId: nonEmptyString(headerId),
          headers: response.headers,
          cause,
        });
      }
      if (!isRecord(body)) {
        throw new DashScopeError('expected a JSON object response', {
          kind: 'protocol',
          status: response.status,
          requestId: nonEmptyString(headerId),
          headers: response.headers,
        });
      }
      assertAudioBusinessError(body, audioRequestId(body, response.headers));
      return;
    }
    for await (const event of decodeSse(response.stream, {
      captureStatus: true,
      flushAtEof: true,
    })) {
      const parsed = tryAudioJson(event.data);
      // event:error or a truthy business code both mark an error frame.
      const isError =
        event.event === 'error' ||
        (isRecord(parsed) && pythonTruthy(parsed['code']));
      if (isError) {
        throw audioStreamError(event.status, event.data, response.headers);
      }
      yield parseSynthesisChunk(event.data, headerId);
    }
  } finally {
    response.stream.destroy();
  }
}

/**
 * Typed iterator over streaming synthesis parts. The envelope's raw
 * HTTP headers sit here, not on the chunks; close() releases the
 * response even before the first part is read.
 */
export class HttpSynthesisStream implements AsyncIterable<HttpSynthesisChunk> {
  #inner: AsyncGenerator<HttpSynthesisChunk, void, undefined>;
  #source: ByteStream;
  readonly headers: Readonly<Record<string, string>>;

  constructor(
    inner: AsyncGenerator<HttpSynthesisChunk, void, undefined>,
    source: ByteStream,
    headers: Readonly<Record<string, string>>,
  ) {
    this.#inner = inner;
    this.#source = source;
    this.headers = headers;
  }

  [Symbol.asyncIterator](): AsyncIterator<HttpSynthesisChunk> {
    return this.#inner;
  }

  /** Release the underlying response immediately; idempotent. */
  close(): void {
    this.#source.destroy();
    void this.#inner.return(undefined);
  }
}