/**
 * HttpTts resource: `client.audio.tts.http.synthesize/stream` (anchor
 * resources/audio/http_tts.py HttpTts). Real HTTP POST for both TTS
 * families; streaming rides SSE via the X-DashScope-SSE admission
 * header. The WebSocket synthesis surface stays with the W1/W2 slice.
 *
 * Node has one async client, so the anchor's sync/async twins collapse
 * into one class; per-request identity overrides stay at Client level.
 */
import type { RequestPort } from '../../../core/request.js';
import type { RequestOptions } from '../../../config/options.js';
import { isRecord, isString, isNumber } from '../../../core/json.js';
import { invalidRequest } from '../../../core/validate.js';
import { audioJson, audioStream } from '../shared.js';
import {
  buildSynthesisBody,
  parseSynthesis,
  ttsPathFor,
  type HttpSynthesis,
  type SynthesisBodyInput,
} from './codec.js';
import { HttpSynthesisStream, synthesisEvents } from './stream.js';

export type HttpTtsSynthesizeInput = SynthesisBodyInput;

function validateInput(input: HttpTtsSynthesizeInput): void {
  if (!isRecord(input) || !isString(input.text)) {
    throw invalidRequest('text must be a string');
  }
  if (!isString(input.model) || input.model === '') {
    throw invalidRequest('model must be a non-empty string');
  }
  if (!isString(input.voice)) {
    throw invalidRequest('voice must be a string');
  }
  for (const [name, value] of [
    ['format', input.format],
    ['languageType', input.languageType],
  ] as const) {
    if (value !== undefined && value !== null && !isString(value)) {
      throw invalidRequest(`${name} must be a string`);
    }
  }
  if (input.sampleRate !== undefined && input.sampleRate !== null && !isNumber(input.sampleRate)) {
    throw invalidRequest('sampleRate must be a number');
  }
  for (const [name, value] of [
    ['parameters', input.parameters],
    ['extraInput', input.extraInput],
  ] as const) {
    if (value !== undefined && value !== null && !isRecord(value)) {
      throw invalidRequest(`${name} must be an object`);
    }
  }
}

/** Drop null escape-hatch values; the anchor sends only non-None keys. */
function bodyInput(input: HttpTtsSynthesizeInput): SynthesisBodyInput {
  const body: SynthesisBodyInput = {
    text: input.text,
    model: input.model,
    voice: input.voice,
  };
  if (input.format !== undefined && input.format !== null) body.format = input.format;
  if (input.sampleRate !== undefined && input.sampleRate !== null) body.sampleRate = input.sampleRate;
  if (input.languageType !== undefined && input.languageType !== null) body.languageType = input.languageType;
  if (input.parameters !== undefined && input.parameters !== null) body.parameters = input.parameters;
  if (input.extraInput !== undefined && input.extraInput !== null) body.extraInput = input.extraInput;
  return body;
}

export class HttpTts {
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
  }

  /** Synthesize in one POST; the audio comes back as a URL reference. */
  async synthesize(
    input: HttpTtsSynthesizeInput,
    options?: RequestOptions,
  ): Promise<HttpSynthesis> {
    validateInput(input);
    const response = await audioJson(
      this.#port,
      {
        route: 'native',
        method: 'POST',
        path: ttsPathFor(input.model),
        body: buildSynthesisBody(bodyInput(input)),
        responseMode: 'json',
        // Buffered JSON body: the retry budget may replay the submit.
        retryable: true,
        module: 'audio',
      },
      options,
    );
    return parseSynthesis(response.body, response.requestId);
  }

  /**
   * Stream the synthesis over SSE, one chunk per part. Audio frames
   * arrive base64-decoded on `chunk.audio`; the final chunk (isFinal)
   * carries the whole-audio URL reference. The envelope's raw headers
   * sit on the returned stream.
   */
  async stream(
    input: HttpTtsSynthesizeInput,
    options?: RequestOptions,
  ): Promise<HttpSynthesisStream> {
    validateInput(input);
    const response = await audioStream(
      this.#port,
      {
        route: 'native',
        method: 'POST',
        path: ttsPathFor(input.model),
        headers: { 'X-DashScope-SSE': 'enable' },
        body: buildSynthesisBody(bodyInput(input)),
        responseMode: 'stream',
        // A delivered stream is never replayed.
        retryable: false,
        module: 'audio',
      },
      options,
    );
    return new HttpSynthesisStream(
      synthesisEvents(response),
      response.stream,
      response.headers,
    );
  }
}