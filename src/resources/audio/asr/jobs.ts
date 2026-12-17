/**
 * Batch file-transcription jobs: `client.audio.asr.jobs` (anchor
 * resources/audio/asr.py TranscriptionJobs). A thin facade over the Jobs
 * runtime on the transcription service. Unlike embeddings.jobs, an
 * empty parameters bag still rides the wire (`{} if None`), and a
 * phrase id rides as top-level `resources`, never inside parameters.
 */
import { DashScopeError } from '../../../core/errors.js';
import { isRecord, isString } from '../../../core/json.js';
import { pythonTruthy } from '../../../core/pageEnvelope.js';
import type { RequestPort } from '../../../core/request.js';
import type { RequestOptions } from '../../../config/options.js';
import { invalidRequest } from '../../../core/validate.js';
import {
  Jobs,
  type JobsClock,
  type WaitOptions,
} from '../../../runtime/jobs/index.js';
import { JOB_FAILED, type Job } from '../../../runtime/jobs/codec.js';

/** The async submit path segment of the transcription service. */
export const TRANSCRIPTION_SERVICE = 'audio/asr/transcription';

export interface TranscriptionJobCreateInput {
  model: string;
  /** One or more audio file URLs; an empty list is rejected locally. */
  fileUrls: string[];
  /** Sent as-is; an empty object still rides the wire (anchor parity). */
  parameters?: Record<string, unknown>;
  /** Hot-phrase id; rides as top-level resources on the submit body. */
  phraseId?: string;
}

/**
 * Anchor _phrase_resources: a falsy id carries no resources; otherwise
 * one asr_phrase entry. Shared by the batch and realtime planes.
 */
export function phraseResources(
  phraseId: string | undefined,
): Record<string, unknown>[] | undefined {
  if (!pythonTruthy(phraseId)) return undefined;
  return [{ resource_id: phraseId, resource_type: 'asr_phrase' }];
}

export class TranscriptionJobs {
  #jobs: Jobs;

  constructor(port: RequestPort, clock?: JobsClock) {
    this.#jobs = new Jobs(port, TRANSCRIPTION_SERVICE, 'audio', clock);
  }

  /** Submit a batch task; returns immediately with a PENDING/RUNNING Job. */
  async create(input: TranscriptionJobCreateInput, options?: RequestOptions): Promise<Job> {
    if (!isRecord(input) || !isString(input.model) || input.model === '') {
      throw invalidRequest('model must be a non-empty string');
    }
    if (!Array.isArray(input.fileUrls) || input.fileUrls.length === 0) {
      throw invalidRequest('fileUrls must not be empty');
    }
    if (input.fileUrls.some((url) => !isString(url))) {
      throw invalidRequest('fileUrls must be a list of strings');
    }
    if (input.parameters !== undefined && input.parameters !== null && !isRecord(input.parameters)) {
      throw invalidRequest('parameters must be an object');
    }
    const resources = phraseResources(input.phraseId);
    return this.#jobs.create(
      {
        model: input.model,
        input: { file_urls: [...input.fileUrls] },
        // Anchor `{} if parameters is None else parameters`: the empty
        // bag is sent, unlike embeddings.jobs' `merged or None`.
        parameters: input.parameters ?? {},
        ...(resources !== undefined ? { resources } : {}),
      },
      options,
    );
  }

  /** Fetch one task snapshot; a FAILED status raises service. */
  fetch(taskId: string, options?: RequestOptions): Promise<Job> {
    return this.#jobs.fetch(taskId, options);
  }

  /**
   * Poll with exponential backoff until the task finishes. ASR applies
   * its error contract even to caller-supplied terminal snapshots
   * (anchor _check_terminal): a FAILED snapshot raises service here,
   * while the shared Jobs runtime returns it as data.
   */
  async wait(job: Job | string, options?: WaitOptions): Promise<Job> {
    const final = await this.#jobs.wait(job, options);
    if (final.status === JOB_FAILED) {
      throw new DashScopeError(final.message || `task ${final.taskId} failed`, {
        kind: 'service',
        status: 200,
        ...(final.code !== undefined ? { code: final.code } : {}),
        ...(final.requestId !== undefined ? { requestId: final.requestId } : {}),
        // The body stays the job snapshot; headers are transport metadata.
        body: { ...final },
      });
    }
    return final;
  }
}