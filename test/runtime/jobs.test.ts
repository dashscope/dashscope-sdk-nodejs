import assert from 'node:assert/strict';
import type http from 'node:http';
import { Jobs, type JobsClock } from '../../src/runtime/jobs/index.js';
import { Job, parseJob, parseJobList } from '../../src/runtime/jobs/codec.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { DashScopeError, isDashScopeError } from '../../src/core/errors.js';
import { MAX_TIMEOUT_MS, type RequestPort, type RequestExecutionOptions } from '../../src/core/request.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const TASKS_URL = '/api/v1/tasks';

function jobBody(status = 'PENDING', taskId = 'task-1', extra: Record<string, unknown> = {}) {
  return {
    request_id: 'req-1',
    output: { task_id: taskId, task_status: status, ...extra },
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
  return { clock, sleeps, advance: (ms: number) => { now += ms; } };
}

/** Stub port recording the execution options each fetch receives. */
function stubPort(respond: (call: number) => unknown, seenOptions: Array<RequestExecutionOptions | undefined>) {
  let call = 0;
  const port: RequestPort = {
    json: async (_spec, options) => {
      seenOptions.push(options);
      return { status: 200, headers: {}, body: respond(call++) };
    },
    stream: () => { throw new Error('not used'); },
    close: () => {},
  };
  return port;
}

describe('runtime/jobs', () => {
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

  function json(res: http.ServerResponse, payload: unknown, headers?: Record<string, string>) {
    res.writeHead(200, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(payload));
  }

  function jobs(clock?: JobsClock) {
    return new Jobs(client, 'aigc', 'jobs', clock);
  }

  it('create submits with the async header and distinguishes none/empty parameters', async () => {
    await setup((_req, res) => json(res, jobBody()));
    const pending = await jobs().create({
      model: 'wanx2.1-t2i',
      input: { prompt: 'a cat' },
      parameters: { n: 1, size: '1024*1024' },
    });
    assert.equal(seen[0]!.method, 'POST');
    assert.equal(seen[0]!.url, '/api/v1/services/aigc');
    assert.equal(seen[0]!.headers['x-dashscope-async'], 'enable');
    assert.deepEqual(JSON.parse(seen[0]!.body), {
      model: 'wanx2.1-t2i',
      input: { prompt: 'a cat' },
      parameters: { n: 1, size: '1024*1024' },
    });
    assert.equal(pending.taskId, 'task-1');
    assert.equal(pending.status, 'PENDING');
    assert.equal(pending.finished, false);

    for (const parameters of [undefined, {}]) {
      await jobs().create({
        model: 'm',
        input: {},
        ...(parameters !== undefined ? { parameters } : {}),
      });
      const body = JSON.parse(seen[seen.length - 1]!.body) as Record<string, unknown>;
      if (parameters === undefined) assert.ok(!('parameters' in body));
      else assert.deepEqual(body['parameters'], {});
    }
  });

  it('create rejects illegal input locally', async () => {
    await setup((_req, res) => json(res, jobBody()));
    await assert.rejects(() => jobs().create({ model: '', input: {} }), /model/);
    await assert.rejects(
      () => jobs().create({ model: 'm', input: null as unknown as Record<string, unknown> }),
      /input/,
    );
    assert.equal(seen.length, 0);
  });

  it('fetch reads aliases, output, usage and envelope facts', async () => {
    await setup((_req, res) =>
      json(res, {
        request_id: 'req-1',
        output: {
          task_id: 'task-1',
          task_status: 'SUCCEEDED',
          submit_time: '2026-08-25 10:00:00',
          scheduled_time: '2026-08-25 10:00:01',
          end_time: '2026-08-25 10:00:02',
          results: [{ url: 'https://cdn.example.com/a.png' }],
        },
        usage: { image_count: 1 },
      }),
    );
    const job = await jobs().fetch('task-1');
    assert.equal(seen[0]!.url, `${TASKS_URL}/task-1`);
    assert.equal(job.taskId, 'task-1');
    assert.equal(job.jobId, 'task-1');
    assert.equal(job.succeeded, true);
    assert.equal(job.finished, true);
    assert.equal(job.submittedAt, '2026-08-25 10:00:00');
    assert.equal(job.scheduledAt, '2026-08-25 10:00:01');
    assert.equal(job.finishedAt, '2026-08-25 10:00:02');
    assert.equal(job.requestId, 'req-1');
    assert.deepEqual(job.usage, { image_count: 1 });
    assert.equal(job.imageUrls[0], 'https://cdn.example.com/a.png');
    assert.equal(job.resultUrl, 'https://cdn.example.com/a.png');
  });

  it('fetch raises a FAILED task as service with the gateway facts', async () => {
    await setup((_req, res) =>
      json(
        res,
        jobBody('FAILED', 'task-1', { code: 'InvalidParameter', message: 'bad prompt' }),
        { 'x-request-id': 'req-h', 'x-gw-region': 'cn-hz' },
      ),
    );
    await assert.rejects(
      () => jobs().fetch('task-1'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidParameter');
        assert.equal(err.message, 'bad prompt');
        assert.equal(err.requestId, 'req-1');
        assert.equal(err.headers?.['x-gw-region'], 'cn-hz');
        return true;
      },
    );
  });

  it('cancel posts to the task cancel path', async () => {
    await setup((_req, res) => json(res, jobBody('CANCELED')));
    const job = await jobs().cancel('task-1');
    assert.equal(seen[0]!.method, 'POST');
    assert.equal(seen[0]!.url, `${TASKS_URL}/task-1/cancel`);
    assert.equal(job.status, 'CANCELED');
    assert.equal(job.finished, true);
    assert.equal(job.succeeded, false);
  });

  it('rejects empty or blank task ids locally and encodes the path', async () => {
    await setup((_req, res) => json(res, jobBody()));
    for (const taskId of ['', '   ']) {
      await assert.rejects(() => jobs().fetch(taskId), /task_id/);
      await assert.rejects(() => jobs().cancel(taskId), /task_id/);
    }
    assert.equal(seen.length, 0);
    await jobs().fetch('a b');
    assert.equal(seen[0]!.url, `${TASKS_URL}/a%20b`);
  });

  const listBody = {
    request_id: 'req-1',
    total: 11,
    page_no: 2,
    page_size: 5,
    tasks: [
      { task_id: 'task-9', task_status: 'SUCCEEDED', submit_time: '2026-08-25 10:00:00' },
      { task_id: 'task-f', task_status: 'FAILED', code: 'InvalidParameter' },
    ],
  };

  it('list sends pagination plus filters and keeps FAILED entries as data', async () => {
    await setup((_req, res) => json(res, listBody));
    const page = await jobs().list({ modelName: 'wanx2.1-t2i', status: 'SUCCEEDED', pageNo: 2, pageSize: 5 });
    const params = new URL(seen[0]!.url, 'http://local').searchParams;
    assert.equal(seen[0]!.url.split('?')[0], TASKS_URL);
    assert.deepEqual(Object.fromEntries(params), {
      page_no: '2',
      page_size: '5',
      model_name: 'wanx2.1-t2i',
      status: 'SUCCEEDED',
    });
    assert.equal(page.totalCount, 11);
    assert.equal(page.pageNo, 2);
    assert.equal(page.pageSize, 5);
    assert.equal(page.requestId, 'req-1');
    assert.equal(page.tasks[0]!.taskId, 'task-9');
    assert.equal(page.tasks[0]!.succeeded, true);
    assert.equal(page.tasks[0]!.submittedAt, '2026-08-25 10:00:00');
    // A FAILED task inside the list is data, not an error.
    assert.equal(page.tasks[1]!.status, 'FAILED');
    assert.equal(page.tasks[1]!.code, 'InvalidParameter');
  });

  it('list traversal keeps the filters on every page', async () => {
    const catalog = Array.from({ length: 5 }, (_, i) => ({ task_id: `t${i}`, task_status: 'SUCCEEDED' }));
    await setup((_req, res) => {
      const params = new URL(_req.url ?? '', 'http://local').searchParams;
      const pageNo = Number(params.get('page_no') ?? 1);
      const pageSize = Number(params.get('page_size') ?? 10);
      json(res, {
        request_id: 'req-jobs',
        tasks: catalog.slice((pageNo - 1) * pageSize, (pageNo - 1) * pageSize + pageSize),
        page_no: pageNo,
        page_size: pageSize,
        total: catalog.length,
      });
    });
    const page = await jobs().list({ status: 'SUCCEEDED', pageNo: 1, pageSize: 2 });
    const collected: string[] = [];
    for await (const p of page.iterPages()) {
      for (const t of p.tasks) collected.push(t.taskId);
    }
    assert.deepEqual(collected, ['t0', 't1', 't2', 't3', 't4']);
    assert.equal(seen.length, 3);
    for (const request of seen) {
      assert.equal(new URL(request.url, 'http://local').searchParams.get('status'), 'SUCCEEDED');
    }
  });

  it('list accepts the output-wrapped variant and degrades drifted tasks', async () => {
    await setup((_req, res) => json(res, { request_id: 'req-w', output: listBody }));
    const wrapped = await jobs().list();
    assert.equal(wrapped.totalCount, 11);
    assert.equal(wrapped.tasks[0]!.taskId, 'task-9');

    await setup((_req, res) => json(res, { tasks: 'nope', total: 3 }));
    const drifted = await jobs().list();
    assert.deepEqual(drifted.tasks, []);
    assert.equal(drifted.totalCount, 3);

    await setup((_req, res) => json(res, { tasks: [{ task_id: 't0' }, 5, null] }));
    const mixed = await jobs().list();
    assert.deepEqual(mixed.tasks.map((t) => t.taskId), ['t0']);
    // The total fallback counts the object entries only.
    assert.equal(mixed.totalCount, 1);
  });

  it('wait polls with exponential backoff', async () => {
    const statuses = ['RUNNING', 'RUNNING', 'SUCCEEDED'];
    await setup((_req, res) => json(res, jobBody(statuses.shift()!)));
    const { clock, sleeps } = fakeClock();
    const final = await jobs(clock).wait('task-1', { pollIntervalMs: 1000, maxIntervalMs: 8000 });
    assert.equal(final.succeeded, true);
    assert.equal(seen.length, 3);
    assert.deepEqual(sleeps, [1000, 2000]);
    for (const request of seen) {
      assert.equal(request.method, 'GET');
      assert.equal(request.url, `${TASKS_URL}/task-1`);
    }
  });

  it('wait accepts a Job snapshot and caps the interval', async () => {
    const statuses = ['RUNNING', 'RUNNING', 'SUCCEEDED'];
    await setup((_req, res) => json(res, jobBody(statuses.shift()!)));
    const { clock, sleeps } = fakeClock();
    const pending = new Job({ taskId: 'task-9', status: 'PENDING' });
    const final = await jobs(clock).wait(pending, { pollIntervalMs: 1000, maxIntervalMs: 2000 });
    assert.equal(final.succeeded, true);
    assert.deepEqual(sleeps, [1000, 2000, 2000]);
  });

  it('wait times out at the deadline', async () => {
    await setup((_req, res) => json(res, jobBody('RUNNING')));
    const { clock, sleeps } = fakeClock();
    await assert.rejects(
      () => jobs(clock).wait('task-1', { timeoutMs: 500 }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'timeout');
        assert.match(err.message, /timed out after 500ms waiting for task task-1/);
        return true;
      },
    );
    assert.deepEqual(sleeps, [500]);
  });

  it('wait returns UNKNOWN without re-polling', async () => {
    await setup((_req, res) => json(res, jobBody('UNKNOWN', 'task-missing')));
    const clock: JobsClock = {
      now: () => 0,
      sleep: async () => {
        throw new Error('wait() must not re-poll an UNKNOWN task');
      },
    };
    const job = await jobs(clock).wait('task-missing', { timeoutMs: 60_000 });
    assert.equal(job.status, 'UNKNOWN');
    assert.equal(job.finished, true);
    assert.equal(job.succeeded, false);
    assert.equal(seen.length, 1);
  });

  it('wait raises on CANCELED with the request id', async () => {
    await setup((_req, res) => json(res, jobBody('CANCELED')));
    const { clock } = fakeClock();
    await assert.rejects(
      () => jobs(clock).wait('task-1'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.match(err.message, /canceled/);
        assert.equal(err.requestId, 'req-1');
        return true;
      },
    );
  });

  it('wait returns terminal snapshots without another request', async () => {
    await setup(() => {
      throw new Error('terminal snapshots must not trigger another request');
    });
    const { clock } = fakeClock();
    for (const status of ['SUCCEEDED', 'FAILED', 'UNKNOWN']) {
      const job = new Job({ taskId: 'task-1', status, requestId: 'req-1' });
      assert.equal(await jobs(clock).wait(job), job);
    }
    const canceled = new Job({ taskId: 'task-1', status: 'CANCELED', requestId: 'req-1' });
    await assert.rejects(() => jobs(clock).wait(canceled), /canceled/);
    assert.equal(seen.length, 0);
  });

  it('wait propagates an abort raised during the pause', async () => {
    await setup((_req, res) => json(res, jobBody('RUNNING')));
    const controller = new AbortController();
    const clock: JobsClock = {
      now: () => 0,
      sleep: async (_ms, signal) => {
        assert.equal(signal, controller.signal);
        controller.abort();
        throw new DashScopeError('request aborted', { kind: 'aborted' });
      },
    };
    await assert.rejects(
      () => jobs(clock).wait('task-1', { signal: controller.signal }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'aborted');
        return true;
      },
    );
    assert.equal(seen.length, 1);
  });

  it('wait keeps its budget out of the per-request deadline', async () => {
    const seenOptions: Array<RequestExecutionOptions | undefined> = [];
    const controller = new AbortController();
    const port = stubPort(() => jobBody('SUCCEEDED'), seenOptions);
    const { clock } = fakeClock();
    await new Jobs(port, 'aigc', 'jobs', clock).wait('task-1', {
      timeoutMs: 500,
      signal: controller.signal,
    });
    assert.deepEqual(seenOptions, [{ signal: controller.signal }]);
  });

  it('the wait deadline covers the initial fetch', async () => {
    const seenOptions: Array<RequestExecutionOptions | undefined> = [];
    const { clock, sleeps, advance } = fakeClock();
    const port = stubPort(() => {
      advance(600);
      return jobBody('RUNNING');
    }, seenOptions);
    await assert.rejects(
      () => new Jobs(port, 'aigc', 'jobs', clock).wait('task-1', { timeoutMs: 500 }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'timeout');
        return true;
      },
    );
    assert.equal(seenOptions.length, 1);
    assert.deepEqual(sleeps, []);
  });

  it('rejects wait durations beyond the timer range locally', async () => {
    await setup((_req, res) => json(res, jobBody()));
    await assert.rejects(
      () => jobs().wait('task-1', { timeoutMs: MAX_TIMEOUT_MS + 1 }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        assert.match(err.message, /at most/);
        return true;
      },
    );
    assert.equal(seen.length, 0);
  });

  it('falls back to the task message when a FAILED message is empty', async () => {
    await setup((_req, res) =>
      json(res, jobBody('FAILED', 'task-1', { code: 'InvalidParameter', message: '' })),
    );
    await assert.rejects(
      () => jobs().fetch('task-1'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.message, 'task task-1 failed');
        return true;
      },
    );
  });

  it('surfaces a business code on a 200 body as service', async () => {
    await setup((_req, res) => json(res, { code: 'InvalidApiKey', message: 'bad key', request_id: 'req-biz' }));
    await assert.rejects(
      () => jobs().fetch('task-1'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidApiKey');
        return true;
      },
    );
  });
});

describe('runtime/jobs codec views', () => {
  it('reads results, the choices fallback and one-result views', () => {
    const job = parseJob(jobBody('SUCCEEDED', 'task-1', {
      results: [{ url: 'https://cdn/a.png', transcription_url: 'https://cdn/t.json', extra: 1 }],
    }));
    assert.equal(job.results[0]!.url, 'https://cdn/a.png');
    assert.equal(job.results[0]!.transcriptionUrl, 'https://cdn/t.json');
    assert.equal(job.results[0]!['extra'], 1);
    assert.deepEqual(job.imageUrls, ['https://cdn/a.png']);

    const choices = parseJob(jobBody('SUCCEEDED', 'task-1', {
      results: 'none',
      choices: [{ message: { content: [{ image: 'https://cdn/b.png' }, { text: 'hi' }] } }],
    }));
    assert.deepEqual(choices.imageUrls, ['https://cdn/b.png']);

    const retyped = parseJob(jobBody('SUCCEEDED', 'task-1', { results: 5 }));
    assert.deepEqual(retyped.results, []);

    const video = parseJob(jobBody('SUCCEEDED', 'task-1', { video_url: 'https://cdn/v.mp4' }));
    assert.equal(video.videoUrl, 'https://cdn/v.mp4');
    assert.equal(video.resultUrl, 'https://cdn/v.mp4');

    const single = parseJob(jobBody('SUCCEEDED', 'task-1', { url: 'https://cdn/s.png' }));
    assert.equal(single.resultUrl, 'https://cdn/s.png');
  });

  it('raises protocol on a drifted artifact url (Node tightening)', () => {
    const job = parseJob(jobBody('SUCCEEDED', 'task-1', { results: [{ url: 12345 }] }));
    assert.throws(
      () => job.results,
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
  });

  it('result passthrough never pollutes the prototype or shadows methods', () => {
    const raw = JSON.parse(
      '{"url":"https://cdn/a.png","__proto__":{"polluted":true},"toString":"evil","hasOwnProperty":"evil","extra":1}',
    ) as Record<string, unknown>;
    const job = parseJob(jobBody('SUCCEEDED', 'task-1', { results: [raw] }));
    const result = job.results[0]!;
    assert.equal(result.url, 'https://cdn/a.png');
    assert.equal(result['extra'], 1);
    assert.equal(Object.getPrototypeOf(result), Object.prototype);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.equal(Object.hasOwn(result, 'toString'), false);
    assert.equal(Object.hasOwn(result, 'hasOwnProperty'), false);
    assert.equal(typeof result.toString, 'function');
  });

  it('parses a standalone list page with the wire total alias', () => {
    const page = parseJobList({ request_id: 'r', tasks: [], page_no: 1, page_size: 10, total: 0 });
    assert.equal(page.totalCount, 0);
    assert.equal(page.hasNextPage, false);
    assert.equal(page.requestId, 'r');
  });
});