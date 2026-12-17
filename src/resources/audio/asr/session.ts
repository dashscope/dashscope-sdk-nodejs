/**
 * Duplex realtime recognition session (anchor resources/audio/asr.py
 * Recognition / RecognitionResult). One websocket task: binary frames
 * carry audio up, result-generated events carry sentences down,
 * finish-task ends input while events keep arriving to task-finished.
 *
 * Node differences from the anchor, deliberate:
 * - recognize() resolves to an already-started session (the anchor
 *   defers start() to the context manager); one session per call, no
 *   same-object restart — call recognize() again for a fresh task.
 * - events()/results() are async generators without the tts single-reader
 *   lock (the anchor Recognition has none either).
 * - usage stays the raw payload dict (anchor parity, unlike tts which
 *   parses it into the canonical Usage shape).
 */
import { performance } from 'node:perf_hooks';
import { DashScopeError } from '../../../core/errors.js';
import { isRecord, isString } from '../../../core/json.js';
import { pythonTruthy } from '../../../core/pageEnvelope.js';
import { invalidRequest } from '../../../core/validate.js';
import type { WsEvent, WsFrame, WsPort, WsSessionPort } from '../../../core/ws.js';
import { phraseResources } from './jobs.js';

/** Input for `client.audio.asr.recognize`. */
export interface RecognizeInput {
  model: string;
  /** Audio container; defaults to 'pcm'. */
  format?: string;
  /** Defaults to 16000. */
  sampleRate?: number;
  vocabularyId?: string;
  disfluencyRemovalEnabled?: boolean;
  diarizationEnabled?: boolean;
  /** Escape hatch: merged over the base, under the named fields. */
  parameters?: Record<string, unknown>;
  /** Extra run-task input bag; copied, defaults to {}. */
  input?: Record<string, unknown>;
  /** Hot-phrase id; rides as top-level resources on run-task. */
  phraseId?: string;
  /** Explicit endpoint; overrides the workspace/region derivation. */
  url?: string;
  apiKey?: string;
  workspace?: string;
  timeoutMs?: number;
  headers?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}

/**
 * Anchor Recognition.__init__ merge: base format/sample_rate first (the
 * escape hatch may override them), then the named vocabulary_id /
 * disfluency_removal_enabled / diarization_enabled win last. Wire keys
 * are snake_case here (tingwu.realtime spells them camelCase). Spread
 * keeps a wire `__proto__` key an own property, not a prototype write.
 */
export function mergeRecognitionParameters(input: RecognizeInput): Record<string, unknown> {
  const base: Record<string, unknown> = {
    format: input.format ?? 'pcm',
    sample_rate: input.sampleRate ?? 16000,
  };
  const merged: Record<string, unknown> = pythonTruthy(input.parameters)
    ? { ...base, ...input.parameters }
    : base;
  if (input.vocabularyId !== undefined && input.vocabularyId !== null) {
    merged['vocabulary_id'] = input.vocabularyId;
  }
  if (input.disfluencyRemovalEnabled !== undefined && input.disfluencyRemovalEnabled !== null) {
    merged['disfluency_removal_enabled'] = input.disfluencyRemovalEnabled;
  }
  if (input.diarizationEnabled !== undefined && input.diarizationEnabled !== null) {
    merged['diarization_enabled'] = input.diarizationEnabled;
  }
  return merged;
}

/**
 * Typed view over one result-generated payload (anchor RecognitionResult,
 * 1.x accessors). Unknown payload keys stay readable as properties;
 * consumed keys, prototype-conflicting keys and keys already on the
 * instance never pass through.
 */
export class RecognitionResult {
  output: Record<string, unknown>;
  usage?: Record<string, unknown>;
  requestId?: string;
  [wireKey: string]: unknown;

  constructor(data: Record<string, unknown>) {
    this.output = isRecord(data['output']) ? data['output'] : {};
    if (isRecord(data['usage'])) this.usage = data['usage'];
    if (isString(data['request_id'])) this.requestId = data['request_id'];
    for (const [key, value] of Object.entries(data)) {
      if (
        key !== 'output' && key !== 'usage' && key !== 'request_id' &&
        key !== '__proto__' && !(key in this)
      ) {
        this[key] = value;
      }
    }
  }

  /** The sentence dict of this result, or undefined. */
  getSentence(): Record<string, unknown> | undefined {
    const sentence = this.output['sentence'];
    return isRecord(sentence) ? sentence : undefined;
  }

  /** True when the sentence carries its end marker (end_time, 0 counts). */
  isSentenceEnd(): boolean {
    const sentence = this.getSentence();
    return sentence !== undefined && sentence['end_time'] !== undefined && sentence['end_time'] !== null;
  }

  getUsage(): Record<string, unknown> | undefined {
    return this.usage;
  }
}

export class Recognition {
  #session: WsSessionPort;
  #closed = false;
  #requestId: string;
  #lastResponse: WsEvent | undefined;
  #usage: Record<string, unknown> | undefined;
  #firstPackageDelay: number | undefined;
  #lastPackageDelay: number | undefined;
  #firstSentAt: number | undefined;
  #stoppedAt: number | undefined;

  private constructor(session: WsSessionPort) {
    this.#session = session;
    this.#requestId = session.taskId;
  }

  /** Open the socket and run the task; any failure closes the socket. */
  static async start(ws: WsPort, input: RecognizeInput): Promise<Recognition> {
    if (!isRecord(input) || !isString(input.model) || input.model === '') {
      throw invalidRequest('model must be a non-empty string');
    }
    if (input.parameters !== undefined && input.parameters !== null && !isRecord(input.parameters)) {
      throw invalidRequest('parameters must be an object');
    }
    if (input.input !== undefined && input.input !== null && !isRecord(input.input)) {
      throw invalidRequest('input must be an object');
    }
    const session = await ws.open({
      url: input.url,
      apiKey: input.apiKey,
      workspace: input.workspace,
      headers: input.headers,
      module: 'audio',
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
    const recognition = new Recognition(session);
    const resources = phraseResources(input.phraseId);
    try {
      const started = await session.runTask({
        taskGroup: 'audio',
        task: 'asr',
        function: 'recognition',
        model: input.model,
        parameters: mergeRecognitionParameters(input),
        input: { ...(input.input ?? {}) },
        ...(resources !== undefined ? { resources } : {}),
      });
      // Anchor start() records the task-started frame and adopts the
      // server request id; usage/metrics stay unset until events flow.
      recognition.#lastResponse = started;
      recognition.#requestId = session.requestId;
    } catch (err) {
      recognition.close();
      throw err;
    }
    return recognition;
  }

  /** The transport session; rejects once closed (anchor .session). */
  get session(): WsSessionPort {
    if (this.closed) {
      throw new DashScopeError('recognition session is not open', { kind: 'closed' });
    }
    return this.#session;
  }

  get closed(): boolean {
    return this.#closed || this.#session.closed;
  }

  /** Server request id once started; the task id before that. */
  get requestId(): string {
    return this.#requestId;
  }

  /** Last control event seen (task-started through task-finished). */
  get lastResponse(): WsEvent | undefined {
    return this.#lastResponse;
  }

  /** Raw usage dict from the latest event payload that carried one. */
  get usage(): Record<string, unknown> | undefined {
    return this.#usage;
  }

  /** Milliseconds from the first audio send to the first text sentence. */
  get firstPackageDelay(): number | undefined {
    return this.#firstPackageDelay;
  }

  /** Milliseconds from stop() to the terminal event. */
  get lastPackageDelay(): number | undefined {
    return this.#lastPackageDelay;
  }

  /**
   * Send one raw audio frame. The transport closes the session on a
   * failed send; no extra catch here (anchor parity).
   */
  async sendAudioFrame(data: Uint8Array): Promise<void> {
    if (!(data instanceof Uint8Array)) {
      throw invalidRequest('audio frame must be a Uint8Array');
    }
    this.#firstSentAt ??= performance.now();
    await this.session.sendBinary(data);
  }

  /** Apply context to subsequent audio without restarting recognition. */
  async updateContext(context: Record<string, unknown>): Promise<void> {
    if (!isRecord(context)) throw invalidRequest('context must be an object');
    await this.session.continueTask(context);
  }

  /** End input; events keep arriving through task-finished. Idempotent. */
  stop(): Promise<void> {
    this.#stoppedAt ??= performance.now();
    return this.session.finishTask();
  }

  /**
   * Yield every control event until the task ends (binary frames are
   * skipped, anchor recv_event parity). No single-reader lock: the
   * anchor Recognition allows re-iteration, and the transport settles
   * concurrent reads itself.
   */
  async *events(): AsyncGenerator<WsEvent, void, undefined> {
    const session = this.session;
    // recv-first: the transport flips finished at enqueue time, so a
    // finished pre-check would swallow a queued task-failed. recv
    // drains the queue and returns null once ended and empty.
    for (;;) {
      let frame: WsFrame | null;
      try {
        frame = await session.recv();
      } catch (err) {
        this.close();
        throw err;
      }
      if (frame === null) return;
      if (frame instanceof Uint8Array) continue;
      this.#lastResponse = frame;
      this.#requestId = session.requestId;
      const payload = isRecord(frame['payload']) ? frame['payload'] : {};
      if (payload['usage'] !== undefined && payload['usage'] !== null) {
        // Raw dict, not parseUsage: the anchor keeps the payload shape.
        this.#usage = payload['usage'] as Record<string, unknown>;
      }
      // Metrics are best-effort: a drifted output/sentence still yields.
      const output = isRecord(payload['output']) ? payload['output'] : {};
      const sentence = isRecord(output['sentence']) ? output['sentence'] : {};
      const hasText = pythonTruthy(sentence['text']) && !pythonTruthy(sentence['heartbeat']);
      if (hasText && this.#firstPackageDelay === undefined && this.#firstSentAt !== undefined) {
        this.#firstPackageDelay = performance.now() - this.#firstSentAt;
      }
      if (session.finished && this.#stoppedAt !== undefined) {
        this.#lastPackageDelay = performance.now() - this.#stoppedAt;
      }
      yield frame;
    }
  }

  /**
   * Typed results only: non-result events (task-finished, ...) and
   * heartbeat sentences are dropped, as 1.x does before callbacks.
   */
  async *results(): AsyncGenerator<RecognitionResult, void, undefined> {
    for await (const event of this.events()) {
      const header = isRecord(event['header']) ? event['header'] : {};
      if (header['event'] !== 'result-generated') continue;
      const payload = event['payload'];
      const data: Record<string, unknown> = isRecord(payload) ? { ...payload } : {};
      // setdefault: a payload request_id (even null) wins over the header.
      if (!('request_id' in data)) data['request_id'] = header['request_id'];
      const result = new RecognitionResult(data);
      const sentence = result.getSentence();
      if (sentence !== undefined && pythonTruthy(sentence['heartbeat'])) continue;
      yield result;
    }
  }

  /** Release the socket; idempotent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#session.close();
  }
}