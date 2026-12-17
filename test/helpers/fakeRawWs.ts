/**
 * Deterministic in-memory WsRawPort/WsRawSessionPort fakes for realtime
 * session tests. Sent text frames are captured as parsed payloads; the
 * inbox is scripted by the test. State guards mirror
 * transport/ws/rawSession.ts: EOF and close settle reads to null.
 */
import { DashScopeError } from '../../src/core/errors.js';
import type {
  WsEvent,
  WsRawOpenOptions,
  WsRawPort,
  WsRawSessionPort,
} from '../../src/core/ws.js';

type QueueItem =
  | { kind: 'frame'; frame: WsEvent }
  | { kind: 'error'; error: Error }
  | { kind: 'end' };

export class FakeRawWsSession implements WsRawSessionPort {
  readonly url: string;
  closed = false;
  /** close() invocations (anchor ws.close_calls assertions). */
  closeCalls = 0;
  /** True when the last close() requested an immediate abort. */
  aborted = false;
  /** Parsed payloads of every sent text frame, in order. */
  sent: Record<string, unknown>[] = [];
  /** Scripted uplink failure; closes the session like the transport. */
  failSend: Error | undefined;
  #ended = false;
  #queue: QueueItem[] = [];
  #waiters: { resolve: () => void }[] = [];

  constructor(url = 'wss://fake.test/api-ws/v1/realtime?model=qwen3-omni-flash-realtime') {
    this.url = url;
  }

  async sendText(text: string): Promise<void> {
    if (this.closed || this.#ended) {
      throw new DashScopeError('realtime session is not open', { kind: 'closed' });
    }
    if (this.failSend !== undefined) {
      this.close();
      throw this.failSend;
    }
    this.sent.push(JSON.parse(text) as Record<string, unknown>);
  }

  /** Deliver one downlink event. */
  push(event: WsEvent): void {
    this.#enqueue({ kind: 'frame', frame: event });
  }

  /** Remote EOF; pending and future reads settle to null. */
  pushEof(): void {
    this.#ended = true;
    this.#enqueue({ kind: 'end' });
  }

  /** Deliver a scripted transport/protocol error. */
  pushError(error: Error): void {
    this.#enqueue({ kind: 'error', error });
  }

  #enqueue(item: QueueItem): void {
    this.#queue.push(item);
    this.#waiters.shift()?.resolve();
  }

  async recv(): Promise<WsEvent | null> {
    for (;;) {
      const item = this.#queue.shift();
      if (item !== undefined) {
        if (item.kind === 'error') {
          this.close();
          throw item.error;
        }
        if (item.kind === 'end') return null;
        return item.frame;
      }
      if (this.#ended || this.closed) return null;
      await new Promise<void>((resolve) => {
        this.#waiters.push({ resolve });
      });
    }
  }

  close(abort = false): void {
    if (this.closed) return;
    this.closed = true;
    this.closeCalls += 1;
    this.aborted = abort;
    this.#queue.length = 0;
    for (const waiter of this.#waiters.splice(0)) waiter.resolve();
  }
}

export class FakeRawWsPort implements WsRawPort {
  sessions: FakeRawWsSession[] = [];
  options: WsRawOpenOptions[] = [];
  /** Scripted handshake failure. */
  failOpen: Error | undefined;
  /** Overrides the minted session URL (pinned-model protocol tests). */
  urlOverride: string | undefined;

  async openRaw(options: WsRawOpenOptions): Promise<WsRawSessionPort> {
    this.options.push(options);
    if (this.failOpen !== undefined) throw this.failOpen;
    const url =
      this.urlOverride ??
      options.url ??
      `wss://fake.test/api-ws/v1/realtime?model=${encodeURIComponent(options.model)}`;
    const session = new FakeRawWsSession(url);
    this.sessions.push(session);
    return session;
  }

  last(): FakeRawWsSession {
    const session = this.sessions[this.sessions.length - 1];
    if (session === undefined) throw new Error('no session opened');
    return session;
  }
}