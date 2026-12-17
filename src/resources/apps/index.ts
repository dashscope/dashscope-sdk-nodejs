/**
 * Bailian application resources: `client.apps.completions.create`.
 * POST /apps/{app_id}/completion on the native root; streaming adds
 * the DashScope SSE admission header (anchor resources/apps.py).
 */
import type { RequestPort, RequestSpec } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import {
  buildAppBody,
  parseAppCompletion,
  type AppCompletion,
  type AppCompletionCreateInput,
} from './codec.js';
import { AppStream, appEvents } from './stream.js';

export class AppCompletions {
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
  }

  create(
    input: AppCompletionCreateInput & { stream?: false },
    options?: RequestOptions,
  ): Promise<AppCompletion>;
  create(
    input: AppCompletionCreateInput & { stream: true },
    options?: RequestOptions,
  ): Promise<AppStream>;
  create(
    input: AppCompletionCreateInput,
    options?: RequestOptions,
  ): Promise<AppCompletion | AppStream>;
  async create(
    input: AppCompletionCreateInput,
    options?: RequestOptions,
  ): Promise<AppCompletion | AppStream> {
    const body = buildAppBody(input);
    const stream = input.stream === true;
    const spec: RequestSpec = {
      route: 'native',
      method: 'POST',
      path: `/apps/${encodeURIComponent(input.appId)}/completion`,
      ...(stream ? { headers: { 'X-DashScope-SSE': 'enable' } } : {}),
      body,
      responseMode: stream ? 'stream' : 'json',
      // Generative conversation POST, never replayed (chat family
      // precedent). Replay boundary: terminal-snapshot POSTs may replay
      // (tingwu.call, embeddings); generative streams never do.
      retryable: false,
      module: 'app',
    };
    if (stream) {
      const response = await this.#port.stream(spec, options);
      return new AppStream(appEvents(response), response.stream, response.headers);
    }
    const response = await this.#port.json(spec, options);
    return parseAppCompletion(response.body, response.requestId);
  }
}

export class Apps {
  readonly completions: AppCompletions;

  constructor(port: RequestPort) {
    this.completions = new AppCompletions(port);
  }
}