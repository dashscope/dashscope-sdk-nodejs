/**
 * `client.audio.tts`: one-shot HTTP synthesis (`http`) plus the duplex
 * websocket plane (anchor resources/audio/tts.py Tts). connect() opens
 * and starts a SynthesisSession; stream()/synthesize() run the whole
 * send-text → stop → drain cycle and always release the socket.
 * withResponse:true exposes per-call metrics (SynthesisStream /
 * SynthesisResult) instead of bare audio.
 */
import type { RequestPort } from '../../../core/request.js';
import type { WsPort } from '../../../core/ws.js';
import { HttpTts } from '../httpTts/index.js';
import { SynthesisSession, type TtsConnectInput } from './session.js';
import { SynthesisStream, type SynthesisResult } from './stream.js';

/** Connect input plus the withResponse metrics switch. */
export type TtsCallInput = TtsConnectInput & { withResponse?: boolean };

function concatAudio(chunks: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const chunk of chunks) total += chunk.byteLength;
  const audio = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    audio.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return audio;
}

export class Tts {
  /** `tts.http` mirrors the anchor namespace. */
  readonly http: HttpTts;
  #ws: WsPort;

  constructor(port: RequestPort, ws: WsPort) {
    this.http = new HttpTts(port);
    this.#ws = ws;
  }

  /** Open a started duplex session; the caller owns close(). */
  connect(input: TtsConnectInput = {}): Promise<SynthesisSession> {
    return SynthesisSession.start(this.#ws, input);
  }

  /** Yield audio chunks for one text; early break still closes. */
  stream(
    text: string,
    input?: TtsConnectInput & { withResponse?: false },
  ): AsyncGenerator<Uint8Array, void, undefined>;
  /** With metrics: a closable stream retaining them after close. */
  stream(text: string, input: TtsConnectInput & { withResponse: true }): SynthesisStream;
  stream(
    text: string,
    input: TtsCallInput = {},
  ): AsyncGenerator<Uint8Array, void, undefined> | SynthesisStream {
    if (input.withResponse) {
      return new SynthesisStream(() => this.connect(input), text);
    }
    return this.#audioStream(text, input);
  }

  async *#audioStream(
    text: string,
    input: TtsConnectInput,
  ): AsyncGenerator<Uint8Array, void, undefined> {
    const stream = new SynthesisStream(() => this.connect(input), text);
    try {
      yield* stream;
    } finally {
      stream.close();
    }
  }

  /** Synthesize the whole text; returns the concatenated audio. */
  synthesize(
    text: string,
    input?: TtsConnectInput & { withResponse?: false },
  ): Promise<Uint8Array>;
  /** With metrics: audio plus task/request ids, delay, usage, lastResponse. */
  synthesize(
    text: string,
    input: TtsConnectInput & { withResponse: true },
  ): Promise<SynthesisResult>;
  async synthesize(
    text: string,
    input: TtsCallInput = {},
  ): Promise<Uint8Array | SynthesisResult> {
    if (input.withResponse) {
      const stream = new SynthesisStream(() => this.connect(input), text);
      const chunks: Uint8Array[] = [];
      try {
        for await (const chunk of stream) chunks.push(chunk);
      } finally {
        stream.close();
      }
      // Metrics stay readable after close (anchor reads them post-with).
      return {
        audio: concatAudio(chunks),
        taskId: stream.taskId,
        requestId: stream.requestId,
        firstPackageDelay: stream.firstPackageDelay,
        usage: stream.usage,
        lastResponse: stream.lastResponse,
      };
    }
    const chunks: Uint8Array[] = [];
    for await (const chunk of this.#audioStream(text, input)) chunks.push(chunk);
    return concatAudio(chunks);
  }
}