/**
 * Duplex websocket task session, mirroring the anchor transport/ws.py
 * WsSession on the event-driven `ws` library.
 *
 * One socket, one task: run-task waits for task-started, input flows via
 * continue-task/binary frames, finish-task ends input (or cancels), and
 * reads surface control events and audio until task-finished. Premature
 * EOF is never success. Incoming frames land in a bounded queue (anchor
 * WsTask task_queue_size); a slow consumer fails the session instead of
 * retaining audio forever.
 */
import WebSocket from 'ws';
import type { IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { DashScopeError, toDashScopeError } from '../../core/errors.js';
import { isRecord, isString, optErrorCode } from '../../core/json.js';
import { invalidRequest, positiveInt } from '../../core/validate.js';
import { pythonTruthy } from '../../core/pageEnvelope.js';
import { USER_AGENT, sdkHeaders } from '../http/ident.js';
import type {
  WsEvent,
  WsFrame,
  WsRunTaskSpec,
  WsSessionPort,
} from '../../core/ws.js';

/** Anchor WsTask task_queue_size default. */
const QUEUE_CAPACITY = 1024;
/** Anchor _CLOSE_TIMEOUT: grace for the Close handshake before abort. */
const CLOSE_TIMEOUT_MS = 1000;
/** Handshake error body cap, same budget as the HTTP transport. */
const ERROR_BODY_LIMIT = 64 * 1024;

export const EVENT_STARTED = 'task-started';
export const EVENT_FINISHED = 'task-finished';
export const EVENT_FAILED = 'task-failed';

type QueueItem =
  | { kind: 'frame'; frame: WsFrame }
  | { kind: 'error'; error: DashScopeError };

interface Waiter {
  resolve(item: QueueItem): void;
  reject(error: DashScopeError): void;
  timer: NodeJS.Timeout;
}

export interface WsSessionOptions {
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

function stateError(message: string, requestId: string): DashScopeError {
  return new DashScopeError(message, { kind: 'closed', requestId });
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
        else if (Array.isArray(value)) {
          headers[key.toLowerCase()] = value.join(', ');
        }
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

export class WsSession implements WsSessionPort {
  #ws: WebSocket;
  #taskId: string;
  #requestId: string;
  #timeoutMs: number;
  #queue: QueueItem[] = [];
  #waiters: Waiter[] = [];
  #runSent = false;
  #started = false;
  #inputFinished = false;
  #cancelSent = false;
  #finished = false;
  #closed = false;
  /** A terminal error is queued; further frames are dropped. */
  #terminal = false;
  #closeTimer: NodeJS.Timeout | undefined;
  #signal: AbortSignal | undefined;
  #onAbort: (() => void) | undefined;

  private constructor(ws: WebSocket, timeoutMs: number, signal?: AbortSignal) {
    this.#ws = ws;
    this.#taskId = randomUUID().replace(/-/g, '');
    this.#requestId = this.#taskId;
    this.#timeoutMs = timeoutMs;
    this.#signal = signal;
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      this.#onMessage(data, isBinary);
    });
    ws.on('close', () => {
      if (this.#closeTimer !== undefined) {
        clearTimeout(this.#closeTimer);
        this.#closeTimer = undefined;
      }
      if (!this.#closed && !this.#terminal && !this.#finished) {
        this.#enqueue({
          kind: 'error',
          error: new DashScopeError('websocket closed before task-finished', {
            kind: 'connection',
            requestId: this.#requestId,
          }),
        });
      }
    });
    ws.on('error', (err: Error) => {
      if (this.#closed || this.#terminal) return;
      this.#enqueue({
        kind: 'error',
        error: toDashScopeError(err, {
          kind: 'connection',
          requestId: this.#requestId,
        }),
      });
    });
    if (signal !== undefined) {
      this.#onAbort = () => {
        const error = new DashScopeError('websocket session aborted', {
          kind: 'aborted',
          requestId: this.#requestId,
        });
        for (const waiter of this.#waiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.reject(error);
        }
        this.close();
      };
      signal.addEventListener('abort', this.#onAbort, { once: true });
    }
  }

  /** Open the socket and complete the handshake before delivering. */
  static async open(options: WsSessionOptions): Promise<WsSession> {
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
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let bodyRes: IncomingMessage | undefined;
      let bodyDone = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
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
          ws.terminate();
          reject(err);
        });
      };
      ws.once('open', onOpen);
      ws.once('error', onError);
      ws.once('unexpected-response', onUnexpected);
      options.signal?.addEventListener('abort', onAbort, { once: true });
    });
    return new WsSession(ws, timeoutMs, options.signal);
  }

  get taskId(): string {
    return this.#taskId;
  }

  get requestId(): string {
    return this.#requestId;
  }

  get finished(): boolean {
    return this.#finished;
  }

  get closed(): boolean {
    return this.#closed;
  }

  #frame(action: string, payload: Record<string, unknown>): string {
    return JSON.stringify({
      header: { action, task_id: this.#taskId, streaming: 'duplex' },
      payload,
    });
  }

  async #send(data: string | Uint8Array): Promise<void> {
    const ws = this.#ws;
    try {
      await new Promise<void>((resolve, reject) => {
        ws.send(data, (err) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      this.close();
      throw toDashScopeError(err, {
        kind: 'connection',
        requestId: this.#requestId,
      });
    }
  }

  async runTask(spec: WsRunTaskSpec): Promise<WsEvent> {
    if (this.#closed || this.#runSent) {
      throw stateError('task already started or closed', this.#requestId);
    }
    this.#runSent = true;
    const payload: Record<string, unknown> = {
      task_group: spec.taskGroup,
      task: spec.task,
      function: spec.function,
      model: spec.model,
      input: spec.input ?? {},
    };
    if (spec.parameters !== undefined) payload['parameters'] = spec.parameters;
    if (spec.resources !== undefined) payload['resources'] = spec.resources;
    const frame = {
      header: {
        action: 'run-task',
        task_id: this.#taskId,
        streaming: spec.streaming ?? 'duplex',
      },
      payload,
    };
    try {
      await this.#send(JSON.stringify(frame));
      const event = await this.recvEvent();
      const header = event['header'];
      const name = isRecord(header) ? header['event'] : undefined;
      if (name !== EVENT_STARTED) {
        throw new DashScopeError(
          `expected task-started, got ${JSON.stringify(name)}`,
          { kind: 'protocol', requestId: this.#requestId },
        );
      }
      this.#started = true;
      return event;
    } catch (err) {
      this.close();
      throw err;
    }
  }

  #checkInput(): void {
    if (this.#closed || !this.#started || this.#finished) {
      throw stateError('task is not active', this.#requestId);
    }
    if (this.#inputFinished) {
      throw stateError('task input is finished', this.#requestId);
    }
  }

  async sendBinary(data: Uint8Array): Promise<void> {
    if (!(data instanceof Uint8Array)) {
      throw invalidRequest('audio data must be bytes');
    }
    this.#checkInput();
    await this.#send(data);
  }

  async continueTask(input: Record<string, unknown>): Promise<void> {
    this.#checkInput();
    await this.#send(this.#frame('continue-task', { input }));
  }

  async finishTask(input?: Record<string, unknown>): Promise<void> {
    if (this.#closed || !this.#started) {
      throw stateError('task is not active', this.#requestId);
    }
    if (this.#finished) {
      return;
    }
    const cancel = input !== undefined && input['directive'] === 'cancel';
    if (this.#cancelSent || (this.#inputFinished && !cancel)) {
      return;
    }
    await this.#send(this.#frame('finish-task', { input: input ?? {} }));
    this.#inputFinished = true;
    this.#cancelSent = cancel;
  }

  async recv(): Promise<WsFrame | null> {
    // Drain queued frames before the finished check: task-failed sets
    // finished at enqueue time and must still surface to the reader.
    let item: QueueItem | undefined = this.#queue.shift();
    if (item === undefined) {
      if (this.#finished) return null;
      if (this.#closed) {
        throw stateError('session is closed', this.#requestId);
      }
      item = await this.#waitFrame();
    }
    if (item.kind === 'error') {
      this.close();
      throw item.error;
    }
    return item.frame;
  }

  async recvEvent(): Promise<WsEvent> {
    for (;;) {
      const frame = await this.recv();
      if (frame === null) {
        throw stateError('task is finished', this.#requestId);
      }
      if (!(frame instanceof Uint8Array)) return frame;
    }
  }

  #waitFrame(): Promise<QueueItem> {
    return new Promise<QueueItem>((resolve, reject) => {
      const waiter: Waiter = {
        resolve,
        reject,
        timer: setTimeout(() => {
          // Only this waiter's own timer may remove it (no orphan clears).
          const index = this.#waiters.indexOf(waiter);
          if (index >= 0) this.#waiters.splice(index, 1);
          this.close();
          reject(
            new DashScopeError('timed out waiting for a websocket event', {
              kind: 'timeout',
              requestId: this.#requestId,
            }),
          );
        }, this.#timeoutMs),
      };
      this.#waiters.push(waiter);
    });
  }

  #enqueue(item: QueueItem): void {
    if (this.#terminal) return;
    if (item.kind === 'error') this.#terminal = true;
    if (this.#queue.length >= QUEUE_CAPACITY) {
      if (item.kind !== 'error') {
        // A slow consumer fails this session; evict the oldest frame so
        // the terminal error stays visible without unbounded backlog.
        item = {
          kind: 'error',
          error: new DashScopeError(
            'websocket receive queue capacity exceeded',
            { kind: 'connection', requestId: this.#requestId },
          ),
        };
        this.#terminal = true;
      }
      this.#queue.shift();
    }
    const waiter = this.#waiters.shift();
    if (waiter !== undefined) {
      clearTimeout(waiter.timer);
      waiter.resolve(item);
    } else {
      this.#queue.push(item);
    }
  }

  #onMessage(data: Buffer, isBinary: boolean): void {
    // Stale-socket guard: events after an explicit close are shutdown
    // echoes, never caller-visible failures.
    if (this.#closed || this.#terminal) return;
    if (isBinary) {
      this.#enqueue({ kind: 'frame', frame: new Uint8Array(data) });
      return;
    }
    const text = data.toString('utf-8');
    if (text === '') {
      this.#enqueue({
        kind: 'error',
        error: new DashScopeError('websocket closed before task-finished', {
          kind: 'connection',
          requestId: this.#requestId,
        }),
      });
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      this.#enqueue({
        kind: 'error',
        error: new DashScopeError('websocket event is not valid JSON', {
          kind: 'protocol',
          requestId: this.#requestId,
        }),
      });
      return;
    }
    this.#enqueue(this.#processEvent(parsed));
  }

  /** Anchor _EventProcessor: header/task-id checks and terminal events. */
  #processEvent(event: unknown): QueueItem {
    if (!isRecord(event) || !isRecord(event['header'])) {
      return {
        kind: 'error',
        error: new DashScopeError('expected a websocket event header', {
          kind: 'protocol',
          requestId: this.#requestId,
        }),
      };
    }
    const header = event['header'];
    const taskId = header['task_id'];
    if (taskId !== undefined && taskId !== null && taskId !== this.#taskId) {
      return {
        kind: 'error',
        error: new DashScopeError(
          'websocket event belongs to a different task',
          { kind: 'protocol', requestId: this.#requestId, body: event },
        ),
      };
    }
    const requestId = header['request_id'];
    if (isString(requestId) && requestId.trim() !== '') {
      this.#requestId = requestId;
    }
    const name = header['event'];
    if (name === EVENT_FAILED) {
      this.#finished = true;
      const message = header['error_message'];
      return {
        kind: 'error',
        error: new DashScopeError(
          pythonTruthy(message) ? String(message) : 'task failed',
          {
            kind: 'service',
            code: optErrorCode(header, 'error_code'),
            requestId: this.#requestId,
            body: event,
          },
        ),
      };
    }
    if (name === EVENT_FINISHED) {
      this.#finished = true;
    }
    return { kind: 'frame', frame: event };
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#signal !== undefined && this.#onAbort !== undefined) {
      this.#signal.removeEventListener('abort', this.#onAbort);
    }
    const error = stateError('session is closed', this.#requestId);
    for (const waiter of this.#waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
    const ws = this.#ws;
    if (ws.readyState === WebSocket.CLOSED) return;
    // Graceful Close handshake (Normal closure 1000, anchor parity) with
    // a bounded grace period; a peer that never acknowledges must not
    // retain the descriptor.
    ws.close(1000);
    this.#closeTimer = setTimeout(() => ws.terminate(), CLOSE_TIMEOUT_MS);
    this.#closeTimer.unref();
  }
}