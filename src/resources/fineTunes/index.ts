/**
 * FineTunes resource: `client.fineTunes.create/get/list/cancel/delete/
 * logs/streamEvents/wait` (anchor resources/fine_tunes.py). Wire
 * contract follows the 1.x REST surface, except create names the
 * produced model with `model_name` (the response-only `finetuned_output`
 * cannot be specified on create).
 *
 * Node has one async client, so the anchor's sync/async twins collapse
 * into one class; `wait` reuses the Jobs clock seam and millisecond
 * durations. The fine-tune terminal set excludes UNKNOWN: an UNKNOWN
 * snapshot keeps polling (opposite of the async-task Jobs plane).
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString } from '../../core/json.js';
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import { invalidRequest, positiveInt } from '../../core/validate.js';
import { parseJobStatus, type JobStatus } from '../../core/jobStatus.js';
import {
  systemClock,
  waitMs,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_MAX_INTERVAL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  type JobsClock,
  type WaitOptions,
} from '../../runtime/jobs/index.js';
import { streamJobEvents } from '../jobEvents.js';
import {
  FINE_TUNES_PATH,
  FT_FAILED,
  FT_CANCELED,
  parseFineTune,
  parseFineTuneList,
  parseJobLogs,
  type FineTune,
  type FineTuneList,
  type FineTuneEvent,
  type JobLogs,
} from './codec.js';

export interface FineTuneCreateInput {
  model: string;
  /** One file id or several; a single string normalizes to a list. */
  trainingFileIds: string | string[];
  validationFileIds?: string | string[];
  /** Wire spells it `training_type`. */
  mode?: string;
  hyperParameters?: Record<string, unknown>;
  /** Wire spells it `model_name` on create. */
  finetunedModel?: string;
}

export interface FineTunesListInput {
  pageNo?: number;
  pageSize?: number;
}

export interface FineTuneLogsInput {
  /** 1-based line offset. */
  offset?: number;
  /** Wire spells it singular `line`. */
  lines?: number;
}

/** An empty id would collapse the path onto the list endpoint. */
function requireJobId(jobId: string): void {
  if (!isString(jobId) || jobId.trim() === '') {
    throw invalidRequest('job_id must be a non-empty string');
  }
}

function fileIdList(value: unknown, name: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  const items = isString(value) ? [value] : value;
  if (!Array.isArray(items) || items.some((item) => !isString(item) || item === '')) {
    throw invalidRequest(`${name} must be a non-empty string or an array of non-empty strings`);
  }
  return items as string[];
}

function jobPath(jobId: string): string {
  return `${FINE_TUNES_PATH}/${encodeURIComponent(jobId)}`;
}

export class FineTunes {
  #port: RequestPort;
  #clock: JobsClock;

  constructor(port: RequestPort, clock: JobsClock = systemClock) {
    this.#port = port;
    this.#clock = clock;
  }

  async create(input: FineTuneCreateInput, options?: RequestOptions): Promise<FineTune> {
    if (!isRecord(input) || !isString(input.model) || input.model === '') {
      throw invalidRequest('model must be a non-empty string');
    }
    const trainingFileIds = fileIdList(input.trainingFileIds, 'trainingFileIds');
    if (trainingFileIds === undefined) {
      throw invalidRequest('trainingFileIds must be a non-empty string or an array of non-empty strings');
    }
    const validationFileIds = fileIdList(input.validationFileIds, 'validationFileIds');
    const hyperParameters = input.hyperParameters;
    if (hyperParameters !== undefined && hyperParameters !== null && !isRecord(hyperParameters)) {
      throw invalidRequest('hyperParameters must be an object');
    }
    for (const [name, value] of [['mode', input.mode], ['finetunedModel', input.finetunedModel]] as const) {
      if (value !== undefined && value !== null && !isString(value)) {
        throw invalidRequest(`${name} must be a string`);
      }
    }
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'POST',
        path: FINE_TUNES_PATH,
        body: {
          model: input.model,
          training_file_ids: trainingFileIds,
          // The anchor always sends the key; absent reads as null.
          validation_file_ids: validationFileIds ?? null,
          hyper_parameters: hyperParameters ?? {},
          ...(input.mode !== undefined && input.mode !== null ? { training_type: input.mode } : {}),
          ...(input.finetunedModel !== undefined && input.finetunedModel !== null
            ? { model_name: input.finetunedModel }
            : {}),
        },
        responseMode: 'json',
        // Buffered JSON body: the retry budget may replay the submit.
        retryable: true,
        module: 'finetune',
      },
      options,
    );
    return parseFineTune(response.body, response.requestId);
  }

  async get(jobId: string, options?: RequestOptions): Promise<FineTune> {
    requireJobId(jobId);
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'GET',
        path: jobPath(jobId),
        responseMode: 'json',
        retryable: true,
        module: 'finetune',
      },
      options,
    );
    return parseFineTune(response.body, response.requestId);
  }

  async list(input: FineTunesListInput = {}, options?: RequestOptions): Promise<FineTuneList> {
    if (!isRecord(input)) {
      throw invalidRequest('list input must be an object');
    }
    const pageNo = input.pageNo === undefined ? 1 : positiveInt(input.pageNo, 'pageNo');
    const pageSize = input.pageSize === undefined ? 10 : positiveInt(input.pageSize, 'pageSize');
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'GET',
        path: FINE_TUNES_PATH,
        query: { page_no: String(pageNo), page_size: String(pageSize) },
        responseMode: 'json',
        retryable: true,
        module: 'finetune',
      },
      options,
    );
    return parseFineTuneList(response.body, response.requestId).bindPagination(
      (nextNo, nextSize) => this.list({ pageNo: nextNo, pageSize: nextSize }, options),
      pageNo,
      pageSize,
    );
  }

  async cancel(jobId: string, options?: RequestOptions): Promise<JobStatus> {
    requireJobId(jobId);
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'POST',
        path: `${jobPath(jobId)}/cancel`,
        responseMode: 'json',
        retryable: true,
        module: 'finetune',
      },
      options,
    );
    return parseJobStatus(response.body, response.requestId);
  }

  async delete(jobId: string, options?: RequestOptions): Promise<JobStatus> {
    requireJobId(jobId);
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'DELETE',
        path: jobPath(jobId),
        responseMode: 'json',
        retryable: true,
        module: 'finetune',
      },
      options,
    );
    return parseJobStatus(response.body, response.requestId);
  }

  async logs(jobId: string, input: FineTuneLogsInput = {}, options?: RequestOptions): Promise<JobLogs> {
    requireJobId(jobId);
    if (!isRecord(input)) {
      throw invalidRequest('logs input must be an object');
    }
    const offset = input.offset === undefined ? 1 : positiveInt(input.offset, 'offset');
    const lines = input.lines === undefined ? 1000 : positiveInt(input.lines, 'lines');
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'GET',
        path: `${jobPath(jobId)}/logs`,
        // The wire parameter is singular "line".
        query: { offset: String(offset), line: String(lines) },
        responseMode: 'json',
        retryable: true,
        module: 'finetune',
      },
      options,
    );
    return parseJobLogs(jobId, response.body, response.requestId);
  }

  /** SSE job events; an `event:error` frame raises and ends the stream. */
  streamEvents(jobId: string, options?: RequestOptions): AsyncGenerator<FineTuneEvent, void, undefined> {
    requireJobId(jobId);
    return streamJobEvents(this.#port, `${jobPath(jobId)}/stream`, options);
  }

  /**
   * Poll with exponential backoff until the job reaches a terminal
   * status. Accepts a job id (fetches first) or a FineTune snapshot (a
   * terminal snapshot settles without another request). UNKNOWN is not
   * terminal here and keeps polling; FAILED raises service with the
   * job's code/message, CANCELED raises.
   */
  async wait(job: FineTune | string, options: WaitOptions = {}): Promise<FineTune> {
    const pollIntervalMs = waitMs(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS, 'pollIntervalMs');
    const maxIntervalMs = waitMs(options.maxIntervalMs ?? DEFAULT_MAX_INTERVAL_MS, 'maxIntervalMs');
    const timeoutMs = waitMs(options.timeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS, 'timeoutMs');
    // The wait budget is deadline arithmetic only; each poll keeps the
    // Client's per-request deadline (anchor wait never forwards timeout).
    const fetchOptions: RequestOptions =
      options.signal !== undefined ? { signal: options.signal } : {};
    // The deadline covers the initial fetch too (anchor takes it first).
    const deadline = this.#clock.now() + timeoutMs;
    let jobId: string;
    let current: FineTune;
    if (isString(job)) {
      requireJobId(job);
      jobId = job;
      current = await this.get(jobId, fetchOptions);
    } else {
      if (job === null || typeof job !== 'object' || !isString(job.jobId) || job.jobId.trim() === '') {
        throw invalidRequest('job must be a FineTune or a non-empty job id');
      }
      jobId = job.jobId;
      current = job;
    }
    let interval = pollIntervalMs;
    while (!current.finished) {
      const remaining = deadline - this.#clock.now();
      if (remaining <= 0) {
        throw new DashScopeError(
          `timed out after ${timeoutMs}ms waiting for fine-tune job ${jobId}`,
          { kind: 'timeout' },
        );
      }
      await this.#clock.sleep(Math.min(interval, remaining), options.signal);
      interval = Math.min(interval * 2, maxIntervalMs);
      current = await this.get(jobId, fetchOptions);
    }
    if (current.status === FT_FAILED) {
      throw new DashScopeError(current.message || `fine-tune job ${jobId} failed`, {
        kind: 'service',
        status: 200,
        ...(current.code !== undefined ? { code: current.code } : {}),
        ...(current.requestId !== undefined ? { requestId: current.requestId } : {}),
        // The body stays the job snapshot; headers are transport metadata.
        body: { ...current },
      });
    }
    if (current.status === FT_CANCELED) {
      throw new DashScopeError(`fine-tune job ${jobId} was canceled while waiting`, {
        kind: 'service',
        ...(current.requestId !== undefined ? { requestId: current.requestId } : {}),
      });
    }
    return current;
  }
}