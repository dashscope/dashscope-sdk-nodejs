/**
 * Configuration resolution: explicit value → new env var → legacy alias
 * → default, per field. Invalid values fail immediately with a
 * `configuration` error; resolution never falls through past a bad value.
 *
 * Deliberately not read (vs the Python anchor): TOML config files, the
 * 1.x api-key file, and the seconds-unit `DASHSCOPE_TIMEOUT`.
 */
import { DashScopeError } from '../core/errors.js';
import { MAX_TIMEOUT_MS, validateTimeoutMs } from '../core/request.js';
import type { ClientOptions, Protocol } from './options.js';
import {
  DEFAULT_REGION,
  resolveServiceRoots,
  validateBaseURL,
  validateRegion,
  validateWorkspace,
  type Region,
  type ServiceRoots,
} from './endpoints.js';

export const DEFAULT_TIMEOUT_MS = 300_000;
export { MAX_TIMEOUT_MS, validateTimeoutMs };

/** Immutable snapshot the Client and transport consume. */
export interface ResolvedConfig {
  apiKey: string;
  workspace: string | undefined;
  region: Region;
  protocol: Protocol;
  timeoutMs: number;
  roots: ServiceRoots;
  /** Custom gateway in effect: env credentials/workspace were not inherited. */
  customGateway: boolean;
}

/** Empty/whitespace env values count as unset, matching the anchor's `_pick`. */
function envValue(
  env: Readonly<Record<string, string | undefined>>,
  ...names: string[]
): string | undefined {
  for (const name of names) {
    const raw = env[name];
    if (raw !== undefined && raw.trim() !== '') {
      return raw;
    }
  }
  return undefined;
}

export function resolveConfig(
  options: ClientOptions = {},
  env: Readonly<Record<string, string | undefined>> = process.env,
): ResolvedConfig {
  if (
    options.protocol !== undefined &&
    options.protocol !== 'native' &&
    options.protocol !== 'openai' &&
    options.protocol !== 'anthropic'
  ) {
    throw new DashScopeError(
      `invalid protocol "${String(options.protocol)}": expected "native", "openai" or "anthropic"`,
      { kind: 'configuration' },
    );
  }
  const protocol: Protocol = options.protocol ?? 'native';

  const timeoutMs =
    options.timeoutMs !== undefined
      ? validateTimeoutMs(options.timeoutMs, 'timeoutMs')
      : DEFAULT_TIMEOUT_MS;

  const region = validateRegion(
    options.region ??
      envValue(env, 'DASHSCOPE_REGION', 'DASHSCOPE_API_REGION') ??
      DEFAULT_REGION,
  );

  const baseURLRaw =
    options.baseURL ??
    envValue(env, 'DASHSCOPE_BASE_URL', 'DASHSCOPE_HTTP_BASE_URL');

  if (options.protocolBaseURL !== undefined && baseURLRaw === undefined) {
    throw new DashScopeError(
      'protocolBaseURL requires baseURL; it names the protocol service root of a custom gateway',
      { kind: 'configuration' },
    );
  }

  if (baseURLRaw !== undefined) {
    // Custom gateway: HTTPS + explicit apiKey; no env key/workspace inheritance.
    const baseURL = validateBaseURL(baseURLRaw);
    const protocolBaseURL =
      options.protocolBaseURL !== undefined
        ? validateBaseURL(options.protocolBaseURL)
        : undefined;
    if (protocol !== 'native' && protocolBaseURL === undefined) {
      throw new DashScopeError(
        `protocol "${protocol}" with a custom baseURL requires protocolBaseURL (the protocol service root)`,
        { kind: 'configuration' },
      );
    }
    if (options.apiKey === undefined || options.apiKey.trim() === '') {
      throw new DashScopeError(
        'a custom baseURL requires an explicit apiKey; environment credentials are not inherited',
        { kind: 'configuration' },
      );
    }
    return {
      apiKey: options.apiKey,
      workspace: undefined,
      region,
      protocol,
      timeoutMs,
      roots: resolveServiceRoots(undefined, region, baseURL, protocolBaseURL, protocol),
      customGateway: true,
    };
  }

  const workspaceRaw =
    options.workspace ??
    envValue(env, 'DASHSCOPE_WORKSPACE', 'DASHSCOPE_WORKSPACE_ID');
  const workspace =
    workspaceRaw !== undefined ? validateWorkspace(workspaceRaw) : undefined;

  const apiKey = options.apiKey ?? envValue(env, 'DASHSCOPE_API_KEY');
  if (apiKey === undefined || apiKey.trim() === '') {
    throw new DashScopeError(
      'missing apiKey: pass apiKey or set DASHSCOPE_API_KEY',
      { kind: 'configuration' },
    );
  }

  return {
    apiKey,
    workspace,
    region,
    protocol,
    timeoutMs,
    roots: resolveServiceRoots(workspace, region),
    customGateway: false,
  };
}