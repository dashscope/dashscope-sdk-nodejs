/**
 * Public option types for the v2 Client. Kept separate from resolution
 * so `index.ts` can re-export them without pulling in runtime logic.
 */

/** Wire protocol. The first slice only ships the accepted native protocol. */
export type Protocol = 'native';

export interface ClientOptions {
  /** DashScope API key. Falls back to `DASHSCOPE_API_KEY` for default gateways. */
  apiKey?: string;
  /** Workspace id; selects the workspace-scoped MaaS gateway. */
  workspace?: string;
  /** Gateway region; defaults to `cn-beijing`. */
  region?: string;
  /**
   * Custom gateway escape hatch. Represents the native service root only
   * (service prefix included). Requires HTTPS and an explicit `apiKey`;
   * environment credentials and workspace are not inherited.
   */
  baseURL?: string;
  /** Wire protocol; only `'native'` is accepted in this release. */
  protocol?: Protocol;
  /**
   * Whole-request deadline in milliseconds, covering connect, retry
   * backoff and stream reading. Integer in [1, 2_147_483_647];
   * defaults to 300_000.
   */
  timeoutMs?: number;
}

/** Per-request overrides. Identity, target and auth headers are fixed at Client level. */
export interface RequestOptions {
  /** Caller cancellation; merged with the Client lifecycle and deadline. */
  signal?: AbortSignal;
  /** Overrides the Client deadline for this request only. */
  timeoutMs?: number;
}