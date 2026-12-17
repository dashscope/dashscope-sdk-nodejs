/**
 * Models catalog codec: native `GET /models` (list and get share the
 * endpoint; get filters by query params). Aligned with the anchor's
 * resources/models.py `_parse_list` / `_parse_get_models`.
 *
 * The native gateway nests the page under `output`; `data` stays
 * accepted for gateways that re-wrap the page OpenAI-style. A bare-list
 * page carries no pagination fields and is read as one whole page.
 * Drifted item lists degrade to an empty page (a string's length is not
 * a page total); drifted key fields raise `protocol`.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isBoolean, optString, optNumber } from '../../core/json.js';
import { assertNoBusinessError } from '../../protocols/completionParsing.js';

export const MODELS_PATH = '/models';

/** Business code raised when `get` finds no matching model. */
export const MODEL_NOT_EXIST = 'Model.NotExist';

export interface Model {
  model?: string;
  source?: string;
  provider?: string;
  /** Wire spells it `opensource`; both aliases are accepted. */
  openSource?: boolean;
  /** Unknown wire keys pass through verbatim. */
  [wireKey: string]: unknown;
}

export interface ModelList {
  requestId?: string;
  pageNo: number;
  pageSize: number;
  /** Pre-filter catalog total; the provider filter is client-side. */
  totalCount: number;
  models: Model[];
  /** True while the unfiltered catalog has more pages. */
  readonly hasNextPage: boolean;
}

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

/** Drifted key fields surface as protocol, never a bare TypeError. */
function wrapProtocolErrors<T>(fn: () => T): T {
  try {
    return fn();
  } catch (cause) {
    if (cause instanceof TypeError) {
      throw protocolError(cause.message);
    }
    throw cause;
  }
}

/** Envelope request id (body wins over the transport header), protected. */
export function envelopeRequestId(payload: unknown, fallback?: string): string | undefined {
  if (!isRecord(payload)) return fallback;
  return wrapProtocolErrors(() => optString(payload, 'request_id') ?? fallback);
}

/** Python truthiness: the anchor picks the bag with `output or data or {}`. */
function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value === 0 || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

/** `output` first, `data` as the OpenAI-style re-wrap fallback. */
function pageBag(body: Record<string, unknown>): unknown {
  const output = body['output'];
  if (truthy(output)) return output;
  const data = body['data'];
  return truthy(data) ? data : {};
}

function parseModelEntry(raw: unknown): Model {
  if (!isRecord(raw)) {
    throw protocolError('each model entry must be an object');
  }
  const model: Model = {};
  const name = optString(raw, 'model');
  if (name !== undefined) model.model = name;
  const source = optString(raw, 'source');
  if (source !== undefined) model.source = source;
  const provider = optString(raw, 'provider');
  if (provider !== undefined) model.provider = provider;
  const openSource = raw['open_source'] ?? raw['opensource'];
  if (openSource !== undefined && openSource !== null) {
    if (!isBoolean(openSource)) {
      throw protocolError('field "open_source" must be a boolean');
    }
    model.openSource = openSource;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (
      key !== 'model' &&
      key !== 'source' &&
      key !== 'provider' &&
      key !== 'open_source' &&
      key !== 'opensource' &&
      // Envelope facts are reported once per response; an entry's own
      // copy must not survive alongside the envelope-derived requestId.
      key !== 'request_id'
    ) {
      model[key] = value;
    }
  }
  return model;
}

export function parseModelList(payload: unknown, requestId?: string): ModelList {
  if (!isRecord(payload)) {
    throw protocolError('models body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const bag = pageBag(payload);
    let entries: unknown[];
    let pageNo: number;
    let pageSize: number;
    let totalCount: number;
    if (isRecord(bag)) {
      const items = bag['models'];
      // A retyped list reads as empty: a string's length is not a total.
      entries = Array.isArray(items) ? items : [];
      pageNo = optNumber(bag, 'page_no') ?? 1;
      pageSize = optNumber(bag, 'page_size') ?? 10;
      // Gateways that omit `total` still get a meaningful total_count.
      totalCount = optNumber(bag, 'total') ?? entries.length;
    } else {
      // Only a genuine bare list can be read as a whole page; a scalar
      // would escape as a bare TypeError from len()-style handling.
      entries = Array.isArray(bag) ? bag : [];
      pageNo = 1;
      pageSize = 10;
      totalCount = entries.length;
    }
    const rid = envelopeRequestId(payload, requestId);
    const list: ModelList = {
      pageNo,
      pageSize,
      totalCount,
      models: entries.map(parseModelEntry),
      hasNextPage: pageNo * pageSize < totalCount,
    };
    if (rid !== undefined) list.requestId = rid;
    return list;
  });
}

/**
 * First matching entry of a `get` response, or undefined when the
 * catalog page is empty (the resource raises Model.NotExist then).
 * A drifted (truthy non-list) `models` is malformed wire, not absence:
 * the anchor hard-fails on it, so it raises protocol here.
 */
export function parseModelGet(payload: unknown, requestId?: string): Model | undefined {
  if (!isRecord(payload)) {
    throw protocolError('models body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const bag = pageBag(payload);
    // A bare-list page has no dict to read; the anchor's get reads [] then.
    const items = isRecord(bag) ? bag['models'] : undefined;
    if (truthy(items) && !Array.isArray(items)) {
      throw protocolError('models must be an array');
    }
    const entries = Array.isArray(items) ? items : [];
    if (entries.length === 0) {
      return undefined;
    }
    const model = parseModelEntry(entries[0]);
    // Envelope facts win over an entry carrying its own envelope keys.
    const rid = envelopeRequestId(payload, requestId);
    if (rid !== undefined) model.requestId = rid;
    return model;
  });
}

/** Client-side provider filter: case-insensitive on provider or source. */
export function matchProvider(model: Model, provider: string): boolean {
  const wanted = provider.toLowerCase();
  return (
    wanted === (model.provider ?? '').toLowerCase() ||
    wanted === (model.source ?? '').toLowerCase()
  );
}