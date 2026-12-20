/**
 * Job-event SSE framing shared by fineTunes.streamEvents and
 * deployments.streamEvents (anchor resources/_sse.py, wire format of
 * 1.x StreamEventMixin). Unlike the chat SSE decoder, framing here is
 * line-based: every `data:` line dispatches immediately (no blank-line
 * terminator). A blank line clears the error flag and optional status
 * for the next frame; only the exact `error` event value (with the SSE
 * optional single space) flips the error flag, `status:` carries an
 * optional mapped HTTP status, and an error frame ends the stream.
 *
 * A JSON body served with HTTP 200 carries no `data:` lines and reads
 * as zero events (anchor test_job_events_http200_json_remains_empty).
 * Node has no compat mode: an error frame always raises.
 */
import { DashScopeError } from '../core/errors.js';
import { isRecord, isString, optErrorCode } from '../core/json.js';
import { pythonTruthy } from '../core/pageEnvelope.js';
import type { ByteStream, RequestPort } from '../core/request.js';
import type { RequestOptions } from '../config/options.js';

/** One frame's payload; a drifted non-object/non-string degrades to null. */
export interface JobEvent {
  output: Record<string, unknown> | string | null;
  /** Yielded events are never errors: an error frame raises instead. */
  isError: boolean;
}

interface JobLine {
  isError: boolean;
  status?: number;
  data: string;
}

/** Same 1 MiB ceiling as the chat SSE decoder, applied per line. */
const MAX_LINE_BYTES = 1024 * 1024;

function lineTooLong(): DashScopeError {
  return new DashScopeError(`SSE line exceeds ${MAX_LINE_BYTES} bytes`, {
    kind: 'protocol',
  });
}

/** JSON when parseable, the raw text otherwise (anchor _try_json). */
export function tryJson(data: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return data;
  }
}

/**
 * Split a byte stream into job-event lines. Incremental UTF-8 across
 * chunks, CRLF/CR/LF endings; the stream is always released on exit.
 */
export async function* decodeJobLines(stream: ByteStream): AsyncGenerator<JobLine> {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let isError = false;
  let status: number | undefined;

  const consumeLine = (line: string): JobLine | undefined => {
    // A blank line ends the frame: error/status never leak into the next.
    if (line === '') {
      isError = false;
      status = undefined;
      return undefined;
    }
    if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) throw lineTooLong();
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    const value = colon === -1 ? '' : line.slice(colon + 1);
    if (field === 'event') {
      // Exact value match with the SSE optional single space; any other
      // event value (or a bare `event` line) clears the flag.
      isError = value === 'error' || value === ' error';
      return undefined;
    }
    if (colon === -1) return undefined;
    if (field === 'status') {
      const raw = value.trim();
      // int() on the wire: digits only, no empty/float/hex acceptance.
      if (!/^[+-]?\d+$/.test(raw)) {
        throw new DashScopeError(`invalid SSE status line: ${line}`, {
          kind: 'protocol',
        });
      }
      status = Number.parseInt(raw, 10);
      return undefined;
    }
    if (field === 'data') {
      return { isError, ...(status !== undefined ? { status } : {}), data: value.trim() };
    }
    return undefined; // id:, comments and unknown fields are ignored.
  };

  try {
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      // A trailing '\r' may be the first half of a CRLF split across
      // chunks; hold it back until the next chunk resolves it.
      const holdCr = buffer.endsWith('\r');
      if (holdCr) buffer = buffer.slice(0, -1);
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const event = consumeLine(line);
        if (event !== undefined) {
          yield event;
          // An error frame ends the stream; later bytes stay unread.
          if (event.isError) return;
        }
      }
      if (holdCr) buffer += '\r';
      if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) throw lineTooLong();
    }
    buffer += decoder.decode();
    // A lone CR terminates its line too: at EOF the held '\r' resolves
    // as a terminator, not as an incomplete trailing line.
    if (buffer.endsWith('\r')) {
      const event = consumeLine(buffer.slice(0, -1));
      if (event !== undefined) yield event;
    }
    // Any other trailing line without its newline is incomplete and discarded.
  } finally {
    stream.destroy();
  }
}

/**
 * Error for one `event:error` frame. `status:` is optional: absent, the
 * frame is a business failure on an HTTP 200 stream (kind service);
 * present, it reports the mapped HTTP status (kind http). Job-event
 * exceptions keep the historical body-only contract: the request id
 * comes from the frame body's top level only, headers stay empty.
 */
function jobEventError(line: JobLine): DashScopeError {
  const body = tryJson(line.data);
  const bag = isRecord(body) ? body : {};
  const rawMessage = bag['message'];
  let message = pythonTruthy(rawMessage) ? String(rawMessage) : line.data;
  let code = optErrorCode(bag, 'code');
  if (line.status !== undefined) {
    // A mapped HTTP failure mirrors error_from_status: the compatible
    // `error` nest supplies code/type/message when the top level lacks
    // them (the statusless business branch reads the top level only).
    const nested = isRecord(bag['error']) ? bag['error'] : undefined;
    if (nested !== undefined) {
      code = code ?? optErrorCode(nested, 'code') ?? optErrorCode(nested, 'type');
      if (!pythonTruthy(rawMessage) && pythonTruthy(nested['message'])) {
        message = String(nested['message']);
      }
    }
  }
  // Tolerant read: a drifted request_id must not mask the frame error.
  const rawId = bag['request_id'];
  const requestId = isString(rawId) && rawId !== '' ? rawId : undefined;
  return new DashScopeError(message, {
    kind: line.status !== undefined ? 'http' : 'service',
    status: line.status ?? 200,
    ...(code !== undefined ? { code } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    body,
    headers: {},
  });
}

/** Frame output: object/string pass, null stays null, drift degrades. */
function eventOutput(data: string): Record<string, unknown> | string | null {
  const parsed = tryJson(data);
  if (isRecord(parsed) || isString(parsed)) return parsed;
  return null;
}

/**
 * Open one job-event stream and yield its frames. Both owning resources
 * tag the module `finetune` (1.x keeps deployments under dashscope.finetune).
 */
export async function* streamJobEvents(
  port: RequestPort,
  path: string,
  options?: RequestOptions,
): AsyncGenerator<JobEvent, void, undefined> {
  const response = await port.stream(
    {
      route: 'native',
      method: 'GET',
      path,
      responseMode: 'stream',
      // A delivered stream is never replayed.
      retryable: false,
      module: 'finetune',
    },
    options,
  );
  for await (const line of decodeJobLines(response.stream)) {
    if (line.isError) throw jobEventError(line);
    yield { output: eventOutput(line.data), isError: false };
  }
}