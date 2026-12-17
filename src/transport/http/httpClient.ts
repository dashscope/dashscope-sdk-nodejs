/**
 * HTTP transport: the only place axios is imported. One instance per
 * Client owns its keep-alive agents and lifecycle signal.
 *
 * One deadline covers connect, retry backoff and body/stream reading.
 * Non-2xx is reported here (error body read once, capped at 64 KiB);
 * 2xx business rejections and in-stream errors belong to the resource /
 * protocol layers. Redirects are never followed.
 */
import axios, { type AxiosInstance, type AxiosResponse } from 'axios';
import http from 'node:http';
import https from 'node:https';
import type { Readable } from 'node:stream';
import {
  DashScopeError,
  type DashScopeErrorKind,
} from '../../core/errors.js';
import type {
  ByteStream,
  JsonResponse,
  RequestExecutionOptions,
  RequestPort,
  RequestSpec,
  ResponseEnvelope,
  StreamResponse,
} from '../../core/request.js';
import { validateTimeoutMs } from '../../core/request.js';
import { isRecord, isString, optErrorCode } from '../../core/json.js';
import type { ResolvedConfig } from '../../config/resolve.js';
import {
  USER_AGENT,
  mintClientRequestId,
  sdkHeaders,
} from './ident.js';
import {
  MAX_RETRIES,
  backoffDelayMs,
  isRetryableConnectionError,
  isRetryableStatus,
} from './retry.js';
import { encodeMultipart, mintBoundary } from './multipart.js';

export const CONNECT_TIMEOUT_MS = 5_000;
export const ERROR_BODY_CAP_BYTES = 64 * 1024;

/** Headers a protocol may never override through RequestSpec.headers. */
const RESERVED_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'x-dashscope-workspace',
  'host',
  'content-length',
  'user-agent',
]);

function normalizeHeaders(
  raw: Record<string, unknown>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined || value === null) {
      continue;
    }
    out[name.toLowerCase()] = Array.isArray(value)
      ? value.map(String).join(', ')
      : String(value);
  }
  return out;
}

function requestIdOf(
  headers: Readonly<Record<string, string>>,
  body: unknown,
): string | undefined {
  const fromHeader = headers['x-request-id'];
  if (fromHeader !== undefined && fromHeader !== '') {
    return fromHeader;
  }
  if (isRecord(body) && isString(body['request_id'])) {
    return body['request_id'];
  }
  return undefined;
}

/** Read a response body once; optionally cap and destroy past the cap. */
async function readBodyText(
  readable: Readable,
  capBytes?: number,
): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of readable) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    if (capBytes !== undefined && total + buf.length > capBytes) {
      chunks.push(buf.subarray(0, capBytes - total));
      readable.destroy();
      break;
    }
    chunks.push(buf);
    total += buf.length;
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** Per-logical-request execution: shared deadline + cancellation sources. */
interface Execution {
  signal: AbortSignal;
  remainingMs(): number;
  /** True once the total deadline fired (vs a connect-stage timeout). */
  deadlineFired(): boolean;
  /** Map an arbitrary failure to the unified contract by cancellation source. */
  toError(cause: unknown, clientRequestId?: string): DashScopeError;
  dispose(): void;
}

class NodeByteStream implements ByteStream {
  #readable: Readable;
  #execution: Execution;
  #clientRequestId: string | undefined;
  #consumed = false;
  #destroyed = false;

  constructor(
    readable: Readable,
    execution: Execution,
    clientRequestId: string | undefined,
  ) {
    this.#readable = readable;
    this.#execution = execution;
    this.#clientRequestId = clientRequestId;
  }

  async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
    if (this.#consumed) {
      throw new DashScopeError('byte stream already consumed', {
        kind: 'closed',
        clientRequestId: this.#clientRequestId,
      });
    }
    this.#consumed = true;
    try {
      for await (const chunk of this.#readable) {
        if (this.#destroyed) {
          return;
        }
        yield chunk as Uint8Array;
      }
    } catch (cause) {
      if (this.#destroyed) {
        return;
      }
      throw this.#execution.toError(cause, this.#clientRequestId);
    } finally {
      this.#execution.dispose();
    }
  }

  destroy(): void {
    this.#destroyed = true;
    this.#readable.destroy();
    this.#execution.dispose();
  }
}

export class HttpClient implements RequestPort {
  #config: ResolvedConfig;
  #env: Readonly<Record<string, string | undefined>>;
  #axios: AxiosInstance;
  #httpAgent: http.Agent;
  #httpsAgent: https.Agent;
  #closed = new AbortController();
  #isClosed = false;

  constructor(
    config: ResolvedConfig,
    env: Readonly<Record<string, string | undefined>> = process.env,
  ) {
    this.#config = config;
    this.#env = env;
    this.#httpAgent = new http.Agent({ keepAlive: true });
    this.#httpsAgent = new https.Agent({ keepAlive: true });
    this.#axios = axios.create({
      httpAgent: this.#httpAgent,
      httpsAgent: this.#httpsAgent,
      maxRedirects: 0,
      // Status admission is ours: non-2xx becomes a typed error below.
      validateStatus: () => true,
      responseType: 'stream',
      proxy: false,
    });
  }

  async json(
    spec: RequestSpec,
    options?: RequestExecutionOptions,
  ): Promise<JsonResponse> {
    return (await this.#execute(spec, options, 'json')) as JsonResponse;
  }

  async stream(
    spec: RequestSpec,
    options?: RequestExecutionOptions,
  ): Promise<StreamResponse> {
    return (await this.#execute(spec, options, 'stream')) as StreamResponse;
  }

  close(): void {
    if (this.#isClosed) {
      return;
    }
    this.#isClosed = true;
    this.#closed.abort();
    this.#httpAgent.destroy();
    this.#httpsAgent.destroy();
  }

  #assertOpen(): void {
    if (this.#isClosed) {
      throw new DashScopeError('client is closed', { kind: 'closed' });
    }
  }

  #url(spec: RequestSpec): string {
    const roots = this.#config.roots;
    const root =
      spec.route === 'native'
        ? roots.native
        : spec.route === 'anthropic'
          ? roots.anthropic
          : roots.compatible;
    if (root === '') {
      throw new DashScopeError(
        'no service root configured for this route (custom gateway requires an explicit protocol base URL)',
        { kind: 'configuration' },
      );
    }
    if (
      !spec.path.startsWith('/') ||
      spec.path.includes('://') ||
      spec.path.split('/').includes('..')
    ) {
      throw new DashScopeError(`invalid request path "${spec.path}"`, {
        kind: 'invalid_request',
      });
    }
    const url = root + spec.path;
    if (spec.query !== undefined) {
      const qs = new URLSearchParams(spec.query).toString();
      if (qs !== '') {
        return `${url}?${qs}`;
      }
    }
    return url;
  }

  #headers(spec: RequestSpec, clientRequestId: string | undefined): Record<string, string> {
    const headers: Record<string, string> = {
      ...sdkHeaders(spec.module, clientRequestId, this.#env),
      'user-agent': USER_AGENT,
      authorization: `Bearer ${this.#config.apiKey}`,
    };
    if (this.#config.workspace !== undefined) {
      headers['x-dashscope-workspace'] = this.#config.workspace;
    }
    if (spec.body !== undefined && spec.multipart === undefined) {
      headers['content-type'] = 'application/json';
    }
    headers['accept'] =
      spec.responseMode === 'stream' ? 'text/event-stream' : 'application/json';
    for (const [name, value] of Object.entries(spec.headers ?? {})) {
      const lower = name.toLowerCase();
      if (!RESERVED_HEADERS.has(lower)) {
        headers[lower] = value;
      }
    }
    return headers;
  }

  #createExecution(options: RequestExecutionOptions | undefined): Execution {
    const timeoutMs =
      options?.timeoutMs !== undefined
        ? validateTimeoutMs(options.timeoutMs, 'timeoutMs')
        : this.#config.timeoutMs;
    const deadlineAt = Date.now() + timeoutMs;
    const deadline = new AbortController();
    let deadlineFired = false;
    const timer = setTimeout(() => {
      deadlineFired = true;
      deadline.abort();
    }, timeoutMs);
    const sources: AbortSignal[] = [this.#closed.signal, deadline.signal];
    if (options?.signal !== undefined) {
      sources.push(options.signal);
    }
    const signal = AbortSignal.any(sources);
    const callerSignal = options?.signal;
    const closedSignal = this.#closed.signal;
    return {
      signal,
      remainingMs: () => deadlineAt - Date.now(),
      deadlineFired: () => deadlineFired,
      toError: (cause, clientRequestId) => {
        let kind: DashScopeErrorKind = 'connection';
        let message = cause instanceof Error ? cause.message : String(cause);
        if (closedSignal.aborted) {
          kind = 'closed';
          message = 'client is closed';
        } else if (callerSignal?.aborted) {
          kind = 'aborted';
          message = 'request aborted';
        } else if (deadlineFired) {
          kind = 'timeout';
          message = `request timed out after ${timeoutMs}ms`;
        }
        return new DashScopeError(message, { kind, clientRequestId, cause });
      },
      dispose: () => clearTimeout(timer),
    };
  }

  async #execute(
    spec: RequestSpec,
    options: RequestExecutionOptions | undefined,
    mode: 'json' | 'stream',
  ): Promise<JsonResponse | StreamResponse> {
    this.#assertOpen();
    // Validate the URL before any timer exists: a bad path must not leak
    // the deadline timer.
    const url = this.#url(spec);
    const clientRequestId = mintClientRequestId(this.#env);
    const execution = this.#createExecution(options);
    let payload: string | undefined;
    try {
      payload =
        spec.body !== undefined ? JSON.stringify(spec.body) : undefined;
    } catch (cause) {
      execution.dispose();
      throw new DashScopeError('request body is not JSON-serializable', {
        kind: 'invalid_request',
        clientRequestId,
        cause,
      });
    }
    let attempt = 0;
    for (;;) {
      try {
        const result = await this.#attempt(
          spec,
          url,
          payload,
          execution,
          clientRequestId,
          mode,
        );
        if (mode === 'json') {
          execution.dispose();
        }
        // Stream mode: the byte stream owns disposal from here on.
        return result;
      } catch (cause) {
        const error =
          cause instanceof DashScopeError
            ? cause
            : execution.toError(cause, clientRequestId);
        // Only short-lived connection failures replay; persistent ones
        // (TLS, malformed response, ...) fail fast. A connect-stage timeout
        // is transient too; the total deadline is never replayed.
        const transientConnection =
          error.kind === 'connection' &&
          isRetryableConnectionError(error.cause);
        const connectTimeout =
          error.kind === 'timeout' && !execution.deadlineFired();
        const replayable =
          spec.retryable &&
          attempt < MAX_RETRIES &&
          (transientConnection ||
            connectTimeout ||
            (error.kind === 'http' &&
              error.status !== undefined &&
              isRetryableStatus(error.status)));
        if (!replayable) {
          execution.dispose();
          throw error;
        }
        const delay = backoffDelayMs(attempt, error.headers);
        if (delay >= execution.remainingMs()) {
          // Not enough budget left for another attempt.
          execution.dispose();
          throw error;
        }
        try {
          await sleep(delay, execution.signal);
        } catch (abortCause) {
          execution.dispose();
          throw execution.toError(abortCause, clientRequestId);
        }
        attempt += 1;
      }
    }
  }

  async #attempt(
    spec: RequestSpec,
    url: string,
    payload: string | undefined,
    execution: Execution,
    clientRequestId: string | undefined,
    mode: 'json' | 'stream',
  ): Promise<JsonResponse | StreamResponse> {
    // Connect phase: headers must arrive within CONNECT_TIMEOUT_MS.
    const connect = new AbortController();
    let connectFired = false;
    const connectTimer = setTimeout(() => {
      connectFired = true;
      connect.abort();
    }, CONNECT_TIMEOUT_MS);
    let response: AxiosResponse<Readable>;
    try {
      // Multipart bodies are rebuilt per attempt with a fresh boundary;
      // buffered bytes make the retry re-send the full payload.
      let data: string | Buffer | undefined = payload;
      const headers = this.#headers(spec, clientRequestId);
      if (spec.multipart !== undefined) {
        const boundary = mintBoundary();
        data = encodeMultipart(spec.multipart, boundary);
        headers['content-type'] = `multipart/form-data; boundary=${boundary}`;
      }
      response = await this.#axios.request<Readable>({
        url,
        method: spec.method,
        headers,
        data,
        signal: AbortSignal.any([execution.signal, connect.signal]),
      });
    } catch (cause) {
      if (connectFired) {
        throw new DashScopeError(
          `connect timed out after ${CONNECT_TIMEOUT_MS}ms`,
          { kind: 'timeout', clientRequestId, cause },
        );
      }
      throw execution.toError(cause, clientRequestId);
    } finally {
      clearTimeout(connectTimer);
    }

    const headers = normalizeHeaders(
      response.headers as Record<string, unknown>,
    );
    const envelope: ResponseEnvelope = {
      status: response.status,
      headers,
      requestId: headers['x-request-id'],
      clientRequestId,
    };

    if (response.status < 200 || response.status >= 300) {
      // Error body: read once, capped; never replayed from a second read.
      const text = await readBodyText(
        response.data,
        ERROR_BODY_CAP_BYTES,
      ).catch((cause: unknown) => {
        throw execution.toError(cause, clientRequestId);
      });
      let body: unknown = text;
      try {
        body = JSON.parse(text);
      } catch {
        // Keep the raw (possibly truncated) text.
      }
      // Compatible-mode gateways nest the rejection under `error`
      // (code may also arrive as OpenAI's `type`); top level wins.
      const record = isRecord(body) ? body : undefined;
      const nested =
        record !== undefined && isRecord(record['error'])
          ? record['error']
          : undefined;
      const code =
        (record !== undefined ? optErrorCode(record, 'code') : undefined) ??
        (nested !== undefined ? optErrorCode(nested, 'code') : undefined) ??
        (nested !== undefined ? optErrorCode(nested, 'type') : undefined);
      const message =
        (record !== undefined && isString(record['message'])
          ? record['message']
          : undefined) ??
        (nested !== undefined && isString(nested['message'])
          ? nested['message']
          : undefined) ??
        `HTTP ${response.status}`;
      throw new DashScopeError(message, {
        kind: 'http',
        code,
        status: response.status,
        requestId: requestIdOf(headers, body) ?? envelope.requestId,
        clientRequestId,
        body,
        headers,
      });
    }

    if (mode === 'stream') {
      return {
        ...envelope,
        stream: new NodeByteStream(response.data, execution, clientRequestId),
      } satisfies StreamResponse;
    }

    const text = await readBodyText(response.data).catch((cause: unknown) => {
      throw execution.toError(cause, clientRequestId);
    });
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch (cause) {
      throw new DashScopeError('response body is not valid JSON', {
        kind: 'protocol',
        status: response.status,
        requestId: envelope.requestId,
        clientRequestId,
        headers,
        cause,
      });
    }
    return {
      ...envelope,
      requestId: requestIdOf(headers, body) ?? envelope.requestId,
      body,
    } satisfies JsonResponse;
  }
}