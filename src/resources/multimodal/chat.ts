/**
 * Multimodal chat resource: `client.multimodal.chat.create(input)`.
 *
 * The explicit escape hatch to the multimodal-generation endpoint on
 * the native protocol: `messages` may be omitted or empty there, and
 * `extraInput` can carry the whole native `input` bag. On the OpenAI
 * protocol there is no separate media endpoint, so this behaves exactly
 * like `chat.completions` (messages required, extraInput rejected).
 *
 * Shares the chat execution engine (anchor: resources/multimodal/chat.py
 * delegates to resources/chat/completions.py).
 */
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import type {
  ChatCompletion,
  MultimodalChatCreateInput,
} from '../../protocols/chatContract.js';
import type { ChatProtocol } from '../../protocols/protocol.js';
import { nativeProtocol } from '../../protocols/native/codec.js';
import { executeChat } from '../chat/completions.js';
import { type ChatStream } from '../chat/stream.js';

export class MultimodalChat {
  #port: RequestPort;
  #protocol: ChatProtocol;

  constructor(port: RequestPort, protocol: ChatProtocol = nativeProtocol) {
    this.#port = port;
    this.#protocol = protocol;
  }

  create(
    input: MultimodalChatCreateInput & { stream?: false },
    options?: RequestOptions,
  ): Promise<ChatCompletion>;
  create(
    input: MultimodalChatCreateInput & { stream: true },
    options?: RequestOptions,
  ): Promise<ChatStream>;
  create(
    input: MultimodalChatCreateInput,
    options?: RequestOptions,
  ): Promise<ChatCompletion | ChatStream>;
  async create(
    input: MultimodalChatCreateInput,
    options?: RequestOptions,
  ): Promise<ChatCompletion | ChatStream> {
    return executeChat(this.#port, this.#protocol, input, options, true);
  }
}