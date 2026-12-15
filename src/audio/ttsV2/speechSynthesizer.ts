/**
 * CosyVoice v2 speech synthesis over duplex WebSocket
 * (Python `audio.tts_v2.SpeechSynthesizer` parity).
 *
 * Supports one-shot `call()` and streaming input (`streamingCall` / `streamingFlush` /
 * `streamingComplete` / `streamingCancel`). With a callback, audio arrives via
 * `onData` in real time; without one, `call()` resolves with the complete audio.
 */
import { randomUUID } from 'crypto';
import WebSocket from 'ws';
import Configuration from '../../configuration';
import { getSdkHeaders } from '../../common/sdkHeaders';
import { getDashscopeUserAgent } from '../../common/userAgent';
import { ActionType, EventType, WebsocketStreamingMode } from '../../common/websocketClient';

/** Preset audio format (Python `tts_v2.AudioFormat` enum member). */
export interface TtsV2AudioFormatSpec {
  format: string;
  sampleRate: number;
  channels: string;
  bitRate: number;
}

/** Preset audio formats (Python `tts_v2.AudioFormat`). */
export const TtsV2AudioFormat = {
  DEFAULT: { format: 'Default', sampleRate: 0, channels: '0', bitRate: 0 },
  WAV_8000HZ_MONO_16BIT: { format: 'wav', sampleRate: 8000, channels: 'mono', bitRate: 0 },
  WAV_16000HZ_MONO_16BIT: { format: 'wav', sampleRate: 16000, channels: 'mono', bitRate: 16 },
  WAV_22050HZ_MONO_16BIT: { format: 'wav', sampleRate: 22050, channels: 'mono', bitRate: 16 },
  WAV_24000HZ_MONO_16BIT: { format: 'wav', sampleRate: 24000, channels: 'mono', bitRate: 16 },
  WAV_44100HZ_MONO_16BIT: { format: 'wav', sampleRate: 44100, channels: 'mono', bitRate: 16 },
  WAV_48000HZ_MONO_16BIT: { format: 'wav', sampleRate: 48000, channels: 'mono', bitRate: 16 },
  MP3_8000HZ_MONO_128KBPS: { format: 'mp3', sampleRate: 8000, channels: 'mono', bitRate: 128 },
  MP3_16000HZ_MONO_128KBPS: { format: 'mp3', sampleRate: 16000, channels: 'mono', bitRate: 128 },
  MP3_22050HZ_MONO_256KBPS: { format: 'mp3', sampleRate: 22050, channels: 'mono', bitRate: 256 },
  MP3_24000HZ_MONO_256KBPS: { format: 'mp3', sampleRate: 24000, channels: 'mono', bitRate: 256 },
  MP3_44100HZ_MONO_256KBPS: { format: 'mp3', sampleRate: 44100, channels: 'mono', bitRate: 256 },
  MP3_48000HZ_MONO_256KBPS: { format: 'mp3', sampleRate: 48000, channels: 'mono', bitRate: 256 },
  PCM_8000HZ_MONO_16BIT: { format: 'pcm', sampleRate: 8000, channels: 'mono', bitRate: 16 },
  PCM_16000HZ_MONO_16BIT: { format: 'pcm', sampleRate: 16000, channels: 'mono', bitRate: 16 },
  PCM_22050HZ_MONO_16BIT: { format: 'pcm', sampleRate: 22050, channels: 'mono', bitRate: 16 },
  PCM_24000HZ_MONO_16BIT: { format: 'pcm', sampleRate: 24000, channels: 'mono', bitRate: 16 },
  PCM_44100HZ_MONO_16BIT: { format: 'pcm', sampleRate: 44100, channels: 'mono', bitRate: 16 },
  PCM_48000HZ_MONO_16BIT: { format: 'pcm', sampleRate: 48000, channels: 'mono', bitRate: 16 },
  OGG_OPUS_8KHZ_MONO_32KBPS: { format: 'opus', sampleRate: 8000, channels: 'mono', bitRate: 32 },
  OGG_OPUS_8KHZ_MONO_16KBPS: { format: 'opus', sampleRate: 8000, channels: 'mono', bitRate: 16 },
  OGG_OPUS_16KHZ_MONO_16KBPS: { format: 'opus', sampleRate: 16000, channels: 'mono', bitRate: 16 },
  OGG_OPUS_16KHZ_MONO_32KBPS: { format: 'opus', sampleRate: 16000, channels: 'mono', bitRate: 32 },
  OGG_OPUS_16KHZ_MONO_64KBPS: { format: 'opus', sampleRate: 16000, channels: 'mono', bitRate: 64 },
  OGG_OPUS_24KHZ_MONO_16KBPS: { format: 'opus', sampleRate: 24000, channels: 'mono', bitRate: 16 },
  OGG_OPUS_24KHZ_MONO_32KBPS: { format: 'opus', sampleRate: 24000, channels: 'mono', bitRate: 32 },
  OGG_OPUS_24KHZ_MONO_64KBPS: { format: 'opus', sampleRate: 24000, channels: 'mono', bitRate: 64 },
  OGG_OPUS_48KHZ_MONO_16KBPS: { format: 'opus', sampleRate: 48000, channels: 'mono', bitRate: 16 },
  OGG_OPUS_48KHZ_MONO_32KBPS: { format: 'opus', sampleRate: 48000, channels: 'mono', bitRate: 32 },
  OGG_OPUS_48KHZ_MONO_64KBPS: { format: 'opus', sampleRate: 48000, channels: 'mono', bitRate: 64 },
} as const satisfies Record<string, TtsV2AudioFormatSpec>;

/** Hot fix parameters for pronunciation and text replacement (Python `HotFix`). */
export interface TtsV2HotFix {
  /** e.g. [{ "草地": "cao3 di4" }] */
  pronunciation?: Array<Record<string, string>>;
  /** e.g. [{ "草地": "草弟" }] */
  replace?: Array<Record<string, string>>;
}

/** Callback for real-time synthesis results (Python `tts_v2.ResultCallback`). */
export interface TtsV2ResultCallback {
  onOpen?(): void;
  onComplete?(): void;
  onError?(message: string): void;
  onClose?(): void;
  /** Raw JSON event text (`result-generated`). */
  onEvent?(message: string): void;
  onData?(data: Buffer): void;
}

/** Construction options for `TtsV2Synthesizer`. */
export interface TtsV2Options {
  model: string;
  voice: string;
  format?: TtsV2AudioFormatSpec;
  /** Volume 0-100, default 50. */
  volume?: number;
  /** Speech rate 0.5-2, default 1.0. */
  speech_rate?: number;
  /** Pitch 0.5-2, default 1.0. */
  pitch_rate?: number;
  /** Seed 0-65535, default 0. */
  seed?: number;
  synthesis_type?: number;
  /** Instruction, max length 128. */
  instruction?: string;
  /** Supported languages: zh, en. */
  language_hints?: string[];
  headers?: Record<string, string>;
  callback?: TtsV2ResultCallback;
  workspace?: string;
  /** Custom WebSocket URL; defaults to the Configuration WebSocket base path. */
  url?: string;
  apiKey?: string;
  hot_fix?: TtsV2HotFix;
  /** Extra parameters merged into the run-task `parameters`. */
  additional_params?: Record<string, unknown>;
}

const CONNECT_TIMEOUT_MS = 5000;
const START_TIMEOUT_MS = 10000;
const DEFAULT_COMPLETE_TIMEOUT_MS = 600000;
const DEFAULT_CANCEL_TIMEOUT_MS = 10000;

type Waiter = ((err?: Error) => void) | null;

class TtsV2Synthesizer {
  private readonly options: TtsV2Options;
  private readonly url: string;
  private readonly apiKey: string;
  private readonly workspace?: string;
  private readonly callback?: TtsV2ResultCallback;
  private readonly additionalParams: Record<string, unknown>;

  private ws: WebSocket | null = null;
  private taskId: string = randomUUID().replace(/-/g, '');
  private started = false;
  private stopped = false;
  private audioChunks: Buffer[] = [];
  private lastResponse: Record<string, unknown> | null = null;
  private receiverError: Error | null = null;
  private startStreamTimestamp = -1;
  private firstPackageTimestamp = -1;
  private startWaiter: Waiter = null;
  private completeWaiters = new Set<NonNullable<Waiter>>();
  private starting: Promise<void> | null = null;

  constructor(configuration: Configuration, options: TtsV2Options) {
    if (!options || !options.model) throw new Error('Model is required!');
    if (!options.voice) throw new Error('voice is required!');
    this.options = options;
    this.callback = options.callback;
    this.workspace = options.workspace ?? configuration.getWorkspace();
    this.apiKey = options.apiKey ?? configuration.getApiKey();
    this.url = options.url ?? configuration.getWebSocketBasePath();
    this.additionalParams = { ...(options.additional_params || {}) };
    if (options.hot_fix) {
      this.additionalParams.hot_fix = options.hot_fix;
    }
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'user-agent': getDashscopeUserAgent(),
      Authorization: `Bearer ${this.apiKey}`,
      ...getSdkHeaders('audio'),
      ...(this.options.headers || {}),
    };
    if (this.workspace) headers['X-DashScope-WorkSpace'] = this.workspace;
    return headers;
  }

  private connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url, { headers: this.buildHeaders() });
      this.ws = ws;
      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          ws.terminate();
          reject(new Error(
            'websocket connection could not established within 5s. ' +
            'Please check your network connection, firewall settings, or server status.',
          ));
        }
      }, CONNECT_TIMEOUT_MS);
      ws.on('open', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.attachHandlers(ws);
        resolve();
      });
      ws.on('error', (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });
    });
  }

  private attachHandlers(ws: WebSocket): void {
    ws.on('message', (data: Buffer | string, isBinary: boolean) => {
      if (ws !== this.ws) return; // stale socket after reconnect
      // ws v8 delivers text frames as Buffer too; rely on `isBinary`, not the JS type.
      if (isBinary) {
        this.onAudio(data as Buffer);
      } else {
        this.onText(Buffer.isBuffer(data) ? data.toString('utf-8') : String(data));
      }
    });
    ws.on('close', () => {
      if (ws !== this.ws) return;
      // Settle pending waiters so callers fail fast instead of hanging until timeout.
      const err = new Error('WebSocket connection closed before task finished.');
      const taskActive = this.started || this.startWaiter !== null || this.completeWaiters.size > 0;
      this.startWaiter?.(err);
      this.releaseCompleteWaiters(err);
      this.stopped = true;
      this.started = false;
      // Notify callback-mode users of abnormal disconnects; on the normal
      // FINISHED path the task is already cleaned up, so this stays silent.
      if (taskActive && this.callback) {
        try {
          this.callback.onError?.(err.message);
          this.callback.onClose?.();
        } catch (e) {
          console.error('TtsV2Synthesizer callback error:', e);
        }
      }
    });
    ws.on('error', () => {
      // Do not raise here; let the connection close naturally (Python parity).
    });
  }

  private onAudio(data: Buffer): void {
    if (this.firstPackageTimestamp < 0) {
      this.firstPackageTimestamp = Date.now();
    }
    if (!this.callback) {
      this.audioChunks.push(Buffer.from(data));
    }
    try {
      this.callback?.onData?.(data);
    } catch (e) {
      // User callback errors must not crash the process (Python parity).
      console.error('TtsV2Synthesizer callback error:', e);
    }
  }

  private onText(message: string): void {
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(message) as Record<string, unknown>;
    } catch {
      console.error('Failed to parse message as JSON.');
      return;
    }
    this.lastResponse = json;
    const header = (json.header || {}) as Record<string, string>;
    const event = header.event;
    try {
      if (event === EventType.STARTED) {
        this.startWaiter?.();
      } else if (event === EventType.FINISHED) {
        this.releaseCompleteWaiters();
        this.callback?.onComplete?.();
        this.callback?.onClose?.();
      } else if (event === EventType.FAILED) {
        const code = header.error_code || '';
        const errorMessage = header.error_message || message;
        this.receiverError = new Error(`WebSocket task failed: ${code} - ${errorMessage}`);
        this.startWaiter?.();
        this.releaseCompleteWaiters();
        if (this.callback) {
          this.callback.onError?.(message);
          this.callback.onClose?.();
        }
      } else if (event === EventType.GENERATED) {
        this.callback?.onEvent?.(message);
      }
    } catch (e) {
      // User callback errors must not crash the process (Python parity).
      console.error('TtsV2Synthesizer callback error:', e);
    }
  }

  private sendStr(data: string): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error(
        'WebSocket connection is not established or has been closed. ' +
        'Please call connect() first and ensure the connection is active.',
      );
    }
    this.ws.send(data);
  }

  private buildStartMessage(): string {
    const {
      model, voice, format = TtsV2AudioFormat.DEFAULT,
      volume = 50, speech_rate = 1.0, pitch_rate = 1.0,
      seed = 0, synthesis_type = 0, instruction, language_hints,
    } = this.options;
    const parameters: Record<string, unknown> = {
      voice,
      volume,
      text_type: 'PlainText',
      sample_rate: format.sampleRate,
      rate: speech_rate,
      format: format.format,
      pitch: pitch_rate,
      seed,
      type: synthesis_type,
    };
    if (format.format === 'opus') parameters.bit_rate = format.bitRate;
    Object.assign(parameters, this.additionalParams);
    if (instruction !== undefined && instruction !== null) parameters.instruction = instruction;
    if (language_hints !== undefined && language_hints !== null) parameters.language_hints = language_hints;
    return JSON.stringify({
      header: { action: ActionType.START, task_id: this.taskId, streaming: WebsocketStreamingMode.DUPLEX },
      payload: {
        model,
        task_group: 'audio',
        task: 'tts',
        function: 'SpeechSynthesizer',
        input: {},
        parameters,
      },
    });
  }

  private buildContinueMessage(input: Record<string, unknown>): string {
    return JSON.stringify({
      header: { action: ActionType.CONTINUE, task_id: this.taskId, streaming: WebsocketStreamingMode.DUPLEX },
      payload: {
        model: this.options.model,
        task_group: 'audio',
        task: 'tts',
        function: 'SpeechSynthesizer',
        input,
      },
    });
  }

  private buildFinishMessage(directive?: string): string {
    const input: Record<string, unknown> = {};
    if (directive !== undefined) input.directive = directive;
    return JSON.stringify({
      header: { action: ActionType.FINISHED, task_id: this.taskId, streaming: WebsocketStreamingMode.DUPLEX },
      payload: { input },
    });
  }

  private waitStart(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = (err) => {
        clearTimeout(timer);
        if (this.startWaiter === waiter) this.startWaiter = null;
        if (err) reject(err); else resolve();
      };
      const timer = setTimeout(() => {
        if (this.startWaiter === waiter) this.startWaiter = null;
        reject(new Error('start speech synthesizer failed within 10s.'));
      }, START_TIMEOUT_MS);
      this.startWaiter = waiter;
    });
  }

  private waitComplete(timeoutMillis?: number): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let timer: NodeJS.Timeout | null = null;
      const waiter: NonNullable<Waiter> = (err) => {
        if (timer) clearTimeout(timer);
        this.completeWaiters.delete(waiter);
        if (err) reject(err); else resolve();
      };
      if (timeoutMillis !== undefined && timeoutMillis !== null && timeoutMillis > 0) {
        timer = setTimeout(() => {
          this.completeWaiters.delete(waiter);
          reject(new Error(`speech synthesizer wait for complete timeout ${timeoutMillis}ms`));
        }, timeoutMillis);
      }
      // Shared-event semantics (Python `complete_event`): every waiter is
      // released on FINISHED/FAILED/close; each timer only removes itself.
      this.completeWaiters.add(waiter);
    });
  }

  private releaseCompleteWaiters(err?: Error): void {
    for (const waiter of [...this.completeWaiters]) waiter(err);
  }

  private async startStream(): Promise<void> {
    if (this.started) throw new Error('task has already started.');
    // Fresh task id per task (Python generates one per Request).
    this.taskId = randomUUID().replace(/-/g, '');
    this.startStreamTimestamp = Date.now();
    this.firstPackageTimestamp = -1;
    this.audioChunks = [];
    this.receiverError = null;
    this.stopped = false;
    // Reconnect unless the socket is fully open: after cleanup it may still
    // be CLOSING, which cannot carry a new task.
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      await this.connect();
    }
    this.sendStr(this.buildStartMessage());
    await this.waitStart();
    if (this.receiverError) {
      this.cleanupTask();
      throw this.receiverError;
    }
    this.started = true;
    try {
      this.callback?.onOpen?.();
    } catch (e) {
      console.error('TtsV2Synthesizer callback error:', e);
    }
  }

  /** Re-entrancy guard: concurrent callers share one in-flight start. */
  private ensureStarted(): Promise<void> {
    if (this.started) return Promise.resolve();
    if (!this.starting) {
      this.starting = this.startStream().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  private cleanupTask(): void {
    this.close();
    this.stopped = true;
    this.started = false;
  }

  private assertRunning(): void {
    if (!this.started) throw new Error('speech synthesizer has not been started.');
    if (this.stopped) throw new Error('speech synthesizer task has stopped.');
  }

  /**
   * Streaming input mode: send text (may be called multiple times).
   * A session is created on the first call; end it with `streamingComplete`.
   */
  async streamingCall(text: string): Promise<void> {
    await this.ensureStarted();
    this.assertRunning();
    this.sendStr(this.buildContinueMessage({ text }));
  }

  /** Flush the buffered text on the server side. */
  streamingFlush(): void {
    this.assertRunning();
    this.sendStr(this.buildContinueMessage({ flush: true }));
  }

  /**
   * Stop the streaming input task and wait for all remaining audio.
   * In blocking mode (no callback), a server task-failed error is thrown here.
   */
  async streamingComplete(completeTimeoutMillis: number = DEFAULT_COMPLETE_TIMEOUT_MS): Promise<void> {
    this.assertRunning();
    this.sendStr(this.buildFinishMessage());
    try {
      await this.waitComplete(completeTimeoutMillis);
    } finally {
      this.cleanupTask();
    }
    if (!this.callback && this.receiverError) throw this.receiverError;
  }

  /**
   * Stop the streaming input task without waiting; listen for completion via
   * the `onComplete` callback. Do not destroy the callback before it fires.
   */
  asyncStreamingComplete(completeTimeoutMillis: number = DEFAULT_COMPLETE_TIMEOUT_MS): void {
    this.assertRunning();
    this.sendStr(this.buildFinishMessage());
    void this.waitComplete(completeTimeoutMillis)
      .catch(() => { /* errors are delivered through the callback in async mode */ })
      .finally(() => this.cleanupTask());
  }

  /**
   * Immediately terminate the task, discarding undelivered audio
   * (finish-task with `directive=cancel`).
   */
  async streamingCancel(completeTimeoutMillis: number = DEFAULT_CANCEL_TIMEOUT_MS): Promise<void> {
    if (!this.started) throw new Error('speech synthesizer has not been started.');
    if (this.stopped) return;
    this.sendStr(this.buildFinishMessage('cancel'));
    try {
      await this.waitComplete(completeTimeoutMillis);
    } catch {
      console.warn(
        `speech synthesizer wait for task-finished after cancel timeout ${completeTimeoutMillis}ms, force closing.`,
      );
    } finally {
      this.cleanupTask();
    }
  }

  /**
   * One-shot synthesis. With a callback, resolves immediately with `null` and
   * audio arrives via `onData`; otherwise resolves with the complete audio.
   */
  async call(text: string, timeoutMillis?: number): Promise<Buffer | null> {
    this.additionalParams.enable_ssml = true;
    await this.ensureStarted();
    this.sendStr(this.buildContinueMessage({ text }));
    if (this.callback) {
      this.asyncStreamingComplete(timeoutMillis);
      return null;
    }
    await this.streamingComplete(timeoutMillis);
    return this.audioChunks.length > 0 ? Buffer.concat(this.audioChunks) : null;
  }

  /** Close the WebSocket connection. */
  close(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  getLastRequestId(): string {
    return this.taskId;
  }

  /** Time (ms) between sending text and receiving the first audio package. */
  getFirstPackageDelay(): number {
    return this.firstPackageTimestamp - this.startStreamTimestamp;
  }

  getResponse(): Record<string, unknown> | null {
    return this.lastResponse;
  }
}

export default TtsV2Synthesizer;