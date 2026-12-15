import assert from 'node:assert/strict';
import {
  CLIENT_REQUEST_ID_HEADER,
  SDK_CLIENT_HEADER,
  SDK_SESSION_ID_HEADER,
  USER_AGENT,
  mintClientRequestId,
  sdkClientValue,
  sdkHeaders,
} from '../../src/transport/http/ident.js';
import { SDK_VERSION } from '../../src/core/version.js';

describe('transport/http ident', () => {
  it('builds node-sdk/<version>/<module>2 with the v2 marker', () => {
    assert.equal(sdkClientValue('aigc'), `node-sdk/${SDK_VERSION}/aigc2`);
    assert.equal(sdkClientValue(), `node-sdk/${SDK_VERSION}/dashscope2`);
    assert.equal(USER_AGENT, `dashscope-sdk-nodejs/${SDK_VERSION}`);
  });

  it('emits the three identification headers', () => {
    const headers = sdkHeaders('aigc', 'req-123', {});
    assert.equal(headers[SDK_CLIENT_HEADER], `node-sdk/${SDK_VERSION}/aigc2`);
    assert.match(headers[SDK_SESSION_ID_HEADER]!, /^[0-9a-f]{32}$/);
    assert.equal(headers[CLIENT_REQUEST_ID_HEADER], 'req-123');
  });

  it('keeps one session id per process across calls', () => {
    const a = sdkHeaders('aigc', undefined, {});
    const b = sdkHeaders('audio', undefined, {});
    assert.equal(a[SDK_SESSION_ID_HEADER], b[SDK_SESSION_ID_HEADER]);
  });

  it('mints distinct client request ids per logical request', () => {
    const a = mintClientRequestId({});
    const b = mintClientRequestId({});
    assert.match(a!, /^[0-9a-f]{32}$/);
    assert.notEqual(a, b);
  });

  it('DASHSCOPE_DISABLE_SDK_HEADERS omits all three and the id itself', () => {
    const env = { DASHSCOPE_DISABLE_SDK_HEADERS: '1' };
    assert.deepEqual(sdkHeaders('aigc', 'req-123', env), {});
    assert.equal(mintClientRequestId(env), undefined);
    // Empty value does not disable.
    assert.notDeepEqual(sdkHeaders('aigc', undefined, { DASHSCOPE_DISABLE_SDK_HEADERS: '' }), {});
  });
});