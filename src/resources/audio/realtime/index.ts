/**
 * `client.audio.realtime`: Omni / Qwen-Audio / Livetranslate duplex
 * sessions (anchor resources/audio/realtime.py Realtime). connect()
 * opens the socket with the model as a query parameter; the returned
 * RealtimeSession owns all protocol state and the caller owns close().
 */
import type { WsRawPort } from '../../../core/ws.js';
import { isString } from '../../../core/json.js';
import { invalidRequest } from '../../../core/validate.js';
import { RealtimeSession, type RealtimeConnectInput } from './session.js';

export class Realtime {
  #raw: WsRawPort;

  constructor(raw: WsRawPort) {
    this.#raw = raw;
  }

  /** Open a realtime session; the caller owns close(). */
  async connect(input: RealtimeConnectInput): Promise<RealtimeSession> {
    // The anchor only requires a string model: a blank value is legal
    // when the URL pins the real one.
    if (!isString(input.model)) {
      throw invalidRequest('model must be a string');
    }
    const raw = await this.#raw.openRaw({
      model: input.model,
      url: input.url,
      apiKey: input.apiKey,
      workspace: input.workspace,
      headers: input.headers,
      module: 'audio',
      timeoutMs: input.timeoutMs,
      signal: input.signal,
    });
    return new RealtimeSession(raw, input.model);
  }
}