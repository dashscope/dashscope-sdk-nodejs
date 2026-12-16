import assert from 'node:assert/strict';
import type http from 'node:http';
import { Embeddings } from '../../src/resources/embeddings/index.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const EMBEDDING_URL = '/api/v1/services/embeddings/text-embedding/text-embedding';

const RESPONSE = JSON.stringify({
  output: {
    embeddings: [
      { text_index: 0, embedding: [0.1, 0.2] },
      { text_index: 1, embedding: [0.3, 0.4] },
    ],
  },
  usage: { total_tokens: 6 },
  request_id: 'req-emb',
});

describe('resources/embeddings', () => {
  let server: TestServer;
  let client: HttpClient;
  let embeddings: Embeddings;
  let lastRequest: { url: string; headers: http.IncomingHttpHeaders; body: string } | undefined;

  afterEach(async () => {
    client?.close();
    await server?.close();
  });

  async function setup(handler: http.RequestListener) {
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
        handler(req, res);
      });
    });
    client = new HttpClient(testConfig(server.url), {});
    embeddings = new Embeddings(client);
  }

  it('wraps a single text into the texts list and maps parameters', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'x-request-id': 'req-emb' });
      res.end(RESPONSE);
    });
    const response = await embeddings.create({
      model: 'text-embedding-v4',
      input: 'hello',
      textType: 'query',
      dimension: 1024,
      outputType: 'dense',
      instruct: 'embed this',
      extraParameters: { custom_flag: 1 },
    });
    assert.equal(lastRequest!.url, EMBEDDING_URL);
    const body = JSON.parse(lastRequest!.body);
    assert.deepEqual(body.input, { texts: ['hello'] });
    assert.equal(body.parameters.text_type, 'query');
    assert.equal(body.parameters.dimension, 1024);
    assert.equal(body.parameters.output_type, 'dense');
    assert.equal(body.parameters.instruct, 'embed this');
    assert.equal(body.parameters.custom_flag, 1);

    assert.equal(response.requestId, 'req-emb');
    // text_index is the text endpoint's spelling of index.
    assert.deepEqual(response.embeddings, [
      { index: 0, embedding: [0.1, 0.2] },
      { index: 1, embedding: [0.3, 0.4] },
    ]);
    assert.equal(response.usage!.totalTokens, 6);
  });

  it('accepts a batch list verbatim', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(RESPONSE);
    });
    await embeddings.create({ model: 'text-embedding-v4', input: ['a', 'b'] });
    const body = JSON.parse(lastRequest!.body);
    assert.deepEqual(body.input.texts, ['a', 'b']);
  });

  it('surfaces a fused output.embedding as item 0 (one-peace shape)', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          output: { embedding: [0.5, 0.6] },
          usage: { total_tokens: 3 },
        }),
      );
    });
    const response = await embeddings.create({
      model: 'one-peace-v1',
      input: 'hello',
    });
    assert.deepEqual(response.embeddings, [{ index: 0, embedding: [0.5, 0.6] }]);
  });

  it('replays a 500 within the retry budget (JSON POST is replay-eligible)', async () => {
    let calls = 0;
    await setup((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(500, { 'retry-after': '0' });
        res.end(JSON.stringify({ code: 'InternalError', message: 'down' }));
      } else {
        res.writeHead(200);
        res.end(RESPONSE);
      }
    });
    const response = await embeddings.create({
      model: 'text-embedding-v4',
      input: 'hello',
    });
    assert.equal(calls, 2);
    assert.equal(response.embeddings.length, 2);
  });

  it('never replays a 400', async () => {
    let calls = 0;
    await setup((_req, res) => {
      calls += 1;
      res.writeHead(400);
      res.end(JSON.stringify({ code: 'InvalidParameter', message: 'bad' }));
    });
    await assert.rejects(
      () => embeddings.create({ model: 'text-embedding-v4', input: 'hello' }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'http');
        return true;
      },
    );
    assert.equal(calls, 1);
  });

  it('raises service for HTTP-200 business rejections', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(JSON.stringify({ code: 'InvalidParameter', message: 'bad', request_id: 'req-b' }));
    });
    await assert.rejects(
      () => embeddings.create({ model: 'text-embedding-v4', input: 'hello' }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidParameter');
        return true;
      },
    );
  });

  it('raises service for numeric business codes on HTTP 200', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(JSON.stringify({ code: 429, message: 'throttled' }));
    });
    await assert.rejects(
      () => embeddings.create({ model: 'text-embedding-v4', input: 'hello' }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, '429');
        return true;
      },
    );
  });

  it('rejects empty or non-string input locally', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(RESPONSE);
    });
    // An empty string is a legal one-element batch (anchor _build_body);
    // only empty lists and non-string elements fail locally.
    for (const bad of [[], ['a', 1]]) {
      await assert.rejects(
        () =>
          embeddings.create({
            model: 'text-embedding-v4',
            input: bad as string | string[],
          }),
        (err: unknown) => {
          assert.ok(isDashScopeError(err));
          assert.equal(err.kind, 'invalid_request');
          return true;
        },
      );
    }
    assert.equal(lastRequest, undefined);
  });

  it('raises protocol for a malformed vector', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(
        JSON.stringify({ output: { embeddings: [{ index: 0, embedding: ['x'] }] } }),
      );
    });
    await assert.rejects(
      () => embeddings.create({ model: 'text-embedding-v4', input: 'hello' }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
  });
});