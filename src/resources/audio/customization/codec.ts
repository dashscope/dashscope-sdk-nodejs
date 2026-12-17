/**
 * Audio customization codec (anchor resources/audio/customization.py).
 * Vocabularies, cloned voices and designed voices all ride one envelope
 * and parse through flatten_envelope: envelope keys win, null values
 * drop, unknown keys pass through. List items stay raw records (the
 * anchor types them List[Dict]); preview audio is a raw dict, never
 * the decoded SSE bytes API.
 */
import { DashScopeError } from '../../../core/errors.js';
import { isRecord, optString } from '../../../core/json.js';
import { flattenEnvelope, wrapProtocolErrors } from '../../../core/pageEnvelope.js';
import { audioRequestId, assertAudioBusinessError } from '../shared.js';

function customizationFlat(
  payload: unknown,
  headerId?: string,
): { flat: Record<string, unknown>; requestId?: string } {
  if (!isRecord(payload)) {
    throw new DashScopeError('customization body must be an object', {
      kind: 'protocol',
    });
  }
  const requestId = audioRequestId(payload, undefined, headerId);
  assertAudioBusinessError(payload, requestId);
  return { flat: flattenEnvelope(payload), requestId };
}

/** Typed camelCase fields; a wire key never shadows them, set or not. */
const TYPED_FIELDS: ReadonlySet<string> = new Set([
  'vocabularyId', 'vocabulary', 'vocabularies', 'voiceId', 'previewAudio',
  'voices', 'targetModel', 'voicePrompt', 'previewText', 'gmtCreate',
  'gmtModified', 'requestId',
]);

/** Unknown wire keys pass through; consumed, typed and "__proto__" never do. */
function passthrough(
  target: Record<string, unknown>,
  flat: Record<string, unknown>,
  consumed: ReadonlySet<string>,
): void {
  for (const [key, value] of Object.entries(flat)) {
    // A wire camelCase key must not overwrite a mapped field or the
    // resolved requestId (the anchor keeps extras in a separate bag).
    if (
      !consumed.has(key) && !TYPED_FIELDS.has(key) &&
      key !== '__proto__' && !(key in target)
    ) {
      target[key] = value;
    }
  }
}

/** First array among the alias keys; a drifted list reads as empty. */
function aliasList(flat: Record<string, unknown>, keys: string[]): Record<string, unknown>[] {
  for (const key of keys) {
    const value = flat[key];
    if (Array.isArray(value)) return value.filter(isRecord);
  }
  return [];
}

function recordBag(value: unknown): Record<string, unknown> | undefined {
  return isRecord(value) ? value : undefined;
}

export interface Vocabulary {
  vocabularyId?: string;
  vocabulary?: Record<string, unknown>[];
  requestId?: string;
  [wireKey: string]: unknown;
}

const VOCABULARY_CONSUMED: ReadonlySet<string> = new Set([
  'vocabulary_id', 'vocabulary', 'request_id',
]);

export function parseVocabulary(payload: unknown, headerId?: string): Vocabulary {
  return wrapProtocolErrors(() => {
    const { flat, requestId } = customizationFlat(payload, headerId);
    const result: Vocabulary = {};
    const id = optString(flat, 'vocabulary_id');
    if (id !== undefined) result.vocabularyId = id;
    const vocabulary = flat['vocabulary'];
    if (Array.isArray(vocabulary)) result.vocabulary = vocabulary.filter(isRecord);
    if (requestId !== undefined) result.requestId = requestId;
    passthrough(result, flat, VOCABULARY_CONSUMED);
    return result;
  });
}

export interface VocabularyList {
  /** Wire aliases: `vocabularies` / `vocabulary_list`. */
  vocabularies: Record<string, unknown>[];
  requestId?: string;
  [wireKey: string]: unknown;
}

const VOCABULARY_LIST_CONSUMED: ReadonlySet<string> = new Set([
  'vocabularies', 'vocabulary_list', 'request_id',
]);

export function parseVocabularyList(payload: unknown, headerId?: string): VocabularyList {
  return wrapProtocolErrors(() => {
    const { flat, requestId } = customizationFlat(payload, headerId);
    const result: VocabularyList = {
      vocabularies: aliasList(flat, ['vocabularies', 'vocabulary_list']),
    };
    if (requestId !== undefined) result.requestId = requestId;
    passthrough(result, flat, VOCABULARY_LIST_CONSUMED);
    return result;
  });
}

export interface Voice {
  voiceId?: string;
  status?: string;
  previewAudio?: Record<string, unknown>;
  requestId?: string;
  [wireKey: string]: unknown;
}

const VOICE_CONSUMED: ReadonlySet<string> = new Set([
  'voice_id', 'status', 'preview_audio', 'request_id',
]);

export function parseVoice(payload: unknown, headerId?: string): Voice {
  return wrapProtocolErrors(() => {
    const { flat, requestId } = customizationFlat(payload, headerId);
    const result: Voice = {};
    const id = optString(flat, 'voice_id');
    if (id !== undefined) result.voiceId = id;
    const status = optString(flat, 'status');
    if (status !== undefined) result.status = status;
    const preview = recordBag(flat['preview_audio']);
    if (preview !== undefined) result.previewAudio = preview;
    if (requestId !== undefined) result.requestId = requestId;
    passthrough(result, flat, VOICE_CONSUMED);
    return result;
  });
}

export interface VoiceList {
  /** Wire aliases: `voices` / `voice_list`. */
  voices: Record<string, unknown>[];
  requestId?: string;
  [wireKey: string]: unknown;
}

const VOICE_LIST_CONSUMED: ReadonlySet<string> = new Set([
  'voices', 'voice_list', 'request_id',
]);

export function parseVoiceList(payload: unknown, headerId?: string): VoiceList {
  return wrapProtocolErrors(() => {
    const { flat, requestId } = customizationFlat(payload, headerId);
    const result: VoiceList = { voices: aliasList(flat, ['voices', 'voice_list']) };
    if (requestId !== undefined) result.requestId = requestId;
    passthrough(result, flat, VOICE_LIST_CONSUMED);
    return result;
  });
}

/** One designed voice: the same registry entry plus its design texts. */
export interface DesignedVoice {
  voiceId?: string;
  status?: string;
  previewAudio?: Record<string, unknown>;
  targetModel?: string;
  voicePrompt?: string;
  previewText?: string;
  gmtCreate?: string;
  gmtModified?: string;
  requestId?: string;
  [wireKey: string]: unknown;
}

const DESIGNED_VOICE_CONSUMED: ReadonlySet<string> = new Set([
  'voice_id', 'status', 'preview_audio', 'target_model', 'voice_prompt',
  'preview_text', 'gmt_create', 'gmt_modified', 'request_id',
]);

export function parseDesignedVoice(payload: unknown, headerId?: string): DesignedVoice {
  return wrapProtocolErrors(() => {
    const { flat, requestId } = customizationFlat(payload, headerId);
    const result: DesignedVoice = {};
    for (const [field, key] of [
      ['voiceId', 'voice_id'],
      ['status', 'status'],
      ['targetModel', 'target_model'],
      ['voicePrompt', 'voice_prompt'],
      ['previewText', 'preview_text'],
      ['gmtCreate', 'gmt_create'],
      ['gmtModified', 'gmt_modified'],
    ] as const) {
      const value = optString(flat, key);
      if (value !== undefined) result[field] = value;
    }
    const preview = recordBag(flat['preview_audio']);
    if (preview !== undefined) result.previewAudio = preview;
    if (requestId !== undefined) result.requestId = requestId;
    passthrough(result, flat, DESIGNED_VOICE_CONSUMED);
    return result;
  });
}

export interface DesignedVoiceList {
  /** Wire aliases: `voices` / `voice_list`; includes cloned voices too. */
  voices: Record<string, unknown>[];
  requestId?: string;
  [wireKey: string]: unknown;
}

export function parseDesignedVoiceList(payload: unknown, headerId?: string): DesignedVoiceList {
  return wrapProtocolErrors(() => {
    const { flat, requestId } = customizationFlat(payload, headerId);
    const result: DesignedVoiceList = { voices: aliasList(flat, ['voices', 'voice_list']) };
    if (requestId !== undefined) result.requestId = requestId;
    passthrough(result, flat, VOICE_LIST_CONSUMED);
    return result;
  });
}