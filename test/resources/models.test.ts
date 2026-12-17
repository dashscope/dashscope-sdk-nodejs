import assert from 'node:assert/strict';
import type http from 'node:http';
import { Models } from '../../src/resources/models/index.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const MODELS_URL = '/api/v1/models';

/** data-wrapped page (OpenAI-style re-wrap), three providers. */
const PROVIDER_PAGE = JSON.stringify({
  request_id: 'r',
  data: {
    page_no: 1,
    page_size: 10,
    total: 3,
    models: [
      { model: 'qwen-plus', source: 'dashscope' },
      { model: 'qwen3-max', source: 'bailian' },
      { model: 'qwen-turbo', provider: 'Community' },
    ],
  },
});

describe('resources/models', () => {
  let server: TestServer;
  let client: HttpClient;
  let models: Models;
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
    models = new Models(client);
  }

  function json(res: http.ServerResponse, payload: unknown, headers?: Record<string, string>) {
    res.writeHead(200, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(payload));
  }

  it('lists with default pagination query and filters provider client-side', async () => {
    await setup((_req, res) => json(res, JSON.parse(PROVIDER_PAGE)));
    const all = await models.list();
    assert.equal(lastRequest!.url, `${MODELS_URL}?page_no=1&page_size=10`);
    assert.equal(lastRequest!.body, '');
    assert.equal(all.models.length, 3);
    assert.equal(all.totalCount, 3);
    assert.equal(all.hasNextPage, false);

    const bailian = await models.list({ provider: 'Bailian' });
    assert.deepEqual(bailian.models.map((m) => m.model), ['qwen3-max']);
    // total_count stays the pre-filter catalog total.
    assert.equal(bailian.totalCount, 3);

    const community = await models.list({ provider: 'community' });
    assert.deepEqual(community.models.map((m) => m.model), ['qwen-turbo']);
  });

  it('entry passthrough never pollutes the prototype or shadows methods', async () => {
    const malicious = JSON.parse(
      '{"data":{"models":[{"model":"m","__proto__":{"polluted":true},"toString":"evil","constructor":"evil","extra":1}]}}',
    ) as unknown;
    await setup((_req, res) => json(res, malicious));
    const page = await models.list();
    const entry = page.models[0]!;
    assert.equal(entry.model, 'm');
    assert.equal(entry['extra'], 1);
    assert.equal(Object.getPrototypeOf(entry), Object.prototype);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.equal(Object.hasOwn(entry, 'toString'), false);
    assert.equal(Object.hasOwn(entry, 'constructor'), false);
    assert.equal(typeof entry.toString, 'function');
  });

  it('parses the native output envelope and derives hasNextPage', async () => {
    await setup((_req, res) =>
      json(res, {
        request_id: 'req-page',
        output: {
          page_no: 1,
          page_size: 3,
          total: 8,
          models: [
            { model: 'qwen-plus', source: 'dashscope' },
            { model: 'qwen3-max', source: 'bailian' },
            { model: 'qwen-turbo', provider: 'Community' },
          ],
        },
      }),
    );
    const page = await models.list({ pageSize: 3 });
    assert.equal(lastRequest!.url, `${MODELS_URL}?page_no=1&page_size=3`);
    assert.equal(page.requestId, 'req-page');
    assert.equal(page.pageNo, 1);
    assert.equal(page.pageSize, 3);
    assert.equal(page.totalCount, 8);
    assert.equal(page.hasNextPage, true);
    assert.deepEqual(page.models.map((m) => m.model), ['qwen-plus', 'qwen3-max', 'qwen-turbo']);
  });

  it('falls back to the item count when total is missing', async () => {
    await setup((_req, res) =>
      json(res, {
        request_id: 'req-no-total',
        output: {
          page_no: 1,
          page_size: 10,
          models: [
            { model: 'qwen-plus', source: 'dashscope' },
            { model: 'qwen3-max', source: 'bailian' },
          ],
        },
      }),
    );
    const page = await models.list();
    assert.deepEqual(page.models.map((m) => m.model), ['qwen-plus', 'qwen3-max']);
    assert.equal(page.totalCount, 2);
    assert.equal(page.hasNextPage, false);
  });

  it('reads a bare-list page as one whole page', async () => {
    await setup((_req, res) =>
      json(res, {
        request_id: 'req-bare-list',
        output: [
          { model: 'qwen-plus', source: 'dashscope' },
          { model: 'qwen3-max', source: 'bailian' },
        ],
      }),
    );
    const page = await models.list();
    assert.deepEqual(page.models.map((m) => m.model), ['qwen-plus', 'qwen3-max']);
    assert.equal(page.pageNo, 1);
    assert.equal(page.pageSize, 10);
    assert.equal(page.totalCount, 2);
    assert.equal(page.requestId, 'req-bare-list');
    assert.equal(page.hasNextPage, false);
  });

  it('a retyped models list does not poison the total', async () => {
    await setup((_req, res) => json(res, { request_id: 'req-str', output: { models: 'nope' } }));
    const page = await models.list();
    assert.deepEqual(page.models, []);
    assert.equal(page.totalCount, 0);
  });

  it('a scalar page degrades to an empty page instead of raising', async () => {
    await setup((_req, res) => json(res, { request_id: 'req-n', output: 5 }));
    const page = await models.list();
    assert.deepEqual(page.models, []);
    assert.equal(page.totalCount, 0);
  });

  it('an empty output bag falls back to data (anchor truthy pick)', async () => {
    await setup((_req, res) =>
      json(res, { output: {}, data: { models: [{ model: 'qwen-plus' }], total: 1 } }),
    );
    const page = await models.list();
    assert.deepEqual(page.models.map((m) => m.model), ['qwen-plus']);
    assert.equal(page.totalCount, 1);
  });

  it('maps open_source aliases and passes unknown keys through', async () => {
    await setup((_req, res) =>
      json(res, {
        output: {
          models: [
            { model: 'a', open_source: true, context_window: 8192 },
            { model: 'b', opensource: false },
          ],
        },
      }),
    );
    const page = await models.list();
    assert.equal(page.models[0]!.openSource, true);
    assert.equal(page.models[0]!['context_window'], 8192);
    assert.equal(page.models[1]!.openSource, false);
  });

  it('rejects a drifted open_source boolean as protocol', async () => {
    await setup((_req, res) =>
      json(res, { output: { models: [{ model: 'a', open_source: 'yes' }] } }),
    );
    await assert.rejects(
      () => models.list(),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
  });

  it('rejects invalid pagination and provider locally', async () => {
    await setup((_req, res) => json(res, { output: { models: [] } }));
    for (const pageNo of [0, -1, 1.5, '2']) {
      await assert.rejects(
        () => models.list({ pageNo: pageNo as number }),
        (err: unknown) => {
          assert.ok(isDashScopeError(err));
          assert.equal(err.kind, 'invalid_request');
          return true;
        },
      );
    }
    await assert.rejects(() => models.list({ pageSize: 0 }), /positive integer/);
    await assert.rejects(() => models.list({ provider: '' }), /non-empty string/);
    assert.equal(lastRequest, undefined);
  });

  it('surfaces a business code on the list body as service', async () => {
    await setup((_req, res) =>
      json(res, { code: 'InvalidApiKey', message: 'bad key', request_id: 'req-biz' }),
    );
    await assert.rejects(
      () => models.list(),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidApiKey');
        assert.equal(err.requestId, 'req-biz');
        return true;
      },
    );
  });

  it('gets a model via query params on the shared endpoint', async () => {
    await setup((_req, res) =>
      json(res, {
        request_id: 'req-get',
        output: { models: [{ model: 'qwen-plus', source: 'dashscope', request_id: 'entry-own' }] },
      }),
    );
    const model = await models.get('qwen-plus');
    assert.equal(
      lastRequest!.url,
      `${MODELS_URL}?model=qwen-plus&page_no=1&page_size=1`,
    );
    assert.equal(model.model, 'qwen-plus');
    assert.equal(model.source, 'dashscope');
    // Envelope facts win over an entry carrying its own envelope keys.
    assert.equal(model['requestId'], 'req-get');
    assert.equal(model['request_id'], undefined);
  });

  it('a drifted models value on get is protocol, never Model.NotExist', async () => {
    await setup((_req, res) => json(res, { output: { models: 'nope' } }));
    await assert.rejects(
      () => models.get('qwen-plus'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
  });

  it('a drifted request_id on the NotExist path stays inside the kind system', async () => {
    await setup((_req, res) => json(res, { request_id: 123, output: { models: [] } }));
    await assert.rejects(
      () => models.get('nope'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
  });

  it('raises Model.NotExist with the server status when get finds nothing', async () => {
    await setup((_req, res) =>
      json(res, { output: { models: [] } }, { 'x-request-id': 'req-none' }),
    );
    await assert.rejects(
      () => models.get('nope'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'Model.NotExist');
        assert.match(err.message, /not found/);
        // The GET succeeded; never invent a 404.
        assert.equal(err.status, 200);
        assert.equal(err.requestId, 'req-none');
        return true;
      },
    );
  });

  it('rejects an empty model name locally', async () => {
    await setup((_req, res) => json(res, { output: { models: [] } }));
    await assert.rejects(
      () => models.get(''),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        return true;
      },
    );
    assert.equal(lastRequest, undefined);
  });

  it('replays a 500 within the retry budget (GET is replay-eligible)', async () => {
    let calls = 0;
    await setup((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(500, { 'retry-after': '0' });
        res.end(JSON.stringify({ code: 'InternalError', message: 'down' }));
      } else {
        json(res, JSON.parse(PROVIDER_PAGE));
      }
    });
    const page = await models.list();
    assert.equal(calls, 2);
    assert.equal(page.models.length, 3);
  });
});