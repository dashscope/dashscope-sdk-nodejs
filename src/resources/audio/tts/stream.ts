/**
 * Audio stream with per-call session metrics (anchor resources/audio/tts.py
 * SynthesisStream / SynthesisResult). Connects on first iteration; closes
 * on exhaustion, failure or close(). Metrics remain readable after close.
 *
 * Node surface: an async iterable instead of a context manager — early
 * `break` in for-await closes automatically, and close() may run while a
 * reader is blocked (the reader then sees the transport's closed error,
 * mirroring the anchor's cross-thread close).
 */
import type { Usage } from '../../../protocols/chatContract.js';
import type { WsEvent } from '../../../core/ws.js';
import type { SynthesisSession } from './session.js';

/** Complete audio and per-call metrics; first-package delay is in ms. */
export interface SynthesisResult {
  audio: Uint8Array;
  taskId?: string;
  requestId?: string;
  firstPackageDelay?: number;
  usage?: Usage;
  lastResponse?: WsEvent;
}

export class SynthesisStream implements AsyncIterableIterator<Uint8Array> {
  #text: string;
  #connect: () => Promise<SynthesisSession>;
  #session: SynthesisSession | undefined;
  #closed = false;
  #inner: AsyncGenerator<Uint8Array, void, undefined>;

  constructor(connect: () => Promise<SynthesisSession>, text: string) {
    this.#connect = connect;
    this.#text = text;
    this.#inner = this.#iterate();
  }

  /** Task id, or undefined before the first iteration. */
  get taskId(): string | undefined {
    return this.#session?.taskId;
  }

  /** Latest request id, or undefined before the first iteration. */
  get requestId(): string | undefined {
    return this.#session?.requestId;
  }

  /** Delay in ms from first text send to first audio, excluding connect. */
  get firstPackageDelay(): number | undefined {
    return this.#session?.firstPackageDelay;
  }

  /** Latest usage; final usage is available only after reading the stream. */
  get usage(): Usage | undefined {
    return this.#session?.usage;
  }

  /** Latest server response, including its header and payload. */
  get lastResponse(): WsEvent | undefined {
    return this.#session?.lastResponse;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async *#iterate(): AsyncGenerator<Uint8Array, void, undefined> {
    try {
      const session = await this.#connect();
      this.#session = session;
      // close() may land while connect is in flight: release immediately
      // instead of sending text on an already-closed stream.
      if (this.#closed) {
        session.close();
        return;
      }
      try {
        await session.sendText(this.#text);
        await session.stop();
        yield* session.audioChunks();
      } finally {
        session.close();
      }
    } finally {
      this.#closed = true;
    }
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  next(): Promise<IteratorResult<Uint8Array, void>> {
    if (this.#closed) return Promise.resolve({ done: true, value: undefined });
    return this.#inner.next();
  }

  async return(): Promise<IteratorResult<Uint8Array, void>> {
    this.#closed = true;
    // Close the socket too, so a blocked reader wakes and a later close()
    // is not needed to release the connection (close is idempotent).
    this.#session?.close();
    return this.#inner.return(undefined);
  }

  async throw(err: unknown): Promise<IteratorResult<Uint8Array, void>> {
    // throw always terminates the generator, even before the first next()
    // where the body (and its finally) never runs.
    this.#closed = true;
    return this.#inner.throw(err);
  }

  /**
   * Release the connection once, retaining metrics without reconnecting.
   * A blocked reader wakes with the transport error caused by the close;
   * closing an unstarted stream never connects.
   */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#session?.close();
    // Settle the inner generator; a running reader finishes its own
    // cleanup after the socket closes (anchor tolerates the same race).
    void this.#inner.return(undefined).catch(() => {});
  }
}