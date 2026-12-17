/**
 * Shared websocket handshake: header assembly, deadline-bounded open and
 * 4xx error-body capture. Used by both the run-task WsSession and the raw
 * realtime session; protocol framing stays in each session class.
 */
import WebSocket from 'ws';
import type { IncomingMessage } from 'node:http';
import { DashScopeError, toDashScopeError } from '../../core/errors.js';
import { isRecord, isString } from '../../core/json.js';
import { positiveInt } from '../../core/validate.js';
import { USER_AGENT, sdkHeaders } from '../http/ident.js';

/** Handshake error body cap, same budget as the HTTP transport. */
const ERROR_BODY_LIMIT = 64 * 1024;

/**
 * Frames arriving between 'open' and the session's listener attachment
 * would be lost: ws emits them synchronously in the same tick, before
 * the awaited open() continuation runs. Buffer them here; the session
 * drains the buffer right after attaching its own listeners.
 */
const earlyFrames = new WeakMap<WebSocket, [Buffer, boolean][]>();

/** Take (and clear) frames buffered during the handshake window. */
export function takeEarlyFrames(ws: WebSocket): [Buffer, boolean][] {
  const frames = earlyFrames.get(ws) ?? [];
  earlyFrames.delete(ws);
  return frames;
}

export interface WsSocketOptions {
  url: string;
  apiKey?: string;
  workspace?: string;
  headers?: Readonly<Record<string, string>>;
  module?: string;
  timeoutMs: number;
  signal?: AbortSignal;
}

/**
 * Handshake headers (anchor _assemble_headers): auth wins over caller
 * headers case-insensitively; user-agent and SDK ident are defaults the
 * caller may override. fromEntries/spread define own keys, so a caller
 * header named `__proto__` rides as data, never hits the setter.
 */
function assembleHeaders(
  apiKey: string | undefined,
  workspace: string | undefined,
  headers: Readonly<Record<string, string>> | undefined,
  module: string | undefined,
): Record<string, string> {
  const auth: Record<string, string> = {};
  if (apiKey) auth['Authorization'] = `Bearer ${apiKey}`;
  if (workspace) auth['X-DashScope-WorkSpace'] = workspace;
  const authKeys = new Set(Object.keys(auth).map((key) => key.toLowerCase()));
  const provided = Object.fromEntries(
    Object.entries(headers ?? {}).filter(
      ([key]) => !authKeys.has(key.toLowerCase()),
    ),
  );
  const all = { ...provided, ...auth };
  const present = new Set(Object.keys(all).map((key) => key.toLowerCase()));
  const defaults: Record<string, string> = {
    'user-agent': USER_AGENT,
    ...sdkHeaders(module, undefined),
  };
  for (const [key, value] of Object.entries(defaults)) {
    if (!present.has(key.toLowerCase())) all[key] = value;
  }
  return all;
}

/** Handshake rejection: read the error body (capped) for request_id. */
function handshakeHttpError(
  res: IncomingMessage,
  deadlineMs: number,
): Promise<DashScopeError> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    // The body read stays under the handshake deadline: a peer that
    // stalls after sending 4xx headers must not hang open() forever.
    const timer = setTimeout(() => finish(), deadlineMs);
    const finish = (): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      res.destroy();
      const headers: Record<string, string> = {};
      for (const [key, value] of Object.entries(res.headers)) {
        if (typeof value === 'string') headers[key.toLowerCase()] = value;
        else if (Array.isArray(value)) headers[key.toLowerCase()] = value.join(', ');
      }
      let body: unknown;
      let bodyRequestId: string | undefined;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf-8'));
        if (isRecord(body)) {
          const rid = body['request_id'];
          if (isString(rid) && rid.trim() !== '') bodyRequestId = rid;
        }
      } catch {
        // Diagnostic parsing must not replace the handshake error.
      }
      resolve(
        new DashScopeError(
          `websocket handshake failed with status ${res.statusCode ?? 0}`,
          {
            kind: 'http',
            status: res.statusCode,
            requestId: bodyRequestId ?? headers['x-request-id'],
            headers,
            body,
          },
        ),
      );
    };
    res.on('data', (chunk: Buffer) => {
      if (size < ERROR_BODY_LIMIT) {
        chunks.push(chunk);
        size += chunk.length;
      } else {
        // Cap reached: the parsed prefix is enough for request_id; stop
        // a peer that keeps streaming instead of reading forever.
        finish();
      }
    });
    res.once('end', finish);
    res.once('error', finish);
    res.once('aborted', finish);
  });
}

/** Open the socket and complete the handshake before delivering. */
export async function openWebSocket(options: WsSocketOptions): Promise<WebSocket> {
  const timeoutMs = positiveInt(options.timeoutMs, 'timeoutMs');
  if (options.signal?.aborted) {
    throw new DashScopeError('websocket session aborted', {
      kind: 'aborted',
    });
  }
  const headers = assembleHeaders(
    options.apiKey,
    options.workspace,
    options.headers,
    options.module,
  );
  const ws = new WebSocket(options.url, { headers });
  const buffered: [Buffer, boolean][] = [];
  earlyFrames.set(ws, buffered);
  const onEarlyMessage = (data: Buffer, isBinary: boolean): void => {
    buffered.push([data, isBinary]);
  };
  ws.on('message', onEarlyMessage);
  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let bodyRes: IncomingMessage | undefined;
    let bodyDone = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      earlyFrames.delete(ws);
      ws.terminate();
      reject(
        new DashScopeError('websocket handshake timed out', {
          kind: 'timeout',
        }),
      );
    }, timeoutMs);
    const onAbort = (): void => {
      if (bodyRes !== undefined) {
        // Body-read phase: the handshake promise is still pending and
        // must stay abortable even though `settled` is already true.
        if (bodyDone) return;
        bodyRes.destroy();
        earlyFrames.delete(ws);
        ws.terminate();
        reject(
          new DashScopeError('websocket session aborted', {
            kind: 'aborted',
          }),
        );
        return;
      }
      if (settled) return;
      settled = true;
      cleanup();
      earlyFrames.delete(ws);
      ws.terminate();
      reject(
        new DashScopeError('websocket session aborted', {
          kind: 'aborted',
        }),
      );
    };
    // Every settle path removes the handshake abort listener: a
    // long-lived caller signal must not accumulate dead listeners.
    const cleanup = (): void => {
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
    };
    const onOpen = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      ws.off('error', onError);
      ws.off('unexpected-response', onUnexpected);
      resolve();
    };
    const onError = (err: Error): void => {
      if (settled) return;
      settled = true;
      cleanup();
      earlyFrames.delete(ws);
      ws.terminate();
      reject(toDashScopeError(err, { kind: 'connection' }));
    };
    const onUnexpected = (_req: unknown, res: IncomingMessage): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      bodyRes = res;
      // Read the error body before releasing the socket: terminate()
      // would abort the response stream and lose the body request id.
      // The read keeps its own deadline and stays abortable.
      void handshakeHttpError(res, timeoutMs).then((err) => {
        bodyDone = true;
        options.signal?.removeEventListener('abort', onAbort);
        earlyFrames.delete(ws);
        ws.terminate();
        reject(err);
      });
    };
    ws.once('open', onOpen);
    ws.once('error', onError);
    ws.once('unexpected-response', onUnexpected);
    options.signal?.addEventListener('abort', onAbort, { once: true });
  }).finally(() => {
    ws.off('message', onEarlyMessage);
  });
  return ws;
}