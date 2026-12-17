/**
 * Public option types for the v2 Client. Kept separate from resolution
 * so `index.ts` can re-export them without pulling in runtime logic.
 */

/** Wire protocol for the chat family. */
export type Protocol = 'native' | 'openai' | 'anthropic';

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
  /**
   * Protocol service root on a custom gateway. For `'native'`/`'openai'`
   * it names the compatible-mode (OpenAI) root; for `'anthropic'` it
   * names the Anthropic root and the compatible root stays unconfigured.
   * Requires `baseURL`; same HTTPS/no-userinfo/no-query rules.
   * `protocol: 'openai'`/`'anthropic'` fails at construction without it.
   */
  protocolBaseURL?: string;
  /** Wire protocol for chat; defaults to `'native'`. */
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