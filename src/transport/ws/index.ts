/**
 * WebSocket transport bound to one Client configuration. Resources open
 * sessions through the core WsPort; URL/credential/deadline defaults come
 * from the resolved config, per-session options override them.
 *
 * Sessions own their sockets and are caller-closed (anchor context-manager
 * parity); the transport pools nothing, so close() is a no-op seam.
 */
import type { ResolvedConfig } from '../../config/resolve.js';
import {
  WS_PATHS,
  resolveWsBaseURL,
  validateRegion,
} from '../../config/endpoints.js';
import { validateTimeoutMs } from '../../core/request.js';
import type { WsOpenOptions, WsPort, WsSessionPort } from '../../core/ws.js';
import { WsSession } from './session.js';

export class WsTransport implements WsPort {
  #config: ResolvedConfig;

  constructor(config: ResolvedConfig) {
    this.#config = config;
  }

  async open(options: WsOpenOptions = {}): Promise<WsSessionPort> {
    const workspace = options.workspace ?? this.#config.workspace;
    const region =
      options.region !== undefined
        ? validateRegion(options.region)
        : this.#config.region;
    const url =
      options.url ?? resolveWsBaseURL(workspace, region, WS_PATHS.inference);
    const timeoutMs =
      options.timeoutMs !== undefined
        ? validateTimeoutMs(options.timeoutMs, 'timeoutMs')
        : this.#config.timeoutMs;
    return WsSession.open({
      url,
      apiKey: options.apiKey ?? this.#config.apiKey,
      workspace,
      headers: options.headers,
      module: options.module,
      timeoutMs,
      signal: options.signal,
    });
  }

  close(): void {
    // Independent sessions release their own sockets on close().
  }
}