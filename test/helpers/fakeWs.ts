/**
 * Deterministic in-memory WsPort/WsSessionPort fakes for resource-level
 * session tests (anchor tests' FakeWebSocket pattern). Wire frames are
 * captured verbatim; the inbox is scripted by the test. State guards
 * mirror transport/ws/session.ts so resource behavior is exercised
 * against the same contract without a real socket.
 */
import { DashScopeError } from '../../src/core/errors.js';
import { isRecord } from '../../src/core/json.js';
import type {
  WsEvent,
  WsFrame,
  WsOpenOptions,
  WsPort,
  WsRunTaskSpec,
  WsSessionPort,
} from '../../src/core/ws.js';

export interface SentFrame {
  action: 'continue-task' | 'finish-task' | 'binary';
  input?: Record<string, unknown>;
  data?: Uint8Array;
}

type QueueItem =
  | { kind: 'frame'; frame: WsFrame }
  | { kind: 'error'; error: Error };

function stateError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'closed' });
}

export class FakeWsSession implements WsSessionPort {
  readonly taskId = 'task-1';
  requestId = 'task-1';
  finished = false;
  closed = false;
  runSpec: WsRunTaskSpec | undefined;
  frames: SentFrame[] = [];
  /** Scripted run-task failure; closes the session like the transport. */
  failRun: Error | undefined;
  /** Scripted uplink failure; closes the session like the transport. */
  failSend: Error | undefined;
  #started = false;
  #inputFinished = false;
  #cancelSent = false;
  #queue: QueueItem[] = [];
  #waiters: { resolve: () => void; reject: (err: Error) => void }[] = [];

  async runTask(spec: WsRunTaskSpec): Promise<WsEvent> {
    if (this.closed || this.#started) throw stateError('task already started or closed');
    this.runSpec = spec;
    if (this.failRun !== undefined) {
      this.close();
      throw this.failRun;
    }
    this.#started = true;
    return { header: { event: 'task-started', task_id: this.taskId } };
  }

  #checkInput(): void {
    if (this.closed || !this.#started || this.finished) {
      throw stateError('task is not active');
    }
    if (this.#inputFinished) throw stateError('task input is finished');
  }

  #failUplink(): void {
    if (this.failSend !== undefined) {
      this.close();
      throw this.failSend;
    }
  }

  async sendBinary(data: Uint8Array): Promise<void> {
    this.#checkInput();
    this.#failUplink();
    this.frames.push({ action: 'binary', data });
  }

  async continueTask(input: Record<string, unknown>): Promise<void> {
    this.#checkInput();
    this.#failUplink();
    this.frames.push({ action: 'continue-task', input });
  }

  async finishTask(input?: Record<string, unknown>): Promise<void> {
    if (this.closed || !this.#started) throw stateError('task is not active');
    if (this.finished) return;
    const cancel = input?.['directive'] === 'cancel';
    if (this.#cancelSent || (this.#inputFinished && !cancel)) return;
    this.frames.push({ action: 'finish-task', input: input ?? {} });
    this.#inputFinished = true;
    if (cancel) this.#cancelSent = true;
  }

  /** Deliver one downlink frame; terminal header events flip finished. */
  push(frame: WsFrame): void {
    if (isRecord(frame)) {
      const header = frame['header'];
      const name = isRecord(header) ? header['event'] : undefined;
      if (name === 'task-finished') {
        this.finished = true;
      } else if (name === 'task-failed') {
        this.finished = true;
        this.#enqueue({
          kind: 'error',
          error: new DashScopeError('task failed', { kind: 'service', body: frame }),
        });
        return;
      }
    }
    this.#enqueue({ kind: 'frame', frame });
  }

  /** Deliver a scripted receive error (premature EOF, malformed, ...). */
  pushError(error: Error): void {
    this.#enqueue({ kind: 'error', error });
  }

  /** End the task without a wire frame; pending reads settle to null. */
  finish(): void {
    this.finished = true;
    this.#wake();
  }

  #enqueue(item: QueueItem): void {
    this.#queue.push(item);
    this.#wake();
  }

  #wake(): void {
    const waiter = this.#waiters.shift();
    waiter?.resolve();
  }

  async recv(): Promise<WsFrame | null> {
    for (;;) {
      const item = this.#queue.shift();
      if (item !== undefined) {
        if (item.kind === 'error') {
          this.close();
          throw item.error;
        }
        return item.frame;
      }
      if (this.finished) return null;
      if (this.closed) throw stateError('session is closed');
      await new Promise<void>((resolve, reject) => {
        this.#waiters.push({ resolve, reject });
      });
    }
  }

  async recvEvent(): Promise<WsEvent> {
    for (;;) {
      const frame = await this.recv();
      if (frame === null) throw stateError('task is finished');
      if (!(frame instanceof Uint8Array)) return frame;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter.reject(stateError('session is closed'));
    }
  }
}

export class FakeWsPort implements WsPort {
  sessions: FakeWsSession[] = [];
  options: WsOpenOptions[] = [];
  /** Scripted handshake failure. */
  failOpen: Error | undefined;

  async open(options: WsOpenOptions = {}): Promise<WsSessionPort> {
    this.options.push(options);
    if (this.failOpen !== undefined) throw this.failOpen;
    const session = new FakeWsSession();
    this.sessions.push(session);
    return session;
  }

  last(): FakeWsSession {
    const session = this.sessions[this.sessions.length - 1];
    if (session === undefined) throw new Error('no session opened');
    return session;
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await sleep(5);
  }
}