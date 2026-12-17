/**
 * Job codec: one async-task snapshot and one page of tasks (anchor
 * resources/_jobs.py Job / JobList / JobResult). Submit/fetch answers
 * nest the task under `output`; the list endpoint answers flat (an
 * output-wrapped variant stays accepted). Envelope keys win over the
 * lifted output, null envelope values never overwrite payload values.
 *
 * A FAILED task inside a list is data, not an error; the fetch-plane
 * FAILED raise lives in the Jobs helper where response facts exist.
 * UNKNOWN counts as terminal: the gateway answers 200 + UNKNOWN for a
 * task id that does not exist, so re-polling could never resolve it.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, optString, optErrorCode } from '../../core/json.js';
import { assertNoBusinessError } from '../../core/businessError.js';
import {
  pythonTruthy,
  wrapProtocolErrors,
  pageFacts,
} from '../../core/pageEnvelope.js';
import { Page, type PageFactsInit } from '../page.js';

export const TASKS_PATH = '/tasks';

/** Submit header switching the service into async-task mode. */
export const ASYNC_HEADER: Readonly<Record<string, string>> = {
  'X-DashScope-Async': 'enable',
};

export const JOB_PENDING = 'PENDING';
export const JOB_RUNNING = 'RUNNING';
export const JOB_SUCCEEDED = 'SUCCEEDED';
export const JOB_FAILED = 'FAILED';
export const JOB_CANCELED = 'CANCELED';
export const JOB_UNKNOWN = 'UNKNOWN';

const TERMINAL: ReadonlySet<string> = new Set([
  JOB_SUCCEEDED,
  JOB_FAILED,
  JOB_CANCELED,
  JOB_UNKNOWN,
]);

/** One artifact a finished task produced; unknown wire keys pass through. */
export interface JobResult {
  url?: string;
  transcriptionUrl?: string;
  [wireKey: string]: unknown;
}

export interface JobInit {
  taskId?: string;
  status?: string;
  submittedAt?: string;
  scheduledAt?: string;
  finishedAt?: string;
  output?: Record<string, unknown>;
  usage?: Record<string, unknown>;
  requestId?: string;
  code?: string;
  message?: string;
}

export class Job {
  taskId: string;
  /** Wire spells it `task_status`; `status` stays accepted. */
  status: string;
  submittedAt?: string;
  scheduledAt?: string;
  finishedAt?: string;
  /** Raw task payload; result fields differ per service. */
  output?: Record<string, unknown>;
  usage?: Record<string, unknown>;
  requestId?: string;
  code?: string;
  message?: string;

  constructor(init: JobInit = {}) {
    this.taskId = init.taskId ?? '';
    this.status = init.status ?? '';
    if (init.submittedAt !== undefined) this.submittedAt = init.submittedAt;
    if (init.scheduledAt !== undefined) this.scheduledAt = init.scheduledAt;
    if (init.finishedAt !== undefined) this.finishedAt = init.finishedAt;
    if (init.output !== undefined) this.output = init.output;
    if (init.usage !== undefined) this.usage = init.usage;
    if (init.requestId !== undefined) this.requestId = init.requestId;
    if (init.code !== undefined) this.code = init.code;
    if (init.message !== undefined) this.message = init.message;
  }

  /** FineTune spells the same identifier `job_id`. */
  get jobId(): string {
    return this.taskId;
  }

  get succeeded(): boolean {
    return this.status === JOB_SUCCEEDED;
  }

  get finished(): boolean {
    return TERMINAL.has(this.status);
  }

  /**
   * Artifacts the task produced: `output.results`, falling back to the
   * image parts of a choices-style output (multimodal-generation image
   * models). A retyped results container degrades to the fallback.
   */
  get results(): JobResult[] {
    return wrapProtocolErrors(() => {
      const output = this.output ?? {};
      const raw = output['results'];
      let items: unknown[] = Array.isArray(raw) ? raw : [];
      if (items.length === 0) items = imageChoices(output);
      return items.filter(isRecord).map(parseJobResult);
    });
  }

  get imageUrls(): string[] {
    return this.results
      .map((r) => r.url)
      .filter((url): url is string => url !== undefined && url !== '');
  }

  get videoUrl(): string | undefined {
    return wrapProtocolErrors(() => optString(this.output ?? {}, 'video_url'));
  }

  /** The single artifact of a one-result task. */
  get resultUrl(): string | undefined {
    const urls = this.imageUrls;
    if (urls.length > 0) return urls[0];
    return wrapProtocolErrors(() => {
      const url = optString(this.output ?? {}, 'url');
      return url !== undefined && url !== '' ? url : this.videoUrl;
    });
  }
}

export interface JobListInit extends PageFactsInit {
  tasks: Job[];
  requestId?: string;
}

export class JobList extends Page<Job> {
  requestId?: string;
  tasks: Job[];

  constructor(init: JobListInit) {
    super(init);
    this.tasks = init.tasks;
    if (init.requestId !== undefined) this.requestId = init.requestId;
  }

  get items(): Job[] {
    return this.tasks;
  }
}

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

/** Lift `output` to the top level; envelope keys win, null values drop. */
function flattenEnvelope(body: Record<string, unknown>): Record<string, unknown> {
  const output = body['output'];
  const flat: Record<string, unknown> = isRecord(output) ? { ...output } : {};
  for (const [key, value] of Object.entries(body)) {
    if (key !== 'output' && value !== null && value !== undefined) {
      flat[key] = value;
    }
  }
  return flat;
}

/** Image parts of a choices-style output, lifted to results shape. */
function imageChoices(output: Record<string, unknown>): unknown[] {
  const choices = output['choices'];
  if (!Array.isArray(choices)) return [];
  const results: unknown[] = [];
  for (const choice of choices) {
    if (!isRecord(choice)) continue;
    const message = choice['message'];
    if (!isRecord(message)) continue;
    const content = message['content'];
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (isRecord(part) && pythonTruthy(part['image'])) {
        results.push({ url: part['image'] });
      }
    }
  }
  return results;
}

function parseJobResult(raw: Record<string, unknown>): JobResult {
  const result: JobResult = {};
  const url = optString(raw, 'url');
  if (url !== undefined) result.url = url;
  const transcriptionUrl = optString(raw, 'transcription_url');
  if (transcriptionUrl !== undefined) result.transcriptionUrl = transcriptionUrl;
  for (const [key, value] of Object.entries(raw)) {
    if (key !== 'url' && key !== 'transcription_url') {
      result[key] = value;
    }
  }
  return result;
}

/** Field aliases shared by a fetched Job and a list entry. */
function jobFromFlat(flat: Record<string, unknown>, output: unknown): Job {
  const init: JobInit = {
    taskId: optString(flat, 'task_id') ?? '',
    status: optString(flat, 'status') ?? optString(flat, 'task_status') ?? '',
  };
  const submittedAt = optString(flat, 'submitted_at') ?? optString(flat, 'submit_time');
  if (submittedAt !== undefined) init.submittedAt = submittedAt;
  const scheduledAt = optString(flat, 'scheduled_at') ?? optString(flat, 'scheduled_time');
  if (scheduledAt !== undefined) init.scheduledAt = scheduledAt;
  const finishedAt = optString(flat, 'finished_at') ?? optString(flat, 'end_time');
  if (finishedAt !== undefined) init.finishedAt = finishedAt;
  if (isRecord(output)) init.output = output;
  const usage = flat['usage'];
  if (isRecord(usage)) init.usage = usage;
  const requestId = optString(flat, 'request_id');
  if (requestId !== undefined) init.requestId = requestId;
  const code = optErrorCode(flat, 'code');
  if (code !== undefined) init.code = code;
  const message = optString(flat, 'message');
  if (message !== undefined) init.message = message;
  return new Job(init);
}

/** Submit/fetch/cancel snapshot; the FAILED raise stays in the helper. */
export function parseJob(payload: unknown, requestId?: string): Job {
  if (!isRecord(payload)) {
    throw protocolError('jobs body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const flat = flattenEnvelope(payload);
    const job = jobFromFlat(flat, payload['output']);
    if (job.requestId === undefined && requestId !== undefined) {
      job.requestId = requestId;
    }
    return job;
  });
}

/** One page of tasks; non-object entries drop (anchor list filter). */
export function parseJobList(payload: unknown, requestId?: string): JobList {
  if (!isRecord(payload)) {
    throw protocolError('jobs body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const flat = flattenEnvelope(payload);
    const raw = flat['tasks'];
    const entries = Array.isArray(raw) ? raw.filter(isRecord) : [];
    const { pageNo, pageSize, totalCount } = pageFacts({ ...flat, tasks: entries }, 'tasks');
    const init: JobListInit = {
      pageNo,
      pageSize,
      totalCount,
      tasks: entries.map((entry) => jobFromFlat(entry, entry['output'])),
    };
    const rid = optString(flat, 'request_id') ?? requestId;
    if (rid !== undefined) init.requestId = rid;
    return new JobList(init);
  });
}