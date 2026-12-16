import assert from 'node:assert/strict';
import type http from 'node:http';
import { Tokenization } from '../../src/resources/tokenization/index.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const TOKENIZER_URL = '/api/v1/tokenizer';

const RESPONSE = JSON.stringify({
  output: { token_ids: [1, 2, 3], tokens: ['he', 'll', 'o'] },
  usage: { input_tokens: 3, output_tokens: 0, total_tokens: 3 },
  request_id: 'req-tok',
});

describe('resources/tokenization', () => {
  let server: TestServer;
  let client: HttpClient;
  let tokenization: Tokenization;
  let lastRequest: { url: string; headers: http.IncomingHttpHeaders; body: string } | undefined;

  afterEach(async () => {
    client?.close();
    await server?.close();
  });

  async function setup(handler?: http.RequestListener) {
    lastRequest = undefined;
    server = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        lastRequest = {
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        if (handler) {
          handler(req, res);
        } else {
          res.writeHead(200);
          res.end(RESPONSE);
        }
      });
    });
    client = new HttpClient(testConfig(server.url), {});
    tokenization = new Tokenization(client);
  }

  it('counts a plain prompt on the native tokenizer endpoint', async () => {
    await setup();
    const count = await tokenization.count({
      model: 'qwen-plus',
      prompt: 'hello',
      extraParameters: { custom_flag: 1 },
    });
    assert.equal(lastRequest!.url, TOKENIZER_URL);
    const body = JSON.parse(lastRequest!.body);
    assert.deepEqual(body.input, { prompt: 'hello' });
    assert.equal(body.parameters.custom_flag, 1);

    assert.equal(count.requestId, 'req-tok');
    assert.deepEqual(count.usage, { inputTokens: 3, outputTokens: 0, totalTokens: 3 });
    assert.deepEqual(count.tokenIds, [1, 2, 3]);
    assert.deepEqual(count.tokens, ['he', 'll', 'o']);
  });

  it('translates messages and appends the prompt as a user turn', async () => {
    await setup();
    await tokenization.count({
      model: 'qwen-plus',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
      prompt: 'and again',
    });
    const body = JSON.parse(lastRequest!.body);
    assert.deepEqual(body.input.messages, [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: 'hi' },
      { role: 'user', content: 'and again' },
    ]);
    assert.equal(body.input.prompt, undefined);
  });

  it('defaults usage to zero when the server omits it', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(JSON.stringify({ output: {} }));
    });
    const count = await tokenization.count({ model: 'qwen-plus', prompt: 'hello' });
    assert.deepEqual(count.usage, { inputTokens: 0, outputTokens: 0, totalTokens: 0 });
    assert.equal(count.tokenIds, undefined);
    assert.equal(count.tokens, undefined);
  });

  it('requires prompt or messages locally', async () => {
    await setup();
    await assert.rejects(
      () => tokenization.count({ model: 'qwen-plus' }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        assert.match(err.message, /prompt or messages/);
        return true;
      },
    );
    assert.equal(lastRequest, undefined);
  });

  it('raises protocol for malformed token_ids', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(JSON.stringify({ output: { token_ids: ['x'] } }));
    });
    await assert.rejects(
      () => tokenization.count({ model: 'qwen-plus', prompt: 'hello' }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
  });

  it('raises service for HTTP-200 business rejections', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(JSON.stringify({ code: 'InvalidParameter', message: 'bad' }));
    });
    await assert.rejects(
      () => tokenization.count({ model: 'qwen-plus', prompt: 'hello' }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        return true;
      },
    );
  });
});