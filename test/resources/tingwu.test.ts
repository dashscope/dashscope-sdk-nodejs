import assert from 'node:assert/strict';
import type http from 'node:http';
import { TingWu } from '../../src/resources/tingwu/index.js';
import type { WsPort } from '../../src/core/ws.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const CALL_URL = '/api/v1/services/aigc/multimodal-generation/generation';

describe('resources/tingwu', () => {
  let server: TestServer;
  let client: HttpClient;
  let seen: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }>;

  afterEach(async () => {
    client?.close();
    await server?.close();
  });

  async function setup(handler: http.RequestListener) {
    // A test may re-setup; release the previous server/client first so
    // no listening handle keeps the mocha process alive.
    client?.close();
    await server?.close();
    seen = [];
    server = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        handler(req, res);
      });
    });
    client = new HttpClient(testConfig(server.url), {});
  }

  function json(res: http.ServerResponse, payload: unknown, headers: Record<string, string> = {}) {
    res.writeHead(200, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(payload));
  }

  function tingwu() {
    // The offline plane never opens a websocket session.
    const ws: WsPort = { open: () => Promise.reject(new Error('unused')) };
    return new TingWu(client, ws);
  }

  it('call posts model/input/parameters and parses the result', async () => {
    await setup((_req, res) => json(res, {
      request_id: 'req-1',
      output: { TaskId: 't-1', Result: { summary: '好' } },
      usage: { input_tokens: 10, output_tokens: 5 },
    }));
    const result = await tingwu().call({
      model: 'tingwu-turbo',
      input: { source_language: 'cn', task: 'summarization' },
      parameters: { maxEndSilence: 800 },
    });
    const req = seen[0]!;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, CALL_URL);
    assert.deepEqual(JSON.parse(req.body), {
      model: 'tingwu-turbo',
      input: { source_language: 'cn', task: 'summarization' },
      parameters: { maxEndSilence: 800 },
    });
    assert.equal(result.requestId, 'req-1');
    assert.deepEqual(result.output, { TaskId: 't-1', Result: { summary: '好' } });
    assert.equal(result.usage?.inputTokens, 10);
    assert.equal(result.usage?.outputTokens, 5);
  });

  it('empty parameters are omitted; the input bag is copied, not aliased', async () => {
    await setup((_req, res) => json(res, { output: { TaskId: 't-1' } }));
    const input = { task: 'summarization' };
    const result = await tingwu().call({ model: 'tingwu-turbo', input, parameters: {} });
    assert.deepEqual(JSON.parse(seen[0]!.body), {
      model: 'tingwu-turbo',
      input: { task: 'summarization' },
    });
    assert.deepEqual(result.output, { TaskId: 't-1' });
    assert.equal(result.usage, undefined);
  });

  it('keeps the anchor parity: no local validation on model/input', async () => {
    await setup((_req, res) => json(res, {}));
    const result = await tingwu().call({ model: '', input: {} });
    assert.deepEqual(JSON.parse(seen[0]!.body), { model: '', input: {} });
    // A non-dict output degrades to {}; an absent usage stays absent.
    assert.deepEqual(result.output, {});
    assert.equal(result.usage, undefined);
  });

  it('a drifted non-dict output degrades to {}', async () => {
    await setup((_req, res) => json(res, { output: 'drifted', usage: { total_tokens: 2 } }));
    const result = await tingwu().call({ model: 'tingwu-turbo', input: {} });
    assert.deepEqual(result.output, {});
    assert.equal(result.usage?.totalTokens, 2);
  });

  it('raises service on a HTTP-200 business code', async () => {
    await setup((_req, res) => json(res, {
      request_id: 'req-1',
      code: 'InvalidParameter',
      message: 'bad input',
    }));
    await assert.rejects(
      () => tingwu().call({ model: 'tingwu-turbo', input: {} }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidParameter');
        assert.equal(err.requestId, 'req-1');
        return true;
      },
    );
  });

  it('a non-object body raises protocol', async () => {
    await setup((_req, res) => json(res, 'plain text'));
    await assert.rejects(
      () => tingwu().call({ model: 'tingwu-turbo', input: {} }),
      (err: unknown) => isDashScopeError(err) && err.kind === 'protocol',
    );
  });

  it('unknown keys pass through; an empty body id yields to the header; __proto__ blocked', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json', 'x-request-id': 'req-h' });
      res.end('{"request_id":"","output":{"TaskId":"t-1"},"custom":1,"__proto__":{"polluted":true}}');
    });
    const result = await tingwu().call({ model: 'tingwu-turbo', input: {} });
    assert.equal(result.requestId, 'req-h');
    assert.equal(result['custom'], 1);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.equal(Object.getPrototypeOf(result), Object.prototype);
  });
});