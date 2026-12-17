/**
 * Shared page-envelope helpers for catalog resources (models, files)
 * and the jobs runtime. The anchor reads every catalog page with the
 * same shape: a truthy bag pick, drifted item lists degrade to empty,
 * `total` falls back to the item count, and a bare list reads as one
 * whole page. Lives in core so both resources/ and runtime/ may use it
 * (runtime depends on core only). Page-walking itself is runtime/page.ts.
 */
import { DashScopeError } from './errors.js';
import { isRecord, optString, optNumber } from './json.js';

/** Python truthiness: the anchor picks bags with `output or data or {}`. */
export function pythonTruthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value === 0 || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

/** Drifted key fields surface as protocol, never a bare TypeError. */
export function wrapProtocolErrors<T>(fn: () => T): T {
  try {
    return fn();
  } catch (cause) {
    if (cause instanceof TypeError) {
      throw new DashScopeError(cause.message, { kind: 'protocol' });
    }
    throw cause;
  }
}

/** Envelope request id (body wins over the transport header), protected. */
export function envelopeRequestId(
  payload: unknown,
  fallback?: string,
): string | undefined {
  if (!isRecord(payload)) return fallback;
  return wrapProtocolErrors(() => optString(payload, 'request_id') ?? fallback);
}

/** Lift `output` to the top level; envelope keys win, null values drop. */
export function flattenEnvelope(body: Record<string, unknown>): Record<string, unknown> {
  const output = body['output'];
  const flat: Record<string, unknown> = isRecord(output) ? { ...output } : {};
  for (const [key, value] of Object.entries(body)) {
    // "__proto__" would replace the flat bag's prototype, letting wire
    // values shadow real fields; it never passes through.
    if (key !== 'output' && key !== '__proto__' && value !== null && value !== undefined) {
      flat[key] = value;
    }
  }
  return flat;
}

export interface PageFacts {
  entries: unknown[];
  pageNo: number;
  pageSize: number;
  totalCount: number;
}

/**
 * Pagination facts of one page bag. A retyped item list reads as empty
 * (a string's length is not a page total); only a genuine bare list can
 * be read as a whole page, a scalar degrades to an empty page.
 */
export function pageFacts(bag: unknown, itemKey: string): PageFacts {
  if (isRecord(bag)) {
    const items = bag[itemKey];
    const entries = Array.isArray(items) ? items : [];
    return {
      entries,
      pageNo: optNumber(bag, 'page_no') ?? 1,
      pageSize: optNumber(bag, 'page_size') ?? 10,
      // Gateways that omit `total` still get a meaningful total_count.
      totalCount: optNumber(bag, 'total') ?? entries.length,
    };
  }
  const entries = Array.isArray(bag) ? bag : [];
  return { entries, pageNo: 1, pageSize: 10, totalCount: entries.length };
}