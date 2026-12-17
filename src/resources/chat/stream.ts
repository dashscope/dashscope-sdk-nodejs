/**
 * Single-consumer chat chunk stream.
 *
 * Pull-based with backpressure: one frame is decoded per `next()`.
 * Concurrent iterators / `next()` calls are rejected. Termination needs
 * protocol evidence (a real finish_reason); a bare EOF or `[DONE]`
 * without evidence is a protocol error, never an implicit success.
 * The first termination cause wins: later failures do not replace it.
 *
 * Every parsed chunk is folded into an internal accumulator, so
 * `getFinalMessage()` can serve the aggregated completion: before
 * iteration starts it drains the stream exclusively (concurrent callers
 * share one Promise); during active iteration it rejects (draining from
 * inside the consumer would self-deadlock); after the stream drained it
 * reads the cache. Failure or early close never yields a pseudo-complete
 * result.
 */
import {
  DashScopeError,
  toDashScopeError,
} from '../../core/errors.js';
import type { ByteStream } from '../../core/request.js';
import type {
  ChatCompletion,
  ChatCompletionChunk,
} from '../../protocols/chatContract.js';
import type { ChatProtocol, ChunkParser } from '../../protocols/protocol.js';
import { nativeProtocol } from '../../protocols/native/codec.js';
import { decodeSse, type SseEvent } from '../../transport/sse/decoder.js';
import { ChatAggregator } from './aggregate.js';

export interface ChatStreamContext {
  requestId?: string;
  clientRequestId?: string;
  /** Chunk parsing/termination evidence; defaults to the native wire. */
  protocol?: Pick<
    ChatProtocol,
    'parseChunk' | 'makeChunkParser' | 'isTerminalChunk'
  >;
  /** Yield cumulative snapshots merged client-side from incremental deltas. */
  mergeIncremental?: boolean;
  /** The server itself streams cumulative snapshots (wire flag false). */
  serverCumulative?: boolean;
}

export class ChatStream
  implements AsyncIterable<ChatCompletionChunk>, AsyncIterator<ChatCompletionChunk>
{
  #source: ByteStream;
  #sse: AsyncIterator<SseEvent>;
  #context: ChatStreamContext;
  #parseChunk: ChunkParser;
  #isTerminalChunk: (chunk: ChatCompletionChunk) => boolean;
  #merge: boolean;
  #serverCumulative: boolean;
  #aggregator = new ChatAggregator();
  #iteratorTaken = false;
  #pending = false;
  #terminal = false;
  #finished = false;
  /** True only after EOF/[DONE] with terminal evidence, not after close(). */
  #drained = false;
  #closedEarly = false;
  #error: DashScopeError | undefined;
  #finalPromise: Promise<ChatCompletion> | undefined;

  constructor(source: ByteStream, context: ChatStreamContext = {}) {
    this.#source = source;
    this.#context = context;
    const protocol = context.protocol ?? nativeProtocol;
    this.#isTerminalChunk = protocol.isTerminalChunk;
    if (protocol.makeChunkParser !== undefined) {
      // Stateful wire (Anthropic): one fresh parser per live stream.
      this.#parseChunk = protocol.makeChunkParser();
    } else if (protocol.parseChunk !== undefined) {
      const parseChunk = protocol.parseChunk;
      this.#parseChunk = (payload, requestId) => parseChunk(payload, requestId);
    } else {
      throw new DashScopeError('protocol provides no chunk parser', {
        kind: 'configuration',
        ...context,
      });
    }
    this.#merge = context.mergeIncremental === true;
    this.#serverCumulative = context.serverCumulative === true;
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

  /**
   * True when each frame carries the whole text so far, not a delta.
   * Callers appending frames to a terminal must check this: writing
   * cumulative frames in sequence repeats the answer ("Hi" + "Hi!"
   * comes out as "HiHi!").
   */
  get cumulative(): boolean {
    return this.#merge || this.#serverCumulative;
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
          if (this.#terminal && !this.#closedEarly) {
            this.#drained = true;
          }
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
          if (this.#terminal && !this.#closedEarly) {
            this.#drained = true;
          }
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
      const chunk = this.#parseChunk(payload, this.#context.requestId);
      if (chunk === undefined) {
        // Keepalive / control frame: nothing user-facing, keep pulling.
        continue;
      }
      if (this.#isTerminalChunk(chunk)) {
        this.#terminal = true;
      }
      this.#aggregator.push(chunk);
      if (this.#merge) {
        return {
          done: false,
          value: { ...chunk, choices: this.#aggregator.cumulativeChoices(chunk) },
        };
      }
      return { done: false, value: chunk };
    }
  }

  /**
   * The aggregated completion. Before iteration starts this drains the
   * stream exclusively; concurrent calls share one Promise. During
   * active iteration it rejects; after a failure or early close it
   * rejects instead of fabricating a complete result.
   */
  getFinalMessage(): Promise<ChatCompletion> {
    if (this.#error !== undefined) {
      return Promise.reject(this.#error);
    }
    if (this.#drained) {
      return Promise.resolve(this.#aggregator.final(this.#serverCumulative));
    }
    if (this.#finalPromise !== undefined) {
      return this.#finalPromise;
    }
    if (this.#closedEarly || this.#finished) {
      return Promise.reject(
        new DashScopeError(
          'stream closed before completion; the final message is unavailable',
          { kind: 'closed', ...this.#context },
        ),
      );
    }
    if (this.#iteratorTaken) {
      return Promise.reject(
        new DashScopeError(
          'getFinalMessage() cannot run while iteration is in progress; drain the stream first',
          { kind: 'invalid_request', ...this.#context },
        ),
      );
    }
    this.#iteratorTaken = true;
    this.#finalPromise = this.#drain();
    return this.#finalPromise;
  }

  async #drain(): Promise<ChatCompletion> {
    for (;;) {
      const { done } = await this.next();
      if (done) break;
    }
    if (!this.#drained) {
      throw new DashScopeError(
        'stream closed before completion; the final message is unavailable',
        { kind: 'closed', ...this.#context },
      );
    }
    return this.#aggregator.final(this.#serverCumulative);
  }

  /** Cancel immediately; idempotent. Iteration ends gracefully afterwards. */
  close(): void {
    if (!this.#drained) {
      this.#closedEarly = true;
    }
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