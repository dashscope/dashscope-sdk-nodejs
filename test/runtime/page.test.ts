import assert from 'node:assert/strict';
import type http from 'node:http';
import { Models } from '../../src/resources/models/index.js';
import { ModelList } from '../../src/resources/models/codec.js';
import { Files } from '../../src/resources/files/index.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

type Entry = Record<string, unknown>;

/** One page body sliced from the catalog by the request's query params. */
function slicePage(catalog: Entry[], key: string, url: string, envelope: 'output' | 'data') {
  const params = new URL(url, 'http://local').searchParams;
  const pageNo = Number(params.get('page_no') ?? 1);
  const pageSize = Number(params.get('page_size') ?? 10);
  const start = (pageNo - 1) * pageSize;
  const page = {
    [key]: catalog.slice(start, start + pageSize),
    page_no: pageNo,
    page_size: pageSize,
    total: catalog.length,
  };
  return { request_id: 'req-page', [envelope]: page };
}

describe('runtime/page traversal', () => {
  let server: TestServer;
  let client: HttpClient;
  let seen: string[];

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
      seen.push(req.url ?? '');
      handler(req, res);
    });
    client = new HttpClient(testConfig(server.url), {});
  }

  function json(res: http.ServerResponse, payload: unknown) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  function catalogHandler(catalog: Entry[], key: string, envelope: 'output' | 'data') {
    return (_req: http.IncomingMessage, res: http.ServerResponse) =>
      json(res, slicePage(catalog, key, _req.url ?? '', envelope));
  }

  const models = () => new Models(client);
  const files = () => new Files(client);
  const modelCatalog = (n: number): Entry[] =>
    Array.from({ length: n }, (_, i) => ({ model: `m${i}` }));

  it('iterating a page yields its own items without fetching more', async () => {
    await setup(catalogHandler(modelCatalog(5), 'models', 'output'));
    const page = await models().list({ pageNo: 1, pageSize: 2 });
    const collected: string[] = [];
    for await (const m of page) collected.push(m.model!);
    assert.deepEqual(collected, ['m0', 'm1']);
    assert.equal(seen.length, 1);
  });

  it('iterPages crosses every page exactly once', async () => {
    await setup(catalogHandler(modelCatalog(5), 'models', 'output'));
    const page = await models().list({ pageNo: 1, pageSize: 2 });
    const collected: string[] = [];
    for await (const p of page.iterPages()) {
      for (const m of p.models) collected.push(m.model!);
    }
    assert.deepEqual(collected, ['m0', 'm1', 'm2', 'm3', 'm4']);
    assert.deepEqual(
      seen.map((u) => new URL(u, 'http://local').searchParams.get('page_no')),
      ['1', '2', '3'],
    );
  });

  it('nextPage advances then ends', async () => {
    await setup(catalogHandler(modelCatalog(3), 'models', 'output'));
    const first = await models().list({ pageNo: 1, pageSize: 2 });
    assert.equal(first.hasNextPage, true);
    const second = await first.nextPage();
    assert.ok(second);
    assert.equal(second.pageNo, 2);
    assert.deepEqual(second.models.map((m) => m.model), ['m2']);
    assert.equal(second.hasNextPage, false);
    assert.equal(await second.nextPage(), undefined);
  });

  it('stops at an exact multiple of the page size', async () => {
    await setup(catalogHandler(modelCatalog(4), 'models', 'output'));
    const page = await models().list({ pageNo: 1, pageSize: 2 });
    const pages: number[] = [];
    for await (const p of page.iterPages()) pages.push(p.pageNo);
    assert.deepEqual(pages, [1, 2]);
    assert.equal(seen.length, 2);
  });

  it('reads a partial last page and an empty catalog', async () => {
    await setup(catalogHandler(modelCatalog(5), 'models', 'output'));
    const sizes: number[] = [];
    for await (const p of (await models().list({ pageNo: 1, pageSize: 2 })).iterPages()) {
      sizes.push(p.models.length);
    }
    assert.deepEqual(sizes, [2, 2, 1]);

    await setup(catalogHandler([], 'models', 'output'));
    const empty = await models().list();
    assert.equal(empty.totalCount, 0);
    assert.equal(empty.hasNextPage, false);
    const pages: unknown[] = [];
    for await (const p of empty.iterPages()) pages.push(p);
    assert.deepEqual(pages, [empty]);
    assert.equal(seen.length, 1);
  });

  it('applies the provider filter per page, keeping the pre-filter total', async () => {
    const catalog: Entry[] = [
      { model: 'a', provider: 'dashscope' },
      { model: 'b', provider: 'other' },
      { model: 'c', provider: 'dashscope' },
      { model: 'd', provider: 'other' },
    ];
    await setup(catalogHandler(catalog, 'models', 'output'));
    const page = await models().list({ pageNo: 1, pageSize: 2, provider: 'dashscope' });
    assert.equal(page.totalCount, 4);
    assert.deepEqual(page.models.map((m) => m.model), ['a']);
    const collected: string[] = [];
    for await (const p of page.iterPages()) {
      for (const m of p.models) collected.push(m.model!);
    }
    assert.deepEqual(collected, ['a', 'c']);
  });

  it('advances from the requested offsets when the gateway omits the echo', async () => {
    const catalog = modelCatalog(5);
    await setup((_req, res) => {
      const params = new URL(_req.url ?? '', 'http://local').searchParams;
      const pageNo = Number(params.get('page_no') ?? 1);
      const pageSize = Number(params.get('page_size') ?? 10);
      // No page_no/page_size echo: advancing from the parsed defaults
      // would re-request page 2 forever.
      json(res, {
        request_id: 'req-page',
        output: { models: catalog.slice((pageNo - 1) * pageSize, (pageNo - 1) * pageSize + pageSize), total: 5 },
      });
    });
    const page = await models().list({ pageNo: 1, pageSize: 2 });
    const collected: string[] = [];
    for await (const p of page.iterPages()) {
      for (const m of p.models) collected.push(m.model!);
    }
    assert.deepEqual(collected, ['m0', 'm1', 'm2', 'm3', 'm4']);
    assert.deepEqual(
      seen.map((u) => {
        const params = new URL(u, 'http://local').searchParams;
        return [params.get('page_no'), params.get('page_size')];
      }),
      [['1', '2'], ['2', '2'], ['3', '2']],
    );
  });

  it('walks files pages through the data envelope', async () => {
    const catalog: Entry[] = Array.from({ length: 3 }, (_, i) => ({
      file_id: `f${i}`,
      name: `f${i}.jsonl`,
    }));
    await setup(catalogHandler(catalog, 'files', 'data'));
    const page = await files().list({ pageNo: 1, pageSize: 2 });
    const collected: string[] = [];
    for await (const p of page.iterPages()) {
      for (const f of p.files) collected.push(f.fileId!);
    }
    assert.deepEqual(collected, ['f0', 'f1', 'f2']);
  });

  it('bound offsets override the parsed echo and decide exhaustion', async () => {
    const calls: Array<[number, number]> = [];
    const page = new ModelList({ pageNo: 1, pageSize: 10, totalCount: 200, models: [] });
    page.bindPagination(async (no, size) => {
      calls.push([no, size]);
      return new ModelList({ pageNo: no, pageSize: size, totalCount: 200, models: [] });
    }, 4, 25);
    assert.equal(page.hasNextPage, true);
    await page.nextPage();
    assert.deepEqual(calls, [[5, 25]]);

    const last = new ModelList({ pageNo: 1, pageSize: 10, totalCount: 100, models: [] });
    last.bindPagination(async () => last, 4, 25);
    assert.equal(last.hasNextPage, false);
    assert.equal(await last.nextPage(), undefined);
  });

  it('a standalone page cannot advance but keeps meaningful arithmetic', async () => {
    const page = new ModelList({ pageNo: 1, pageSize: 2, totalCount: 5, models: [] });
    assert.equal(page.hasNextPage, true);
    assert.equal(await page.nextPage(), undefined);
  });

  it('keeps the fetch callback out of the serialized page', async () => {
    await setup(catalogHandler(modelCatalog(1), 'models', 'output'));
    const page = await models().list();
    const dumped = JSON.parse(JSON.stringify(page)) as Record<string, unknown>;
    assert.ok(!Object.keys(dumped).some((k) => k.startsWith('_')));
    assert.deepEqual(dumped['models'], [{ model: 'm0' }]);
    assert.equal(dumped['page_no'], undefined);
    assert.equal(dumped['pageNo'], 1);
  });
});