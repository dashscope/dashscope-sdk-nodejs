import assert from 'node:assert/strict';
import type http from 'node:http';
import { Phrases } from '../../src/resources/audio/phrases/index.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const CREATE_URL = '/api/v1/fine-tunes';
const OUTPUTS_URL = '/api/v1/fine-tunes/outputs';

const PHRASES = { 热词: 4, 阿里巴巴: 5 };

describe('resources/audio phrases', () => {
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

  function phrases() {
    return new Phrases(client);
  }

  it('create posts the compile body with an empty file set', async () => {
    await setup((_req, res) => json(res, {
      request_id: 'req-outer',
      output: { finetuned_output: 'phrase-1', job_id: 'ft-job-1', status: 'PENDING' },
    }));
    const result = await phrases().create({ model: 'paraformer-v2', phrases: PHRASES });
    const req = seen[0]!;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, CREATE_URL);
    assert.deepEqual(JSON.parse(req.body), {
      model: 'paraformer-v2',
      training_file_ids: [],
      validation_file_ids: [],
      training_type: 'compile_asr_phrase',
      hyper_parameters: { phrase_list: PHRASES },
    });
    // finetuned_output wins over the legacy job_id; both pass through.
    assert.equal(result.phraseId, 'phrase-1');
    assert.equal(result['finetuned_output'], 'phrase-1');
    assert.equal(result['job_id'], 'ft-job-1');
    assert.equal(result.status, 'PENDING');
    assert.equal(result.requestId, 'req-outer');
  });

  it('update recompiles with finetuned_output and a custom training type', async () => {
    await setup((_req, res) => json(res, { output: { phrase_id: 'phrase-1', status: 'RUNNING' } }));
    const result = await phrases().update('phrase-1', {
      model: 'paraformer-v2',
      phrases: PHRASES,
      trainingType: 'compile_asr_phrase_v2',
    });
    assert.deepEqual(JSON.parse(seen[0]!.body), {
      model: 'paraformer-v2',
      training_file_ids: [],
      validation_file_ids: [],
      training_type: 'compile_asr_phrase_v2',
      hyper_parameters: { phrase_list: PHRASES },
      finetuned_output: 'phrase-1',
    });
    assert.equal(result.phraseId, 'phrase-1');
  });

  it('rejects empty phrases, empty model and empty ids locally', async () => {
    await setup((_req, res) => json(res, { output: {} }));
    await assert.rejects(() => phrases().create({ model: 'm', phrases: {} }), /phrases/);
    await assert.rejects(
      () => phrases().create({ model: 'm', phrases: null as unknown as Record<string, unknown> }),
      /phrases/,
    );
    await assert.rejects(() => phrases().create({ model: '', phrases: PHRASES }), /model/);
    await assert.rejects(() => phrases().update('  ', { model: 'm', phrases: PHRASES }), /phrase_id/);
    await assert.rejects(() => phrases().get(''), /phrase_id/);
    await assert.rejects(() => phrases().delete(''), /phrase_id/);
    await assert.rejects(() => phrases().list({ pageNo: 0 }), /pageNo/);
    assert.equal(seen.length, 0);
  });

  it('phrase id prefers phrase_id, then finetuned_output, then job_id', async () => {
    await setup((_req, res) => json(res, {
      output: { phrase_id: 'explicit', finetuned_output: 'compiled', job_id: 'legacy' },
    }));
    const explicit = await phrases().get('p-1');
    assert.equal(explicit.phraseId, 'explicit');

    await setup((_req, res) => json(res, { output: { finetuned_output: 'compiled', job_id: 'legacy' } }));
    const compiled = await phrases().get('p-1');
    assert.equal(compiled.phraseId, 'compiled');

    await setup((_req, res) => json(res, { output: { job_id: 'legacy', hyper_parameters: { phrase_list: PHRASES } } }));
    const legacy = await phrases().get('p-1');
    assert.equal(legacy.phraseId, 'legacy');
    assert.deepEqual(legacy['hyper_parameters'], { phrase_list: PHRASES });
  });

  it('get and delete hit the outputs path; delete reads JobStatus with the audio id', async () => {
    await setup((_req, res) => json(res, {
      output: { status: 'OK', request_id: 'req-inner' },
    }, { 'x-request-id': 'req-header' }));
    await phrases().get('phrase-1');
    assert.equal(seen[0]!.method, 'GET');
    assert.equal(seen[0]!.url, `${OUTPUTS_URL}/phrase-1`);

    const deleted = await phrases().delete('phrase-1');
    assert.equal(seen[1]!.method, 'DELETE');
    assert.equal(seen[1]!.url, `${OUTPUTS_URL}/phrase-1`);
    assert.equal(deleted.status, 'OK');
    assert.equal(deleted.requestId, 'req-inner');
  });

  it('list sends string offsets and walks pages via the bound callback', async () => {
    await setup((req, res) => {
      const url = new URL(req.url ?? '', 'http://local');
      const pageNo = Number(url.searchParams.get('page_no'));
      json(res, {
        output: {
          page_no: pageNo,
          page_size: 2,
          total_count: 5,
          phrases: [{ phrase_id: `p-${pageNo}-1` }, { phrase_id: `p-${pageNo}-2` }],
        },
      });
    });
    const page = await phrases().list({ pageSize: 2 });
    assert.equal(seen[0]!.url, `${OUTPUTS_URL}?page_no=1&page_size=2`);
    assert.equal(page.pageNo, 1);
    assert.equal(page.totalCount, 5);
    assert.equal(page.hasNextPage, true);
    assert.deepEqual(page.items.map((p) => p.phraseId), ['p-1-1', 'p-1-2']);

    const next = await page.nextPage();
    assert.ok(next);
    assert.equal(seen[1]!.url, `${OUTPUTS_URL}?page_no=2&page_size=2`);
    const last = await next.nextPage();
    assert.ok(last);
    assert.equal(last.pageNo, 3);
    assert.equal(last.hasNextPage, false);
    assert.equal(await last.nextPage(), undefined);
  });

  it('list reads the item aliases and defaults a missing total to 0', async () => {
    for (const key of ['jobs', 'outputs', 'finetuned_outputs']) {
      await setup((_req, res) => json(res, { output: { [key]: [{ job_id: 'j-1' }] } }));
      const page = await phrases().list();
      assert.equal(page.phrases.length, 1);
      assert.equal(page.phrases[0]!.phraseId, 'j-1');
      // Unlike the catalog pages, a missing total is 0, not len(items).
      assert.equal(page.totalCount, 0);
      assert.equal(page.pageNo, 1);
      assert.equal(page.pageSize, 10);
      assert.equal(page.hasNextPage, false);
    }
    await setup((_req, res) => json(res, { output: { total: 7, phrases: [] } }));
    const aliased = await phrases().list();
    assert.equal(aliased.totalCount, 7);
  });

  it('business errors carry the audio request id', async () => {
    await setup((_req, res) => json(res, {
      code: 'InvalidParameter',
      message: 'bad phrase list',
      output: { request_id: 'req-inner' },
    }, { 'x-request-id': 'req-header' }));
    await assert.rejects(
      () => phrases().create({ model: 'm', phrases: PHRASES }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidParameter');
        assert.equal(err.requestId, 'req-inner');
        return true;
      },
    );
  });

  it('never lets a wire __proto__ replace the prototype', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"output":{"phrase_id":"p-1"},"__proto__":{"polluted":true}}');
    });
    const result = await phrases().get('p-1');
    assert.equal(result.phraseId, 'p-1');
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  });

  it('wire camelCase keys cannot overwrite mapped fields or the request id', async () => {
    await setup((_req, res) => json(res, {
      output: { phrase_id: 'real', request_id: 'req-inner' },
      phraseId: 'fake',
      requestId: 'fake-req',
    }, { 'x-request-id': 'req-header' }));
    const result = await phrases().get('p-1');
    assert.equal(result.phraseId, 'real');
    assert.equal(result.requestId, 'req-inner');
  });
});