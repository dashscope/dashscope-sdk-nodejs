/**
 * Unified error contract for the v2 SDK.
 *
 * One error class discriminated by `kind` (not `instanceof`, which breaks
 * across CJS/ESM realms). Wire facts are preserved verbatim: the service
 * `code`, HTTP `status`, server `requestId` and the logical request's
 * `clientRequestId`.
 */

export type DashScopeErrorKind =
  | 'configuration'
  | 'invalid_request'
  | 'connection'
  | 'timeout'
  | 'aborted'
  | 'http'
  | 'service'
  | 'protocol'
  | 'closed';

export interface DashScopeErrorInit {
  kind: DashScopeErrorKind;
  /** Service wire code (e.g. `InvalidApiKey`), kept as sent. */
  code?: string;
  /** HTTP status when a response existed. */
  status?: number;
  /** Server-side request id (`x-request-id` or body `request_id`). */
  requestId?: string;
  /** Client-generated id sent as `x-dashscope-client-request-id`. */
  clientRequestId?: string;
  /** Parsed error body when available; never contains credentials. */
  body?: unknown;
  /** Normalized (lowercased) response headers. */
  headers?: Readonly<Record<string, string>>;
  cause?: unknown;
}

const BRAND = '__dashscopeErrorV2';

export class DashScopeError extends Error {
  readonly kind: DashScopeErrorKind;
  readonly code?: string;
  readonly status?: number;
  readonly requestId?: string;
  readonly clientRequestId?: string;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;

  constructor(message: string, init: DashScopeErrorInit) {
    super(message, init.cause !== undefined ? { cause: init.cause } : undefined);
    this.name = 'DashScopeError';
    this.kind = init.kind;
    this.code = init.code;
    this.status = init.status;
    this.requestId = init.requestId;
    this.clientRequestId = init.clientRequestId;
    this.body = init.body;
    this.headers = init.headers;
    Object.defineProperty(this, BRAND, { value: true, enumerable: false });
  }
}

/** Realm-safe guard: works across CJS/ESM and duplicate package copies. */
export function isDashScopeError(value: unknown): value is DashScopeError {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as Record<string, unknown>)[BRAND] === true &&
    typeof (value as DashScopeError).kind === 'string'
  );
}

/** Convert an arbitrary thrown value into the unified contract. */
export function toDashScopeError(
  value: unknown,
  fallback: DashScopeErrorInit,
): DashScopeError {
  if (isDashScopeError(value)) {
    return value;
  }
  const message = value instanceof Error ? value.message : String(value);
  return new DashScopeError(message, { ...fallback, cause: value });
}