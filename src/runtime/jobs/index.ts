/**
 * Unified async-task (Job) helper (anchor resources/_jobs.py Jobs /
 * AsyncJobs). Long-running services share the X-DashScope-Async
 * pattern: submit returns a task id, then the task is fetched from
 * /tasks/{task_id} until it reaches a terminal status. Resources mount
 * this helper as their `jobs` surface; it is runtime infrastructure,
 * not a public resource of its own.
 *
 * Node has one async client, so the anchor's sync/async twins collapse
 * into one class. `wait` polls with exponential backoff under a
 * deadline; AbortSignal cancels both the fetch and the pause between
 * polls. Time units are milliseconds (Node convention).
 */
import { performance } from 'node:perf_hooks';
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString } from '../../core/json.js';
import { MAX_TIMEOUT_MS, type RequestPort, type JsonResponse } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import { invalidRequest, positiveInt } from '../../core/validate.js';
import {
  TASKS_PATH,
  ASYNC_HEADER,
  JOB_FAILED,
  JOB_CANCELED,
  parseJob,
  parseJobList,
  type Job,
  type JobList,
} from './codec.js';

export const DEFAULT_POLL_INTERVAL_MS = 1_000;
export const DEFAULT_MAX_INTERVAL_MS = 8_000;
/** 1.x waits indefinitely; the anchor caps at 24h, Node keeps the cap. */
export const DEFAULT_WAIT_TIMEOUT_MS = 86_400_000;

export interface JobCreateInput {
  model: string;
  input: Record<string, unknown>;
  /** Omitted when absent/null; an empty object is sent as-is. */
  parameters?: Record<string, unknown>;
  resources?: unknown[];
  /** Merged over the async submit header. */
  headers?: Record<string, string>;
}

export interface JobsListInput {
  startTime?: string;
  endTime?: string;
  modelName?: string;
  apiKeyId?: string;
  region?: string;
  status?: string;
  pageNo?: number;
  pageSize?: number;
}

export interface WaitOptions extends RequestOptions {
  /** First pause between polls; doubles up to maxIntervalMs. */
  pollIntervalMs?: number;
  maxIntervalMs?: number;
  /** Whole-wait deadline; defaults to 24 hours. */
  timeoutMs?: number;
}

/** Clock seam: tests replace the pause and the deadline clock. */
export interface JobsClock {
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
}

function abortedError(): DashScopeError {
  return new DashScopeError('request aborted', { kind: 'aborted' });
}

/** Default clock; domain resources with their own wait reuse it. */
export const systemClock: JobsClock = {
  now: () => performance.now(),
  sleep: (ms, signal) =>
    new Promise<void>((resolve, reject) => {
      if (signal?.aborted) {
        reject(abortedError());
        return;
      }
      const onAbort = () => {
        clearTimeout(timer);
        reject(abortedError());
      };
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      signal?.addEventListener('abort', onAbort, { once: true });
    }),
};

/** An empty id would collapse the path onto the list endpoint. */
function requireTaskId(taskId: string): void {
  if (!isString(taskId) || taskId.trim() === '') {
    throw invalidRequest('task_id must be a non-empty string');
  }
}

/**
 * Wait durations stay within the timer range: a larger setTimeout
 * fires immediately and would turn the backoff into tight polling.
 */
export function waitMs(value: unknown, name: string): number {
  const ms = positiveInt(value, name);
  if (ms > MAX_TIMEOUT_MS) {
    throw invalidRequest(`${name} must be at most ${MAX_TIMEOUT_MS} milliseconds`);
  }
  return ms;
}

function taskPath(taskId: string): string {
  return `${TASKS_PATH}/${encodeURIComponent(taskId)}`;
}

export class Jobs {
  #port: RequestPort;
  #service: string;
  #module: string;
  #clock: JobsClock;

  constructor(
    port: RequestPort,
    service: string,
    module = 'jobs',
    clock: JobsClock = systemClock,
  ) {
    if (!isString(service) || service === '') {
      throw invalidRequest('service must be a non-empty string');
    }
    this.#port = port;
    this.#service = service;
    this.#module = module;
    this.#clock = clock;
  }

  get submitPath(): string {
    return `/services/${this.#service}`;
  }

  /** Submit a task; returns immediately with a PENDING/RUNNING Job. */
  async create(input: JobCreateInput, options?: RequestOptions): Promise<Job> {
    if (!isRecord(input) || !isString(input.model) || input.model === '') {
      throw invalidRequest('model must be a non-empty string');
    }
    if (!isRecord(input.input)) {
      throw invalidRequest('input must be an object');
    }
    const parameters = input.parameters;
    if (parameters !== undefined && parameters !== null && !isRecord(parameters)) {
      throw invalidRequest('parameters must be an object');
    }
    if (input.resources !== undefined && !Array.isArray(input.resources)) {
      throw invalidRequest('resources must be an array');
    }
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'POST',
        path: this.submitPath,
        headers: { ...ASYNC_HEADER, ...input.headers },
        body: {
          model: input.model,
          input: input.input,
          ...(parameters !== undefined && parameters !== null ? { parameters } : {}),
          ...(input.resources !== undefined ? { resources: input.resources } : {}),
        },
        responseMode: 'json',
        // Buffered JSON body: the retry budget may replay the submit.
        retryable: true,
        module: this.#module,
      },
      options,
    );
    return this.#parse(response);
  }

  /** Fetch one task snapshot; a FAILED status raises service. */
  async fetch(taskId: string, options?: RequestOptions): Promise<Job> {
    requireTaskId(taskId);
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'GET',
        path: taskPath(taskId),
        responseMode: 'json',
        retryable: true,
        module: this.#module,
      },
      options,
    );
    return this.#parse(response);
  }

  /** Cancel a PENDING task (POST /tasks/{task_id}/cancel). */
  async cancel(taskId: string, options?: RequestOptions): Promise<Job> {
    requireTaskId(taskId);
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'POST',
        path: `${taskPath(taskId)}/cancel`,
        responseMode: 'json',
        retryable: true,
        module: this.#module,
      },
      options,
    );
    return this.#parse(response);
  }

  /** List async tasks (GET /tasks); filters ride along on traversal. */
  async list(input: JobsListInput = {}, options?: RequestOptions): Promise<JobList> {
    if (!isRecord(input)) {
      throw invalidRequest('list input must be an object');
    }
    const pageNo = input.pageNo === undefined ? 1 : positiveInt(input.pageNo, 'pageNo');
    const pageSize = input.pageSize === undefined ? 10 : positiveInt(input.pageSize, 'pageSize');
    const query: Record<string, string> = {
      page_no: String(pageNo),
      page_size: String(pageSize),
    };
    const filters: Array<[string, unknown]> = [
      ['start_time', input.startTime],
      ['end_time', input.endTime],
      ['model_name', input.modelName],
      ['api_key_id', input.apiKeyId],
      ['region', input.region],
      ['status', input.status],
    ];
    for (const [key, value] of filters) {
      if (value !== undefined) {
        if (!isString(value) || value === '') {
          throw invalidRequest(`${key} must be a non-empty string`);
        }
        query[key] = value;
      }
    }
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'GET',
        path: TASKS_PATH,
        query,
        responseMode: 'json',
        retryable: true,
        module: this.#module,
      },
      options,
    );
    const list = parseJobList(response.body, response.requestId);
    return list.bindPagination(
      (nextNo, nextSize) => this.list({ ...input, pageNo: nextNo, pageSize: nextSize }, options),
      pageNo,
      pageSize,
    );
  }

  /**
   * Poll with exponential backoff until the task finishes. Accepts a
   * task id (fetches first) or a Job snapshot (a terminal snapshot is
   * returned without another request). UNKNOWN is terminal and comes
   * back as data; CANCELED raises; a FAILED status raises through
   * fetch while polling.
   */
  async wait(job: Job | string, options: WaitOptions = {}): Promise<Job> {
    const pollIntervalMs = waitMs(
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      'pollIntervalMs',
    );
    const maxIntervalMs = waitMs(
      options.maxIntervalMs ?? DEFAULT_MAX_INTERVAL_MS,
      'maxIntervalMs',
    );
    const timeoutMs = waitMs(options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS, 'timeoutMs');
    // The wait budget is deadline arithmetic only; each poll keeps the
    // Client's per-request deadline (anchor wait never forwards timeout).
    const fetchOptions: RequestOptions =
      options.signal !== undefined ? { signal: options.signal } : {};
    // The deadline covers the initial fetch too (anchor takes it first).
    const deadline = this.#clock.now() + timeoutMs;
    let taskId: string;
    let current: Job;
    if (isString(job)) {
      requireTaskId(job);
      taskId = job;
      current = await this.fetch(taskId, fetchOptions);
    } else {
      if (job === null || typeof job !== 'object' || !isString(job.taskId) || job.taskId.trim() === '') {
        throw invalidRequest('job must be a Job or a non-empty task id');
      }
      taskId = job.taskId;
      current = job;
    }
    let interval = pollIntervalMs;
    while (!current.finished) {
      const remaining = deadline - this.#clock.now();
      if (remaining <= 0) {
        throw new DashScopeError(
          `timed out after ${timeoutMs}ms waiting for task ${taskId}`,
          { kind: 'timeout' },
        );
      }
      await this.#clock.sleep(Math.min(interval, remaining), options.signal);
      interval = Math.min(interval * 2, maxIntervalMs);
      current = await this.fetch(taskId, fetchOptions);
    }
    if (current.status === JOB_CANCELED) {
      throw new DashScopeError(`task ${current.taskId} was canceled while waiting`, {
        kind: 'service',
        ...(current.requestId !== undefined ? { requestId: current.requestId } : {}),
      });
    }
    return current;
  }

  #parse(response: JsonResponse): Job {
    const job = parseJob(response.body, response.requestId);
    if (job.status === JOB_FAILED) {
      // A task failure reported with HTTP 200 still carries the
      // gateway facts of the response that reported it.
      throw new DashScopeError(job.message || `task ${job.taskId} failed`, {
        kind: 'service',
        ...(job.code !== undefined ? { code: job.code } : {}),
        status: response.status,
        ...(job.requestId !== undefined ? { requestId: job.requestId } : {}),
        headers: response.headers,
        body: response.body,
      });
    }
    return job;
  }
}