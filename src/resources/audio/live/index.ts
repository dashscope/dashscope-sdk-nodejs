/**
 * `client.audio.live`: Qwen-Live delegated voice sessions (anchor
 * resources/audio/live.py Live). connect() opens the shared realtime
 * endpoint with the model as a query parameter; the returned LiveSession
 * owns all protocol state and the caller owns close()/cancel().
 */
import type { WsRawPort } from '../../../core/ws.js';
import { isString } from '../../../core/json.js';
import { invalidRequest } from '../../../core/validate.js';
import { LiveSession, type LiveConnectInput } from './session.js';

export class Live {
  #raw: WsRawPort;

  constructor(raw: WsRawPort) {
    this.#raw = raw;
  }

  /** Open a Live session; the caller owns close(). */
  async connect(input: LiveConnectInput): Promise<LiveSession> {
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
    return new LiveSession(raw, input.model);
  }
}