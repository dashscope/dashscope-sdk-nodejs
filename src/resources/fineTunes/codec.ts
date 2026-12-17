/**
 * Fine-tune codec (anchor resources/fine_tunes.py FineTune / FineTuneList
 * / JobLogs / FineTuneEvent). One shape comes back from create/get and
 * nests in list pages. The envelope is flattened with envelope-wins /
 * null-drop rules; a HTTP-200 business code raises service.
 *
 * The fine-tune terminal set deliberately excludes UNKNOWN (1.x
 * finetune plane waits on SUCCEEDED/FAILED/CANCELED alone — the opposite
 * boundary of the async-task Jobs plane, where UNKNOWN is terminal).
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString, isNumber, optString, optErrorCode } from '../../core/json.js';
import { assertNoBusinessError } from '../../core/businessError.js';
import {
  flattenEnvelope,
  wrapProtocolErrors,
  pageFacts,
} from '../../core/pageEnvelope.js';
import { Page, type PageFactsInit } from '../../runtime/page.js';
import type { JobEvent } from '../jobEvents.js';

export const FINE_TUNES_PATH = '/fine-tunes';

export const FT_SUCCEEDED = 'SUCCEEDED';
export const FT_FAILED = 'FAILED';
export const FT_CANCELED = 'CANCELED';

const TERMINAL: ReadonlySet<string> = new Set([FT_SUCCEEDED, FT_FAILED, FT_CANCELED]);

/** One SSE frame of `/fine-tunes/{id}/stream`; same shape as deployment events. */
export type FineTuneEvent = JobEvent;

export interface FineTuneInit {
  jobId?: string;
  jobName?: string;
  status?: string;
  model?: string;
  baseModel?: string;
  finetunedModel?: string;
  trainingFileIds?: string[];
  validationFileIds?: string[];
  hyperParameters?: Record<string, unknown>;
  trainingType?: string;
  createdAt?: string;
  finishedAt?: string;
  userIdentity?: string;
  modifier?: string;
  creator?: string;
  group?: string;
  usage?: Record<string, unknown>;
  requestId?: string;
  code?: string;
  message?: string;
}

export class FineTune {
  jobId: string;
  status: string;
  jobName?: string;
  model?: string;
  baseModel?: string;
  /** Wire spells it `finetuned_model`; response-only `finetuned_output` aliases it. */
  finetunedModel?: string;
  trainingFileIds: string[];
  validationFileIds: string[];
  hyperParameters: Record<string, unknown>;
  trainingType?: string;
  /** Wire aliases: `created_at` / `create_time`. */
  createdAt?: string;
  /** Wire aliases: `finished_at` / `end_time`. */
  finishedAt?: string;
  userIdentity?: string;
  modifier?: string;
  creator?: string;
  group?: string;
  usage?: Record<string, unknown>;
  requestId?: string;
  code?: string;
  message?: string;
  /** Unknown wire keys pass through verbatim. */
  [wireKey: string]: unknown;

  constructor(init: FineTuneInit = {}) {
    this.jobId = init.jobId ?? '';
    this.status = init.status ?? '';
    this.trainingFileIds = init.trainingFileIds ?? [];
    this.validationFileIds = init.validationFileIds ?? [];
    this.hyperParameters = init.hyperParameters ?? {};
    for (const key of [
      'jobName', 'model', 'baseModel', 'finetunedModel', 'trainingType',
      'createdAt', 'finishedAt', 'userIdentity', 'modifier', 'creator',
      'group', 'usage', 'requestId', 'code', 'message',
    ] as const) {
      const value = init[key];
      if (value !== undefined) (this as Record<string, unknown>)[key] = value;
    }
  }

  /** Job spells the same identifier `task_id`. */
  get taskId(): string {
    return this.jobId;
  }

  get succeeded(): boolean {
    return this.status === FT_SUCCEEDED;
  }

  get finished(): boolean {
    return TERMINAL.has(this.status);
  }
}

export interface FineTuneListInit extends PageFactsInit {
  jobs: FineTune[];
  requestId?: string;
}

export class FineTuneList extends Page<FineTune> {
  requestId?: string;
  jobs: FineTune[];

  constructor(init: FineTuneListInit) {
    super(init);
    this.jobs = init.jobs;
    if (init.requestId !== undefined) this.requestId = init.requestId;
  }

  get items(): FineTune[] {
    return this.jobs;
  }
}

/** Training logs of one job; `content` is always a plain string. */
export interface JobLogs {
  jobId: string;
  content: string;
  requestId?: string;
  [wireKey: string]: unknown;
}

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

/** Wire keys consumed by the typed fields; the rest pass through. */
const CONSUMED: ReadonlySet<string> = new Set([
  'job_id', 'job_name', 'status', 'model', 'base_model',
  'finetuned_model', 'finetuned_output', 'training_file_ids',
  'validation_file_ids', 'hyper_parameters', 'training_type',
  'created_at', 'create_time', 'finished_at', 'end_time',
  'user_identity', 'modifier', 'creator', 'group', 'usage',
  'request_id', 'code', 'message',
]);

function stringList(raw: unknown): string[] {
  return Array.isArray(raw) ? raw.filter(isString) : [];
}

/** A bare token count normalizes to the usual usage object shape. */
function usageBag(raw: unknown): Record<string, unknown> | undefined {
  if (isNumber(raw)) return { total_tokens: Math.trunc(raw) };
  return isRecord(raw) ? raw : undefined;
}

function fineTuneFromFlat(flat: Record<string, unknown>): FineTune {
  const init: FineTuneInit = {
    jobId: optString(flat, 'job_id') ?? '',
    status: optString(flat, 'status') ?? '',
    trainingFileIds: stringList(flat['training_file_ids']),
    validationFileIds: stringList(flat['validation_file_ids']),
    hyperParameters: isRecord(flat['hyper_parameters']) ? flat['hyper_parameters'] : {},
  };
  const optional: Array<[keyof FineTuneInit, string[]]> = [
    ['jobName', ['job_name']],
    ['model', ['model']],
    ['baseModel', ['base_model']],
    ['finetunedModel', ['finetuned_model', 'finetuned_output']],
    ['trainingType', ['training_type']],
    ['createdAt', ['created_at', 'create_time']],
    ['finishedAt', ['finished_at', 'end_time']],
    ['userIdentity', ['user_identity']],
    ['modifier', ['modifier']],
    ['creator', ['creator']],
    ['group', ['group']],
    ['message', ['message']],
  ];
  for (const [field, aliases] of optional) {
    for (const alias of aliases) {
      const value = optString(flat, alias);
      if (value !== undefined) {
        (init as Record<string, unknown>)[field] = value;
        break;
      }
    }
  }
  const usage = usageBag(flat['usage']);
  if (usage !== undefined) init.usage = usage;
  const requestId = optString(flat, 'request_id');
  if (requestId !== undefined) init.requestId = requestId;
  const code = optErrorCode(flat, 'code');
  if (code !== undefined) init.code = code;
  const job = new FineTune(init);
  for (const [key, value] of Object.entries(flat)) {
    // Keys already on the instance/prototype stay untouched: a wire
    // "finished" must not hit the readonly getter and "__proto__" must
    // not replace the prototype (the anchor's extra storage tolerates both).
    if (!CONSUMED.has(key) && !(key in job)) job[key] = value;
  }
  return job;
}

/** create/get snapshot; a FAILED status without a business code is data. */
export function parseFineTune(payload: unknown, requestId?: string): FineTune {
  if (!isRecord(payload)) {
    throw protocolError('fine-tune body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const job = fineTuneFromFlat(flattenEnvelope(payload));
    if (job.requestId === undefined && requestId !== undefined) {
      job.requestId = requestId;
    }
    return job;
  });
}

/** One page of jobs; non-object entries drop (J1 jobs list precedent). */
export function parseFineTuneList(payload: unknown, requestId?: string): FineTuneList {
  if (!isRecord(payload)) {
    throw protocolError('fine-tune list body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const flat = flattenEnvelope(payload);
    const raw = flat['jobs'];
    const entries = Array.isArray(raw) ? raw.filter(isRecord) : [];
    const { pageNo, pageSize, totalCount } = pageFacts({ ...flat, jobs: entries }, 'jobs');
    const init: FineTuneListInit = {
      pageNo,
      pageSize,
      totalCount,
      jobs: entries.map(fineTuneFromFlat),
    };
    const rid = optString(flat, 'request_id') ?? requestId;
    if (rid !== undefined) init.requestId = rid;
    return new FineTuneList(init);
  });
}

/** Logs arrive as one string or an array of lines; both read as text. */
export function parseJobLogs(jobId: string, payload: unknown, requestId?: string): JobLogs {
  if (!isRecord(payload)) {
    throw protocolError('fine-tune logs body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const flat = flattenEnvelope(payload);
    const raw = flat['logs'];
    let content = '';
    if (isString(raw)) {
      content = raw;
    } else if (Array.isArray(raw)) {
      content = raw.map((item) => (item === null || item === undefined ? '' : String(item))).join('\n');
    }
    const logs: JobLogs = { jobId, content };
    for (const [key, value] of Object.entries(flat)) {
      if (key !== 'logs' && key !== 'request_id' && key !== '__proto__') logs[key] = value;
    }
    const rid = optString(flat, 'request_id') ?? requestId;
    if (rid !== undefined) logs.requestId = rid;
    return logs;
  });
}