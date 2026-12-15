/**
 * Runtime guards for external JSON. Everything off the wire enters as
 * `unknown`; codecs narrow with these helpers instead of `as` casts.
 */

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isString(value: unknown): value is string {
  return typeof value === 'string';
}

export function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

export function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean';
}

/** Optional string field: absent/null pass, wrong types fail. */
export function optString(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isString(value)) {
    throw new TypeError(`field "${key}" must be a string`);
  }
  return value;
}

/** Optional finite-number field: absent/null pass, wrong types fail. */
export function optNumber(
  record: Record<string, unknown>,
  key: string,
): number | undefined {
  const value = record[key];
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isNumber(value)) {
    throw new TypeError(`field "${key}" must be a number`);
  }
  return value;
}