/**
 * Single-consumer chat chunk stream.
 *
 * Pull-based with backpressure: one frame is decoded per `next()`.
 * Concurrent iterators / `next()` calls are rejected. Termination needs
 * protocol evidence (a real finish_reason); a bare EOF or `[DONE]`
 * without evidence is a protocol error, never an implicit success.
 * The first termination cause wins: later failures do not replace it.
 */
import {
  DashScopeError,
  toDashScopeError,
} from '../../core/errors.js';
import type { ByteStream } from '../../core/request.js';
import type { ChatCompletionChunk } from '../../protocols/chatContract.js';
import { decodeSse, type SseEvent } from '../../transport/sse/decoder.js';
import { parseChunk, isTerminalChunk } from '../../protocols/native/codec.js';

export interface ChatStreamContext {
  requestId?: string;
  clientRequestId?: string;
}

export class ChatStream
  implements AsyncIterable<ChatCompletionChunk>, AsyncIterator<ChatCompletionChunk>
{
  #source: ByteStream;
  #sse: AsyncIterator<SseEvent>;
  #context: ChatStreamContext;
  #iteratorTaken = false;
  #pending = false;
  #terminal = false;
  #finished = false;
  #error: DashScopeError | undefined;

  constructor(source: ByteStream, context: ChatStreamContext = {}) {
    this.#source = source;
    this.#context = context;
    this.#sse = decodeSse(source)[Symbol.asyncIterator]();
  }

  [Symbol.asyncIterator](): AsyncIterator<ChatCompletionChunk> {
    if (this.#iteratorTaken) {
      throw new DashScopeError('ChatStream supports a single consumer', {
        kind: 'closed',
        ...this.#context,
      });
    }
    this.#iteratorTaken = true;
    return this;
  }

  async next(): Promise<IteratorResult<ChatCompletionChunk>> {
    if (this.#pending) {
      throw new DashScopeError('concurrent next() on ChatStream is not allowed', {
        kind: 'invalid_request',
        ...this.#context,
      });
    }
    if (this.#error !== undefined) {
      throw this.#error;
    }
    if (this.#finished) {
      return { done: true, value: undefined };
    }
    this.#pending = true;
    try {
      return await this.#pull();
    } catch (cause) {
      // First termination cause wins.
      this.#error ??= toDashScopeError(cause, {
        kind: 'protocol',
        ...this.#context,
      });
      this.#source.destroy();
      throw this.#error;
    } finally {
      this.#pending = false;
    }
  }

  async #pull(): Promise<IteratorResult<ChatCompletionChunk>> {
    for (;;) {
      const { value: event, done } = await this.#sse.next();
      if (done) {
        // A graceful close() while a read was pending ends iteration too.
        if (this.#terminal || this.#finished) {
          this.#finished = true;
          return { done: true, value: undefined };
        }
        throw new DashScopeError(
          'stream ended without a finish_reason; the response may be incomplete',
          { kind: 'protocol', ...this.#context },
        );
      }
      if (event.data === '[DONE]') {
        if (this.#terminal || this.#finished) {
          this.#finished = true;
          return { done: true, value: undefined };
        }
        throw new DashScopeError(
          '[DONE] received without a finish_reason; the response may be incomplete',
          { kind: 'protocol', ...this.#context },
        );
      }
      let payload: unknown;
      try {
        payload = JSON.parse(event.data);
      } catch (cause) {
        throw new DashScopeError('SSE data frame is not valid JSON', {
          kind: 'protocol',
          ...this.#context,
          cause,
        });
      }
      const chunk = parseChunk(payload, this.#context.requestId);
      if (isTerminalChunk(chunk)) {
        this.#terminal = true;
      }
      return { done: false, value: chunk };
    }
  }

  /** Cancel immediately; idempotent. Iteration ends gracefully afterwards. */
  close(): void {
    this.#source.destroy();
    if (this.#error === undefined) {
      this.#finished = true;
    }
  }

  /** for-await `break` lands here: graceful cancellation. */
  async return(): Promise<IteratorResult<ChatCompletionChunk>> {
    this.close();
    return { done: true, value: undefined };
  }
}