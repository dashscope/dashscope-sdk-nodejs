import assert from 'node:assert/strict';
import type http from 'node:http';
import { Rerank } from '../../src/resources/rerank/index.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const RERANK_URL = '/api/v1/services/rerank/text-rerank/text-rerank';

const RESPONSE = JSON.stringify({
  output: {
    results: [
      { index: 1, relevance_score: 0.9, document: { text: 'b' } },
      { index: 0, relevance_score: 0.2, document: { text: 'a' } },
    ],
  },
  usage: { total_tokens: 12 },
  request_id: 'req-rk',
});

describe('resources/rerank', () => {
  let server: TestServer;
  let client: HttpClient;
  let rerank: Rerank;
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
    rerank = new Rerank(client);
  }

  it('sends query/documents and maps parameters to wire keys', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'x-request-id': 'req-rk' });
      res.end(RESPONSE);
    });
    const response = await rerank.create({
      model: 'gte-rerank-v2',
      query: 'q',
      documents: ['a', 'b'],
      topN: 2,
      returnDocuments: true,
      instruct: 'rank by relevance',
      extraParameters: { custom_flag: 1 },
    });
    assert.equal(lastRequest!.url, RERANK_URL);
    const body = JSON.parse(lastRequest!.body);
    assert.deepEqual(body.input, { query: 'q', documents: ['a', 'b'] });
    assert.equal(body.parameters.top_n, 2);
    assert.equal(body.parameters.return_documents, true);
    assert.equal(body.parameters.instruct, 'rank by relevance');
    assert.equal(body.parameters.custom_flag, 1);

    assert.equal(response.requestId, 'req-rk');
    assert.deepEqual(response.results, [
      { index: 1, relevanceScore: 0.9, document: { text: 'b' } },
      { index: 0, relevanceScore: 0.2, document: { text: 'a' } },
    ]);
    assert.equal(response.usage!.totalTokens, 12);
  });

  it('replays a 500 within the retry budget', async () => {
    let calls = 0;
    await setup((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(503, { 'retry-after': '0' });
        res.end(JSON.stringify({ code: 'Unavailable', message: 'busy' }));
      } else {
        res.writeHead(200);
        res.end(RESPONSE);
      }
    });
    const response = await rerank.create({
      model: 'gte-rerank-v2',
      query: 'q',
      documents: ['a'],
    });
    assert.equal(calls, 2);
    assert.equal(response.results.length, 2);
  });

  it('raises protocol when a result lacks relevance_score', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(JSON.stringify({ output: { results: [{ index: 0 }] } }));
    });
    await assert.rejects(
      () => rerank.create({ model: 'gte-rerank-v2', query: 'q', documents: ['a'] }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        assert.match(err.message, /relevance_score/);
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
      () => rerank.create({ model: 'gte-rerank-v2', query: 'q', documents: ['a'] }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        return true;
      },
    );
  });

  it('rejects empty query or documents locally', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(RESPONSE);
    });
    await assert.rejects(
      () => rerank.create({ model: 'gte-rerank-v2', query: '', documents: ['a'] }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        return true;
      },
    );
    await assert.rejects(
      () => rerank.create({ model: 'gte-rerank-v2', query: 'q', documents: [] }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        return true;
      },
    );
    assert.equal(lastRequest, undefined);
  });
});