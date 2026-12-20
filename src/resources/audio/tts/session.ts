/**
 * Duplex speech-synthesis session (anchor resources/audio/tts.py
 * SynthesisSession). One websocket task: continue-task carries text
 * fragments, binary frames carry audio down, finish-task ends input.
 *
 * Node differences from the anchor, both deliberate:
 * - connect() resolves to an already-started session (the anchor defers
 *   start() to the context manager; Node has no `with` equivalent).
 * - events()/audioChunks() are async generators with the anchor's
 *   non-blocking single-reader lock, acquired on first iteration.
 */
import { performance } from 'node:perf_hooks';
import { DashScopeError, isDashScopeError } from '../../../core/errors.js';
import { isRecord, isString } from '../../../core/json.js';
import { pythonTruthy } from '../../../core/pageEnvelope.js';
import { invalidRequest } from '../../../core/validate.js';
import { parseUsage } from '../../../protocols/completionParsing.js';
import type { Usage } from '../../../protocols/chatContract.js';
import type { WsEvent, WsFrame, WsPort, WsSessionPort } from '../../../core/ws.js';

/** Input for `client.audio.tts.connect/stream/synthesize`. */
export interface TtsConnectInput {
  /** Defaults to 'cosyvoice-v1'. */
  model?: string;
  /** Defaults to 'longxiaochun'. */
  voice?: string;
  /** Audio container; defaults to 'mp3'. */
  format?: string;
  /** Defaults to 22050. */
  sampleRate?: number;
  volume?: number;
  rate?: number;
  pitch?: number;
  languageHints?: string[];
  /** Non-null rides as a wire key and flips text_type to 'SSML'. */
  enableSsml?: boolean;
  /** Escape hatch: merged over the base, under the named fields. */
  parameters?: Record<string, unknown>;
  /** Explicit endpoint; overrides the workspace/region derivation. */
  url?: string;
  apiKey?: string;
  workspace?: string;
  timeoutMs?: number;
  headers?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
}

/**
 * Anchor _merged_parameters: base keys first, the `parameters` escape
 * hatch over them (voice/format/sample_rate stay overridable), then the
 * named volume/rate/pitch/languageHints/enableSsml win last. enableSsml
 * also rides as its own wire key and maps onto text_type. Spread (not
 * Object.assign) keeps a wire `__proto__` key an own property instead
 * of a prototype write.
 */
export function mergeSynthesisParameters(input: TtsConnectInput): Record<string, unknown> {
  const base: Record<string, unknown> = {
    voice: input.voice ?? 'longxiaochun',
    format: input.format ?? 'mp3',
    sample_rate: input.sampleRate ?? 22050,
    text_type: 'PlainText',
  };
  const merged: Record<string, unknown> = pythonTruthy(input.parameters)
    ? { ...base, ...input.parameters }
    : base;
  if (input.volume !== undefined && input.volume !== null) merged['volume'] = input.volume;
  if (input.rate !== undefined && input.rate !== null) merged['rate'] = input.rate;
  if (input.pitch !== undefined && input.pitch !== null) merged['pitch'] = input.pitch;
  if (input.languageHints !== undefined && input.languageHints !== null) {
    merged['language_hints'] = input.languageHints;
  }
  if (input.enableSsml !== undefined && input.enableSsml !== null) {
    merged['enable_ssml'] = input.enableSsml;
    merged['text_type'] = input.enableSsml ? 'SSML' : 'PlainText';
  }
  return merged;
}

export class SynthesisSession {
  #session: WsSessionPort;
  #closed = false;
  #readerActive = false;
  #firstTextAt: number | undefined;
  #lastResponse: WsEvent | undefined;
  #usage: Usage | undefined;
  #firstPackageDelay: number | undefined;

  private constructor(session: WsSessionPort) {
    this.#session = session;
  }

  /** Open the socket and run the task; any failure closes the socket. */
  static async start(ws: WsPort, input: TtsConnectInput): Promise<SynthesisSession> {
    const session = await ws.open({
      url: input.url,
      apiKey: input.apiKey,
      workspace: input.workspace,
      headers: input.headers,
      module: 'audio',
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
    const synthesis = new SynthesisSession(session);
    try {
      const started = await session.runTask({
        taskGroup: 'audio',
        task: 'tts',
        function: 'SpeechSynthesizer',
        model: input.model ?? 'cosyvoice-v1',
        parameters: mergeSynthesisParameters(input),
        input: {},
      });
      // Anchor start() records the task-started frame too.
      synthesis.#recordResponse(started);
    } catch (err) {
      synthesis.close();
      throw err;
    }
    return synthesis;
  }

  /** The transport session; rejects once closed (anchor .session). */
  get session(): WsSessionPort {
    if (this.closed) {
      throw new DashScopeError('synthesis session is not open', { kind: 'closed' });
    }
    return this.#session;
  }

  get closed(): boolean {
    return this.#closed || this.#session.closed;
  }

  /** Task id; still readable after close (anchor task_id). */
  get taskId(): string {
    return this.#session.taskId;
  }

  /** Latest server request id, falling back to the task id. */
  get requestId(): string {
    return this.#session.requestId;
  }

  /** Last control event seen, including a failed frame's body. */
  get lastResponse(): WsEvent | undefined {
    return this.#lastResponse;
  }

  /** Usage from the latest event payload that carried one. */
  get usage(): Usage | undefined {
    return this.#usage;
  }

  /** Milliseconds from the first sendText to the first audio frame. */
  get firstPackageDelay(): number | undefined {
    return this.#firstPackageDelay;
  }

  /** Send one text fragment; a transport failure closes the session. */
  async sendText(text: string): Promise<void> {
    if (!isString(text)) throw invalidRequest('text must be a string');
    this.#firstTextAt ??= performance.now();
    try {
      await this.#session.continueTask({ text });
    } catch (err) {
      this.close();
      throw err;
    }
  }

  /** Flush buffered text into synthesis without ending input. */
  async flush(): Promise<void> {
    try {
      await this.#session.continueTask({ flush: true });
    } catch (err) {
      this.close();
      throw err;
    }
  }

  /** End input; audio and the terminal event keep arriving. */
  stop(): Promise<void> {
    return this.#session.finishTask();
  }

  /** Cancel the task; sent at most once, still allowed after stop(). */
  cancel(): Promise<void> {
    return this.#session.finishTask({ directive: 'cancel' });
  }

  /**
   * Yield every frame (events and audio) until the task ends. Only one
   * events()/audioChunks() iterator may run at a time; the lock releases
   * when the iterator completes, throws or is returned early.
   */
  async *events(): AsyncGenerator<WsFrame, void, undefined> {
    if (this.#readerActive) {
      throw new DashScopeError('only one events() or audioChunks() iterator', {
        kind: 'closed',
      });
    }
    this.#readerActive = true;
    try {
      // recv-first: the transport flips finished at enqueue time, so a
      // finished pre-check would swallow a queued task-failed. recv
      // drains the queue (surfacing terminal errors, yielding the
      // terminal event) and returns null once ended and empty.
      for (;;) {
        let frame: WsFrame | null;
        try {
          frame = await this.#session.recv();
        } catch (err) {
          if (isDashScopeError(err) && isRecord(err.body)) {
            this.#recordResponse(err.body);
          }
          this.close();
          throw err;
        }
        if (frame === null) return;
        if (frame instanceof Uint8Array) {
          if (this.#firstPackageDelay === undefined && this.#firstTextAt !== undefined) {
            this.#firstPackageDelay = performance.now() - this.#firstTextAt;
          }
        } else {
          this.#recordResponse(frame);
        }
        yield frame;
      }
    } finally {
      this.#readerActive = false;
    }
  }

  /** Audio frames only; retains the latest usage/lastResponse. */
  async *audioChunks(): AsyncGenerator<Uint8Array, void, undefined> {
    const events = this.events();
    try {
      for await (const frame of events) {
        if (frame instanceof Uint8Array) yield frame;
      }
    } finally {
      await events.return(undefined);
    }
  }

  /** Release the socket; idempotent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#session.close();
  }

  #recordResponse(event: WsEvent): void {
    this.#lastResponse = event;
    const payload = event['payload'];
    if (isRecord(payload) && payload['usage'] !== undefined && payload['usage'] !== null) {
      const usage = parseUsage(payload['usage']);
      if (usage !== undefined) this.#usage = usage;
    }
  }
}