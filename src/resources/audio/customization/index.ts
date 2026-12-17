/**
 * Audio customization management plane (anchor resources/audio/
 * customization.py): `client.audio.vocabularies` (asr hot-word tables),
 * `client.audio.voices` (voice cloning) and `client.audio.voiceDesign`
 * (voices described in words). All three POST one envelope —
 * `{model, input: {action, ...}, parameters?}` — to the asr or tts
 * customization path. Cloning and design share one registry, one
 * voice_id space and one quota; only create differs.
 *
 * The action word is appended after the caller's fields, so extraInput
 * can never rewrite a create into a delete. 1.x retried inside these
 * services; v2 leaves replay to the transport's retry budget.
 */
import type { JsonResponse, RequestPort } from '../../../core/request.js';
import type { RequestOptions } from '../../../config/options.js';
import { isRecord, isString, isNumber } from '../../../core/json.js';
import { invalidRequest } from '../../../core/validate.js';
import { parseJobStatus, type JobStatus } from '../../../core/jobStatus.js';
import { audioJson, audioRequestId, requireAudioId } from '../shared.js';
import {
  parseVocabulary,
  parseVocabularyList,
  parseVoice,
  parseVoiceList,
  parseDesignedVoice,
  parseDesignedVoiceList,
  type Vocabulary,
  type VocabularyList,
  type Voice,
  type VoiceList,
  type DesignedVoice,
  type DesignedVoiceList,
} from './codec.js';

export const VOCABULARIES_PATH = '/services/audio/asr/customization';
export const VOICES_PATH = '/services/audio/tts/customization';
export const VOCABULARIES_DEFAULT_MODEL = 'speech-biasing';
export const VOICES_DEFAULT_MODEL = 'voice-enrollment';

/** Per-call envelope overrides shared by every customization action. */
export interface CustomizationCallInput {
  /** Defaults to the resource's model (speech-biasing / voice-enrollment). */
  model?: string;
  /** Sent only when provided; an explicit {} still goes on the wire. */
  parameters?: Record<string, unknown>;
}

export interface CustomizationListInput extends CustomizationCallInput {
  /** Empty prefix is omitted; zero page offsets are preserved. */
  prefix?: string;
  pageIndex?: number;
  pageSize?: number;
}

function validateCallInput(input: CustomizationCallInput): void {
  if (!isRecord(input)) {
    throw invalidRequest('input must be an object');
  }
  if (input.model !== undefined && input.model !== null && !isString(input.model)) {
    throw invalidRequest('model must be a string');
  }
  if (
    input.parameters !== undefined &&
    input.parameters !== null &&
    !isRecord(input.parameters)
  ) {
    throw invalidRequest('parameters must be an object');
  }
}

function nonNegativeInt(value: unknown, name: string, fallback: number): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw invalidRequest(`${name} must be a non-negative integer`);
  }
  return value;
}

function listFields(input: CustomizationListInput): Record<string, unknown> {
  const fields: Record<string, unknown> = {
    page_index: nonNegativeInt(input.pageIndex, 'pageIndex', 0),
    page_size: nonNegativeInt(input.pageSize, 'pageSize', 10),
  };
  if (input.prefix !== undefined && input.prefix !== null) {
    if (!isString(input.prefix)) {
      throw invalidRequest('prefix must be a string');
    }
    if (input.prefix !== '') fields['prefix'] = input.prefix;
  }
  return fields;
}

function requireString(value: unknown, name: string): string {
  if (!isString(value)) {
    throw invalidRequest(`${name} must be a string`);
  }
  return value;
}

function stringArray(value: unknown, name: string): string[] {
  if (!Array.isArray(value) || value.some((item) => !isString(item))) {
    throw invalidRequest(`${name} must be an array of strings`);
  }
  return value as string[];
}

/** Shared POST helper for the customization envelope. */
abstract class CustomizationBase {
  #port: RequestPort;
  #path: string;
  #defaultModel: string;

  constructor(port: RequestPort, path: string, defaultModel: string) {
    this.#port = port;
    this.#path = path;
    this.#defaultModel = defaultModel;
  }

  protected async call(
    action: string,
    fields: Record<string, unknown>,
    input: CustomizationCallInput,
    options?: RequestOptions,
  ): Promise<JsonResponse> {
    validateCallInput(input);
    const body: Record<string, unknown> = {
      // Python `model or DEFAULT`: an empty string falls back too.
      model: isString(input.model) && input.model !== '' ? input.model : this.#defaultModel,
      // The action word lands last: extraInput cannot rewrite it.
      input: { ...fields, action },
    };
    if (input.parameters !== undefined && input.parameters !== null) {
      body['parameters'] = input.parameters;
    }
    return audioJson(
      this.#port,
      {
        route: 'native',
        method: 'POST',
        path: this.#path,
        body,
        responseMode: 'json',
        // Buffered JSON body: the retry budget may replay the action.
        retryable: true,
        module: 'audio',
      },
      options,
    );
  }

  protected jobStatus(response: JsonResponse): JobStatus {
    return parseJobStatus(
      response.body,
      audioRequestId(response.body, undefined, response.requestId),
    );
  }
}

export interface VocabularyCreateInput extends CustomizationCallInput {
  targetModel: string;
  prefix: string;
  vocabulary: Record<string, unknown>[];
}

/** `client.audio.vocabularies` — asr hot-word tables. */
export class Vocabularies extends CustomizationBase {
  constructor(port: RequestPort) {
    super(port, VOCABULARIES_PATH, VOCABULARIES_DEFAULT_MODEL);
  }

  /** Create a table; the result carries vocabularyId. */
  async create(input: VocabularyCreateInput, options?: RequestOptions): Promise<Vocabulary> {
    const targetModel = requireString(input.targetModel, 'targetModel');
    const prefix = requireString(input.prefix, 'prefix');
    if (!Array.isArray(input.vocabulary) || input.vocabulary.some((item) => !isRecord(item))) {
      throw invalidRequest('vocabulary must be an array of objects');
    }
    const response = await this.call(
      'create_vocabulary',
      { target_model: targetModel, prefix, vocabulary: input.vocabulary },
      input,
      options,
    );
    return parseVocabulary(response.body, response.requestId);
  }

  /** List tables, optionally narrowed to one prefix. */
  async list(
    input: CustomizationListInput = {},
    options?: RequestOptions,
  ): Promise<VocabularyList> {
    const response = await this.call('list_vocabulary', listFields(input), input, options);
    return parseVocabularyList(response.body, response.requestId);
  }

  /** Fetch one table's contents. */
  async get(vocabularyId: string, options?: RequestOptions): Promise<Vocabulary> {
    requireAudioId(vocabularyId, 'vocabulary_id');
    const response = await this.call(
      'query_vocabulary',
      { vocabulary_id: vocabularyId },
      {},
      options,
    );
    return parseVocabulary(response.body, response.requestId);
  }

  /** Replace one table's contents. */
  async update(
    vocabularyId: string,
    input: { vocabulary: Record<string, unknown>[] } & CustomizationCallInput,
    options?: RequestOptions,
  ): Promise<JobStatus> {
    requireAudioId(vocabularyId, 'vocabulary_id');
    if (!Array.isArray(input.vocabulary) || input.vocabulary.some((item) => !isRecord(item))) {
      throw invalidRequest('vocabulary must be an array of objects');
    }
    const response = await this.call(
      'update_vocabulary',
      { vocabulary_id: vocabularyId, vocabulary: input.vocabulary },
      input,
      options,
    );
    return this.jobStatus(response);
  }

  /** Delete one table. */
  async delete(vocabularyId: string, options?: RequestOptions): Promise<JobStatus> {
    requireAudioId(vocabularyId, 'vocabulary_id');
    const response = await this.call(
      'delete_vocabulary',
      { vocabulary_id: vocabularyId },
      {},
      options,
    );
    return this.jobStatus(response);
  }
}

export interface VoiceCreateInput extends CustomizationCallInput {
  targetModel: string;
  prefix: string;
  /** Legacy sample URL; exactly one of url / audio. */
  url?: string;
  /** Data URI / URL sample; exactly one of url / audio. */
  audio?: string;
  languageHints?: string[];
  maxPromptAudioLength?: number;
  extraInput?: Record<string, unknown>;
}

/** `client.audio.voices` — voice cloning from an audio sample. */
export class Voices extends CustomizationBase {
  constructor(port: RequestPort) {
    super(port, VOICES_PATH, VOICES_DEFAULT_MODEL);
  }

  /** Clone a voice; the result carries voiceId. */
  async create(input: VoiceCreateInput, options?: RequestOptions): Promise<Voice> {
    const targetModel = requireString(input.targetModel, 'targetModel');
    const prefix = requireString(input.prefix, 'prefix');
    const hasAudio = input.audio !== undefined && input.audio !== null;
    const hasUrl = input.url !== undefined && input.url !== null;
    if (hasAudio === hasUrl) {
      throw invalidRequest('provide exactly one of audio or url');
    }
    if (hasAudio && (!isString(input.audio) || input.audio.trim() === '')) {
      throw invalidRequest('audio must be a non-empty string');
    }
    if (hasUrl) requireString(input.url, 'url');
    if (input.extraInput !== undefined && input.extraInput !== null && !isRecord(input.extraInput)) {
      throw invalidRequest('extraInput must be an object');
    }
    const fields: Record<string, unknown> = { ...input.extraInput };
    // Named arguments win over the extraInput escape hatch.
    fields['target_model'] = targetModel;
    fields['prefix'] = prefix;
    if (hasAudio) {
      delete fields['url'];
      fields['audio'] = input.audio;
    } else {
      delete fields['audio'];
      fields['url'] = input.url;
    }
    if (input.languageHints !== undefined && input.languageHints !== null) {
      fields['language_hints'] = stringArray(input.languageHints, 'languageHints');
    }
    if (input.maxPromptAudioLength !== undefined && input.maxPromptAudioLength !== null) {
      if (!isNumber(input.maxPromptAudioLength)) {
        throw invalidRequest('maxPromptAudioLength must be a number');
      }
      fields['max_prompt_audio_length'] = input.maxPromptAudioLength;
    }
    const response = await this.call('create_voice', fields, input, options);
    return parseVoice(response.body, response.requestId);
  }

  /** List cloned voices, optionally narrowed to one prefix. */
  async list(input: CustomizationListInput = {}, options?: RequestOptions): Promise<VoiceList> {
    const response = await this.call('list_voice', listFields(input), input, options);
    return parseVoiceList(response.body, response.requestId);
  }

  /** Fetch one voice's details. */
  async get(voiceId: string, options?: RequestOptions): Promise<Voice> {
    requireAudioId(voiceId, 'voice_id');
    const response = await this.call('query_voice', { voice_id: voiceId }, {}, options);
    return parseVoice(response.body, response.requestId);
  }

  /** Re-clone one voice from the audio at url. */
  async update(
    voiceId: string,
    input: { url: string } & CustomizationCallInput,
    options?: RequestOptions,
  ): Promise<JobStatus> {
    requireAudioId(voiceId, 'voice_id');
    const url = requireString(input.url, 'url');
    const response = await this.call(
      'update_voice',
      { voice_id: voiceId, url },
      input,
      options,
    );
    return this.jobStatus(response);
  }

  /** Delete one cloned voice. */
  async delete(voiceId: string, options?: RequestOptions): Promise<JobStatus> {
    requireAudioId(voiceId, 'voice_id');
    const response = await this.call('delete_voice', { voice_id: voiceId }, {}, options);
    return this.jobStatus(response);
  }
}

export interface VoiceDesignCreateInput extends CustomizationCallInput {
  targetModel: string;
  prefix: string;
  voicePrompt: string;
  previewText: string;
  languageHints?: string[];
  extraInput?: Record<string, unknown>;
}

/**
 * `client.audio.voiceDesign` — voices described in words, not audio.
 * Shares the voice-enrollment registry with Voices: same path, model,
 * action words and quota; list returns cloned voices as well. No update.
 */
export class VoiceDesign extends CustomizationBase {
  constructor(port: RequestPort) {
    super(port, VOICES_PATH, VOICES_DEFAULT_MODEL);
  }

  /** Design a voice from a text prompt; carries voiceId + preview. */
  async create(input: VoiceDesignCreateInput, options?: RequestOptions): Promise<DesignedVoice> {
    const targetModel = requireString(input.targetModel, 'targetModel');
    const prefix = requireString(input.prefix, 'prefix');
    const voicePrompt = requireString(input.voicePrompt, 'voicePrompt');
    const previewText = requireString(input.previewText, 'previewText');
    if (input.extraInput !== undefined && input.extraInput !== null && !isRecord(input.extraInput)) {
      throw invalidRequest('extraInput must be an object');
    }
    const fields: Record<string, unknown> = { ...input.extraInput };
    fields['target_model'] = targetModel;
    fields['prefix'] = prefix;
    fields['voice_prompt'] = voicePrompt;
    fields['preview_text'] = previewText;
    if (input.languageHints !== undefined && input.languageHints !== null) {
      fields['language_hints'] = stringArray(input.languageHints, 'languageHints');
    }
    const response = await this.call('create_voice', fields, input, options);
    return parseDesignedVoice(response.body, response.requestId);
  }

  /** List voices (designed and cloned), optionally narrowed to one prefix. */
  async list(
    input: CustomizationListInput = {},
    options?: RequestOptions,
  ): Promise<DesignedVoiceList> {
    const response = await this.call('list_voice', listFields(input), input, options);
    return parseDesignedVoiceList(response.body, response.requestId);
  }

  /** Fetch one voice's details, including its review status. */
  async get(voiceId: string, options?: RequestOptions): Promise<DesignedVoice> {
    requireAudioId(voiceId, 'voice_id');
    const response = await this.call('query_voice', { voice_id: voiceId }, {}, options);
    return parseDesignedVoice(response.body, response.requestId);
  }

  /** Delete one designed voice, freeing its quota. */
  async delete(voiceId: string, options?: RequestOptions): Promise<JobStatus> {
    requireAudioId(voiceId, 'voice_id');
    const response = await this.call('delete_voice', { voice_id: voiceId }, {}, options);
    return this.jobStatus(response);
  }
}