/**
 * Chat resource: `client.chat.completions.create(input, options?)`.
 *
 * Overloads: absent/false `stream` → Promise<ChatCompletion>; literal
 * true → Promise<ChatStream>; a dynamic boolean → the union. The stream
 * Promise resolves after HTTP status admission; in-stream failures
 * reach the consumer. Chat POST is never auto-replayed.
 */
import type {
  RequestPort,
  RequestSpec,
} from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import type {
  ChatCompletion,
  ChatCompletionCreateInput,
} from '../../protocols/chatContract.js';
import { buildChatRequest, parseCompletion } from '../../protocols/native/codec.js';
import { ChatStream } from './stream.js';

export class ChatCompletions {
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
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
    const stream = input.stream === true;
    const request = buildChatRequest(input, stream);
    const spec: RequestSpec = {
      route: 'native',
      method: 'POST',
      path: request.path,
      headers: request.headers,
      body: request.body,
      responseMode: stream ? 'stream' : 'json',
      retryable: false,
      module: 'aigc',
    };
    if (!stream) {
      const response = await this.#port.json(spec, options);
      return parseCompletion(response.body, response.requestId);
    }
    const response = await this.#port.stream(spec, options);
    return new ChatStream(response.stream, {
      requestId: response.requestId,
      clientRequestId: response.clientRequestId,
    });
  }
}

export class Chat {
  readonly completions: ChatCompletions;

  constructor(port: RequestPort) {
    this.completions = new ChatCompletions(port);
  }
}