/**
 * Phrases resource: `client.audio.phrases` (anchor resources/audio/
 * phrases.py). A compile job in disguise: create/update POST
 * `/fine-tunes` with `training_type=compile_asr_phrase` and an empty
 * file set; get/list/delete hit `/fine-tunes/outputs`. The compiled
 * `finetuned_output` is the resource id `asr.recognize` consumes as
 * `phrase_id`; `job_id` only identifies the compile job.
 */
import type { RequestPort } from '../../../core/request.js';
import type { RequestOptions } from '../../../config/options.js';
import { isRecord, isString } from '../../../core/json.js';
import { invalidRequest, positiveInt } from '../../../core/validate.js';
import { parseJobStatus, type JobStatus } from '../../../core/jobStatus.js';
import { audioJson, audioRequestId, requireAudioId } from '../shared.js';
import { parsePhrase, parsePhraseList, type Phrase, type PhraseList } from './codec.js';

export const PHRASES_CREATE_PATH = '/fine-tunes';
export const PHRASES_OUTPUTS_PATH = '/fine-tunes/outputs';
export const PHRASES_TRAINING_TYPE = 'compile_asr_phrase';

export interface PhraseCreateInput {
  model: string;
  /** The hot-word table; an empty object is rejected locally. */
  phrases: Record<string, unknown>;
  /** Defaults to `compile_asr_phrase`. */
  trainingType?: string;
}

export interface PhrasesListInput {
  pageNo?: number;
  pageSize?: number;
}

function compileBody(input: PhraseCreateInput): Record<string, unknown> {
  if (!isRecord(input) || !isString(input.model) || input.model === '') {
    throw invalidRequest('model must be a non-empty string');
  }
  if (!isRecord(input.phrases) || Object.keys(input.phrases).length === 0) {
    throw invalidRequest('phrases must be a non-empty object');
  }
  if (
    input.trainingType !== undefined &&
    input.trainingType !== null &&
    !isString(input.trainingType)
  ) {
    throw invalidRequest('trainingType must be a string');
  }
  return {
    model: input.model,
    training_file_ids: [],
    validation_file_ids: [],
    training_type:
      input.trainingType !== undefined && input.trainingType !== null
        ? input.trainingType
        : PHRASES_TRAINING_TYPE,
    hyper_parameters: { phrase_list: input.phrases },
  };
}

function outputPath(phraseId: string): string {
  return `${PHRASES_OUTPUTS_PATH}/${encodeURIComponent(phraseId)}`;
}

export class Phrases {
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
  }

  /** Compile a new phrase set; the result carries phraseId. */
  async create(input: PhraseCreateInput, options?: RequestOptions): Promise<Phrase> {
    const response = await audioJson(
      this.#port,
      {
        route: 'native',
        method: 'POST',
        path: PHRASES_CREATE_PATH,
        body: compileBody(input),
        responseMode: 'json',
        // Buffered JSON body: the retry budget may replay the submit.
        retryable: true,
        module: 'audio',
      },
      options,
    );
    return parsePhrase(response.body, response.requestId);
  }

  /** Recompile the phrase set behind phraseId. */
  async update(
    phraseId: string,
    input: PhraseCreateInput,
    options?: RequestOptions,
  ): Promise<Phrase> {
    requireAudioId(phraseId, 'phrase_id');
    const body = compileBody(input);
    body['finetuned_output'] = phraseId;
    const response = await audioJson(
      this.#port,
      {
        route: 'native',
        method: 'POST',
        path: PHRASES_CREATE_PATH,
        body,
        responseMode: 'json',
        retryable: true,
        module: 'audio',
      },
      options,
    );
    return parsePhrase(response.body, response.requestId);
  }

  /** Fetch one compiled phrase set. */
  async get(phraseId: string, options?: RequestOptions): Promise<Phrase> {
    requireAudioId(phraseId, 'phrase_id');
    const response = await audioJson(
      this.#port,
      {
        route: 'native',
        method: 'GET',
        path: outputPath(phraseId),
        responseMode: 'json',
        retryable: true,
        module: 'audio',
      },
      options,
    );
    return parsePhrase(response.body, response.requestId);
  }

  /** List compiled phrase sets; pages walk via nextPage()/iterPages(). */
  async list(input: PhrasesListInput = {}, options?: RequestOptions): Promise<PhraseList> {
    if (!isRecord(input)) {
      throw invalidRequest('list input must be an object');
    }
    const pageNo = input.pageNo === undefined ? 1 : positiveInt(input.pageNo, 'pageNo');
    const pageSize = input.pageSize === undefined ? 10 : positiveInt(input.pageSize, 'pageSize');
    const response = await audioJson(
      this.#port,
      {
        route: 'native',
        method: 'GET',
        path: PHRASES_OUTPUTS_PATH,
        query: { page_no: String(pageNo), page_size: String(pageSize) },
        responseMode: 'json',
        retryable: true,
        module: 'audio',
      },
      options,
    );
    return parsePhraseList(response.body, response.requestId).bindPagination(
      (nextNo, nextSize) => this.list({ pageNo: nextNo, pageSize: nextSize }, options),
      pageNo,
      pageSize,
    );
  }

  /** Delete one compiled phrase set. */
  async delete(phraseId: string, options?: RequestOptions): Promise<JobStatus> {
    requireAudioId(phraseId, 'phrase_id');
    const response = await audioJson(
      this.#port,
      {
        route: 'native',
        method: 'DELETE',
        path: outputPath(phraseId),
        responseMode: 'json',
        retryable: true,
        module: 'audio',
      },
      options,
    );
    return parseJobStatus(
      response.body,
      audioRequestId(response.body, undefined, response.requestId),
    );
  }
}