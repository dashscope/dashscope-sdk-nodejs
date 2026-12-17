/**
 * Models catalog resource: `client.models.list(input?, options?)` and
 * `client.models.get(model, options?)`. Native `GET /models`; list and
 * get share the endpoint (get filters server-side via query params).
 * Aligned with the anchor's resources/models.py.
 *
 * `provider` filters client-side per page; `totalCount` always stays
 * the pre-filter catalog total. Page-walking helpers (iter_pages /
 * next_page) belong to the shared pagination runtime slice.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString } from '../../core/json.js';
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import {
  MODELS_PATH,
  MODEL_NOT_EXIST,
  parseModelList,
  parseModelGet,
  matchProvider,
  envelopeRequestId,
  type Model,
  type ModelList,
} from './codec.js';

export interface ModelsListInput {
  pageNo?: number;
  pageSize?: number;
  /** Case-insensitive match on provider or source; client-side. */
  provider?: string;
}

function invalidRequest(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'invalid_request' });
}

function positiveInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw invalidRequest(`${name} must be a positive integer`);
  }
  return value;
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
      return { ...list, models: list.models.filter((m) => matchProvider(m, provider)) };
    }
    return list;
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