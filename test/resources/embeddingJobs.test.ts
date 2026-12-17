import assert from 'node:assert/strict';
import type http from 'node:http';
import { EmbeddingJobs } from '../../src/resources/embeddings/jobs.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import type { JobsClock } from '../../src/runtime/jobs/index.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const BATCH_URL = '/api/v1/services/embeddings/text-embedding/text-embedding';
const TASKS_URL = '/api/v1/tasks';

function jobBody(status = 'PENDING', taskId = 'task-1') {
  return {
    request_id: 'req-1',
    output: { task_id: taskId, task_status: status },
  };
}

/** Fake clock: records pauses and advances the deadline deterministically. */
function fakeClock() {
  let now = 10_000;
  const sleeps: number[] = [];
  const clock: JobsClock = {
    now: () => now,
    sleep: async (ms) => {
      sleeps.push(ms);
      now += ms;
    },
  };
  return { clock, sleeps };
}

describe('resources/embeddings.jobs', () => {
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

  function json(res: http.ServerResponse, payload: unknown) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  function jobs(clock?: JobsClock) {
    return new EmbeddingJobs(client, clock);
  }

  it('create submits one file url with the async header and merged parameters', async () => {
    await setup((_req, res) => json(res, jobBody()));
    const pending = await jobs().create({
      model: 'text-embedding-v4',
      fileUrl: 'https://cdn.example.com/texts.txt',
      textType: 'document',
      parameters: { dimension: 1024 },
    });
    assert.equal(seen[0]!.method, 'POST');
    assert.equal(seen[0]!.url, BATCH_URL);
    assert.equal(seen[0]!.headers['x-dashscope-async'], 'enable');
    assert.deepEqual(JSON.parse(seen[0]!.body), {
      model: 'text-embedding-v4',
      input: { url: 'https://cdn.example.com/texts.txt' },
      parameters: { dimension: 1024, text_type: 'document' },
    });
    assert.equal(pending.taskId, 'task-1');
    assert.equal(pending.status, 'PENDING');
    assert.equal(pending.finished, false);
  });

  it('create keeps an empty merged bag off the wire', async () => {
    await setup((_req, res) => json(res, jobBody()));
    for (const parameters of [undefined, {}]) {
      await jobs().create({
        model: 'm',
        fileUrl: 'https://cdn/t.txt',
        ...(parameters !== undefined ? { parameters } : {}),
      });
      const body = JSON.parse(seen[seen.length - 1]!.body) as Record<string, unknown>;
      assert.ok(!('parameters' in body));
    }
    await jobs().create({ model: 'm', fileUrl: 'https://cdn/t.txt', parameters: { a: 1 } });
    assert.deepEqual((JSON.parse(seen[2]!.body) as Record<string, unknown>)['parameters'], { a: 1 });
    await jobs().create({ model: 'm', fileUrl: 'https://cdn/t.txt', textType: 'query' });
    assert.deepEqual((JSON.parse(seen[3]!.body) as Record<string, unknown>)['parameters'], { text_type: 'query' });
  });

  it('create lets textType win over a parameters spelling', async () => {
    await setup((_req, res) => json(res, jobBody()));
    await jobs().create({
      model: 'm',
      fileUrl: 'https://cdn/t.txt',
      textType: 'query',
      parameters: { text_type: 'document' },
    });
    const body = JSON.parse(seen[0]!.body) as Record<string, unknown>;
    assert.deepEqual(body['parameters'], { text_type: 'query' });
  });

  it('create rejects illegal input locally', async () => {
    await setup((_req, res) => json(res, jobBody()));
    await assert.rejects(() => jobs().create({ model: 'm', fileUrl: '' }), /fileUrl/);
    await assert.rejects(
      () => jobs().create({ model: 'm', fileUrl: 'u', textType: 5 as unknown as string }),
      /textType/,
    );
    await assert.rejects(
      () => jobs().create({ model: 'm', fileUrl: 'u', parameters: 'x' as unknown as Record<string, unknown> }),
      /parameters/,
    );
    assert.equal(seen.length, 0);
  });

  it('fetch/cancel/list delegate to the async task plane', async () => {
    await setup((_req, res) => json(res, jobBody('SUCCEEDED')));
    const fetched = await jobs().fetch('task-1');
    const fetchRequest = seen[0]!;
    assert.equal(fetchRequest.method, 'GET');
    assert.equal(fetchRequest.url, `${TASKS_URL}/task-1`);
    assert.equal(fetched.succeeded, true);

    await setup((_req, res) => json(res, jobBody('CANCELED')));
    const canceled = await jobs().cancel('task-1');
    const cancelRequest = seen[0]!;
    assert.equal(cancelRequest.method, 'POST');
    assert.equal(cancelRequest.url, `${TASKS_URL}/task-1/cancel`);
    assert.equal(canceled.status, 'CANCELED');

    await setup((_req, res) =>
      json(res, { request_id: 'req-1', tasks: [{ task_id: 'task-1', task_status: 'SUCCEEDED' }], total: 1 }),
    );
    const page = await jobs().list({ pageNo: 1, pageSize: 10 });
    assert.equal(seen[0]!.url.split('?')[0], TASKS_URL);
    assert.equal(page.tasks[0]!.taskId, 'task-1');
    assert.equal(page.totalCount, 1);
  });

  it('wait delegates to the shared backoff loop', async () => {
    const statuses = ['RUNNING', 'SUCCEEDED'];
    await setup((_req, res) => json(res, jobBody(statuses.shift()!)));
    const { clock, sleeps } = fakeClock();
    const final = await jobs(clock).wait('task-1', { pollIntervalMs: 1000 });
    assert.equal(final.succeeded, true);
    assert.deepEqual(sleeps, [1000]);
    assert.equal(seen.length, 2);
  });
});