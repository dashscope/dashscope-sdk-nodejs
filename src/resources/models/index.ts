/**
 * Models catalog resource: `client.models.list(input?, options?)` and
 * `client.models.get(model, options?)`. Native `GET /models`; list and
 * get share the endpoint (get filters server-side via query params).
 * Aligned with the anchor's resources/models.py.
 *
 * `provider` filters client-side per page; `totalCount` always stays
 * the pre-filter catalog total. Pages walk via the shared pagination
 * runtime (nextPage / iterPages), advancing from the requested offsets.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString } from '../../core/json.js';
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import { invalidRequest, positiveInt } from '../../core/validate.js';
import {
  MODELS_PATH,
  MODEL_NOT_EXIST,
  parseModelList,
  parseModelGet,
  matchProvider,
  type Model,
  type ModelList,
} from './codec.js';
import { envelopeRequestId } from '../../core/pageEnvelope.js';

export interface ModelsListInput {
  pageNo?: number;
  pageSize?: number;
  /** Case-insensitive match on provider or source; client-side. */
  provider?: string;
}

export class Models {
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
  }

  async list(input: ModelsListInput = {}, options?: RequestOptions): Promise<ModelList> {
    if (!isRecord(input)) {
      throw invalidRequest('list input must be an object');
    }
    const pageNo = input.pageNo === undefined ? 1 : positiveInt(input.pageNo, 'pageNo');
    const pageSize = input.pageSize === undefined ? 10 : positiveInt(input.pageSize, 'pageSize');
    const provider = input.provider;
    if (provider !== undefined && (!isString(provider) || provider === '')) {
      throw invalidRequest('provider must be a non-empty string');
    }
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'GET',
        path: MODELS_PATH,
        query: { page_no: String(pageNo), page_size: String(pageSize) },
        responseMode: 'json',
        retryable: true,
        module: 'models',
      },
      options,
    );
    const list = parseModelList(response.body, response.requestId);
    if (provider !== undefined) {
      // Narrow this page's items in place so the bound traversal and
      // the pre-filter totalCount survive.
      list.models = list.models.filter((m) => matchProvider(m, provider));
    }
    return list.bindPagination(
      (nextNo, nextSize) =>
        this.list(
          {
            pageNo: nextNo,
            pageSize: nextSize,
            ...(provider !== undefined ? { provider } : {}),
          },
          options,
        ),
      pageNo,
      pageSize,
    );
  }

  async get(model: string, options?: RequestOptions): Promise<Model> {
    if (!isString(model) || model === '') {
      throw invalidRequest('model must be a non-empty string');
    }
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'GET',
        path: MODELS_PATH,
        query: { model, page_no: '1', page_size: '1' },
        responseMode: 'json',
        retryable: true,
        module: 'models',
      },
      options,
    );
    const found = parseModelGet(response.body, response.requestId);
    if (found === undefined) {
      // The GET itself succeeded; the model was simply absent. Keep the
      // server status (200), never invent a 404 (anchor Model.NotExist).
      const rid = envelopeRequestId(response.body, response.requestId);
      throw new DashScopeError(`Model '${model}' not found`, {
        kind: 'service',
        code: MODEL_NOT_EXIST,
        status: response.status,
        ...(rid !== undefined ? { requestId: rid } : {}),
        headers: response.headers,
        body: response.body,
      });
    }
    return found;
  }
}