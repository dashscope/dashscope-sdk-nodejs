/**
 * Embeddings resource: `client.embeddings.create(input, options?)`.
 * Native text-embedding endpoint; JSON POST is replay-eligible within
 * the transport retry budget (anchor request_api semantics).
 */
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import {
  TEXT_EMBEDDING_PATH,
  buildEmbeddingRequest,
  parseEmbeddingResponse,
  type EmbeddingCreateInput,
  type EmbeddingResponse,
} from './codec.js';

export class Embeddings {
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
  }

  async create(
    input: EmbeddingCreateInput,
    options?: RequestOptions,
  ): Promise<EmbeddingResponse> {
    const body = buildEmbeddingRequest(input);
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'POST',
        path: TEXT_EMBEDDING_PATH,
        body,
        responseMode: 'json',
        retryable: true,
        module: 'embeddings',
      },
      options,
    );
    return parseEmbeddingResponse(response.body, response.requestId);
  }
}