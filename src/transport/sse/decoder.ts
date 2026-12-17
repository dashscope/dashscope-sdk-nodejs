/**
 * SSE framing decoder. This layer only splits frames — it never parses
 * JSON, interprets `[DONE]`, or decides stream success; those belong to
 * the protocol layer.
 *
 * Handles incremental UTF-8 across chunk boundaries, CRLF/CR/LF line
 * endings, multi-line `data:` fields, comment lines, and fields split
 * across chunks. A single event is capped at 1 MiB.
 */
import { DashScopeError } from '../../core/errors.js';
import type { ByteStream } from '../../core/request.js';

export const MAX_EVENT_BYTES = 1024 * 1024;

export interface SseEvent {
  /** `event:` field; absent when the server did not send one. */
  event?: string;
  /** Joined `data:` lines (multi-line data joined with '\n'). */
  data: string;
  /** Last `id:` field seen within the event. */
  id?: string;
  /** `status:` field, only with `captureStatus` (audio wire). */
  status?: number;
}

export interface SseDecodeOptions {
  /**
   * Parse `status:` lines as an integer HTTP status (audio synthesis
   * wire). A malformed value is a protocol error, never a silent drop.
   */
  captureStatus?: boolean;
  /**
   * Dispatch the pending event at EOF even without the final blank
   * line, and keep the final unterminated line (audio services omit
   * the trailing blank line). Chat keeps the SSE-spec discard.
   */
  flushAtEof?: boolean;
}

interface PendingEvent {
  event?: string;
  dataLines: string[];
  id?: string;
  status?: number;
  bytes: number;
}

function emptyEvent(): PendingEvent {
  return { dataLines: [], bytes: 0 };
}

/**
 * Decode a byte stream into SSE events. Incomplete trailing data at EOF
 * is discarded per the SSE spec; whether EOF means success is decided by
 * protocol evidence upstream, never here.
 */
export async function* decodeSse(
  stream: ByteStream,
  options: SseDecodeOptions = {},
): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let pending = emptyEvent();

  const dispatch = (): SseEvent | undefined => {
    // An event with no data lines is not dispatched.
    if (pending.dataLines.length === 0) {
      pending = emptyEvent();
      return undefined;
    }
    const event: SseEvent = { data: pending.dataLines.join('\n') };
    if (pending.event !== undefined) {
      event.event = pending.event;
    }
    if (pending.id !== undefined) {
      event.id = pending.id;
    }
    if (pending.status !== undefined) {
      event.status = pending.status;
    }
    pending = emptyEvent();
    return event;
  };

  const consumeLine = (line: string): SseEvent | undefined => {
    if (line === '') {
      return dispatch();
    }
    if (line.startsWith(':')) {
      return undefined; // Comment.
    }
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) {
      value = value.slice(1);
    }
    pending.bytes += Buffer.byteLength(line, 'utf8');
    if (pending.bytes > MAX_EVENT_BYTES) {
      throw new DashScopeError(
        `SSE event exceeds ${MAX_EVENT_BYTES} bytes`,
        { kind: 'protocol' },
      );
    }
    switch (field) {
      case 'data':
        pending.dataLines.push(value);
        break;
      case 'event':
        pending.event = value;
        break;
      case 'id':
        pending.id = value;
        break;
      case 'status':
        if (options.captureStatus === true) {
          const raw = value.trim();
          // int() on the wire: digits only, no empty/float/hex acceptance.
          if (!/^[+-]?\d+$/.test(raw)) {
            throw new DashScopeError(`invalid SSE status line: ${line}`, {
              kind: 'protocol',
            });
          }
          pending.status = Number.parseInt(raw, 10);
        }
        break;
      default:
        break; // `retry:` and unknown fields are ignored.
    }
    return undefined;
  };

  try {
    for await (const chunk of stream) {
      buffer += decoder.decode(chunk, { stream: true });
      // A trailing '\r' may be the first half of a CRLF split across
      // chunks; hold it back until the next chunk resolves it.
      const holdCr = buffer.endsWith('\r');
      if (holdCr) {
        buffer = buffer.slice(0, -1);
      }
      // Normalize CRLF and lone CR to LF, then split complete lines.
      buffer = buffer.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const event = consumeLine(line);
        if (event !== undefined) {
          yield event;
        }
      }
      if (holdCr) {
        buffer += '\r';
      }
      // Cap the in-progress event even when no newline ever arrives:
      // the unterminated tail plus consumed lines is the current event.
      if (Buffer.byteLength(buffer, 'utf8') + pending.bytes > MAX_EVENT_BYTES) {
        throw new DashScopeError(
          `SSE event exceeds ${MAX_EVENT_BYTES} bytes`,
          { kind: 'protocol' },
        );
      }
    }
    buffer += decoder.decode();
    if (options.flushAtEof === true) {
      // A lone CR terminates its line too at EOF; the final
      // unterminated line is kept (httpx iter_lines parity), then the
      // pending event dispatches without its blank line.
      if (buffer.endsWith('\r')) {
        buffer = buffer.slice(0, -1) + '\n';
      }
      let newline: number;
      while ((newline = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        const event = consumeLine(line);
        if (event !== undefined) {
          yield event;
        }
      }
      if (buffer !== '') {
        const event = consumeLine(buffer);
        if (event !== undefined) {
          yield event;
        }
      }
      const tail = dispatch();
      if (tail !== undefined) {
        yield tail;
      }
    }
    // Otherwise a trailing complete line without the final blank line
    // is an incomplete event and is discarded (SSE spec).
  } finally {
    stream.destroy();
  }
}