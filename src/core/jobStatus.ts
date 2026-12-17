/**
 * JobStatus: result of a state transition that reports nothing but the
 * new state (anchor types/common.py JobStatus). Shared by
 * fineTunes.cancel / fineTunes.delete / deployments.delete, whose
 * responses are identical on the wire.
 */
import { DashScopeError } from './errors.js';
import { isRecord, optString } from './json.js';
import { assertNoBusinessError } from './businessError.js';
import {
  flattenEnvelope,
  wrapProtocolErrors,
} from './pageEnvelope.js';

export interface JobStatus {
  status?: string;
  requestId?: string;
  /** Unknown wire keys pass through verbatim. */
  [wireKey: string]: unknown;
}

export function parseJobStatus(payload: unknown, requestId?: string): JobStatus {
  if (!isRecord(payload)) {
    throw new DashScopeError('job status body must be an object', { kind: 'protocol' });
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const flat = flattenEnvelope(payload);
    const result: JobStatus = {};
    const status = optString(flat, 'status');
    if (status !== undefined) result.status = status;
    for (const [key, value] of Object.entries(flat)) {
      // "__proto__" would replace the prototype instead of passing through.
      if (key !== 'status' && key !== 'request_id' && key !== '__proto__') result[key] = value;
    }
    // The anchor injects a truthy-chain request id before parsing: an
    // empty wire string never beats the caller's resolved fallback.
    const wireId = optString(flat, 'request_id');
    const rid = (wireId !== undefined && wireId !== '' ? wireId : undefined) ?? requestId;
    if (rid !== undefined) result.requestId = rid;
    return result;
  });
}