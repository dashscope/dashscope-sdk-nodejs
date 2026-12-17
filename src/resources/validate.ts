/**
 * Shared local input validation for resources. Illegal input fails with
 * kind `invalid_request` before any network work (Node tightening over
 * the anchor, registered in the contract matrix).
 */
import { DashScopeError } from '../core/errors.js';

export function invalidRequest(message: string, code?: string): DashScopeError {
  return new DashScopeError(message, {
    kind: 'invalid_request',
    ...(code !== undefined ? { code } : {}),
  });
}

export function positiveInt(value: unknown, name: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw invalidRequest(`${name} must be a positive integer`);
  }
  return value;
}