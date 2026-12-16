/**
 * Wire codec shared by `embeddings` and `multimodal.embeddings` — the
 * Node counterpart of the anchor's resources/embeddings.py
 * (`_build_body`, `parse_embedding_response`). One response shape for
 * both endpoints; the text endpoint spells the position `text_index`.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString, isNumber, optString, optNumber } from '../../core/json.js';
import {
  assertNoBusinessError,
  parseUsage,
} from '../../protocols/completionParsing.js';
import type { Usage } from '../../protocols/chatContract.js';

export const TEXT_EMBEDDING_PATH =
  '/services/embeddings/text-embedding/text-embedding';
export const MULTIMODAL_EMBEDDING_PATH =
  '/services/embeddings/multimodal-embedding/multimodal-embedding';

/** Input for `client.embeddings.create`. */
export interface EmbeddingCreateInput {
  model: string;
  /** One text or a batch; the wire always carries a list. */
  input: string | string[];
  /** `'query'` or `'document'` for asymmetric models. */
  textType?: string;
  dimension?: number;
  outputType?: string;
  instruct?: string;
  /** Escape hatch merged into `parameters` last; wire keys verbatim. */
  extraParameters?: Record<string, unknown>;
}

/** One embedding vector; `type` says which modality produced it. */
export interface Embedding {
  index: number;
  type?: string;
  embedding: number[];
  [extra: string]: unknown;
}

export interface EmbeddingResponse {
  requestId?: string;
  embeddings: Embedding[];
  usage?: Usage;
}

function invalidRequest(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'invalid_request' });
}

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

export function buildEmbeddingRequest(
  input: EmbeddingCreateInput,
): Record<string, unknown> {
  if (!isRecord(input) || !isString(input.model) || input.model === '') {
    throw invalidRequest('model must be a non-empty string');
  }
  const texts = isString(input.input) ? [input.input] : input.input;
  if (!Array.isArray(texts) || texts.length === 0) {
    throw invalidRequest('input must not be empty');
  }
  if (!texts.every(isString)) {
    throw invalidRequest('input must be a string or a list of strings');
  }
  const parameters: Record<string, unknown> = {};
  if (input.textType !== undefined) parameters['text_type'] = input.textType;
  if (input.dimension !== undefined) parameters['dimension'] = input.dimension;
  if (input.outputType !== undefined) parameters['output_type'] = input.outputType;
  if (input.instruct !== undefined) parameters['instruct'] = input.instruct;
  if (input.extraParameters !== undefined) {
    Object.assign(parameters, input.extraParameters);
  }
  return { model: input.model, input: { texts }, parameters };
}

function parseVector(raw: unknown): number[] {
  if (!Array.isArray(raw) || !raw.every(isNumber)) {
    throw protocolError('embedding must be a list of numbers');
  }
  return raw;
}

function parseEmbedding(raw: unknown): Embedding {
  if (!isRecord(raw)) {
    throw protocolError('each embedding must be an object');
  }
  const item: Embedding = {
    // The text endpoint reports `text_index`; every other one `index`.
    index: optNumber(raw, 'index') ?? optNumber(raw, 'text_index') ?? 0,
    embedding: parseVector(raw['embedding'] ?? []),
  };
  const type = optString(raw, 'type');
  if (type !== undefined) item.type = type;
  for (const [key, value] of Object.entries(raw)) {
    if (key !== 'index' && key !== 'text_index' && key !== 'type' && key !== 'embedding') {
      item[key] = value;
    }
  }
  return item;
}

/** Shared response parser for the text and multimodal endpoints. */
export function parseEmbeddingResponse(
  payload: unknown,
  requestId?: string,
): EmbeddingResponse {
  if (!isRecord(payload)) {
    throw protocolError('embedding body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  try {
    const output = isRecord(payload['output']) ? payload['output'] : {};
    let raw = output['embeddings'];
    if ((raw === undefined || raw === null || (Array.isArray(raw) && raw.length === 0)) &&
        output['embedding'] !== undefined && output['embedding'] !== null) {
      // one-peace-v1 fuses every content into a single output.embedding;
      // surface it as item 0 of the canonical list.
      raw = [{ index: 0, embedding: output['embedding'] }];
    }
    if (raw !== undefined && raw !== null && !Array.isArray(raw)) {
      throw protocolError('output.embeddings must be an array');
    }
    const embeddings = (raw ?? []).map(parseEmbedding);
    const response: EmbeddingResponse = { embeddings };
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