/**
 * Retry policy for explicitly replay-eligible read-only requests.
 *
 * Backoff mirrors the anchor (_retry.py): 0.5s initial, doubling to an
 * 8s cap, plus uniform jitter in [0, 25% of base]. A valid Retry-After
 * (ms variant first, then seconds or HTTP-date) wins, capped at 8s.
 *
 * Intentional difference vs the anchor: the retryable status set follows
 * the Node implementation guide (408/429/500/502/503/504) — no 409 and
 * no `x-should-retry` override. Registered in test/contracts.
 */

export const MAX_RETRIES = 2;
export const INITIAL_BACKOFF_MS = 500;
export const MAX_BACKOFF_MS = 8_000;
export const JITTER_RATIO = 0.25;

export const RETRYABLE_STATUS_CODES: ReadonlySet<number> = new Set([
  408, 429, 500, 502, 503, 504,
]);

export function isRetryableStatus(status: number): boolean {
  return RETRYABLE_STATUS_CODES.has(status);
}

/** Server-requested delay in ms, or undefined when absent/invalid. */
export function retryAfterMs(
  headers: Readonly<Record<string, string>>,
  now: number = Date.now(),
): number | undefined {
  const ms = headers['retry-after-ms']?.trim();
  if (ms !== undefined && /^\d+$/.test(ms)) {
    return Number(ms);
  }
  const value = headers['retry-after']?.trim();
  if (value === undefined || value === '') {
    return undefined;
  }
  if (/^\d+(\.\d+)?$/.test(value)) {
    return Number(value) * 1000;
  }
  const date = Date.parse(value);
  if (!Number.isNaN(date)) {
    return Math.max(date - now, 0);
  }
  return undefined;
}

/** Delay before the next attempt; `attempt` is zero-based. */
export function backoffDelayMs(
  attempt: number,
  headers?: Readonly<Record<string, string>>,
  random: () => number = Math.random,
): number {
  if (headers !== undefined) {
    const serverDelay = retryAfterMs(headers);
    if (serverDelay !== undefined) {
      return Math.min(serverDelay, MAX_BACKOFF_MS);
    }
  }
  const base = Math.min(INITIAL_BACKOFF_MS * 2 ** attempt, MAX_BACKOFF_MS);
  return base + random() * base * JITTER_RATIO;
}

const RETRYABLE_NETWORK_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ERR_SOCKET_CONNECTION_TIMEOUT',
]);

/** Short-lived connection failures (before any response byte arrived). */
export function isRetryableConnectionError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && RETRYABLE_NETWORK_CODES.has(code)) {
    return true;
  }
  const message = (error as { message?: unknown }).message;
  return message === 'socket hang up';
}