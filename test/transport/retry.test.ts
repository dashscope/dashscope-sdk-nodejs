import assert from 'node:assert/strict';
import {
  MAX_BACKOFF_MS,
  backoffDelayMs,
  isRetryableConnectionError,
  isRetryableStatus,
  retryAfterMs,
} from '../../src/transport/http/retry.js';

describe('transport/http retry policy', () => {
  it('retries only the guide status set (no 409, no x-should-retry)', () => {
    for (const status of [408, 429, 500, 502, 503, 504]) {
      assert.equal(isRetryableStatus(status), true, `status ${status}`);
    }
    for (const status of [200, 400, 401, 403, 404, 409, 422, 501]) {
      assert.equal(isRetryableStatus(status), false, `status ${status}`);
    }
  });

  it('backs off 0.5s doubling to an 8s cap, with 0..25% upward jitter', () => {
    assert.equal(backoffDelayMs(0, undefined, () => 0), 500);
    assert.equal(backoffDelayMs(1, undefined, () => 0), 1000);
    assert.equal(backoffDelayMs(2, undefined, () => 0), 2000);
    assert.equal(backoffDelayMs(10, undefined, () => 0), MAX_BACKOFF_MS);
    // Jitter is additive only: [base, base * 1.25].
    assert.equal(backoffDelayMs(0, undefined, () => 1), 625);
    assert.equal(backoffDelayMs(10, undefined, () => 1), MAX_BACKOFF_MS * 1.25);
  });

  it('prefers retry-after-ms, capped at 8s', () => {
    assert.equal(retryAfterMs({ 'retry-after-ms': '250' }), 250);
    assert.equal(
      backoffDelayMs(0, { 'retry-after-ms': '250', 'retry-after': '9' }),
      250,
    );
    assert.equal(backoffDelayMs(0, { 'retry-after-ms': '999999' }), 8000);
  });

  it('parses retry-after seconds and HTTP-date', () => {
    assert.equal(retryAfterMs({ 'retry-after': '2' }), 2000);
    const now = Date.parse('Wed, 15 Dec 2026 00:00:00 GMT');
    assert.equal(
      retryAfterMs(
        { 'retry-after': 'Wed, 15 Dec 2026 00:00:03 GMT' },
        now,
      ),
      3000,
    );
    // Past dates clamp to zero.
    assert.equal(
      retryAfterMs({ 'retry-after': 'Wed, 15 Dec 2026 00:00:00 GMT' }, now + 5000),
      0,
    );
  });

  it('falls back to bounded backoff for invalid retry-after values', () => {
    assert.equal(retryAfterMs({ 'retry-after': 'soon' }), undefined);
    assert.equal(retryAfterMs({ 'retry-after-ms': 'abc' }), undefined);
    const delay = backoffDelayMs(0, { 'retry-after': 'soon' }, () => 0);
    assert.equal(delay, 500);
  });

  it('treats empty or non-decimal retry-after as invalid, never as 0ms', () => {
    assert.equal(retryAfterMs({ 'retry-after': '' }), undefined);
    assert.equal(retryAfterMs({ 'retry-after': '   ' }), undefined);
    assert.equal(retryAfterMs({ 'retry-after': '0x10' }), undefined);
    assert.equal(retryAfterMs({ 'retry-after-ms': '' }), undefined);
    assert.equal(retryAfterMs({ 'retry-after-ms': ' ' }), undefined);
    assert.equal(retryAfterMs({ 'retry-after-ms': '1e3' }), undefined);
    assert.equal(backoffDelayMs(0, { 'retry-after': '' }, () => 0), 500);
    // Trimmed valid values still parse.
    assert.equal(retryAfterMs({ 'retry-after': ' 2 ' }), 2000);
    assert.equal(retryAfterMs({ 'retry-after-ms': ' 250 ' }), 250);
  });

  it('recognizes short-lived connection failures', () => {
    for (const code of ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN']) {
      assert.equal(isRetryableConnectionError({ code }), true, code);
    }
    assert.equal(isRetryableConnectionError(new Error('socket hang up')), true);
    assert.equal(isRetryableConnectionError({ code: 'ERR_BAD_REQUEST' }), false);
    assert.equal(isRetryableConnectionError(null), false);
    assert.equal(isRetryableConnectionError('ECONNRESET'), false);
  });
});