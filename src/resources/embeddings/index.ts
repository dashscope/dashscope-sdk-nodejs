/**
 * Embeddings resource: `client.embeddings.create(input, options?)` and
 * the batch-job facade `client.embeddings.jobs`. Native text-embedding
 * endpoint; JSON POST is replay-eligible within the transport retry
 * budget (anchor request_api semantics).
 */
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import { EmbeddingJobs } from './jobs.js';
import {
  TEXT_EMBEDDING_PATH,
  buildEmbeddingRequest,
  parseEmbeddingResponse,
  type EmbeddingCreateInput,
  type EmbeddingResponse,
} from './codec.js';

export class Embeddings {
  /** Async batch tasks over the shared Jobs runtime. */
  readonly jobs: EmbeddingJobs;
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
    this.jobs = new EmbeddingJobs(port);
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