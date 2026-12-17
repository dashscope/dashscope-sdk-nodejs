/**
 * Shared helpers for the audio HTTP resources (httpTts, customization,
 * phrases). Audio keeps a request-id precedence local to the anchor's
 * audio plane: body top level wins over `output.request_id`, which wins
 * over the transport header — applied to successes and failures alike
 * (anchor response_body / _with_audio_request_id). The transport's
 * header-first id is therefore re-promoted on every audio call.
 */
import { DashScopeError, isDashScopeError } from '../../core/errors.js';
import { isRecord, isString, optErrorCode } from '../../core/json.js';
import type {
  JsonResponse,
  RequestPort,
  RequestSpec,
  RequestExecutionOptions,
  StreamResponse,
} from '../../core/request.js';
import { invalidRequest } from '../../core/validate.js';

/** Non-empty string or undefined; the anchor's truthy `or` chains. */
export function nonEmptyString(value: unknown): string | undefined {
  return isString(value) && value !== '' ? value : undefined;
}

/** Audio-local id precedence: body, then output, then header, then fallback. */
export function audioRequestId(
  body: unknown,
  headers?: Readonly<Record<string, string>>,
  fallback?: string,
): string | undefined {
  if (isRecord(body)) {
    const fromBody = nonEmptyString(body['request_id']);
    if (fromBody !== undefined) return fromBody;
    const output = body['output'];
    if (isRecord(output)) {
      const fromOutput = nonEmptyString(output['request_id']);
      if (fromOutput !== undefined) return fromOutput;
    }
  }
  const fromHeader =
    headers !== undefined ? nonEmptyString(headers['x-request-id']) : undefined;
  return fromHeader ?? fallback;
}

/**
 * Re-throw a transport/business error with the audio-local request id.
 * Errors without a body (local validation, protocol drift) pass through.
 */
export function withAudioRequestId(error: DashScopeError): DashScopeError {
  const requestId = audioRequestId(error.body, error.headers, error.requestId);
  if (requestId === undefined || requestId === error.requestId) return error;
  return new DashScopeError(error.message, {
    kind: error.kind,
    ...(error.code !== undefined ? { code: error.code } : {}),
    ...(error.status !== undefined ? { status: error.status } : {}),
    requestId,
    ...(error.clientRequestId !== undefined
      ? { clientRequestId: error.clientRequestId }
      : {}),
    ...(error.body !== undefined ? { body: error.body } : {}),
    ...(error.headers !== undefined ? { headers: error.headers } : {}),
    cause: error,
  });
}

/** JSON call with the audio id precedence applied to transport errors. */
export async function audioJson(
  port: RequestPort,
  spec: RequestSpec,
  options?: RequestExecutionOptions,
): Promise<JsonResponse> {
  try {
    return await port.json(spec, options);
  } catch (cause) {
    if (isDashScopeError(cause)) throw withAudioRequestId(cause);
    throw cause;
  }
}

/** Stream open with the audio id precedence applied to the initial error. */
export async function audioStream(
  port: RequestPort,
  spec: RequestSpec,
  options?: RequestExecutionOptions,
): Promise<StreamResponse> {
  try {
    return await port.stream(spec, options);
  } catch (cause) {
    if (isDashScopeError(cause)) throw withAudioRequestId(cause);
    throw cause;
  }
}

/**
 * HTTP-200 business rejection with the audio id precedence already
 * resolved by the caller (the shared core check reads the top level
 * only, which would miss `output.request_id`).
 */
export function assertAudioBusinessError(
  body: Record<string, unknown>,
  requestId?: string,
): void {
  const code = optErrorCode(body, 'code');
  if (code !== undefined) {
    throw new DashScopeError(
      isString(body['message']) && body['message'] !== '' ? body['message'] : code,
      {
        kind: 'service',
        code,
        ...(requestId !== undefined ? { requestId } : {}),
        body,
      },
    );
  }
}

/** An empty id would collapse a by-id path onto the collection. */
export function requireAudioId(value: string, name: string): void {
  if (!isString(value) || value.trim() === '') {
    throw invalidRequest(`${name} must be a non-empty string`);
  }
}

/** JSON when parseable, the raw text otherwise (anchor _try_json). */
export function tryAudioJson(data: string): unknown {
  try {
    return JSON.parse(data) as unknown;
  } catch {
    return data;
  }
}