/**
 * Chat resource: `client.chat.completions.create(input, options?)`.
 *
 * Overloads: absent/false `stream` → Promise<ChatCompletion>; literal
 * true → Promise<ChatStream>; a dynamic boolean → the union. The stream
 * Promise resolves after HTTP status admission; in-stream failures
 * reach the consumer. Chat POST is never auto-replayed.
 */
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import type {
  ChatCompletion,
  ChatCompletionCreateInput,
} from '../../protocols/chatContract.js';
import type { ChatProtocol } from '../../protocols/protocol.js';
import { nativeProtocol } from '../../protocols/native/codec.js';
import { executeChat } from './completions.js';
import { type ChatStream } from './stream.js';

export class ChatCompletions {
  #port: RequestPort;
  #protocol: ChatProtocol;

  constructor(port: RequestPort, protocol: ChatProtocol = nativeProtocol) {
    this.#port = port;
    this.#protocol = protocol;
  }

  create(
    input: ChatCompletionCreateInput & { stream?: false },
    options?: RequestOptions,
  ): Promise<ChatCompletion>;
  create(
    input: ChatCompletionCreateInput & { stream: true },
    options?: RequestOptions,
  ): Promise<ChatStream>;
  create(
    input: ChatCompletionCreateInput,
    options?: RequestOptions,
  ): Promise<ChatCompletion | ChatStream>;
  async create(
    input: ChatCompletionCreateInput,
    options?: RequestOptions,
  ): Promise<ChatCompletion | ChatStream> {
    return executeChat(this.#port, this.#protocol, input, options);
  }
}

export class Chat {
  readonly completions: ChatCompletions;

  constructor(port: RequestPort, protocol: ChatProtocol = nativeProtocol) {
    this.completions = new ChatCompletions(port, protocol);
  }
}