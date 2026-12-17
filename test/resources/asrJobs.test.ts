import assert from 'node:assert/strict';
import type http from 'node:http';
import { Asr } from '../../src/resources/audio/asr/index.js';
import { TranscriptionJobs } from '../../src/resources/audio/asr/jobs.js';
import { Job } from '../../src/runtime/jobs/codec.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import type { JobsClock } from '../../src/runtime/jobs/index.js';
import type { WsPort } from '../../src/core/ws.js';
import { isDashScopeError, type DashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const TRANSCRIPTION_URL = '/api/v1/services/audio/asr/transcription';
const TASKS_URL = '/api/v1/tasks';

const wsStub: WsPort = {
  open: () => Promise.reject(new Error('unused')),
};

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
  return { clock, sleeps };
}

function kindOf(err: unknown): string {
  assert.ok(isDashScopeError(err), `expected DashScopeError, got ${String(err)}`);
  return (err as DashScopeError).kind;
}

describe('resources/audio/asr jobs', () => {
  let server: TestServer;
  let client: HttpClient;
  let seen: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }>;

  afterEach(async () => {
    client?.close();
    await server?.close();
  });

  async function setup(handler: http.RequestListener) {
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
    return new TranscriptionJobs(client, clock);
  }

  function asr(clock?: JobsClock) {
    return new Asr(client, wsStub, clock);
  }

  it('create submits file_urls with the async header and an empty parameters bag', async () => {
    await setup((_req, res) => json(res, jobBody()));
    const pending = await jobs().create({
      model: 'qwen-audio-3.1-asr-flash-filetrans',
      fileUrls: ['https://example.com/a.wav', 'https://example.com/b.wav'],
    });
    assert.equal(seen[0]!.method, 'POST');
    assert.equal(seen[0]!.url, TRANSCRIPTION_URL);
    assert.equal(seen[0]!.headers['x-dashscope-async'], 'enable');
    // Anchor `{} if parameters is None`: the empty bag rides the wire.
    assert.deepEqual(JSON.parse(seen[0]!.body), {
      model: 'qwen-audio-3.1-asr-flash-filetrans',
      input: { file_urls: ['https://example.com/a.wav', 'https://example.com/b.wav'] },
      parameters: {},
    });
    assert.equal(pending.taskId, 'task-1');
    assert.equal(pending.status, 'PENDING');
  });

  it('create serializes parameters verbatim, including false/0/[] values', async () => {
    await setup((_req, res) => json(res, jobBody('SUCCEEDED')));
    const custom = {
      keep_dialect: false,
      vocabulary: { 通义千问: 5 },
      language_hints: ['zh', 'en'],
      channel_id: [0],
      diarization_enabled: false,
    };
    for (const parameters of [undefined, null, {}, custom]) {
      await jobs().create({
        model: 'm',
        fileUrls: ['https://example.com/a.wav'],
        parameters: parameters as Record<string, unknown> | undefined,
      });
      const body = JSON.parse(seen[seen.length - 1]!.body) as Record<string, unknown>;
      assert.deepEqual(body['parameters'], parameters ?? {});
    }
  });

  it('create rejects illegal input locally without a request', async () => {
    await setup((_req, res) => json(res, jobBody()));
    await assert.rejects(() => jobs().create({ model: 'm', fileUrls: [] }), /fileUrls/);
    await assert.rejects(
      () => jobs().create({ model: 'm', fileUrls: [5 as unknown as string] }),
      /fileUrls/,
    );
    await assert.rejects(() => jobs().create({ model: '', fileUrls: ['u'] }), /model/);
    await assert.rejects(
      () => jobs().create({ model: 'm', fileUrls: ['u'], parameters: 'x' as unknown as Record<string, unknown> }),
      /parameters/,
    );
    assert.equal(seen.length, 0);
  });

  it('a phrase id rides as top-level resources, never inside parameters', async () => {
    await setup((_req, res) => json(res, jobBody('SUCCEEDED')));
    await jobs().create({
      model: 'm',
      fileUrls: ['https://example.com/a.wav'],
      phraseId: 'phrase-1',
      parameters: { diarization_enabled: false, channel_id: [0] },
    });
    const body = JSON.parse(seen[0]!.body) as Record<string, unknown>;
    assert.deepEqual(body['resources'], [
      { resource_id: 'phrase-1', resource_type: 'asr_phrase' },
    ]);
    assert.deepEqual(body['parameters'], { diarization_enabled: false, channel_id: [0] });
    // A falsy phrase id carries no resources key at all.
    await jobs().create({ model: 'm', fileUrls: ['u'], phraseId: '' });
    assert.ok(!('resources' in (JSON.parse(seen[1]!.body) as Record<string, unknown>)));
  });

  it('fetch delegates to the async task plane', async () => {
    await setup((_req, res) => json(res, jobBody('SUCCEEDED')));
    const fetched = await jobs().fetch('task-1');
    assert.equal(seen[0]!.method, 'GET');
    assert.equal(seen[0]!.url, `${TASKS_URL}/task-1`);
    assert.equal(fetched.succeeded, true);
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

  it('wait raises a FAILED poll with the gateway facts', async () => {
    await setup((_req, res) =>
      json(res, jobBody('FAILED', 'task-1', { code: 'InvalidParameter', message: 'bad audio' })),
    );
    await assert.rejects(
      () => jobs().wait('task-1'),
      (err: unknown) => {
        assert.equal(kindOf(err), 'service');
        const e = err as DashScopeError;
        assert.equal(e.message, 'bad audio');
        assert.equal(e.code, 'InvalidParameter');
        assert.equal(e.requestId, 'req-1');
        return true;
      },
    );
  });

  it('wait applies the ASR error contract to a terminal FAILED snapshot', async () => {
    await setup(() => {
      throw new Error('terminal snapshots must not trigger another request');
    });
    const failed = new Job({
      taskId: 'task-1',
      status: 'FAILED',
      code: 'InvalidParameter',
      message: 'bad audio',
      requestId: 'req-1',
    });
    await assert.rejects(
      () => jobs().wait(failed),
      (err: unknown) => {
        assert.equal(kindOf(err), 'service');
        const e = err as DashScopeError;
        assert.equal(e.message, 'bad audio');
        assert.equal(e.code, 'InvalidParameter');
        assert.equal(e.status, 200);
        return true;
      },
    );
    // An empty message falls back to the task wording (anchor parity).
    const bare = new Job({ taskId: 'task-9', status: 'FAILED', message: '' });
    await assert.rejects(() => jobs().wait(bare), /task task-9 failed/);
    assert.equal(seen.length, 0);
  });

  it('wait raises CANCELED and keeps SUCCEEDED/UNKNOWN snapshots as data', async () => {
    await setup(() => {
      throw new Error('terminal snapshots must not trigger another request');
    });
    const canceled = new Job({ taskId: 'task-1', status: 'CANCELED', requestId: 'req-1' });
    await assert.rejects(
      () => jobs().wait(canceled),
      (err: unknown) => {
        assert.equal(kindOf(err), 'service');
        assert.equal((err as DashScopeError).message, 'task task-1 was canceled while waiting');
        return true;
      },
    );
    for (const status of ['SUCCEEDED', 'UNKNOWN']) {
      const job = new Job({ taskId: 'task-1', status });
      assert.equal(await jobs().wait(job), job);
    }
  });

  it('transcribe submits with the default model then waits to completion', async () => {
    await setup((req, res) => {
      if (req.method === 'POST') return json(res, jobBody('PENDING'));
      return json(res, jobBody('SUCCEEDED'));
    });
    const { clock, sleeps } = fakeClock();
    const job = await asr(clock).transcribe(['https://example.com/a.wav'], {
      pollIntervalMs: 1000,
    });
    assert.equal(job.succeeded, true);
    assert.deepEqual(JSON.parse(seen[0]!.body), {
      model: 'qwen-audio-3.1-asr-flash-filetrans',
      input: { file_urls: ['https://example.com/a.wav'] },
      parameters: {},
    });
    assert.equal(seen[1]!.method, 'GET');
    assert.deepEqual(sleeps, [1000]);
  });

  it('transcribe forwards the model/parameters/phrase id and rejects empty urls', async () => {
    await setup((_req, res) => json(res, jobBody('SUCCEEDED')));
    await asr().transcribe(['https://example.com/a.wav'], {
      model: 'paraformer-v2',
      parameters: { channel_id: [0] },
      phraseId: 'phrase-2',
    });
    assert.deepEqual(JSON.parse(seen[0]!.body), {
      model: 'paraformer-v2',
      input: { file_urls: ['https://example.com/a.wav'] },
      parameters: { channel_id: [0] },
      resources: [{ resource_id: 'phrase-2', resource_type: 'asr_phrase' }],
    });
    await assert.rejects(() => asr().transcribe([]), /fileUrls/);
    assert.equal(seen.length, 1);
  });
});