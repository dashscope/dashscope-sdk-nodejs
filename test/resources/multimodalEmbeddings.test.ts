import assert from 'node:assert/strict';
import type http from 'node:http';
import { MultimodalEmbeddings } from '../../src/resources/multimodal/embeddings.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const MM_EMBEDDING_URL =
  '/api/v1/services/embeddings/multimodal-embedding/multimodal-embedding';

const RESPONSE = JSON.stringify({
  output: {
    embeddings: [
      { index: 0, type: 'text', embedding: [0.1, 0.2] },
      { index: 1, type: 'image', embedding: [0.3, 0.4] },
    ],
  },
  usage: { total_tokens: 4 },
  request_id: 'req-mm',
});

describe('resources/multimodal.embeddings', () => {
  let server: TestServer;
  let client: HttpClient;
  let embeddings: MultimodalEmbeddings;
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
    embeddings = new MultimodalEmbeddings(client);
  }

  it('sends contents and maps every parameter to its wire key', async () => {
    await setup();
    const response = await embeddings.create({
      model: 'multimodal-embedding-v1',
      input: [{ text: 'hi' }, { image: 'https://example.com/a.png' }],
      dimension: 1024,
      outputType: 'dense',
      fps: 2,
      instruct: 'embed',
      enableFusion: true,
      resLevel: 1,
      maxVideoFrames: 16,
      extraParameters: { custom_flag: 1 },
    });
    assert.equal(lastRequest!.url, MM_EMBEDDING_URL);
    const body = JSON.parse(lastRequest!.body);
    assert.deepEqual(body.input.contents, [
      { text: 'hi' },
      { image: 'https://example.com/a.png' },
    ]);
    assert.equal(body.parameters.dimension, 1024);
    assert.equal(body.parameters.output_type, 'dense');
    assert.equal(body.parameters.fps, 2);
    assert.equal(body.parameters.instruct, 'embed');
    assert.equal(body.parameters.enable_fusion, true);
    assert.equal(body.parameters.res_level, 1);
    assert.equal(body.parameters.max_video_frames, 16);
    assert.equal(body.parameters.custom_flag, 1);
    // No oss:// values: the resolve header stays off.
    assert.equal(lastRequest!.headers['x-dashscope-ossresourceresolve'], undefined);

    assert.equal(response.requestId, 'req-mm');
    assert.deepEqual(response.embeddings, [
      { index: 0, type: 'text', embedding: [0.1, 0.2] },
      { index: 1, type: 'image', embedding: [0.3, 0.4] },
    ]);
  });

  it('wraps a single item into the contents list', async () => {
    await setup();
    await embeddings.create({ model: 'multimodal-embedding-v1', input: { text: 'hi' } });
    const body = JSON.parse(lastRequest!.body);
    assert.deepEqual(body.input.contents, [{ text: 'hi' }]);
  });

  it('opts into oss:// resolution when any value uses the scheme', async () => {
    await setup();
    await embeddings.create({
      model: 'multimodal-embedding-v1',
      input: [{ image: 'oss://bucket/a.png' }],
    });
    assert.equal(lastRequest!.headers['x-dashscope-ossresourceresolve'], 'enable');
  });

  it('rejects items without a modality field and empty lists locally', async () => {
    await setup();
    for (const bad of [{}, { factor: 1 }, []]) {
      await assert.rejects(
        () =>
          embeddings.create({
            model: 'multimodal-embedding-v1',
            input: bad as never,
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

  it('shares the embeddings business-error handling', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(JSON.stringify({ code: 'InvalidParameter', message: 'bad' }));
    });
    await assert.rejects(
      () =>
        embeddings.create({
          model: 'multimodal-embedding-v1',
          input: { text: 'hi' },
        }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidParameter');
        return true;
      },
    );
  });
});