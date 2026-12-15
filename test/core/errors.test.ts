import assert from 'node:assert/strict';
import {
  DashScopeError,
  isDashScopeError,
  toDashScopeError,
} from '../../src/core/errors.js';

describe('core/errors', () => {
  it('preserves wire facts on the unified contract', () => {
    const err = new DashScopeError('rate limited', {
      kind: 'service',
      code: 'Throttling',
      status: 429,
      requestId: 'req-1',
      clientRequestId: 'client-1',
      body: { code: 'Throttling' },
      headers: { 'x-request-id': 'req-1' },
    });
    assert.equal(err.name, 'DashScopeError');
    assert.equal(err.kind, 'service');
    assert.equal(err.code, 'Throttling');
    assert.equal(err.status, 429);
    assert.equal(err.requestId, 'req-1');
    assert.equal(err.clientRequestId, 'client-1');
    assert.deepEqual(err.body, { code: 'Throttling' });
    assert.ok(err instanceof Error);
  });

  it('isDashScopeError discriminates by brand, not instanceof', () => {
    const err = new DashScopeError('x', { kind: 'protocol' });
    assert.equal(isDashScopeError(err), true);
    // Simulate a cross-realm copy: plain object with the same shape.
    const foreign = Object.assign(Object.create(null), {
      kind: 'protocol',
      message: 'x',
      __dashscopeErrorV2: true,
    });
    assert.equal(isDashScopeError(foreign), true);
    assert.equal(isDashScopeError(new Error('x')), false);
    assert.equal(isDashScopeError({ kind: 'protocol' }), false);
    assert.equal(isDashScopeError(null), false);
    assert.equal(isDashScopeError('service'), false);
  });

  it('toDashScopeError passes branded errors through and wraps the rest', () => {
    const original = new DashScopeError('boom', { kind: 'connection' });
    assert.equal(toDashScopeError(original, { kind: 'http' }), original);

    const cause = new Error('socket hang up');
    const wrapped = toDashScopeError(cause, { kind: 'connection' });
    assert.equal(wrapped.kind, 'connection');
    assert.equal(wrapped.message, 'socket hang up');
    assert.equal(wrapped.cause, cause);

    const fromString = toDashScopeError('plain', { kind: 'protocol' });
    assert.equal(fromString.kind, 'protocol');
    assert.equal(fromString.message, 'plain');
  });

  it('does not enumerate the brand marker', () => {
    const err = new DashScopeError('x', { kind: 'closed' });
    assert.ok(!Object.keys(err).includes('__dashscopeErrorV2'));
  });
});