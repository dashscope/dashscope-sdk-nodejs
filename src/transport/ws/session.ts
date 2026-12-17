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
import { randomUUID } from 'node:crypto';
import { DashScopeError, toDashScopeError } from '../../core/errors.js';
import { isRecord, isString, optErrorCode } from '../../core/json.js';
import { invalidRequest } from '../../core/validate.js';
import { pythonTruthy } from '../../core/pageEnvelope.js';
import { openWebSocket, takeEarlyFrames, type WsSocketOptions } from './socket.js';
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

export type WsSessionOptions = WsSocketOptions;

function stateError(message: string, requestId: string): DashScopeError {
  return new DashScopeError(message, { kind: 'closed', requestId });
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
    // Replay frames buffered between 'open' and this listener setup.
    for (const [data, isBinary] of takeEarlyFrames(ws)) {
      this.#onMessage(data, isBinary);
    }
  }

  /** Open the socket and complete the handshake before delivering. */
  static async open(options: WsSessionOptions): Promise<WsSession> {
    const ws = await openWebSocket(options);
    return new WsSession(ws, options.timeoutMs, options.signal);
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