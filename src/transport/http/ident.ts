/**
 * SDK identification headers, mirroring the anchor transport/_ident.py.
 *
 * `x-dashscope-sdk-client` uses the `client/version/module` form; the
 * trailing `2` on the module marks the v2 surface (`aigc2`). The session
 * id is one per process; the client request id is minted per logical
 * request outside the retry loop and reused across attempts.
 * `DASHSCOPE_DISABLE_SDK_HEADERS` omits all three (and the id itself —
 * an id that never went on the wire cannot be looked up).
 */
import { randomUUID } from 'node:crypto';
import { SDK_VERSION } from '../../core/version.js';

export const SDK_CLIENT_HEADER = 'x-dashscope-sdk-client';
export const SDK_SESSION_ID_HEADER = 'x-dashscope-sdk-session-id';
export const CLIENT_REQUEST_ID_HEADER = 'x-dashscope-client-request-id';

export const SDK_CLIENT = 'node-sdk';
export const DEFAULT_MODULE = 'dashscope';
export const V2_MODULE_MARKER = '2';

export const USER_AGENT = `dashscope-sdk-nodejs/${SDK_VERSION}`;

// One process-wide session id, lazily minted (import has no side effects).
let sessionId: string | undefined;

function sdkSessionId(): string {
  sessionId ??= randomUUID().replace(/-/g, '');
  return sessionId;
}

export function sdkHeadersDisabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env['DASHSCOPE_DISABLE_SDK_HEADERS'];
  return raw !== undefined && raw !== '';
}

/** `node-sdk/<version>/<module>2` for the given functional area. */
export function sdkClientValue(module?: string): string {
  return `${SDK_CLIENT}/${SDK_VERSION}/${module ?? DEFAULT_MODULE}${V2_MODULE_MARKER}`;
}

/** Fresh id for one logical request; undefined under the kill switch. */
export function mintClientRequestId(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  if (sdkHeadersDisabled(env)) {
    return undefined;
  }
  return randomUUID().replace(/-/g, '');
}

export function sdkHeaders(
  module: string | undefined,
  perRequestId: string | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  if (sdkHeadersDisabled(env)) {
    return {};
  }
  const headers: Record<string, string> = {
    [SDK_CLIENT_HEADER]: sdkClientValue(module),
    [SDK_SESSION_ID_HEADER]: sdkSessionId(),
  };
  if (perRequestId !== undefined) {
    headers[CLIENT_REQUEST_ID_HEADER] = perRequestId;
  }
  return headers;
}