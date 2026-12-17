/**
 * Endpoint rules, aligned with the Python v2.1.6 anchor (_config.py).
 *
 * With a workspace, every default route uses the workspace-scoped MaaS
 * gateway; without one, resolution falls back to the region's legacy
 * shared gateway and emits a one-time recognizable notice. Overseas
 * regions never silently fall back to Beijing.
 */
import { DashScopeError } from '../core/errors.js';

export const DEFAULT_REGION = 'cn-beijing';

/** The six regions the MaaS gateway is deployed in (anchor VALID_REGIONS). */
export const VALID_REGIONS = [
  'cn-beijing',
  'ap-southeast-1',
  'cn-hongkong',
  'us-east-1',
  'eu-central-1',
  'ap-northeast-1',
] as const;

export type Region = (typeof VALID_REGIONS)[number];

/** Each wire protocol lives at its own path under the gateway host. */
export const PROTOCOL_PATHS = {
  native: '/api/v1',
  openai: '/compatible-mode/v1',
  anthropic: '/apps/anthropic',
} as const;

/** Websocket paths under the gateway host (anchor WS_*_PATH). */
export const WS_PATHS = {
  inference: '/api-ws/v1/inference',
  realtime: '/api-ws/v1/realtime',
} as const;

const LEGACY_GATEWAY_HOSTS: Readonly<Record<Region, string>> = {
  'cn-beijing': 'https://dashscope.aliyuncs.com',
  'ap-southeast-1': 'https://dashscope-intl.aliyuncs.com',
  'cn-hongkong': 'https://cn-hongkong.dashscope.aliyuncs.com',
  'us-east-1': 'https://dashscope-intl.aliyuncs.com',
  'eu-central-1': 'https://dashscope-intl.aliyuncs.com',
  'ap-northeast-1': 'https://dashscope-intl.aliyuncs.com',
};

export function validateRegion(region: string): Region {
  if (!(VALID_REGIONS as readonly string[]).includes(region)) {
    throw new DashScopeError(
      `invalid region "${region}", expected one of ${VALID_REGIONS.join(', ')}`,
      { kind: 'configuration' },
    );
  }
  return region as Region;
}

/**
 * Workspace ids become a DNS label in the gateway host; anything that
 * could change the origin (dots, '@', '/', ...) is rejected up front.
 */
export function validateWorkspace(workspace: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(workspace)) {
    throw new DashScopeError(
      'invalid workspace: expected letters, digits and hyphens only',
      { kind: 'configuration' },
    );
  }
  return workspace;
}

/**
 * Validate a custom gateway URL: HTTPS only, no userinfo/query/fragment.
 * The value is the native service root; its path prefix is preserved.
 * Returns the URL without a trailing slash.
 */
export function validateBaseURL(baseURL: string): string {
  let url: URL;
  try {
    url = new URL(baseURL);
  } catch {
    throw new DashScopeError(`invalid baseURL "${baseURL}": not a valid URL`, {
      kind: 'configuration',
    });
  }
  if (url.protocol !== 'https:') {
    throw new DashScopeError('baseURL must use HTTPS', {
      kind: 'configuration',
    });
  }
  if (url.username !== '' || url.password !== '') {
    throw new DashScopeError('baseURL must not contain userinfo', {
      kind: 'configuration',
    });
  }
  if (url.search !== '' || url.hash !== '') {
    throw new DashScopeError('baseURL must not contain a query or fragment', {
      kind: 'configuration',
    });
  }
  return baseURL.replace(/\/+$/, '');
}

// One notice per process, mirroring the anchor's once-per-process warning.
let legacyNoticeEmitted = false;

/** Test seam: allow re-observing the one-time notice. */
export function resetLegacyNotice(): void {
  legacyNoticeEmitted = false;
}

function emitLegacyNotice(host: string): void {
  if (legacyNoticeEmitted) {
    return;
  }
  legacyNoticeEmitted = true;
  process.emitWarning(
    `no workspace configured: falling back to the legacy shared gateway (${host}). ` +
      'For better performance and stability, configure a workspace to use the ' +
      'recommended workspace-scoped gateway: set DASHSCOPE_WORKSPACE or pass workspace.',
    'DashScopeLegacyGatewayWarning',
  );
}

/**
 * Default websocket endpoint (anchor workspace_ws_url): the MaaS gateway
 * serves websocket under the same host as HTTP; without a workspace the
 * region's legacy shared gateway is used with the same one-time notice.
 */
export function resolveWsBaseURL(
  workspace: string | undefined,
  region: Region,
  path: string,
): string {
  if (workspace !== undefined) {
    return `wss://${validateWorkspace(workspace)}.${region}.maas.aliyuncs.com${path}`;
  }
  // Same hosts as HTTP, only the scheme differs (anchor keeps two tables
  // with identical hosts; deriving avoids drift when regions change).
  const host = LEGACY_GATEWAY_HOSTS[region].replace(/^https:/, 'wss:');
  emitLegacyNotice(host);
  return host + path;
}

export interface ServiceRoots {
  /** Native service root, including the protocol path prefix. */
  native: string;
  /** Compatible-mode (OpenAI) service root. */
  compatible: string;
  /** Anthropic service root. */
  anthropic: string;
  /** True when the legacy shared gateway fallback was used. */
  usedLegacyGateway: boolean;
}

/**
 * Resolve default service roots from workspace/region. `baseURL`, when
 * set, is the native service root verbatim (validated by the caller);
 * the protocol root must then be provided explicitly via
 * `protocolBaseURL` — paths are never guessed onto a custom gateway.
 * For native/openai configurations `protocolBaseURL` names the
 * compatible root (decision routes through it on native too); for an
 * anthropic configuration it names the anthropic root and the
 * compatible root stays unconfigured.
 */
export function resolveServiceRoots(
  workspace: string | undefined,
  region: Region,
  baseURL?: string,
  protocolBaseURL?: string,
  protocol: 'native' | 'openai' | 'anthropic' = 'native',
): ServiceRoots {
  if (baseURL !== undefined) {
    return {
      native: baseURL,
      compatible: protocol !== 'anthropic' ? protocolBaseURL ?? '' : '',
      anthropic: protocol === 'anthropic' ? protocolBaseURL ?? '' : '',
      usedLegacyGateway: false,
    };
  }
  let host: string;
  let usedLegacyGateway = false;
  if (workspace !== undefined) {
    host = `https://${validateWorkspace(workspace)}.${region}.maas.aliyuncs.com`;
  } else {
    host = LEGACY_GATEWAY_HOSTS[region];
    usedLegacyGateway = true;
    emitLegacyNotice(host);
  }
  return {
    native: host + PROTOCOL_PATHS['native'],
    compatible: host + PROTOCOL_PATHS['openai'],
    anthropic: host + PROTOCOL_PATHS['anthropic'],
    usedLegacyGateway,
  };
}