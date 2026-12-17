/**
 * Qwen-Live session (anchor resources/audio/live.py LiveSession). Shares
 * the realtime raw transport (one socket IS one session, plain JSON
 * events) but owns a different protocol policy: send helpers return the
 * wire event_id, EOF always raises (a Live session must end with
 * session.closed), recoverable errors raise from recvEvent() yet are
 * yielded by events(), and a rejected session.close clears the finish
 * state so the close can be retried.
 *
 * Node differences from the anchor, deliberate:
 * - connect() resolves to an already-open session; a session is
 *   single-use (the anchor supports reconnect on the same object).
 * - events() is an async generator with a single-reader lock.
 * - Local validation failures surface as kind `invalid_request`
 *   (the anchor raises TypeError/ValueError).
 */
import { randomUUID } from 'node:crypto';
import { DashScopeError } from '../../../core/errors.js';
import { isRecord, isString } from '../../../core/json.js';
import { pythonTruthy } from '../../../core/pageEnvelope.js';
import { invalidRequest } from '../../../core/validate.js';
import type { WsEvent, WsRawSessionPort } from '../../../core/ws.js';

// Wire names of the client events this session sends.
export const EVENT_SESSION_UPDATE = 'session.update';
export const EVENT_SESSION_INPUT_AUDIO_APPEND = 'session.input_audio.append';
export const EVENT_SESSION_INPUT_AUDIO_MUTE = 'session.input_audio.mute';
export const EVENT_SESSION_INPUT_AUDIO_UNMUTE = 'session.input_audio.unmute';
export const EVENT_SESSION_INSTRUCTION_APPEND = 'session.instruction.append';
export const EVENT_SESSION_THINKING_APPEND = 'session.thinking.append';
export const EVENT_SESSION_COMMENTARY_APPEND = 'session.commentary.append';
export const EVENT_SESSION_ITEM_CREATE = 'session.item.create';
export const EVENT_RESPONSE_ITEM_CREATE = 'response.item.create';
export const EVENT_RESPONSE_CREATE = 'response.create';
export const EVENT_SESSION_CLOSE = 'session.close';

// Wire names of the server events this session receives.
export const EVENT_ERROR = 'error';
export const EVENT_SESSION_CREATED = 'session.created';
export const EVENT_SESSION_UPDATED = 'session.updated';
export const EVENT_SESSION_INPUT_AUDIO_MUTED = 'session.input_audio.muted';
export const EVENT_SESSION_INPUT_AUDIO_UNMUTED = 'session.input_audio.unmuted';
export const EVENT_SESSION_OUTPUT_AUDIO_DELTA = 'session.output_audio.delta';
export const EVENT_SESSION_OUTPUT_AUDIO_INTERRUPTED = 'session.output_audio.interrupted';
export const EVENT_SESSION_INPUT_TRANSCRIPT_DELTA = 'session.input_transcript.delta';
export const EVENT_SESSION_OUTPUT_TRANSCRIPT_DELTA = 'session.output_transcript.delta';
export const EVENT_SESSION_EVENT = 'session.event';
export const EVENT_RESPONSE_EVENT = 'response.event';
export const EVENT_SESSION_USAGE_UPDATED = 'session.usage.updated';
export const EVENT_SESSION_CLOSED = 'session.closed';
export const EVENT_SESSION_DELEGATION_CREATED = 'session.delegation.created';
export const EVENT_SESSION_INSTRUCTIONS_APPENDED = 'session.instructions.appended';
export const EVENT_SESSION_THINKING_APPENDED = 'session.thinking.appended';
export const EVENT_SESSION_COMMENTARY_APPENDED = 'session.commentary.appended';

/** Input for `client.audio.live.connect`. */
export interface LiveConnectInput {
  /** Routes the URL query, not the front-end model in session.update. */
  model: string;
  /** Explicit endpoint; a `model` query parameter there pins the model. */
  url?: string;
  apiKey?: string;
  workspace?: string;
  timeoutMs?: number;
  headers?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}

/**
 * Typed session.update arguments (camelCase). `undefined` means "not
 * specified" (the anchor's _UNSET); `null` is an explicit wire None.
 * `parameters` merges extra keys into the wire session for server fields
 * this SDK does not type yet; it may not shadow a typed argument.
 */
export interface LiveUpdateSessionInput {
  model: string;
  delegation: Record<string, unknown>;
  instructions?: string;
  voice?: string;
  tts?: Record<string, unknown>;
  inputAudioFormat?: string;
  outputAudioFormat?: string;
  tools?: Record<string, unknown>[];
  transport?: Record<string, unknown>;
  modalities?: string[];
  context?: Record<string, unknown>;
  turnDetection?: Record<string, unknown> | null;
  inputAudioTranscription?: Record<string, unknown> | null;
  parameters?: Record<string, unknown> | null;
  eventId?: string;
}

/** append_instruction arguments; delegation_id is mandatory. */
export interface LiveInstructionInput {
  delegationId: string;
  taskId?: string;
  startMs?: number;
  endMs?: number;
  eventId?: string;
}

/** append_thinking arguments; no task_id (anchor signature). */
export interface LiveThinkingInput {
  delegationId: string;
  startMs?: number;
  endMs?: number;
  eventId?: string;
}

/** append_commentary arguments; content and delegation_id are optional. */
export interface LiveCommentaryInput {
  content?: string;
  delegationId?: string;
  startMs?: number;
  endMs?: number;
  error?: Record<string, unknown>;
  eventId?: string;
}

/** Typed update_session arguments; the parameters passthrough may not shadow them. */
const RESERVED_SESSION_FIELDS = new Set([
  'model',
  'instructions',
  'voice',
  'tts',
  'input_audio_format',
  'output_audio_format',
  'tools',
  'delegation',
  'transport',
  'modalities',
  'context',
  'turn_detection',
  'input_audio_transcription',
]);

/** Strict base64 alphabet and padding (anchor b64decode(validate=True)). */
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

function asBase64(data: string | Uint8Array): string {
  if (isString(data)) return data;
  if (data instanceof Uint8Array) return Buffer.from(data).toString('base64');
  throw invalidRequest('expected a base64 string or bytes');
}

/** Anchor _ms_window: paired, finite, non-negative, ordered milliseconds. */
function msWindow(
  startMs: number | null | undefined,
  endMs: number | null | undefined,
): Record<string, unknown> {
  const start = startMs ?? undefined;
  const end = endMs ?? undefined;
  if ((start === undefined) !== (end === undefined)) {
    throw invalidRequest('start_ms and end_ms must be given together');
  }
  if (start === undefined || end === undefined) return {};
  for (const value of [start, end]) {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw invalidRequest('start_ms and end_ms must be finite numbers');
    }
    if (value < 0) {
      throw invalidRequest('start_ms and end_ms must be non-negative');
    }
  }
  if (end < start) throw invalidRequest('end_ms must be >= start_ms');
  return { start_ms: start, end_ms: end };
}

/** Read real request IDs only; event_id is a protocol correlation ID. */
function liveRequestId(frame: WsEvent, error: Record<string, unknown>): string | undefined {
  for (const source of [frame, error]) {
    const value = source['request_id'];
    if (isString(value) && value.trim() !== '') return value;
  }
  return undefined;
}

export class LiveSession {
  readonly model: string;
  #raw: WsRawSessionPort;
  #closed = false;
  #readerActive = false;
  #finishRequested = false;
  #finishEventId: string | undefined;
  #finished = false;
  #failure: DashScopeError | undefined;
  #sessionId: string | null | undefined;
  #lastMessage: WsEvent | undefined;
  #closeReason: unknown;

  constructor(raw: WsRawSessionPort, model: string) {
    this.#raw = raw;
    this.model = model;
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

  /** Server-supplied reason on session.closed (anchor close_reason). */
  get closeReason(): unknown {
    return this.#closeReason;
  }

  /** True once session.closed arrived. */
  get finished(): boolean {
    return this.#finished;
  }

  /**
   * Send a raw event and return its supplied or generated event_id.
   * A repeated session.close returns the original id without resending.
   */
  async sendEvent(event: Record<string, unknown>): Promise<string> {
    if (!isRecord(event)) throw invalidRequest('event must be an object');
    if (this.closed) {
      throw new DashScopeError('live session is not open', { kind: 'closed' });
    }
    if (this.#finishRequested) {
      if (event['type'] === EVENT_SESSION_CLOSE) {
        return this.#finishEventId as string;
      }
      throw new DashScopeError('live session is finishing', { kind: 'closed' });
    }
    const payload: Record<string, unknown> = { ...event };
    const kind = payload['type'];
    if (!isString(kind) || kind.trim() === '') {
      throw invalidRequest('event type must be a nonempty string');
    }
    if (payload['event_id'] === undefined) {
      payload['event_id'] = `event_${randomUUID().replace(/-/g, '')}`;
    }
    const eventId = payload['event_id'];
    if (!isString(eventId) || eventId.length < 1 || eventId.length > 128) {
      throw invalidRequest('event_id must be a string of 1 to 128 characters');
    }
    // Serialize before any state change: an unserializable event must
    // not poison the session (anchor json.dumps precedes the flags).
    let raw: string;
    try {
      raw = JSON.stringify(payload);
    } catch {
      throw invalidRequest('event is not JSON-serializable');
    }
    if (kind === EVENT_SESSION_CLOSE) {
      this.#finishRequested = true;
      this.#finishEventId = eventId;
    }
    try {
      await this.#raw.sendText(raw);
    } catch (err) {
      // First failure wins: a late uplink error must not replace the
      // fatal error a concurrent reader already stored (anchor ownership
      // guard, collapsed to one-shot semantics).
      if (err instanceof DashScopeError && this.#failure === undefined) {
        this.#failure = err;
      }
      this.close();
      throw err;
    }
    return eventId;
  }

  /** Receive an event; recoverable errors raise but leave the socket open. */
  recvEvent(): Promise<WsEvent | null> {
    return this.#recv(true);
  }

  /** Yield recoverable errors; fatal failures raise, never becoming EOF. */
  async *events(): AsyncGenerator<WsEvent, void, undefined> {
    if (this.#readerActive) {
      throw new DashScopeError('only one events() iterator', { kind: 'closed' });
    }
    this.#readerActive = true;
    try {
      for (;;) {
        const event = await this.#recv(false);
        if (event === null) return;
        yield event;
        if (event['type'] === EVENT_SESSION_CLOSED) return;
      }
    } finally {
      this.#readerActive = false;
    }
  }

  /** Release the socket gracefully; idempotent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#raw.close();
  }

  /** Immediately abort the socket without a WebSocket close handshake. */
  cancel(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#raw.close(true);
  }

  /** Configure the front end and delegation; confirmed by session.updated. */
  updateSession(input: LiveUpdateSessionInput): Promise<string> {
    if (input.model === undefined) throw invalidRequest('model is required');
    if (input.delegation === undefined) throw invalidRequest('delegation is required');
    const delegation = input.delegation;
    if (!isRecord(delegation)) throw invalidRequest('delegation must be an object');
    const kind = delegation['type'];
    if (kind !== 'none' && kind !== 'client' && kind !== 'responses') {
      throw invalidRequest('delegation.type must be none, client or responses');
    }
    if (kind === 'responses') {
      const responses = delegation['responses'];
      if (!isRecord(responses)) {
        throw invalidRequest('delegation.responses must be an object');
      }
      const backendModel = responses['model'];
      if (!isString(backendModel) || backendModel.trim() === '') {
        throw invalidRequest('delegation.responses.model must be a nonempty string');
      }
    } else if ('responses' in delegation) {
      throw invalidRequest('delegation.responses requires responses mode');
    }
    for (const value of [input.inputAudioFormat, input.outputAudioFormat]) {
      if (value !== undefined && value !== 'pcm') {
        throw invalidRequest('Live audio formats must be pcm');
      }
    }
    const parameters = input.parameters;
    if (parameters != null) {
      if (!isRecord(parameters)) throw invalidRequest('parameters must be an object');
      const shadowed = Object.keys(parameters)
        .filter((key) => RESERVED_SESSION_FIELDS.has(key))
        .sort();
      if (shadowed.length > 0) {
        throw invalidRequest(
          'parameters cannot override typed session fields: ' + shadowed.join(', '),
        );
      }
    }
    const session: Record<string, unknown> = { model: input.model };
    const before: [string, unknown][] = [
      ['instructions', input.instructions],
      ['voice', input.voice],
      ['tts', input.tts],
      ['input_audio_format', input.inputAudioFormat],
      ['output_audio_format', input.outputAudioFormat],
      ['tools', input.tools],
    ];
    for (const [key, value] of before) {
      if (value !== undefined) session[key] = value;
    }
    session['delegation'] = delegation;
    const after: [string, unknown][] = [
      ['transport', input.transport],
      ['modalities', input.modalities],
      ['context', input.context],
      ['turn_detection', input.turnDetection],
      ['input_audio_transcription', input.inputAudioTranscription],
    ];
    for (const [key, value] of after) {
      if (value !== undefined) session[key] = value;
    }
    if (pythonTruthy(parameters)) Object.assign(session, parameters);
    return this.#send({ type: EVENT_SESSION_UPDATE, session }, input.eventId);
  }

  /** Send raw or base64 16 kHz mono PCM16LE; AOQ input uses its own SDK. */
  appendAudio(data: string | Uint8Array, eventId?: string): Promise<string> {
    const audio = asBase64(data);
    let pcm: Uint8Array;
    if (data instanceof Uint8Array) {
      pcm = data;
    } else {
      if (!BASE64_RE.test(audio)) throw invalidRequest('audio is not valid base64');
      pcm = Buffer.from(audio, 'base64');
    }
    if (pcm.length === 0 || pcm.length % 2 !== 0) {
      throw invalidRequest('audio must contain nonempty, even-length PCM16LE');
    }
    return this.#send({ type: EVENT_SESSION_INPUT_AUDIO_APPEND, audio }, eventId);
  }

  /** Replace subsequent input with silence without stopping playback. */
  muteInputAudio(eventId?: string): Promise<string> {
    return this.#send({ type: EVENT_SESSION_INPUT_AUDIO_MUTE }, eventId);
  }

  /** Resume normal input without replaying muted audio. */
  unmuteInputAudio(eventId?: string): Promise<string> {
    return this.#send({ type: EVENT_SESSION_INPUT_AUDIO_UNMUTE }, eventId);
  }

  /** Yield for user input; acknowledged by session.instructions.appended. */
  appendInstruction(content: string, input: LiveInstructionInput): Promise<string> {
    return this.#appendTaskEvent('instruction', content, {
      delegationId: input.delegationId,
      taskId: input.taskId,
      startMs: input.startMs,
      endMs: input.endMs,
      eventId: input.eventId,
    });
  }

  /** Report silent client-task progress without ending the execution. */
  appendThinking(content: string, input: LiveThinkingInput): Promise<string> {
    return this.#appendTaskEvent('thinking', content, {
      delegationId: input.delegationId,
      startMs: input.startMs,
      endMs: input.endMs,
      eventId: input.eventId,
    });
  }

  /** Send user text or a client-task result; content may be omitted. */
  appendCommentary(input: LiveCommentaryInput = {}): Promise<string> {
    return this.#appendTaskEvent('commentary', input.content, {
      delegationId: input.delegationId,
      startMs: input.startMs,
      endMs: input.endMs,
      error: input.error,
      eventId: input.eventId,
    });
  }

  /** Send session.item.create with an optional front-end item. */
  createSessionItem(item?: Record<string, unknown>, eventId?: string): Promise<string> {
    const event: Record<string, unknown> = { type: EVENT_SESSION_ITEM_CREATE };
    if (item !== undefined) event['item'] = item;
    return this.#send(event, eventId);
  }

  /** Reply to a front-end function from session.event, never a backend tool. */
  submitFunctionOutput(callId: string, output: unknown, eventId?: string): Promise<string> {
    let serialized: string;
    if (isString(output)) {
      serialized = output;
    } else {
      try {
        // undefined maps to the anchor's None → wire 'null'.
        serialized = JSON.stringify(output ?? null);
      } catch {
        throw invalidRequest('output is not JSON-serializable');
      }
    }
    return this.createSessionItem(
      {
        type: 'function_call_output',
        call_id: callId,
        output: serialized,
      },
      eventId,
    );
  }

  /** Buffer next-task input in Responses mode, not an active task's result. */
  createResponseItem(item: Record<string, unknown>, eventId?: string): Promise<string> {
    return this.#send({ type: EVENT_RESPONSE_ITEM_CREATE, item }, eventId);
  }

  /** Start a new Responses task, or request a reply from a capable front end. */
  createResponse(
    response?: Record<string, unknown> | null,
    eventId?: string,
  ): Promise<string> {
    const event: Record<string, unknown> = { type: EVENT_RESPONSE_CREATE };
    if (response != null) event['response'] = response;
    return this.#send(event, eventId);
  }

  /** Send session.close; keep receiving until session.closed or disconnect. */
  endSession(eventId?: string): Promise<string> {
    return this.#send({ type: EVENT_SESSION_CLOSE }, eventId);
  }

  #send(event: Record<string, unknown>, eventId?: string): Promise<string> {
    if (eventId !== undefined) event['event_id'] = eventId;
    return this.sendEvent(event);
  }

  #appendTaskEvent(
    kind: 'instruction' | 'thinking' | 'commentary',
    content: string | undefined,
    input: {
      delegationId?: string;
      taskId?: string;
      startMs?: number;
      endMs?: number;
      error?: Record<string, unknown>;
      eventId?: string;
    },
  ): Promise<string> {
    const delegationId = input.delegationId ?? undefined;
    const taskId = input.taskId ?? undefined;
    const error = input.error ?? undefined;
    if (kind !== 'commentary' || delegationId !== undefined) {
      if (!isString(delegationId) || delegationId === '') {
        throw invalidRequest('delegation_id must be a nonempty string');
      }
    }
    if (delegationId === undefined && (taskId !== undefined || error !== undefined)) {
      throw invalidRequest('task_id and error require a delegation_id');
    }
    const event: Record<string, unknown> = { type: `session.${kind}.append` };
    if (content !== undefined) event['content'] = content;
    for (const [key, value] of [
      ['delegation_id', delegationId],
      ['task_id', taskId],
      ['error', error],
    ] as [string, unknown][]) {
      if (value !== undefined) event[key] = value;
    }
    Object.assign(event, msWindow(input.startMs, input.endMs));
    return this.#send(event, input.eventId);
  }

  async #recv(raiseRequestErrors: boolean): Promise<WsEvent | null> {
    if (this.closed) {
      this.#checkUnfinished();
      return null;
    }
    let frame: WsEvent | null;
    try {
      frame = await this.#raw.recv();
    } catch (err) {
      if (err instanceof DashScopeError && this.#failure === undefined) {
        this.#failure = err;
      }
      this.close();
      throw err;
    }
    if (frame === null) {
      if (this.#closed) {
        // A local close()/cancel() woke this blocked read: the anchor
        // detaches the socket and settles reads to None, not to an error.
        this.#checkUnfinished();
        return null;
      }
      // Unlike Omni, a Live session may never end silently: EOF before
      // session.closed is a connection failure even after end_session.
      const failure = new DashScopeError(
        'live websocket disconnected before session.closed',
        { kind: 'connection' },
      );
      this.#failure = failure;
      this.close();
      throw failure;
    }
    let failure: DashScopeError | undefined;
    let recoverable = false;
    try {
      const kind = frame['type'];
      if (!isString(kind) || kind === '') {
        throw new DashScopeError('expected a non-empty string event type', {
          kind: 'protocol',
        });
      }
      this.#lastMessage = frame;
      this.#trackEvent(frame);
      if (kind === EVENT_SESSION_CLOSED) {
        this.#finished = true;
        this.close();
        this.#checkUnfinished();
        return frame;
      }
      if (kind === EVENT_ERROR) {
        const error = frame['error'] == null ? {} : frame['error'];
        if (!isRecord(error)) {
          throw new DashScopeError('expected a JSON error object', { kind: 'protocol' });
        }
        let code = error['code'];
        if (code == null || code === '') code = frame['code'];
        if (code != null && !isString(code)) {
          throw new DashScopeError('expected a string error code', { kind: 'protocol' });
        }
        const requestId = liveRequestId(frame, error);
        failure = new DashScopeError(
          pythonTruthy(error['message']) ? String(error['message']) : 'live error',
          {
            kind: 'service',
            // Anchor sets status_code=None: a Live error frame carries no
            // HTTP status, unlike the Omni native error contract.
            ...(isString(code) ? { code } : {}),
            ...(requestId !== undefined ? { requestId } : {}),
            body: frame,
          },
        );
        recoverable = error['type'] === 'invalid_request_error';
        if (recoverable) {
          // A rejected session.close clears the finish state so the
          // close can be retried with a fresh event_id.
          if (
            this.#finishEventId !== undefined &&
            error['event_id'] === this.#finishEventId
          ) {
            this.#finishRequested = false;
            this.#finishEventId = undefined;
          }
        } else {
          this.#failure = failure;
          this.close();
        }
      }
    } catch (err) {
      if (err instanceof DashScopeError && this.#failure === undefined) {
        this.#failure = err;
      }
      this.close();
      throw err;
    }
    if (failure !== undefined && (raiseRequestErrors || !recoverable)) {
      throw failure;
    }
    return frame;
  }

  #checkUnfinished(): void {
    // Live has no pending-response tracking: only a stored failure rethrows.
    if (this.#failure !== undefined) throw this.#failure;
  }

  #trackEvent(event: WsEvent): void {
    const kind = event['type'];
    if (kind === EVENT_SESSION_CREATED || kind === EVENT_SESSION_UPDATED) {
      const session = event['session'] == null ? {} : event['session'];
      if (!isRecord(session)) {
        throw new DashScopeError('expected a JSON session object', { kind: 'protocol' });
      }
      if ('id' in session) {
        this.#sessionId = (session['id'] as string | null) ?? null;
      }
    } else if (kind === EVENT_SESSION_CLOSED) {
      this.#closeReason = event['reason'];
    }
  }
}