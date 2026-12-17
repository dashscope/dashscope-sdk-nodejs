/**
 * HTTP-200 business rejection check shared by every JSON resource and
 * the jobs runtime. Lives in core (not protocols) so runtime/ may use
 * it without depending on the protocol adapters.
 */
import { DashScopeError } from './errors.js';
import { isString, optString, optErrorCode } from './json.js';

export function assertNoBusinessError(
  body: Record<string, unknown>,
  requestId?: string,
): void {
  // Gateways type the business code as string or number (anchor errors.py
  // truthy check); a numeric code must not pass as success.
  const code = optErrorCode(body, 'code');
  if (code !== undefined) {
    throw new DashScopeError(
      isString(body['message']) ? body['message'] : code,
      {
        kind: 'service',
        code,
        requestId: optString(body, 'request_id') ?? requestId,
        body,
      },
    );
  }
}