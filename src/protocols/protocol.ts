/**
 * Protocol adapter seam for the chat family. Each adapter translates the
 * canonical camelCase chat contract to one wire format; resources pick
 * the adapter from the resolved Client config and never import a codec
 * implementation directly.
 *
 * Aligned with the Python v2.1.6 anchor (protocols/base.py ChatProtocol).
 */
import type { RouteKind } from '../core/request.js';
import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionCreateInput,
} from './chatContract.js';

/** Wire-level description of one chat request. */
export interface ChatWireRequest {
  path: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

export interface ChatBuildOptions {
  /** Endpoint override; the resource decides media routing. */
  path?: string;
  /** Native multimodal calls may carry an empty messages list. */
  allowEmptyMessages?: boolean;
}

export interface ChatProtocol {
  readonly name: 'native' | 'openai';
  /** Which configured service root chat requests join. */
  readonly route: RouteKind;
  /**
   * Separate media endpoint, when the wire has one; `undefined` means
   * media parts ride the regular chat path (OpenAI-compatible).
   */
  readonly multimodalPath: string | undefined;
  buildChatRequest(
    input: ChatCompletionCreateInput,
    stream: boolean,
    options?: ChatBuildOptions,
  ): ChatWireRequest;
  parseCompletion(payload: unknown, requestId?: string): ChatCompletion;
  parseChunk(payload: unknown, requestId?: string): ChatCompletionChunk;
  /** Protocol evidence that the stream finished (real finish_reason). */
  isTerminalChunk(chunk: ChatCompletionChunk): boolean;
}