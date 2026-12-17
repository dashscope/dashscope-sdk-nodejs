/**
 * HTTP TTS codec (anchor resources/audio/http_tts.py). One envelope for
 * both families: qwen-audio / cosyvoice answer on the SpeechSynthesizer
 * path, the qwen-tts family on multimodal-generation. Non-streaming
 * results carry a URL reference; streaming parts carry base64-decoded
 * audio bytes and, on the closing part, the whole-audio URL.
 *
 * Request-id precedence is audio-local: a synthesis reads body then
 * output then header; a chunk reads the body top level then the header
 * only (the anchor parses chunks without the envelope injection).
 */
import { DashScopeError } from '../../../core/errors.js';
import { isRecord, isString, isNumber } from '../../../core/json.js';
import { pythonTruthy, wrapProtocolErrors } from '../../../core/pageEnvelope.js';
import {
  audioRequestId,
  assertAudioBusinessError,
  nonEmptyString,
} from '../shared.js';

export const TTS_DEFAULT_PATH = '/services/audio/tts/SpeechSynthesizer';
export const TTS_QWEN_PATH = '/services/aigc/multimodal-generation/generation';

/** qwen-audio- is checked first: it also starts with "qwen". */
export function ttsPathFor(model: string): string {
  if (model.startsWith('qwen-audio-')) return TTS_DEFAULT_PATH;
  if (model.startsWith('qwen')) return TTS_QWEN_PATH;
  return TTS_DEFAULT_PATH;
}

export interface SynthesisBodyInput {
  text: string;
  model: string;
  voice: string;
  format?: string;
  sampleRate?: number;
  languageType?: string;
  parameters?: Record<string, unknown>;
  extraInput?: Record<string, unknown>;
}

/** Named arguments win over the extraInput escape hatch. */
export function buildSynthesisBody(input: SynthesisBodyInput): Record<string, unknown> {
  const wireInput: Record<string, unknown> = { ...input.extraInput };
  wireInput['text'] = input.text;
  wireInput['voice'] = input.voice;
  if (input.format !== undefined) wireInput['format'] = input.format;
  if (input.sampleRate !== undefined) wireInput['sample_rate'] = input.sampleRate;
  if (input.languageType !== undefined) wireInput['language_type'] = input.languageType;
  const body: Record<string, unknown> = { model: input.model, input: wireInput };
  if (input.parameters !== undefined) body['parameters'] = input.parameters;
  return body;
}

function audioBag(output: Record<string, unknown>): Record<string, unknown> {
  const audio = output['audio'];
  return isRecord(audio) ? audio : {};
}

function usageBag(body: Record<string, unknown>): Record<string, unknown> | undefined {
  const usage = body['usage'];
  return isRecord(usage) ? usage : undefined;
}

export interface HttpSynthesisInit {
  output?: Record<string, unknown>;
  usage?: Record<string, unknown>;
  requestId?: string;
}

/** Non-streaming result: a URL reference to the rendered audio. */
export class HttpSynthesis {
  output: Record<string, unknown>;
  usage?: Record<string, unknown>;
  requestId?: string;
  /** Unknown wire keys pass through verbatim. */
  [wireKey: string]: unknown;

  constructor(init: HttpSynthesisInit = {}) {
    this.output = init.output ?? {};
    if (init.usage !== undefined) this.usage = init.usage;
    if (init.requestId !== undefined) this.requestId = init.requestId;
  }

  /** Temporary URL of the rendered audio. */
  get audioUrl(): string | undefined {
    const url = audioBag(this.output)['url'];
    return isString(url) ? url : undefined;
  }

  get audioId(): string | undefined {
    const id = audioBag(this.output)['id'];
    return isString(id) ? id : undefined;
  }

  /** Expiry timestamp of audioUrl. */
  get expiresAt(): number | undefined {
    const expires = audioBag(this.output)['expires_at'];
    return isNumber(expires) ? expires : undefined;
  }
}

const SYNTHESIS_CONSUMED: ReadonlySet<string> = new Set([
  'output', 'usage', 'request_id',
]);

/** One-shot envelope; a HTTP-200 business code raises service. */
export function parseSynthesis(payload: unknown, headerId?: string): HttpSynthesis {
  if (!isRecord(payload)) {
    throw new DashScopeError('synthesis body must be an object', { kind: 'protocol' });
  }
  const requestId = audioRequestId(payload, undefined, headerId);
  assertAudioBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const output = payload['output'];
    const init: HttpSynthesisInit = {
      output: isRecord(output) ? output : {},
    };
    const usage = usageBag(payload);
    if (usage !== undefined) init.usage = usage;
    if (requestId !== undefined) init.requestId = requestId;
    const result = new HttpSynthesis(init);
    for (const [key, value] of Object.entries(payload)) {
      // Keys already on the instance/prototype stay untouched;
      // "__proto__" must not replace the prototype.
      if (!SYNTHESIS_CONSUMED.has(key) && key !== '__proto__' && !(key in result)) {
        result[key] = value;
      }
    }
    return result;
  });
}

export interface HttpSynthesisChunkInit {
  output?: Record<string, unknown>;
  audio?: Uint8Array;
  usage?: Record<string, unknown>;
  requestId?: string;
  statusCode?: number;
}

/** One SSE part of a streaming synthesis. */
export class HttpSynthesisChunk {
  output: Record<string, unknown>;
  /** Base64-decoded audio bytes of this part, when present. */
  audio?: Uint8Array;
  usage?: Record<string, unknown>;
  requestId?: string;
  /** Wire `status_code` kept as data; a drifted type degrades to absent. */
  statusCode?: number;
  /** True when the wire status_code is a non-2xx value (never raised). */
  isError: boolean;
  /** Unknown wire keys pass through verbatim. */
  [wireKey: string]: unknown;

  constructor(init: HttpSynthesisChunkInit = {}) {
    this.output = init.output ?? {};
    if (init.audio !== undefined) this.audio = init.audio;
    if (init.usage !== undefined) this.usage = init.usage;
    if (init.requestId !== undefined) this.requestId = init.requestId;
    if (init.statusCode !== undefined) this.statusCode = init.statusCode;
    this.isError =
      init.statusCode !== undefined && !(init.statusCode >= 200 && init.statusCode < 300);
  }

  /** Sentence metadata of cosyvoice sentence-* parts. */
  get sentence(): Record<string, unknown> | undefined {
    const sentence = this.output['sentence'];
    return isRecord(sentence) ? sentence : undefined;
  }

  get finishReason(): string | undefined {
    const reason = this.output['finish_reason'];
    return isString(reason) ? reason : undefined;
  }

  /** True on the closing part (finish_reason === "stop"). */
  get isFinal(): boolean {
    return this.finishReason === 'stop';
  }

  /** Temporary URL of the whole audio; final part only. */
  get audioUrl(): string | undefined {
    const url = audioBag(this.output)['url'];
    return isString(url) ? url : undefined;
  }

  get audioId(): string | undefined {
    const id = audioBag(this.output)['id'];
    return isString(id) ? id : undefined;
  }

  get expiresAt(): number | undefined {
    const expires = audioBag(this.output)['expires_at'];
    return isNumber(expires) ? expires : undefined;
  }
}

const CHUNK_CONSUMED: ReadonlySet<string> = new Set([
  'output', 'usage', 'request_id', 'status_code',
]);

/** Strict base64 (anchor b64decode(validate=True)); drift is protocol. */
function decodeAudioBase64(payload: string): Uint8Array {
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(payload) || payload.length % 4 !== 0) {
    throw new DashScopeError('invalid synthesis audio data', { kind: 'protocol' });
  }
  return new Uint8Array(Buffer.from(payload, 'base64'));
}

function invalidStreamData(data: string, headerId?: string): DashScopeError {
  const requestId = nonEmptyString(headerId);
  return new DashScopeError(`invalid synthesis stream data: ${JSON.stringify(data)}`, {
    kind: 'protocol',
    ...(requestId !== undefined ? { requestId } : {}),
  });
}

/** One SSE data payload; must be a JSON object, audio strictly decoded. */
export function parseSynthesisChunk(data: string, headerId?: string): HttpSynthesisChunk {
  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    throw invalidStreamData(data, headerId);
  }
  if (!isRecord(payload)) {
    throw invalidStreamData(data, headerId);
  }
  return wrapProtocolErrors(() => {
    const outputRaw = payload['output'];
    const output = isRecord(outputRaw) ? outputRaw : {};
    const init: HttpSynthesisChunkInit = { output };
    const audio = audioBag(output);
    const encoded = audio['data'];
    if (pythonTruthy(encoded)) {
      if (!isString(encoded)) {
        throw new DashScopeError('invalid synthesis audio data', { kind: 'protocol' });
      }
      init.audio = decodeAudioBase64(encoded);
    }
    const usage = usageBag(payload);
    if (usage !== undefined) init.usage = usage;
    const requestId = nonEmptyString(payload['request_id']) ?? nonEmptyString(headerId);
    if (requestId !== undefined) init.requestId = requestId;
    const statusCode = payload['status_code'];
    if (isNumber(statusCode)) init.statusCode = statusCode;
    const chunk = new HttpSynthesisChunk(init);
    for (const [key, value] of Object.entries(payload)) {
      if (!CHUNK_CONSUMED.has(key) && key !== '__proto__' && !(key in chunk)) {
        chunk[key] = value;
      }
    }
    return chunk;
  });
}