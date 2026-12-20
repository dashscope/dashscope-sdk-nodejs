import assert from 'node:assert/strict';
import type http from 'node:http';
import { FineTunes } from '../../src/resources/fineTunes/index.js';
import { FineTune, type FineTuneEvent } from '../../src/resources/fineTunes/codec.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { DashScopeError, isDashScopeError } from '../../src/core/errors.js';
import { MAX_TIMEOUT_MS, type RequestPort, type RequestExecutionOptions } from '../../src/core/request.js';
import type { JobsClock } from '../../src/runtime/jobs/index.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const FT_URL = '/api/v1/fine-tunes';

function ftBody(status = 'RUNNING', jobId = 'ft-1', extra: Record<string, unknown> = {}) {
  return {
    request_id: 'req-1',
    output: { job_id: jobId, status, ...extra },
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

describe('resources/fineTunes', () => {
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

  function sse(res: http.ServerResponse, text: string) {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(text);
  }

  function fineTunes(clock?: JobsClock) {
    return new FineTunes(client, clock);
  }

  it('create normalizes file ids and always sends validation/hyper keys', async () => {
    await setup((_req, res) => json(res, ftBody('PENDING')));
    const job = await fineTunes().create({ model: 'qwen2.5-7b', trainingFileIds: 'file-1' });
    assert.equal(seen[0]!.method, 'POST');
    assert.equal(seen[0]!.url, FT_URL);
    assert.deepEqual(JSON.parse(seen[0]!.body), {
      model: 'qwen2.5-7b',
      training_file_ids: ['file-1'],
      validation_file_ids: null,
      hyper_parameters: {},
    });
    assert.equal(job.jobId, 'ft-1');
    assert.equal(job.taskId, 'ft-1');
    assert.equal(job.status, 'PENDING');
    assert.equal(job.finished, false);

    await fineTunes().create({
      model: 'qwen2.5-7b',
      trainingFileIds: ['file-1', 'file-2'],
      validationFileIds: 'file-3',
      mode: 'sft',
      hyperParameters: { n_epochs: 3 },
      finetunedModel: 'my-model',
    });
    assert.deepEqual(JSON.parse(seen[1]!.body), {
      model: 'qwen2.5-7b',
      training_file_ids: ['file-1', 'file-2'],
      validation_file_ids: ['file-3'],
      hyper_parameters: { n_epochs: 3 },
      training_type: 'sft',
      // The produced model is named model_name; finetuned_output is response-only.
      model_name: 'my-model',
    });
  });

  it('create rejects illegal input locally', async () => {
    await setup((_req, res) => json(res, ftBody()));
    await assert.rejects(() => fineTunes().create({ model: '', trainingFileIds: 'f' }), /model/);
    await assert.rejects(
      () => fineTunes().create({ model: 'm', trainingFileIds: undefined as unknown as string }),
      /trainingFileIds/,
    );
    await assert.rejects(() => fineTunes().create({ model: 'm', trainingFileIds: [''] }), /trainingFileIds/);
    await assert.rejects(
      () => fineTunes().create({ model: 'm', trainingFileIds: [5] as unknown as string[] }),
      /trainingFileIds/,
    );
    await assert.rejects(
      () => fineTunes().create({ model: 'm', trainingFileIds: 'f', validationFileIds: [null] as unknown as string[] }),
      /validationFileIds/,
    );
    await assert.rejects(
      () => fineTunes().create({ model: 'm', trainingFileIds: 'f', hyperParameters: 'x' as unknown as Record<string, unknown> }),
      /hyperParameters/,
    );
    await assert.rejects(
      () => fineTunes().create({ model: 'm', trainingFileIds: 'f', mode: 5 as unknown as string }),
      /mode/,
    );
    assert.equal(seen.length, 0);
  });

  it('get reads aliases, a bare usage count, identity fields and passthrough', async () => {
    await setup((_req, res) =>
      json(res, {
        request_id: 'req-1',
        output: {
          job_id: 'ft-1',
          status: 'SUCCEEDED',
          finetuned_output: 'ft-output',
          create_time: '2026-08-25 10:00:00',
          end_time: '2026-08-25 11:00:00',
          usage: 12.9,
          user_identity: 'u-1',
          modifier: 'mod',
          creator: 'cre',
          group: 'grp',
          training_file_ids: ['f1', 5],
          hyper_parameters: { n_epochs: 3 },
          custom_key: 'kept',
        },
      }),
    );
    const job = await fineTunes().get('ft-1');
    assert.equal(seen[0]!.method, 'GET');
    assert.equal(seen[0]!.url, `${FT_URL}/ft-1`);
    assert.equal(job.finetunedModel, 'ft-output');
    assert.equal(job.createdAt, '2026-08-25 10:00:00');
    assert.equal(job.finishedAt, '2026-08-25 11:00:00');
    // A bare number normalizes to the usage object, truncated to int.
    assert.deepEqual(job.usage, { total_tokens: 12 });
    assert.equal(job.userIdentity, 'u-1');
    assert.equal(job.modifier, 'mod');
    assert.equal(job.creator, 'cre');
    assert.equal(job.group, 'grp');
    assert.deepEqual(job.trainingFileIds, ['f1']);
    assert.deepEqual(job.validationFileIds, []);
    assert.deepEqual(job.hyperParameters, { n_epochs: 3 });
    assert.equal(job['custom_key'], 'kept');
    assert.equal(job.requestId, 'req-1');
    assert.equal(job.succeeded, true);
    assert.equal(job.finished, true);
  });

  it('get prefers the primary alias spellings', async () => {
    await setup((_req, res) =>
      json(res, ftBody('SUCCEEDED', 'ft-1', {
        finetuned_model: 'primary',
        finetuned_output: 'fallback',
        created_at: 'c-primary',
        create_time: 'c-fallback',
        finished_at: 'f-primary',
        end_time: 'f-fallback',
      })),
    );
    const job = await fineTunes().get('ft-1');
    assert.equal(job.finetunedModel, 'primary');
    assert.equal(job.createdAt, 'c-primary');
    assert.equal(job.finishedAt, 'f-primary');
  });

  it('get keeps a FAILED status without a business code as data', async () => {
    await setup((_req, res) => json(res, ftBody('FAILED')));
    const job = await fineTunes().get('ft-1');
    assert.equal(job.status, 'FAILED');
    assert.equal(job.finished, true);
    assert.equal(job.succeeded, false);
  });

  it('addresses cancel/delete/logs paths and encodes the job id', async () => {
    await setup((_req, res) => json(res, { request_id: 'req-1', output: { status: 'CANCELED' } }));
    const canceled = await fineTunes().cancel('ft-1');
    const cancelRequest = seen[0]!;
    assert.equal(cancelRequest.method, 'POST');
    assert.equal(cancelRequest.url, `${FT_URL}/ft-1/cancel`);
    assert.equal(canceled.status, 'CANCELED');
    assert.equal(canceled.requestId, 'req-1');

    await setup((_req, res) => json(res, { output: { status: 'DELETED', extra: 1 } }));
    const deleted = await fineTunes().delete('ft-1');
    const deleteRequest = seen[0]!;
    assert.equal(deleteRequest.method, 'DELETE');
    assert.equal(deleteRequest.url, `${FT_URL}/ft-1`);
    assert.equal(deleted.status, 'DELETED');
    assert.equal(deleted['extra'], 1);

    await setup((_req, res) => json(res, { output: { logs: 'line' } }));
    await fineTunes().get('a b');
    assert.equal(seen[0]!.url, `${FT_URL}/a%20b`);
  });

  it('rejects empty or blank job ids locally on every by-id method', async () => {
    await setup((_req, res) => json(res, ftBody()));
    for (const jobId of ['', '   ']) {
      await assert.rejects(() => fineTunes().get(jobId), /job_id/);
      await assert.rejects(() => fineTunes().cancel(jobId), /job_id/);
      await assert.rejects(() => fineTunes().delete(jobId), /job_id/);
      await assert.rejects(() => fineTunes().logs(jobId), /job_id/);
      assert.throws(() => fineTunes().streamEvents(jobId), /job_id/);
      await assert.rejects(() => fineTunes().wait(jobId), /job_id/);
    }
    assert.equal(seen.length, 0);
  });

  const listBody = {
    request_id: 'req-1',
    total: 11,
    page_no: 2,
    page_size: 5,
    jobs: [
      { job_id: 'ft-9', status: 'SUCCEEDED' },
      { job_id: 'ft-f', status: 'FAILED', code: 'TrainingFailed' },
    ],
  };

  it('list sends pagination and keeps FAILED entries as data', async () => {
    await setup((_req, res) => json(res, listBody));
    const page = await fineTunes().list({ pageNo: 2, pageSize: 5 });
    const params = new URL(seen[0]!.url, 'http://local').searchParams;
    assert.equal(seen[0]!.url.split('?')[0], FT_URL);
    assert.deepEqual(Object.fromEntries(params), { page_no: '2', page_size: '5' });
    assert.equal(page.totalCount, 11);
    assert.equal(page.pageNo, 2);
    assert.equal(page.pageSize, 5);
    assert.equal(page.requestId, 'req-1');
    assert.equal(page.jobs[0]!.jobId, 'ft-9');
    assert.equal(page.jobs[1]!.status, 'FAILED');
    assert.equal(page.jobs[1]!.code, 'TrainingFailed');
  });

  it('list traversal walks every page', async () => {
    const catalog = Array.from({ length: 5 }, (_, i) => ({ job_id: `ft${i}`, status: 'SUCCEEDED' }));
    await setup((req, res) => {
      const params = new URL(req.url ?? '', 'http://local').searchParams;
      const pageNo = Number(params.get('page_no') ?? 1);
      const pageSize = Number(params.get('page_size') ?? 10);
      json(res, {
        jobs: catalog.slice((pageNo - 1) * pageSize, (pageNo - 1) * pageSize + pageSize),
        page_no: pageNo,
        page_size: pageSize,
        total: catalog.length,
      });
    });
    const page = await fineTunes().list({ pageNo: 1, pageSize: 2 });
    const collected: string[] = [];
    for await (const p of page.iterPages()) {
      for (const j of p.jobs) collected.push(j.jobId);
    }
    assert.deepEqual(collected, ['ft0', 'ft1', 'ft2', 'ft3', 'ft4']);
    assert.equal(seen.length, 3);
  });

  it('list accepts the output-wrapped variant and degrades drifted entries', async () => {
    await setup((_req, res) => json(res, { request_id: 'req-w', output: listBody }));
    const wrapped = await fineTunes().list();
    assert.equal(wrapped.totalCount, 11);
    assert.equal(wrapped.jobs[0]!.jobId, 'ft-9');

    await setup((_req, res) => json(res, { jobs: 'nope', total: 3 }));
    const drifted = await fineTunes().list();
    assert.deepEqual(drifted.jobs, []);
    assert.equal(drifted.totalCount, 3);

    await setup((_req, res) => json(res, { jobs: [{ job_id: 'ft0' }, 5, null] }));
    const mixed = await fineTunes().list();
    assert.deepEqual(mixed.jobs.map((j) => j.jobId), ['ft0']);
    // The total fallback counts the object entries only.
    assert.equal(mixed.totalCount, 1);
  });

  it('lifts a request_id that only lives inside the output envelope', async () => {
    await setup((_req, res) =>
      json(res, { output: { jobs: [{ job_id: 'ft0' }], request_id: 'req-inner' } }),
    );
    const page = await fineTunes().list();
    assert.equal(page.requestId, 'req-inner');

    await setup((_req, res) => json(res, { output: { logs: 'x', request_id: 'req-inner' } }));
    const logs = await fineTunes().logs('ft-1');
    assert.equal(logs.requestId, 'req-inner');

    await setup((_req, res) => json(res, { output: { status: 'CANCELED', request_id: 'req-inner' } }));
    const status = await fineTunes().cancel('ft-1');
    assert.equal(status.requestId, 'req-inner');
  });

  it('passthrough skips keys that collide with the prototype', async () => {
    // JSON.parse yields an own "__proto__" key; a naive assignment would
    // replace the prototype, and "finished" would hit the readonly getter.
    const payload = JSON.parse(
      '{"request_id":"req-1","output":{"job_id":"ft-1","status":"SUCCEEDED",' +
        '"finished":false,"succeeded":false,"taskId":"evil","custom":"kept"},' +
        '"__proto__":{"polluted":true}}',
    ) as unknown;
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
    const job = await fineTunes().get('ft-1');
    assert.equal(job.finished, true);
    assert.equal(job.succeeded, true);
    assert.equal(job.taskId, 'ft-1');
    assert.equal(job['custom'], 'kept');
    assert.equal(Object.getPrototypeOf(job), FineTune.prototype);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  });

  it('logs sends the singular wire parameter and joins line arrays', async () => {
    await setup((_req, res) => json(res, { request_id: 'req-1', output: { logs: ['a', null, 'b', 7] } }));
    const logs = await fineTunes().logs('ft-1');
    const params = new URL(seen[0]!.url, 'http://local').searchParams;
    assert.equal(seen[0]!.url.split('?')[0], `${FT_URL}/ft-1/logs`);
    assert.deepEqual(Object.fromEntries(params), { offset: '1', line: '1000' });
    assert.equal(logs.jobId, 'ft-1');
    assert.equal(logs.content, 'a\n\nb\n7');
    assert.equal(logs.requestId, 'req-1');

    await fineTunes().logs('ft-1', { offset: 3, lines: 50 });
    const custom = new URL(seen[1]!.url, 'http://local').searchParams;
    assert.deepEqual(Object.fromEntries(custom), { offset: '3', line: '50' });
  });

  it('logs reads string content and degrades drifted shapes to empty text', async () => {
    for (const [raw, expected] of [
      ['raw text', 'raw text'],
      [null, ''],
      [5, ''],
      [undefined, ''],
    ] as Array<[unknown, string]>) {
      await setup((_req, res) => json(res, { output: raw === undefined ? {} : { logs: raw } }));
      const logs = await fineTunes().logs('ft-1');
      assert.equal(logs.content, expected);
    }
  });

  it('wait polls with exponential backoff and keeps polling UNKNOWN', async () => {
    // UNKNOWN is not terminal on the fine-tune plane (opposite of Jobs).
    const statuses = ['RUNNING', 'UNKNOWN', 'SUCCEEDED'];
    await setup((_req, res) => json(res, ftBody(statuses.shift()!)));
    const { clock, sleeps } = fakeClock();
    const final = await fineTunes(clock).wait('ft-1', { pollIntervalMs: 1000, maxIntervalMs: 8000 });
    assert.equal(final.succeeded, true);
    assert.equal(seen.length, 3);
    assert.deepEqual(sleeps, [1000, 2000]);
    for (const request of seen) {
      assert.equal(request.method, 'GET');
      assert.equal(request.url, `${FT_URL}/ft-1`);
    }
  });

  it('wait accepts a FineTune snapshot and caps the interval', async () => {
    const statuses = ['RUNNING', 'RUNNING', 'SUCCEEDED'];
    await setup((_req, res) => json(res, ftBody(statuses.shift()!)));
    const { clock, sleeps } = fakeClock();
    const pending = new FineTune({ jobId: 'ft-1', status: 'PENDING' });
    const final = await fineTunes(clock).wait(pending, { pollIntervalMs: 1000, maxIntervalMs: 2000 });
    assert.equal(final.succeeded, true);
    assert.deepEqual(sleeps, [1000, 2000, 2000]);
  });

  it('wait raises FAILED as service with the job snapshot', async () => {
    await setup((_req, res) =>
      json(res, ftBody('FAILED', 'ft-1', { code: 'TrainingFailed', message: 'loss diverged' })),
    );
    const { clock } = fakeClock();
    await assert.rejects(
      () => fineTunes(clock).wait('ft-1'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.status, 200);
        assert.equal(err.code, 'TrainingFailed');
        assert.equal(err.message, 'loss diverged');
        assert.equal(err.requestId, 'req-1');
        const body = err.body as FineTune;
        assert.equal(body.jobId, 'ft-1');
        assert.equal(body.status, 'FAILED');
        return true;
      },
    );
  });

  it('wait falls back to the job message when FAILED carries none', async () => {
    await setup((_req, res) => json(res, ftBody('FAILED')));
    const { clock } = fakeClock();
    await assert.rejects(
      () => fineTunes(clock).wait('ft-1'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.message, 'fine-tune job ft-1 failed');
        return true;
      },
    );
  });

  it('wait raises on CANCELED with the request id', async () => {
    await setup((_req, res) => json(res, ftBody('CANCELED')));
    const { clock } = fakeClock();
    await assert.rejects(
      () => fineTunes(clock).wait('ft-1'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.match(err.message, /ft-1 was canceled while waiting/);
        assert.equal(err.requestId, 'req-1');
        return true;
      },
    );
  });

  it('wait settles terminal snapshots without another request', async () => {
    await setup(() => {
      throw new Error('terminal snapshots must not trigger another request');
    });
    const { clock } = fakeClock();
    const succeeded = new FineTune({ jobId: 'ft-1', status: 'SUCCEEDED' });
    assert.equal(await fineTunes(clock).wait(succeeded), succeeded);
    const failed = new FineTune({ jobId: 'ft-1', status: 'FAILED', message: 'boom' });
    await assert.rejects(() => fineTunes(clock).wait(failed), /boom/);
    const canceled = new FineTune({ jobId: 'ft-1', status: 'CANCELED' });
    await assert.rejects(() => fineTunes(clock).wait(canceled), /canceled/);
    assert.equal(seen.length, 0);
  });

  it('wait keeps polling an UNKNOWN snapshot', async () => {
    await setup((_req, res) => json(res, ftBody('SUCCEEDED')));
    const { clock, sleeps } = fakeClock();
    const unknown = new FineTune({ jobId: 'ft-1', status: 'UNKNOWN' });
    const final = await fineTunes(clock).wait(unknown);
    assert.equal(final.succeeded, true);
    assert.deepEqual(sleeps, [1000]);
    assert.equal(seen.length, 1);
  });

  it('wait times out at the deadline', async () => {
    await setup((_req, res) => json(res, ftBody('RUNNING')));
    const { clock, sleeps } = fakeClock();
    await assert.rejects(
      () => fineTunes(clock).wait('ft-1', { timeoutMs: 500 }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'timeout');
        assert.match(err.message, /timed out after 500ms waiting for fine-tune job ft-1/);
        return true;
      },
    );
    assert.deepEqual(sleeps, [500]);
  });

  it('rejects wait durations beyond the timer range locally', async () => {
    await setup((_req, res) => json(res, ftBody()));
    await assert.rejects(
      () => fineTunes().wait('ft-1', { timeoutMs: MAX_TIMEOUT_MS + 1 }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        assert.match(err.message, /at most/);
        return true;
      },
    );
    assert.equal(seen.length, 0);
  });

  it('wait keeps its budget out of the per-request deadline', async () => {
    const seenOptions: Array<RequestExecutionOptions | undefined> = [];
    const controller = new AbortController();
    const port = stubPort(() => ftBody('SUCCEEDED'), seenOptions);
    const { clock } = fakeClock();
    await new FineTunes(port, clock).wait('ft-1', {
      timeoutMs: 500,
      signal: controller.signal,
    });
    assert.deepEqual(seenOptions, [{ signal: controller.signal }]);
  });

  it('surfaces a business code on a 200 body as service', async () => {
    await setup((_req, res) => json(res, { code: 'InvalidApiKey', message: 'bad key', request_id: 'req-biz' }));
    await assert.rejects(
      () => fineTunes().get('ft-1'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidApiKey');
        return true;
      },
    );
  });

  it('streamEvents yields data frames immediately and raises the error frame', async () => {
    await setup((_req, res) =>
      sse(
        res,
        'data:{"output":{"status":"RUNNING"}}\n' +
          'data:plain text\n' +
          'event:error\n' +
          'status:500\n' +
          'data:{"code":"InternalError","message":"boom","request_id":"req-frame"}\n' +
          'data:{"never":true}\n',
      ),
    );
    const events: FineTuneEvent[] = [];
    await assert.rejects(
      async () => {
        for await (const event of fineTunes().streamEvents('ft-1')) events.push(event);
      },
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'http');
        assert.equal(err.status, 500);
        assert.equal(err.code, 'InternalError');
        assert.equal(err.message, 'boom');
        assert.equal(err.requestId, 'req-frame');
        // The historical body-only contract: headers stay empty.
        assert.deepEqual(err.headers, {});
        return true;
      },
    );
    assert.equal(seen[0]!.method, 'GET');
    assert.equal(seen[0]!.url, `${FT_URL}/ft-1/stream`);
    assert.equal(events.length, 2);
    assert.deepEqual(events[0]!.output, { output: { status: 'RUNNING' } });
    assert.equal(events[0]!.isError, false);
    assert.equal(events[1]!.output, 'plain text');
  });

  it('streamEvents extracts the nested error object on a mapped status frame', async () => {
    await setup((_req, res) =>
      sse(res, 'event:error\nstatus:400\ndata:{"error":{"code":"InvalidParameter","message":"bad field"}}\n'),
    );
    await assert.rejects(
      async () => {
        for await (const _event of fineTunes().streamEvents('ft-1')) { /* drain */ }
      },
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'http');
        assert.equal(err.status, 400);
        assert.equal(err.code, 'InvalidParameter');
        assert.equal(err.message, 'bad field');
        return true;
      },
    );
  });

  it('streamEvents accepts the spaced event: error spelling', async () => {
    await setup((_req, res) =>
      sse(res, 'event: error\nstatus:400\ndata:{"error":{"code":"InvalidParameter","message":"bad field"}}\n'),
    );
    await assert.rejects(
      async () => {
        for await (const _event of fineTunes().streamEvents('ft-1')) { /* drain */ }
      },
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'http');
        assert.equal(err.status, 400);
        assert.equal(err.code, 'InvalidParameter');
        return true;
      },
    );
  });

  it('streamEvents does not reuse a status from a previous data-less frame', async () => {
    await setup((_req, res) =>
      sse(res, 'status:400\n\nevent:error\ndata:{"code":"Throttling","message":"slow down"}\n'),
    );
    await assert.rejects(
      async () => {
        for await (const _event of fineTunes().streamEvents('ft-1')) { /* drain */ }
      },
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        // The blank line cleared the status: a business failure on 200.
        assert.equal(err.kind, 'service');
        assert.equal(err.status, 200);
        assert.equal(err.code, 'Throttling');
        return true;
      },
    );
  });

  it('streamEvents lets top-level error facts win and falls back to error.type', async () => {
    await setup((_req, res) =>
      sse(res, 'event:error\nstatus:400\ndata:{"code":"Top","message":"top msg","error":{"code":"Nested","message":"nested"}}\n'),
    );
    await assert.rejects(
      async () => {
        for await (const _event of fineTunes().streamEvents('ft-1')) { /* drain */ }
      },
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.code, 'Top');
        assert.equal(err.message, 'top msg');
        return true;
      },
    );

    await setup((_req, res) =>
      sse(res, 'event:error\nstatus:400\ndata:{"error":{"type":"invalid_request_error"}}\n'),
    );
    await assert.rejects(
      async () => {
        for await (const _event of fineTunes().streamEvents('ft-1')) { /* drain */ }
      },
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.code, 'invalid_request_error');
        return true;
      },
    );
  });

  it('streamEvents reads a statusless error frame as a business failure', async () => {
    await setup((_req, res) =>
      sse(res, 'event:error\ndata:{"code":"Throttling","message":"slow down","output":{"request_id":"nested"}}\n'),
    );
    await assert.rejects(
      async () => {
        for await (const _event of fineTunes().streamEvents('ft-1')) { /* drain */ }
      },
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.status, 200);
        assert.equal(err.code, 'Throttling');
        // Only the body top level supplies the request id.
        assert.equal(err.requestId, undefined);
        return true;
      },
    );
  });

  it('streamEvents keeps the raw text when an error frame is not JSON', async () => {
    await setup((_req, res) => sse(res, 'event:error\ndata:upstream exploded\n'));
    await assert.rejects(
      async () => {
        for await (const _event of fineTunes().streamEvents('ft-1')) { /* drain */ }
      },
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.message, 'upstream exploded');
        assert.equal(err.body, 'upstream exploded');
        return true;
      },
    );
  });

  it('streamEvents reads a JSON 200 body as zero events', async () => {
    await setup((_req, res) => json(res, { code: 'Ok', output: { job_id: 'ft-1' } }));
    const events: FineTuneEvent[] = [];
    for await (const event of fineTunes().streamEvents('ft-1')) events.push(event);
    assert.deepEqual(events, []);
  });

  it('streamEvents treats a data frame carrying a code as ordinary data', async () => {
    await setup((_req, res) => sse(res, 'data:{"code":"Ok","output":{}}\n'));
    const events: FineTuneEvent[] = [];
    for await (const event of fineTunes().streamEvents('ft-1')) events.push(event);
    assert.equal(events.length, 1);
    assert.deepEqual(events[0]!.output, { code: 'Ok', output: {} });
  });

  it('wait propagates an abort raised during the pause', async () => {
    await setup((_req, res) => json(res, ftBody('RUNNING')));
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
      () => fineTunes(clock).wait('ft-1', { signal: controller.signal }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'aborted');
        return true;
      },
    );
    assert.equal(seen.length, 1);
  });
});