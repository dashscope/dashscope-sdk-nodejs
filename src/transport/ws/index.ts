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
import { DashScopeError } from '../../core/errors.js';
import { validateTimeoutMs } from '../../core/request.js';
import type {
  WsOpenOptions,
  WsPort,
  WsRawOpenOptions,
  WsRawPort,
  WsRawSessionPort,
  WsSessionPort,
} from '../../core/ws.js';
import { WsSession } from './session.js';
import { RawWsSession } from './rawSession.js';
import type { WsSocketOptions } from './socket.js';

export class WsTransport implements WsPort, WsRawPort {
  #config: ResolvedConfig;

  constructor(config: ResolvedConfig) {
    this.#config = config;
  }

  /** Shared credential/deadline/gateway resolution for both session kinds. */
  #resolve(options: WsOpenOptions, path: string): WsSocketOptions {
    const workspace = options.workspace ?? this.#config.workspace;
    const region =
      options.region !== undefined
        ? validateRegion(options.region)
        : this.#config.region;
    const url = options.url ?? resolveWsBaseURL(workspace, region, path);
    const timeoutMs =
      options.timeoutMs !== undefined
        ? validateTimeoutMs(options.timeoutMs, 'timeoutMs')
        : this.#config.timeoutMs;
    return {
      url,
      apiKey: options.apiKey ?? this.#config.apiKey,
      workspace,
      headers: options.headers,
      module: options.module,
      timeoutMs,
      signal: options.signal,
    };
  }

  async open(options: WsOpenOptions = {}): Promise<WsSessionPort> {
    return WsSession.open(this.#resolve(options, WS_PATHS.inference));
  }

  async openRaw(options: WsRawOpenOptions): Promise<WsRawSessionPort> {
    const resolved = this.#resolve(options, WS_PATHS.realtime);
    // Anchor WsSessionBase: the model rides as a query parameter; a URL
    // that already pins one (even blank) wins and selects the wire protocol.
    let url: URL;
    try {
      url = new URL(resolved.url);
    } catch {
      throw new DashScopeError(`invalid websocket URL "${resolved.url}"`, {
        kind: 'configuration',
      });
    }
    if (!url.searchParams.has('model')) {
      url.searchParams.append('model', options.model);
    }
    return RawWsSession.open({ ...resolved, url: url.toString() });
  }

  close(): void {
    // Independent sessions release their own sockets on close().
  }
}