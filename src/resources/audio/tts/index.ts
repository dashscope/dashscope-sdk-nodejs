/**
 * `client.audio.tts`: one-shot HTTP synthesis (`http`) plus the duplex
 * websocket plane (anchor resources/audio/tts.py Tts). connect() opens
 * and starts a SynthesisSession; stream()/synthesize() run the whole
 * send-text → stop → drain cycle and always release the socket.
 */
import type { RequestPort } from '../../../core/request.js';
import type { WsPort } from '../../../core/ws.js';
import { HttpTts } from '../httpTts/index.js';
import { SynthesisSession, type TtsConnectInput } from './session.js';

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
  async *stream(
    text: string,
    input: TtsConnectInput = {},
  ): AsyncGenerator<Uint8Array, void, undefined> {
    const session = await this.connect(input);
    try {
      await session.sendText(text);
      await session.stop();
      yield* session.audioChunks();
    } finally {
      session.close();
    }
  }

  /** Synthesize the whole text; returns the concatenated audio. */
  async synthesize(text: string, input: TtsConnectInput = {}): Promise<Uint8Array> {
    const chunks: Uint8Array[] = [];
    let total = 0;
    for await (const chunk of this.stream(text, input)) {
      chunks.push(chunk);
      total += chunk.byteLength;
    }
    const audio = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      audio.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return audio;
  }
}