/**
 * Transport port: the only seam resources use to reach the network.
 * Defined in core so neither resources nor protocols import axios/ws.
 */
import { DashScopeError } from './errors.js';

export const MAX_TIMEOUT_MS = 2_147_483_647;

/** Shared deadline validation for Client and per-request overrides. */
export function validateTimeoutMs(value: number, source: string): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TIMEOUT_MS) {
    throw new DashScopeError(
      `invalid ${source}: expected an integer in [1, ${MAX_TIMEOUT_MS}] milliseconds`,
      { kind: 'configuration' },
    );
  }
  return value;
}

/** Route category decides which configured service root a path joins. */
export type RouteKind = 'native' | 'compatible' | 'anthropic';

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH';

/** Single-owner byte stream delivered for `responseMode: 'stream'`. */
export interface ByteStream extends AsyncIterable<Uint8Array> {
  /** Release the underlying response immediately; idempotent. */
  destroy(): void;
}

/**
 * Multipart form upload. File content is buffered bytes, never a live
 * handle: transport retries must re-send the full body (anchor
 * files.upload semantics).
 */
export interface MultipartForm {
  /** Plain text form fields (e.g. `descriptions`). */
  fields?: Readonly<Record<string, string>>;
  file: {
    /** Form field name carrying the file (anchor spells it `files`). */
    field: string;
    filename: string;
    content: Uint8Array;
    /** Part content type; defaults to application/octet-stream. */
    contentType?: string;
  };
}

export interface RequestSpec {
  route: RouteKind;
  method: HttpMethod;
  /** Relative path under the route's service root, starting with '/'. */
  path: string;
  query?: Readonly<Record<string, string>>;
  /** Protocol admission headers (e.g. X-DashScope-SSE); never auth. */
  headers?: Readonly<Record<string, string>>;
  /** JSON body; serialized once by the transport. */
  body?: unknown;
  /** Multipart form; takes precedence over `body` when both are set. */
  multipart?: MultipartForm;
  responseMode: 'json' | 'stream';
  /**
   * Explicit replay eligibility, mirroring the anchor's request_api
   * budget: plain JSON POSTs (embeddings, rerank, ...) may replay;
   * chat POST and streaming calls stay false.
   */
  retryable: boolean;
  /** Functional module tag for SDK identification headers. */
  module: string;
}

export interface ResponseEnvelope {
  status: number;
  /** Lowercased header names; repeated headers joined with ', '. */
  headers: Readonly<Record<string, string>>;
  /** Server request id from `x-request-id`, when present. */
  requestId?: string;
  clientRequestId?: string;
}

export interface JsonResponse extends ResponseEnvelope {
  /** External JSON is always received as unknown; codecs validate. */
  body: unknown;
}

export interface StreamResponse extends ResponseEnvelope {
  stream: ByteStream;
}

export interface RequestExecutionOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}

/** Implemented by transport/http; injected into resources by the Client. */
export interface RequestPort {
  json(spec: RequestSpec, options?: RequestExecutionOptions): Promise<JsonResponse>;
  stream(spec: RequestSpec, options?: RequestExecutionOptions): Promise<StreamResponse>;
  /** Abort in-flight work and release pooled connections; idempotent. */
  close(): void;
}