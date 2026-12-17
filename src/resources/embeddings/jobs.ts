/**
 * Batch embedding jobs: `client.embeddings.jobs` (anchor
 * resources/embeddings.py EmbeddingJobs). A thin facade over the Jobs
 * runtime on the text-embedding batch service; create submits one file
 * whose lines are the texts (singular `fileUrl`, unlike asr's file_urls).
 */
import { isRecord, isString } from '../../core/json.js';
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import { invalidRequest } from '../../core/validate.js';
import {
  Jobs,
  type JobsClock,
  type JobsListInput,
  type WaitOptions,
} from '../../runtime/jobs/index.js';
import type { Job, JobList } from '../../runtime/jobs/codec.js';

/** The async submit path segment of the text-embedding service. */
export const BATCH_EMBEDDING_SERVICE = 'embeddings/text-embedding/text-embedding';

export interface EmbeddingJobCreateInput {
  model: string;
  /** Exactly one file; its lines are the texts to embed. */
  fileUrl: string;
  /** Merged into parameters as `text_type` when set. */
  textType?: string;
  parameters?: Record<string, unknown>;
}

export class EmbeddingJobs {
  #jobs: Jobs;

  constructor(port: RequestPort, clock?: JobsClock) {
    this.#jobs = new Jobs(port, BATCH_EMBEDDING_SERVICE, 'embeddings', clock);
  }

  /** Submit a batch task; returns immediately with a PENDING/RUNNING Job. */
  async create(input: EmbeddingJobCreateInput, options?: RequestOptions): Promise<Job> {
    if (!isRecord(input) || !isString(input.fileUrl) || input.fileUrl === '') {
      throw invalidRequest('fileUrl must be a non-empty string');
    }
    if (input.textType !== undefined && input.textType !== null && !isString(input.textType)) {
      throw invalidRequest('textType must be a string');
    }
    if (input.parameters !== undefined && input.parameters !== null && !isRecord(input.parameters)) {
      throw invalidRequest('parameters must be an object');
    }
    const merged: Record<string, unknown> = { ...(input.parameters ?? {}) };
    if (input.textType !== undefined && input.textType !== null) {
      merged['text_type'] = input.textType;
    }
    return this.#jobs.create(
      {
        model: input.model,
        input: { url: input.fileUrl },
        // An empty merged bag stays off the wire (anchor `merged or None`).
        ...(Object.keys(merged).length > 0 ? { parameters: merged } : {}),
      },
      options,
    );
  }

  /** Fetch one task snapshot; a FAILED status raises service. */
  fetch(taskId: string, options?: RequestOptions): Promise<Job> {
    return this.#jobs.fetch(taskId, options);
  }

  /** Cancel a PENDING task (POST /tasks/{task_id}/cancel). */
  cancel(taskId: string, options?: RequestOptions): Promise<Job> {
    return this.#jobs.cancel(taskId, options);
  }

  /** List async tasks (GET /tasks); filters ride along on traversal. */
  list(input: JobsListInput = {}, options?: RequestOptions): Promise<JobList> {
    return this.#jobs.list(input, options);
  }

  /** Poll with exponential backoff until the task finishes. */
  wait(job: Job | string, options?: WaitOptions): Promise<Job> {
    return this.#jobs.wait(job, options);
  }
}