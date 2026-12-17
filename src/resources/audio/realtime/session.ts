/**
 * Omni / Qwen-Audio / Livetranslate realtime session (anchor
 * resources/audio/realtime.py RealtimeSession). Unlike the run-task
 * family, the realtime protocol has no task id: one socket IS one
 * session, exchanging raw JSON events. This class owns all protocol
 * state — finish acknowledgement, per-response latency metrics, pending
 * response.create correlation and the business-error policy — while the
 * raw transport only moves frames.
 *
 * Node differences from the anchor, deliberate:
 * - connect() resolves to an already-open session; a session is
 *   single-use (the anchor supports reconnect on the same object).
 * - events() is an async generator with a single-reader lock.
 * - Local validation failures surface as kind `invalid_request`
 *   (the anchor raises TypeError/ValueError/NotImplementedError).
 */
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { DashScopeError } from '../../../core/errors.js';
import { isRecord, isString } from '../../../core/json.js';
import { pythonTruthy } from '../../../core/pageEnvelope.js';
import { invalidRequest } from '../../../core/validate.js';
import type { WsEvent, WsRawSessionPort } from '../../../core/ws.js';

/** Wire protocol families, routed by the model query parameter. */
export type RealtimeProtocol =
  | 'omni'
  | 'omni_v38'
  | 'qwen_audio'
  | 'livetranslate'
  | 'livetranslate_v38';

/** Input for `client.audio.realtime.connect`. */
export interface RealtimeConnectInput {
  model: string;
  /** Explicit endpoint; a `model` query parameter there pins the protocol. */
  url?: string;
  apiKey?: string;
  workspace?: string;
  timeoutMs?: number;
  headers?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}

/**
 * Named session.update helpers (camelCase). `undefined` means "not
 * specified" (the anchor's _UNSET); `null` is an explicit wire None.
 * Extra keys are the protocol-evolution escape hatch (anchor **kwargs):
 * they merge into the wire session after the named helpers, so on key
 * overlap the extra value wins and falsey values are preserved.
 */
export interface UpdateSessionOptions {
  outputModalities?: string[];
  voice?: string | null;
  inputAudioFormat?: string;
  outputAudioFormat?: string;
  enableInputAudioTranscription?: boolean;
  inputAudioTranscriptionModel?: string | null;
  enableTurnDetection?: boolean;
  turnDetectionType?: string;
  prefixPaddingMs?: number;
  turnDetectionThreshold?: number;
  turnDetectionSilenceDurationMs?: number;
  turnDetectionParam?: Record<string, unknown> | null;
  translationParams?: Record<string, unknown> | null;
  transcriptionParams?: Record<string, unknown> | null;
  inputAudioConfig?: Record<string, unknown> | null;
  outputAudioConfig?: Record<string, unknown> | null;
  inputVideoRepresentationCompact?: string | null;
  [key: string]: unknown;
}

/** response.create helpers plus the same escape-hatch semantics. */
export interface CreateResponseOptions {
  modalities?: string[] | null;
  instructions?: string | null;
  [key: string]: unknown;
}

const NAMED_UPDATE_KEYS = new Set([
  'outputModalities',
  'voice',
  'inputAudioFormat',
  'outputAudioFormat',
  'enableInputAudioTranscription',
  'inputAudioTranscriptionModel',
  'enableTurnDetection',
  'turnDetectionType',
  'prefixPaddingMs',
  'turnDetectionThreshold',
  'turnDetectionSilenceDurationMs',
  'turnDetectionParam',
  'translationParams',
  'transcriptionParams',
  'inputAudioConfig',
  'outputAudioConfig',
  'inputVideoRepresentationCompact',
]);

/** Keys promoted out of transcription_params onto the session/audio. */
const TRANSCRIPTION_FILTER = new Set([
  'input_audio_format',
  'sample_rate',
  'corpus_text',
]);

const TEXT_DELTA_KINDS = new Set([
  'response.text.delta',
  'response.audio_transcript.delta',
  'response.text.text',
  'response.audio_transcript.text',
]);

/** Distinguishes "not specified" from an explicit null transcription. */
const UNSET = Symbol('unset');

/** Anchor protocol routing: the wire model (URL query) selects the family. */
export function realtimeProtocol(wireModel: string): RealtimeProtocol {
  if (wireModel.startsWith('qwen3.8-omni-')) return 'omni_v38';
  if (wireModel.startsWith('qwen-audio-')) return 'qwen_audio';
  if (wireModel.startsWith('qwen3.8-livetranslate-')) return 'livetranslate_v38';
  if (
    wireModel.startsWith('qwen3-livetranslate-') ||
    wireModel.startsWith('qwen3.5-livetranslate-')
  ) {
    return 'livetranslate';
  }
  return 'omni';
}

/** Read real request IDs only; event_id is a protocol correlation ID. */
function eventRequestId(event: unknown): string | undefined {
  if (!isRecord(event)) return undefined;
  const error = event['error'];
  const response = event['response'];
  const details = isRecord(response) ? response['status_details'] : undefined;
  const responseError = isRecord(details) ? details['error'] : undefined;
  for (const source of [event, error, responseError]) {
    if (isRecord(source)) {
      const value = source['request_id'];
      if (isString(value) && value.trim() !== '') return value;
    }
  }
  return undefined;
}

function asBase64(data: string | Uint8Array): string {
  if (isString(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data).toString('base64');
  throw invalidRequest('expected a base64 string or bytes');
}

function extrasOf(
  options: Record<string, unknown>,
  named: ReadonlySet<string>,
): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(options).filter(([key]) => !named.has(key)),
  );
}

/** Anchor _omni_session: pre-3.8 Omni retains its legacy defaults. */
function omniSession(
  options: UpdateSessionOptions,
  extras: Record<string, unknown>,
): Record<string, unknown> {
  if (options.outputModalities === undefined) {
    throw invalidRequest('outputModalities is required for the legacy Omni protocol');
  }
  const session: Record<string, unknown> = {
    modalities: options.outputModalities,
    voice: options.voice ?? null,
  };
  const inputConfig = options.inputAudioConfig;
  const outputConfig = options.outputAudioConfig;
  if (inputConfig == null && outputConfig == null) {
    session['input_audio_format'] = options.inputAudioFormat ?? 'pcm16';
    session['output_audio_format'] = options.outputAudioFormat ?? 'pcm16';
  } else {
    const audio: Record<string, unknown> = {};
    if (inputConfig != null) audio['input'] = { format: { ...inputConfig } };
    if (outputConfig != null) audio['output'] = { format: { ...outputConfig } };
    session['audio'] = audio;
  }
  session['input_audio_transcription'] = pythonTruthy(
    options.enableInputAudioTranscription ?? true,
  )
    ? { model: options.inputAudioTranscriptionModel ?? null }
    : null;
  let turn: Record<string, unknown> | null = null;
  if (pythonTruthy(options.enableTurnDetection ?? true)) {
    turn = {
      type: options.turnDetectionType ?? 'server_vad',
      threshold: options.turnDetectionThreshold ?? 0.2,
      prefix_padding_ms: options.prefixPaddingMs ?? 300,
      silence_duration_ms: options.turnDetectionSilenceDurationMs ?? 800,
    };
    if (options.turnDetectionParam != null) {
      turn = { ...turn, ...options.turnDetectionParam };
    }
  }
  session['turn_detection'] = turn;
  if (options.translationParams != null) {
    session['translation'] = { language: null, ...options.translationParams };
  }
  const params = options.transcriptionParams;
  if (params != null) {
    const transcription: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(params)) {
      if (!TRANSCRIPTION_FILTER.has(key) && value != null) {
        transcription[key] = value;
      }
    }
    if (params['corpus_text'] != null) {
      transcription['corpus'] = { text: params['corpus_text'] };
    }
    session['input_audio_transcription'] = transcription;
    if (!('audio' in session)) {
      session['input_audio_format'] =
        params['input_audio_format'] !== undefined ? params['input_audio_format'] : 'pcm';
      session['sample_rate'] =
        params['sample_rate'] !== undefined ? params['sample_rate'] : 16000;
    }
  }
  if (options.inputVideoRepresentationCompact != null) {
    session['video'] = {
      input: { representation_compact: options.inputVideoRepresentationCompact },
    };
  }
  return { ...session, ...extras };
}

/** Anchor _incremental_session: modern protocols patch only explicit keys. */
function incrementalSession(
  protocol: RealtimeProtocol,
  options: UpdateSessionOptions,
  extras: Record<string, unknown>,
): Record<string, unknown> {
  const session: Record<string, unknown> = {};
  const has = (key: string): boolean => options[key] !== undefined;
  const direct: [string, string][] = [
    ['outputModalities', 'modalities'],
    ['voice', 'voice'],
    ['inputAudioFormat', 'input_audio_format'],
    ['outputAudioFormat', 'output_audio_format'],
    ['translationParams', 'translation'],
  ];
  for (const [option, field] of direct) {
    if (has(option)) session[field] = options[option];
  }

  const vad: Record<string, unknown> = {};
  if (pythonTruthy(options.enableTurnDetection)) {
    vad['type'] =
      protocol === 'livetranslate_v38' ? 'speaker_detection' : 'server_vad';
  }
  const vadKeys: [string, string][] = [
    ['turnDetectionType', 'type'],
    ['prefixPaddingMs', 'prefix_padding_ms'],
    ['turnDetectionThreshold', 'threshold'],
    ['turnDetectionSilenceDurationMs', 'silence_duration_ms'],
  ];
  for (const [option, field] of vadKeys) {
    if (has(option)) vad[field] = options[option];
  }
  const paramPresent = has('turnDetectionParam');
  const param = options.turnDetectionParam;
  if (paramPresent && param != null) {
    Object.assign(vad, param);
  }
  if (options.enableTurnDetection === false || (paramPresent && param === null)) {
    session['turn_detection'] = null;
  } else if (Object.keys(vad).length > 0 || paramPresent) {
    session['turn_detection'] = vad;
  }

  let transcription: unknown = UNSET;
  const enabled = options.enableInputAudioTranscription;
  if (enabled === true && protocol !== 'livetranslate_v38') {
    transcription =
      protocol === 'livetranslate' || protocol === 'omni_v38'
        ? { model: 'qwen3-asr-flash-realtime' }
        : {};
  }
  if (has('inputAudioTranscriptionModel')) {
    transcription = { model: options.inputAudioTranscriptionModel };
  }
  if (has('transcriptionParams')) {
    const params = options.transcriptionParams;
    if (params === null) {
      transcription = protocol === 'livetranslate' ? { model: null } : null;
    } else if (isRecord(params)) {
      const merged: Record<string, unknown> = {
        ...(isRecord(transcription) ? transcription : {}),
      };
      for (const [key, value] of Object.entries(params)) {
        if (!TRANSCRIPTION_FILTER.has(key)) merged[key] = value;
      }
      if ('corpus_text' in params) merged['corpus'] = { text: params['corpus_text'] };
      for (const key of ['input_audio_format', 'sample_rate']) {
        if (key in params) session[key] = params[key];
      }
      transcription = merged;
    } else {
      throw invalidRequest('transcriptionParams must be an object or null');
    }
  }
  if (enabled === false) {
    transcription = protocol === 'livetranslate' ? { model: null } : null;
  }
  if (transcription !== UNSET) {
    session['input_audio_transcription'] = transcription;
  }

  const audio: Record<string, unknown> = {};
  for (const direction of ['input', 'output']) {
    const key = `${direction}AudioConfig`;
    if (has(key)) audio[direction] = { format: options[key] };
  }
  if (Object.keys(audio).length > 0) {
    session['audio'] = audio;
    if (protocol !== 'livetranslate_v38' && protocol !== 'omni_v38') {
      delete session['input_audio_format'];
      delete session['output_audio_format'];
      delete session['sample_rate'];
    }
  }
  if (has('inputVideoRepresentationCompact')) {
    session['video'] = {
      input: { representation_compact: options.inputVideoRepresentationCompact },
    };
  }
  const merged = { ...session, ...extras };
  if (protocol === 'livetranslate_v38') {
    const value = merged['input_audio_transcription'];
    if (value === null || (isRecord(value) && value['model'] === null)) {
      throw invalidRequest('Livetranslate 3.8 ASR cannot be disabled');
    }
    if ('same_language_skip_options' in merged) {
      throw invalidRequest(
        'Livetranslate 3.8 does not support same_language_skip_options',
      );
    }
  }
  if (protocol === 'livetranslate_v38' || protocol === 'omni_v38') {
    return nestedAudioSession(protocol, merged);
  }
  return merged;
}

/** Anchor _nested_audio_session: v38 protocols nest audio under audio.*. */
function nestedAudioSession(
  protocol: RealtimeProtocol,
  session: Record<string, unknown>,
): Record<string, unknown> {
  if (protocol === 'livetranslate_v38' && 'modalities' in session) {
    session['output_modalities'] = session['modalities'];
    delete session['modalities'];
  }
  const audio: Record<string, unknown> = {};
  const directionOf = (direction: string): Record<string, unknown> => {
    const existing = audio[direction];
    if (isRecord(existing)) return existing;
    const created: Record<string, unknown> = {};
    audio[direction] = created;
    return created;
  };
  const flat: [string, string, string][] = [
    ['input_audio_format', 'input', 'type'],
    ['sample_rate', 'input', 'sample_rate'],
    ['output_audio_format', 'output', 'type'],
  ];
  for (const [field, direction, nestedKey] of flat) {
    if (field in session) {
      const dir = directionOf(direction);
      const format = isRecord(dir['format']) ? dir['format'] : {};
      format[nestedKey] = session[field];
      dir['format'] = format;
      delete session[field];
    }
  }
  if ('voice' in session) {
    directionOf('output')['voice'] = session['voice'];
    delete session['voice'];
  }
  if (protocol === 'livetranslate_v38' && 'turn_detection' in session) {
    directionOf('input')['turn_detection'] = session['turn_detection'];
    delete session['turn_detection'];
  }
  const rawPresent = 'audio' in session;
  const rawAudio = session['audio'];
  delete session['audio'];
  if (isRecord(rawAudio)) {
    for (const [direction, config] of Object.entries(rawAudio)) {
      if (isRecord(config)) {
        const existing = isRecord(audio[direction]) ? audio[direction] : {};
        const mergedDirection: Record<string, unknown> = { ...existing, ...config };
        if (isRecord(config['format'])) {
          const existingFormat = isRecord(existing['format']) ? existing['format'] : {};
          mergedDirection['format'] = { ...existingFormat, ...config['format'] };
        }
        audio[direction] = mergedDirection;
      } else {
        audio[direction] = config;
      }
    }
  }
  if (rawPresent && !isRecord(rawAudio)) {
    session['audio'] = rawAudio;
  } else if (Object.keys(audio).length > 0 || rawPresent) {
    session['audio'] = audio;
  }
  return session;
}

export class RealtimeSession {
  readonly model: string;
  readonly protocol: RealtimeProtocol;
  #raw: WsRawSessionPort;
  #closed = false;
  #readerActive = false;
  #requestId: string | undefined;
  #finishRequested = false;
  #finished = false;
  #responseActive = false;
  #pendingResponseIds: unknown[] = [];
  #sessionId: string | null | undefined;
  #lastMessage: WsEvent | undefined;
  #lastResponseId: string | null | undefined;
  #lastResponseCreateTime: number | undefined;
  #lastFirstTextDelay: number | undefined;
  #lastFirstAudioDelay: number | undefined;

  constructor(raw: WsRawSessionPort, model: string) {
    this.#raw = raw;
    this.model = model;
    // The URL query pins the wire protocol; the public model stays as given.
    const wireModel = new URL(raw.url).searchParams.get('model') ?? model;
    this.protocol = realtimeProtocol(wireModel);
  }

  get url(): string {
    return this.#raw.url;
  }

  get closed(): boolean {
    return this.#closed || this.#raw.closed;
  }

  /** Last event seen, including error frames (anchor last_message). */
  get lastMessage(): WsEvent | undefined {
    return this.#lastMessage;
  }

  get sessionId(): string | null | undefined {
    return this.#sessionId;
  }

  get lastResponseId(): string | null | undefined {
    return this.#lastResponseId;
  }

  /** performance.now() milliseconds at the latest response.created. */
  get lastResponseCreateTime(): number | undefined {
    return this.#lastResponseCreateTime;
  }

  /** Milliseconds from response.created to the first text output. */
  get lastFirstTextDelay(): number | undefined {
    return this.#lastFirstTextDelay;
  }

  /** Milliseconds from response.created to the first audio delta. */
  get lastFirstAudioDelay(): number | undefined {
    return this.#lastFirstAudioDelay;
  }

  /** Last real server request id seen on an event (logging context). */
  get requestId(): string | undefined {
    return this.#requestId;
  }

  /** Send a raw event, assigning an event_id unless one is supplied. */
  async sendEvent(event: Record<string, unknown>): Promise<void> {
    if (!isRecord(event)) throw invalidRequest('event must be an object');
    if (this.closed) {
      throw new DashScopeError('realtime session is not open', { kind: 'closed' });
    }
    if (this.#finishRequested) {
      if (event['type'] === 'session.finish') return;
      throw new DashScopeError('realtime session is finishing', { kind: 'closed' });
    }
    const payload: Record<string, unknown> = { ...event };
    if (payload['event_id'] === undefined) {
      payload['event_id'] = `event_${randomUUID().replace(/-/g, '')}`;
    }
    // Serialize before any state change: an unserializable event must
    // not poison the session (anchor json.dumps precedes the flags).
    let raw: string;
    try {
      raw = JSON.stringify(payload);
    } catch {
      throw invalidRequest('event is not JSON-serializable');
    }
    if (payload['type'] === 'session.finish') this.#finishRequested = true;
    const eventId = payload['event_id'];
    if (payload['type'] === 'response.create') {
      // Register before I/O: a response may arrive before send resolves.
      this.#pendingResponseIds.push(eventId);
    }
    try {
      await this.#raw.sendText(raw);
    } catch (err) {
      if (payload['type'] === 'response.create') {
        const index = this.#pendingResponseIds.indexOf(eventId);
        if (index >= 0) this.#pendingResponseIds.splice(index, 1);
      }
      this.close();
      throw err;
    }
  }

  /** Patch the session; pre-3.8 Omni retains its legacy defaults. */
  async updateSession(options: UpdateSessionOptions = {}): Promise<void> {
    const extras = extrasOf(options, NAMED_UPDATE_KEYS);
    const session =
      this.protocol === 'omni'
        ? omniSession(options, extras)
        : incrementalSession(this.protocol, options, extras);
    await this.sendEvent({ type: 'session.update', session });
  }

  /** Append base64 audio, or encode raw bytes before appending. */
  appendAudio(data: string | Uint8Array): Promise<void> {
    return this.sendEvent({
      type: 'input_audio_buffer.append',
      audio: asBase64(data),
    });
  }

  /** Append a base64 image frame, or encode raw image bytes. */
  appendVideo(data: string | Uint8Array): Promise<void> {
    return this.sendEvent({
      type: 'input_image_buffer.append',
      image: asBase64(data),
    });
  }

  /** Commit the appended audio and video. */
  commit(): Promise<void> {
    return this.sendEvent({ type: 'input_audio_buffer.commit' });
  }

  clearAppendedAudio(): Promise<void> {
    return this.sendEvent({ type: 'input_audio_buffer.clear' });
  }

  createItem(
    item: Record<string, unknown>,
    previousItemId?: string | null,
  ): Promise<void> {
    const event: Record<string, unknown> = {
      type: 'conversation.item.create',
      item,
    };
    if (previousItemId != null) event['previous_item_id'] = previousItemId;
    return this.sendEvent(event);
  }

  retrieveItem(itemId: string): Promise<void> {
    return this.sendEvent({ type: 'conversation.item.retrieve', item_id: itemId });
  }

  deleteItem(itemId: string): Promise<void> {
    return this.sendEvent({ type: 'conversation.item.delete', item_id: itemId });
  }

  /** Send response.create; extras merge into the wire response object. */
  createResponse(options: CreateResponseOptions = {}): Promise<void> {
    const response: Record<string, unknown> = {};
    if (options.instructions !== undefined) {
      response['instructions'] = options.instructions;
    } else if (this.protocol === 'omni') {
      response['instructions'] = null;
    }
    if (
      options.modalities !== undefined &&
      (options.modalities !== null || this.protocol !== 'omni')
    ) {
      response['modalities'] = options.modalities;
    }
    const merged = { ...response, ...extrasOf(options, new Set(['modalities', 'instructions'])) };
    const event: Record<string, unknown> = { type: 'response.create' };
    // Omni 3.8 omits an empty response object; other protocols keep it.
    if (Object.keys(merged).length > 0 || this.protocol !== 'omni_v38') {
      event['response'] = merged;
    }
    return this.sendEvent(event);
  }

  cancelResponse(): Promise<void> {
    return this.sendEvent({ type: 'response.cancel' });
  }

  /** Request finish for Omni/Live; Qwen-Audio must drain then close(). */
  endSession(): Promise<void> {
    if (this.protocol === 'qwen_audio') {
      throw invalidRequest(
        'Qwen-Audio does not define session.finish; ' +
          'read through response.done, then call close()',
      );
    }
    return this.sendEvent({ type: 'session.finish' });
  }

  /** Receive a raw event; unfinished responses cannot end silently. */
  async recvEvent(): Promise<WsEvent | null> {
    if (this.closed) {
      this.#checkUnfinished();
      return null;
    }
    let frame: WsEvent | null;
    try {
      frame = await this.#raw.recv();
    } catch (err) {
      this.close();
      throw err;
    }
    if (frame === null) {
      this.close();
      this.#checkUnfinished();
      return null;
    }
    this.#lastMessage = frame;
    this.#trackEvent(frame);
    const kind = frame['type'];
    if (kind === 'session.finished') {
      this.#finished = true;
      this.close();
      this.#checkUnfinished();
      return frame;
    }
    if (kind === 'error') {
      const error = frame['error'] == null ? {} : frame['error'];
      if (!isRecord(error)) {
        this.close();
        throw new DashScopeError('expected a JSON error object', { kind: 'protocol' });
      }
      const code = error['code'];
      if (code != null && !isString(code)) {
        this.close();
        throw new DashScopeError('expected a string error code', { kind: 'protocol' });
      }
      const requestId = eventRequestId(frame);
      const failure = new DashScopeError(
        pythonTruthy(error['message']) ? String(error['message']) : 'realtime error',
        {
          kind: 'service',
          status: 200,
          ...(isString(code) ? { code } : {}),
          ...(requestId !== undefined ? { requestId } : {}),
          body: frame,
        },
      );
      const recoverable = error['type'] === 'invalid_request_error';
      if (recoverable) {
        // The nested event_id identifies the rejected client request.
        const rejectedId = error['event_id'];
        if (isString(rejectedId) && rejectedId !== '') {
          const index = this.#pendingResponseIds.indexOf(rejectedId);
          if (index >= 0) this.#pendingResponseIds.splice(index, 1);
        }
      }
      if (!recoverable || this.#finishRequested) this.close();
      throw failure;
    }
    return frame;
  }

  /** Yield events through session.finished, or until a normal close. */
  async *events(): AsyncGenerator<WsEvent, void, undefined> {
    if (this.#readerActive) {
      throw new DashScopeError('only one events() iterator', { kind: 'closed' });
    }
    this.#readerActive = true;
    try {
      for (;;) {
        const event = await this.recvEvent();
        if (event === null) return;
        yield event;
        if (event['type'] === 'session.finished') return;
      }
    } finally {
      this.#readerActive = false;
    }
  }

  /** Release the socket; idempotent. Metrics survive for inspection. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#raw.close();
  }

  #checkUnfinished(): void {
    // Omni 3.8 documents session.finish without a session.finished ACK.
    if (
      this.#finishRequested &&
      !this.#finished &&
      this.protocol !== 'omni_v38'
    ) {
      throw new DashScopeError(
        'realtime connection closed before session.finished',
        { kind: 'connection', requestId: this.#requestId },
      );
    }
    // Unlike legacy protocols, Omni 3.8's optional ACK cannot finish a response.
    if (
      (this.#responseActive || this.#pendingResponseIds.length > 0) &&
      (!this.#finished || this.protocol === 'omni_v38')
    ) {
      throw new DashScopeError(
        'realtime connection closed before response.done',
        { kind: 'connection', requestId: this.#requestId },
      );
    }
  }

  /** Track first-output delays in monotonic milliseconds per response. */
  #trackEvent(event: WsEvent): void {
    const requestId = eventRequestId(event);
    if (requestId !== undefined) this.#requestId = requestId;
    const kind = event['type'];
    if (kind === 'session.created' || kind === 'session.updated') {
      const session = event['session'];
      if (isRecord(session) && 'id' in session) {
        this.#sessionId = (session['id'] as string | null) ?? null;
      }
    } else if (kind === 'response.created') {
      const response = event['response'];
      this.#lastResponseId = isRecord(response)
        ? ((response['id'] as string | undefined) ?? null)
        : null;
      this.#lastResponseCreateTime = performance.now();
      this.#lastFirstAudioDelay = undefined;
      this.#lastFirstTextDelay = undefined;
      this.#responseActive = true;
      // response.created has no client ID; acknowledge in wire order.
      this.#pendingResponseIds.shift();
    } else if (kind === 'response.done') {
      const response = event['response'];
      const responseId =
        isRecord(response) && 'id' in response ? response['id'] : event['response_id'];
      if (responseId == null || responseId === this.#lastResponseId) {
        this.#responseActive = false;
      }
    } else if (this.#responseActive && this.#lastResponseCreateTime !== undefined) {
      const responseId = event['response_id'];
      if (responseId != null && responseId !== this.#lastResponseId) return;
      if (kind === 'response.audio.delta' && this.#lastFirstAudioDelay === undefined) {
        this.#lastFirstAudioDelay = performance.now() - this.#lastResponseCreateTime;
      } else if (
        isString(kind) &&
        TEXT_DELTA_KINDS.has(kind) &&
        this.#lastFirstTextDelay === undefined
      ) {
        this.#lastFirstTextDelay = performance.now() - this.#lastResponseCreateTime;
      }
    }
  }
}