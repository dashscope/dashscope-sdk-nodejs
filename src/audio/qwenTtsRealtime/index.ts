/**
 * Qwen TTS Realtime over WebSocket (Python `audio.qwen_tts_realtime.QwenTtsRealtime` parity).
 *
 * An event-driven client for the `.../api-ws/v1/realtime?model={model}` endpoint:
 * stream text with `appendText`, trigger synthesis with `commit` (or let
 * `server_commit` mode decide), and receive audio deltas via `onEvent`.
 */
import { randomUUID } from 'crypto';
import WebSocket from 'ws';
import Configuration from '../../configuration';
import { getSdkHeaders } from '../../common/sdkHeaders';
import { getDashscopeUserAgent } from '../../common/userAgent';

/** Preset output audio format (Python `qwen_tts_realtime.AudioFormat`). */
export const QwenTtsAudioFormat = {
  PCM_24000HZ_MONO_16BIT: { format: 'pcm', sampleRate: 24000, channels: 'mono', bitRate: '16bit', formatStr: 'pcm16' },
} as const;

export interface QwenTtsAudioFormatSpec {
  format: string;
  sampleRate: number;
  channels: string;
  bitRate: string;
  formatStr: string;
}

/** Callback interface for realtime TTS events (Python `QwenTtsRealtimeCallback`). */
export interface QwenTtsRealtimeCallback {
  onOpen?(): void;
  onClose?(code: number | undefined, reason: string | undefined): void;
  onEvent(event: Record<string, unknown>): void;
}

/** Construction options for `QwenTtsRealtime`. */
export interface QwenTtsRealtimeOptions {
  model: string;
  callback: QwenTtsRealtimeCallback;
  headers?: Record<string, string>;
  workspace?: string;
  /** Custom WebSocket base URL; defaults to the Configuration realtime base path. */
  url?: string;
  apiKey?: string;
}

/** Parameters for `updateSession` (Python `update_session`). */
export interface QwenTtsSessionOptions {
  voice: string;
  /** Output audio format preset; default `QwenTtsAudioFormat.PCM_24000HZ_MONO_16BIT`. */
  responseFormat?: QwenTtsAudioFormatSpec;
  /** Response mode: `server_commit` (default) or `commit`. */
  mode?: string;
  /** Sample rate: 8000/16000/22050/24000/44100/48000. Default 24000. */
  sampleRate?: number;
  /** Volume 0-100, default 50. */
  volume?: number;
  /** Speech rate 0.5-2.0, default 1.0. */
  speechRate?: number;
  /** Output format: mp3/wav/pcm/opus. Overrides `responseFormat`. */
  audioFormat?: string;
  /** Pitch 0.5-2.0, default 1.0. */
  pitchRate?: number;
  /** Bit rate 6-510 (kbps), only for opus/mp3. Default 128. */
  bitRate?: number;
  /** Language for synthesized audio, default 'auto'. */
  languageType?: string;
  /** Enable text normalization. */
  enableTn?: boolean;
  instructions?: string;
  optimizeInstructions?: boolean;
  /** Extra fields merged verbatim into the session config. */
  [key: string]: unknown;
}

const CONNECT_TIMEOUT_MS = 5000;

const KNOWN_SESSION_KEYS = new Set([
  'voice', 'responseFormat', 'mode', 'sampleRate', 'volume', 'speechRate',
  'audioFormat', 'pitchRate', 'bitRate', 'languageType', 'enableTn',
  'instructions', 'optimizeInstructions',
]);

class QwenTtsRealtime {
  private readonly url: string;
  private readonly apiKey: string;
  private readonly workspace?: string;
  private readonly userHeaders?: Record<string, string>;
  private readonly model: string;
  private readonly callback: QwenTtsRealtimeCallback;

  private ws: WebSocket | null = null;
  private config: Record<string, unknown> = {};
  private sessionId: string | null = null;
  private lastMessage: Record<string, unknown> | null = null;
  private lastResponseId: string | null = null;
  private lastFirstTextTime: number | null = null;
  private lastFirstAudioDelay: number | null = null;

  constructor(configuration: Configuration, options: QwenTtsRealtimeOptions) {
    if (!options || !options.model) throw new Error('Model is required!');
    if (!options.callback) throw new Error('Callback is required!');
    this.model = options.model;
    this.callback = options.callback;
    this.userHeaders = options.headers;
    this.workspace = options.workspace ?? configuration.getWorkspace();
    this.apiKey = options.apiKey ?? configuration.getApiKey();
    const base = options.url ?? configuration.getRealtimeBasePath();
    this.url = `${base}?model=${this.model}`;
  }

  private generateEventId(): string {
    return `event_${randomUUID().replace(/-/g, '')}`;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      ...(this.userHeaders || {}),
      'user-agent': getDashscopeUserAgent(),
      Authorization: `Bearer ${this.apiKey}`,
      ...getSdkHeaders('audio'),
    };
    if (this.workspace) {
      headers['X-DashScope-WorkSpace'] = this.workspace;
    }
    return headers;
  }

  /** Connect to the server. Resolves once the connection is open. */
  connect(): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const ws = new WebSocket(this.url, { headers: this.buildHeaders() });
      this.ws = ws;

      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try {
            ws.terminate();
          } catch {
            /* ignore */
          }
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
        try {
          this.callback.onOpen?.();
        } catch (e) {
          // User callback errors must not crash the process (Python parity).
          console.error('QwenTtsRealtime callback error:', e);
        }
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
      // ws v8 delivers text frames as Buffer too; rely on `isBinary`, not the JS type.
      if (isBinary) {
        console.error('should not receive binary message in qwen tts realtime api');
        return;
      }
      this.onMessage(Buffer.isBuffer(data) ? data.toString('utf-8') : String(data));
    });
    ws.on('close', (code: number, reason: Buffer) => {
      try {
        this.callback.onClose?.(code, reason ? reason.toString('utf-8') : undefined);
      } catch (e) {
        console.error('QwenTtsRealtime callback error:', e);
      }
    });
    ws.on('error', () => {
      // Do not raise here; let the connection close naturally (Python parity).
    });
  }

  private onMessage(message: string): void {
    let json: Record<string, unknown>;
    try {
      json = JSON.parse(message) as Record<string, unknown>;
    } catch {
      console.error(`Failed to parse message as JSON: ${message.slice(0, 200)}`);
      return;
    }
    this.lastMessage = json;
    // Track internal state before invoking the user callback so a callback
    // exception cannot lose one-shot events like session.created.
    const type = json.type as string | undefined;
    if (type === 'session.created') {
      const session = json.session as Record<string, unknown> | undefined;
      this.sessionId = (session?.id as string) ?? null;
    } else if (type === 'response.created') {
      const response = json.response as Record<string, unknown> | undefined;
      this.lastResponseId = (response?.id as string) ?? null;
    } else if (type === 'response.audio.delta') {
      if (this.lastFirstTextTime && this.lastFirstAudioDelay === null) {
        this.lastFirstAudioDelay = Date.now() - this.lastFirstTextTime;
      }
    }
    try {
      this.callback.onEvent(json);
    } catch (e) {
      // User callback errors must not crash the process; keep the connection
      // alive (Python `on_message` catches all exceptions for the same reason).
      console.error('QwenTtsRealtime callback error:', e);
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

  private sendEvent(type: string, extra?: Record<string, unknown>): void {
    this.sendStr(JSON.stringify({
      event_id: this.generateEventId(),
      type,
      ...(extra || {}),
    }));
  }

  /** Update the session configuration; should be used before creating a response. */
  updateSession(options: QwenTtsSessionOptions): void {
    const {
      voice,
      responseFormat = QwenTtsAudioFormat.PCM_24000HZ_MONO_16BIT,
      mode = 'server_commit',
      sampleRate, volume, speechRate, audioFormat, pitchRate, bitRate,
      languageType, enableTn, instructions, optimizeInstructions,
    } = options;

    const config: Record<string, unknown> = {
      voice,
      mode,
      response_format: responseFormat.format,
      sample_rate: responseFormat.sampleRate,
    };
    if (sampleRate !== undefined && sampleRate !== null) config.sample_rate = sampleRate;
    if (volume !== undefined && volume !== null) config.volume = volume;
    if (speechRate !== undefined && speechRate !== null) config.speech_rate = speechRate;
    if (audioFormat !== undefined && audioFormat !== null) config.response_format = audioFormat;
    if (pitchRate !== undefined && pitchRate !== null) config.pitch_rate = pitchRate;
    if (bitRate !== undefined && bitRate !== null) config.bit_rate = bitRate;
    if (enableTn !== undefined && enableTn !== null) config.enable_tn = enableTn;
    if (languageType !== undefined && languageType !== null) config.language_type = languageType;
    if (instructions !== undefined && instructions !== null) config.instructions = instructions;
    if (optimizeInstructions !== undefined && optimizeInstructions !== null) {
      config.optimize_instructions = optimizeInstructions;
    }
    // Merge any extra kwargs (unknown keys) verbatim.
    for (const [key, value] of Object.entries(options)) {
      if (!KNOWN_SESSION_KEYS.has(key)) {
        config[key] = value;
      }
    }

    this.config = config;
    this.sendEvent('session.update', { session: this.config });
  }

  /** Append text to the server-side input buffer. */
  appendText(text: string): void {
    this.sendEvent('input_text_buffer.append', { text });
    if (this.lastFirstTextTime === null) {
      this.lastFirstTextTime = Date.now();
    }
  }

  /** Commit the text sent before, creating a response and starting synthesis. */
  commit(): void {
    this.sendEvent('input_text_buffer.commit');
  }

  /** Clear the text sent to the server before. */
  clearAppendedText(): void {
    this.sendEvent('input_text_buffer.clear');
  }

  /** Cancel the current response. */
  cancelResponse(): void {
    this.sendEvent('response.cancel');
  }

  /** Send a raw JSON string to the server. */
  sendRaw(rawData: string): void {
    this.sendStr(rawData);
  }

  /** Finish the text stream; the server synthesizes the buffer and closes the connection. */
  finish(): void {
    this.sendEvent('session.finish');
  }

  /** Close the connection to the server. */
  close(): void {
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        /* ignore */
      }
    }
  }

  getSessionId(): string | null {
    return this.sessionId;
  }

  getLastMessage(): Record<string, unknown> | null {
    return this.lastMessage;
  }

  getLastResponseId(): string | null {
    return this.lastResponseId;
  }

  /** Time (ms) between the first appended text and the first audio delta. */
  getFirstAudioDelay(): number | null {
    return this.lastFirstAudioDelay;
  }
}

export default QwenTtsRealtime;