/**
 * Raw realtime websocket session (anchor resources/audio/_ws_session.py
 * WsSessionBase). No task id, no header envelope: text frames carry plain
 * JSON events in both directions and the server closes the socket when
 * the session ends. Protocol state lives in the resource layer; this
 * class only exchanges frames, so EOF is a normal null (the caller
 * decides whether an unfinished session may end silently) while
 * malformed JSON, transport failures and idle timeouts are errors.
 */
import WebSocket from 'ws';
import { DashScopeError, toDashScopeError } from '../../core/errors.js';
import { isRecord } from '../../core/json.js';
import { openWebSocket, takeEarlyFrames, type WsSocketOptions } from './socket.js';
import type { WsEvent, WsRawSessionPort } from '../../core/ws.js';

/** Same bounded backlog budget as the run-task session. */
const QUEUE_CAPACITY = 1024;
/** Anchor _CLOSE_TIMEOUT: grace for the Close handshake before abort. */
const CLOSE_TIMEOUT_MS = 1000;

type QueueItem =
  | { kind: 'frame'; frame: WsEvent }
  | { kind: 'error'; error: DashScopeError }
  | { kind: 'end' };

interface Waiter {
  resolve(item: QueueItem): void;
  reject(error: DashScopeError): void;
  timer: NodeJS.Timeout;
}

export type RawWsSessionOptions = WsSocketOptions;

export class RawWsSession implements WsRawSessionPort {
  readonly url: string;
  #ws: WebSocket;
  #timeoutMs: number;
  #queue: QueueItem[] = [];
  #waiters: Waiter[] = [];
  #closed = false;
  /** Remote EOF seen; further frames are dropped, reads settle to null. */
  #ended = false;
  /** A terminal error is queued; further frames are dropped. */
  #terminal = false;
  #closeTimer: NodeJS.Timeout | undefined;
  #signal: AbortSignal | undefined;
  #onAbort: (() => void) | undefined;

  private constructor(
    ws: WebSocket,
    url: string,
    timeoutMs: number,
    signal?: AbortSignal,
  ) {
    this.#ws = ws;
    this.url = url;
    this.#timeoutMs = timeoutMs;
    this.#signal = signal;
    ws.on('message', (data: Buffer) => {
      this.#onMessage(data);
    });
    ws.on('close', () => {
      if (this.#closeTimer !== undefined) {
        clearTimeout(this.#closeTimer);
        this.#closeTimer = undefined;
      }
      if (!this.#closed && !this.#terminal && !this.#ended) {
        this.#ended = true;
        this.#enqueue({ kind: 'end' });
      }
    });
    ws.on('error', (err: Error) => {
      if (this.#closed || this.#terminal) return;
      this.#enqueue({
        kind: 'error',
        error: toDashScopeError(err, { kind: 'connection' }),
      });
    });
    if (signal !== undefined) {
      this.#onAbort = () => {
        const error = new DashScopeError('websocket session aborted', {
          kind: 'aborted',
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
    for (const [data] of takeEarlyFrames(ws)) {
      this.#onMessage(data);
    }
  }

  static async open(options: RawWsSessionOptions): Promise<RawWsSession> {
    const ws = await openWebSocket(options);
    return new RawWsSession(ws, options.url, options.timeoutMs, options.signal);
  }

  get closed(): boolean {
    return this.#closed;
  }

  async sendText(text: string): Promise<void> {
    if (this.#closed || this.#ended) {
      throw new DashScopeError('realtime session is not open', { kind: 'closed' });
    }
    const ws = this.#ws;
    try {
      await new Promise<void>((resolve, reject) => {
        ws.send(text, (err) => (err ? reject(err) : resolve()));
      });
    } catch (err) {
      this.close();
      throw toDashScopeError(err, { kind: 'connection' });
    }
  }

  async recv(): Promise<WsEvent | null> {
    let item: QueueItem | undefined = this.#queue.shift();
    if (item === undefined) {
      if (this.#ended || this.#closed) return null;
      item = await this.#waitFrame();
    }
    if (item.kind === 'end') return null;
    if (item.kind === 'error') {
      this.close();
      throw item.error;
    }
    return item.frame;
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
            { kind: 'connection' },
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

  #onMessage(data: Buffer): void {
    // Stale-socket guard: frames after close/EOF are shutdown echoes.
    if (this.#closed || this.#terminal || this.#ended) return;
    // The anchor decodes bytes as UTF-8 text too: realtime events are
    // JSON regardless of the frame opcode the peer picked.
    const text = data.toString('utf-8');
    if (text === '') {
      this.#ended = true;
      this.#enqueue({ kind: 'end' });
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
        }),
      });
      return;
    }
    if (!isRecord(parsed)) {
      this.#enqueue({
        kind: 'error',
        error: new DashScopeError('expected a JSON event object', {
          kind: 'protocol',
        }),
      });
      return;
    }
    this.#enqueue({ kind: 'frame', frame: parsed });
  }

  close(abort = false): void {
    if (this.#closed) return;
    this.#closed = true;
    if (this.#signal !== undefined && this.#onAbort !== undefined) {
      this.#signal.removeEventListener('abort', this.#onAbort);
    }
    // Anchor parity: a detached socket leaves nothing to read; blocked
    // readers wake to null, not to an error.
    this.#queue.length = 0;
    for (const waiter of this.#waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.resolve({ kind: 'end' });
    }
    const ws = this.#ws;
    if (ws.readyState === WebSocket.CLOSED) return;
    if (abort) {
      // Anchor _close(abort=True): immediate shutdown, no Close handshake.
      ws.terminate();
      return;
    }
    // Graceful Close handshake (Normal closure 1000) with a bounded grace
    // period; a peer that never acknowledges must not retain the socket.
    ws.close(1000);
    this.#closeTimer = setTimeout(() => ws.terminate(), CLOSE_TIMEOUT_MS);
    this.#closeTimer.unref();
  }
}