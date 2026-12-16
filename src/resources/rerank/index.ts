/**
 * Rerank resource: `client.rerank.create(input, options?)` — scores
 * documents against a query on the native text-rerank endpoint.
 * Aligned with the anchor's resources/rerank.py.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString, optString, optNumber } from '../../core/json.js';
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import {
  assertNoBusinessError,
  parseUsage,
} from '../../protocols/completionParsing.js';
import type { Usage } from '../../protocols/chatContract.js';

export const RERANK_PATH = '/services/rerank/text-rerank/text-rerank';

export interface RerankCreateInput {
  model: string;
  query: string;
  documents: string[];
  topN?: number;
  returnDocuments?: boolean;
  instruct?: string;
  /** Escape hatch merged into `parameters` last; wire keys verbatim. */
  extraParameters?: Record<string, unknown>;
}

export interface RerankDocument {
  text?: string;
  [extra: string]: unknown;
}

export interface RerankResult {
  index: number;
  relevanceScore: number;
  document?: RerankDocument;
  [extra: string]: unknown;
}

export interface RerankResponse {
  requestId?: string;
  results: RerankResult[];
  usage?: Usage;
}

function invalidRequest(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'invalid_request' });
}

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

function buildBody(input: RerankCreateInput): Record<string, unknown> {
  if (!isRecord(input) || !isString(input.model) || input.model === '') {
    throw invalidRequest('model must be a non-empty string');
  }
  if (!isString(input.query) || input.query === '') {
    throw invalidRequest('query must not be empty');
  }
  if (
    !Array.isArray(input.documents) ||
    input.documents.length === 0 ||
    !input.documents.every(isString)
  ) {
    throw invalidRequest('documents must be a non-empty list of strings');
  }
  const parameters: Record<string, unknown> = {};
  if (input.topN !== undefined) parameters['top_n'] = input.topN;
  if (input.returnDocuments !== undefined) {
    parameters['return_documents'] = input.returnDocuments;
  }
  if (input.instruct !== undefined) parameters['instruct'] = input.instruct;
  if (input.extraParameters !== undefined) {
    Object.assign(parameters, input.extraParameters);
  }
  return {
    model: input.model,
    input: { query: input.query, documents: input.documents },
    parameters,
  };
}

function parseResult(raw: unknown): RerankResult {
  if (!isRecord(raw)) {
    throw protocolError('each rerank result must be an object');
  }
  const index = optNumber(raw, 'index');
  const score = optNumber(raw, 'relevance_score');
  if (index === undefined || score === undefined) {
    throw protocolError('rerank result requires index and relevance_score');
  }
  const result: RerankResult = { index, relevanceScore: score };
  const document = raw['document'];
  if (document !== undefined && document !== null) {
    if (!isRecord(document)) {
      throw protocolError('rerank document must be an object');
    }
    const doc: RerankDocument = { ...document };
    const text = optString(document, 'text');
    if (text !== undefined) doc.text = text;
    result.document = doc;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (key !== 'index' && key !== 'relevance_score' && key !== 'document') {
      result[key] = value;
    }
  }
  return result;
}

function parseResponse(payload: unknown, requestId?: string): RerankResponse {
  if (!isRecord(payload)) {
    throw protocolError('rerank body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  try {
    const output = isRecord(payload['output']) ? payload['output'] : {};
    const raw = output['results'];
    if (raw !== undefined && raw !== null && !Array.isArray(raw)) {
      throw protocolError('output.results must be an array');
    }
    const response: RerankResponse = {
      results: (raw ?? []).map(parseResult),
    };
    const rid = optString(payload, 'request_id') ?? requestId;
    if (rid !== undefined) response.requestId = rid;
    const usage = parseUsage(payload['usage']);
    if (usage !== undefined) response.usage = usage;
    return response;
  } catch (cause) {
    if (cause instanceof TypeError) {
      throw protocolError(cause.message);
    }
    throw cause;
  }
}

export class Rerank {
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
  }

  async create(
    input: RerankCreateInput,
    options?: RequestOptions,
  ): Promise<RerankResponse> {
    const body = buildBody(input);
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'POST',
        path: RERANK_PATH,
        body,
        responseMode: 'json',
        retryable: true,
        module: 'rerank',
      },
      options,
    );
    return parseResponse(response.body, response.requestId);
  }
}