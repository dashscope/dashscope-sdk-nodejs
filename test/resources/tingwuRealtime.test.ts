import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import { TingWu } from '../../src/resources/tingwu/index.js';
import type { TingWuRealtime } from '../../src/resources/tingwu/realtime.js';
import { WsTransport } from '../../src/transport/ws/index.js';
import { resolveConfig } from '../../src/config/resolve.js';
import type { RequestPort } from '../../src/core/request.js';
import type { WsEvent } from '../../src/core/ws.js';
import { isDashScopeError, type DashScopeError } from '../../src/core/errors.js';
import { FakeWsPort, sleep, type FakeWsSession } from '../helpers/fakeWs.js';

const httpStub: RequestPort = {
  json: () => Promise.reject(new Error('unused')),
  stream: () => Promise.reject(new Error('unused')),
  close: () => {},
};

function result(action: string, extra: Record<string, unknown> = {}): WsEvent {
  return {
    header: { event: 'result-generated', task_id: 'task-1', request_id: 'r-1' },
    payload: { output: { action, ...extra } },
  };
}

function kindOf(err: unknown): string {
  assert.ok(isDashScopeError(err), `expected DashScopeError, got ${String(err)}`);
  return (err as DashScopeError).kind;
}

async function openRealtime(
  ws: FakeWsPort,
  input: Partial<Parameters<TingWu['realtime']>[0]> = {},
): Promise<TingWuRealtime> {
  return new TingWu(httpStub, ws).realtime({
    model: 'tingwu-turbo',
    appId: 'app-1',
    ...input,
  });
}

describe('resources/tingwu realtime', () => {
  it('start sends the anchor run-task wire with defaults', async () => {
    const ws = new FakeWsPort();
    const session = await openRealtime(ws);
    assert.deepEqual(ws.last().runSpec, {
      taskGroup: 'aigc',
      task: 'multimodal-generation',
      function: 'generation',
      model: 'tingwu-turbo',
      input: { appId: 'app-1', directive: 'start' },
      parameters: { format: 'pcm', sampleRate: 16000 },
    });
    assert.equal(ws.options[0]?.module, 'multimodal');
    session.close();
  });

  it('workspaceId/dataId ride only when provided, under the wire keys', async () => {
    const ws = new FakeWsPort();
    const session = await openRealtime(ws, { workspaceId: 'ws-1', dataId: 'data-1' });
    assert.deepEqual(ws.last().runSpec?.input, {
      appId: 'app-1',
      directive: 'start',
      workspace_id: 'ws-1',
      dataId: 'data-1',
    });
    session.close();
    const bare = new FakeWsPort();
    const session2 = await openRealtime(bare);
    assert.deepEqual(bare.last().runSpec?.input, { appId: 'app-1', directive: 'start' });
    session2.close();
  });

  it('named terminology/maxEndSilence win over the parameters escape hatch', async () => {
    const ws = new FakeWsPort();
    const session = await openRealtime(ws, {
      format: 'wav',
      sampleRate: 8000,
      terminology: 'named-term',
      maxEndSilence: 800,
      parameters: {
        format: 'opus',
        terminology: 'hatch-term',
        maxEndSilence: 200,
        custom: 1,
      },
    });
    assert.deepEqual(ws.last().runSpec?.parameters, {
      // format/sampleRate are base-only: the hatch wins over them.
      format: 'opus',
      sampleRate: 8000,
      terminology: 'named-term',
      maxEndSilence: 800,
      custom: 1,
    });
    session.close();
  });

  it('sendAudioFrame sends binary; stop sends the stop directive with the app id', async () => {
    const ws = new FakeWsPort();
    const session = await openRealtime(ws);
    const fake = ws.last();
    const frame = new Uint8Array([1, 2, 3]);
    await session.sendAudioFrame(frame);
    await session.stop();
    assert.deepEqual(fake.frames, [
      { action: 'binary', data: frame },
      { action: 'finish-task', input: { appId: 'app-1', directive: 'stop' } },
    ]);
    session.close();
  });

  it('events yield results until speech-end, even before task-finished', async () => {
    const ws = new FakeWsPort();
    const session = await openRealtime(ws);
    const fake = ws.last();
    fake.push(result('transcription', { text: '你好' }));
    fake.push(result('speech-end'));
    fake.push(result('late'));
    const seen: WsEvent[] = [];
    for await (const event of session.events()) seen.push(event);
    assert.equal(seen.length, 2);
    const output = seen[1]?.['payload'] as Record<string, unknown>;
    assert.equal((output['output'] as Record<string, unknown>)['action'], 'speech-end');
    assert.equal(fake.closed, false);
    session.close();
  });

  it('events end when the task finishes without speech-end', async () => {
    const ws = new FakeWsPort();
    const session = await openRealtime(ws);
    const fake = ws.last();
    fake.push(result('transcription'));
    fake.push({
      header: { event: 'task-finished', task_id: 'task-1', request_id: 'r-1' },
      payload: {},
    });
    const seen: WsEvent[] = [];
    for await (const event of session.events()) seen.push(event);
    assert.equal(seen.length, 2);
    session.close();
  });

  it('a payload task-failed raises service with the frame body and header id', async () => {
    const ws = new FakeWsPort();
    const session = await openRealtime(ws);
    const failed = result('task-failed', {
      errorMessage: 'app not found',
      errorCode: 'InvalidAppId',
    });
    ws.last().push(failed);
    await assert.rejects(
      async () => {
        for await (const _event of session.events()) {
          // drain until the failure surfaces
        }
      },
      (err: unknown) => {
        assert.equal(kindOf(err), 'service');
        const error = err as DashScopeError;
        assert.equal(error.message, 'app not found');
        assert.equal(error.code, 'InvalidAppId');
        assert.deepEqual(error.body, failed);
        assert.equal(error.requestId, 'r-1');
        assert.deepEqual(error.headers, { 'x-request-id': 'r-1' });
        return true;
      },
    );
    // Anchor parity: the context manager owns cleanup, events() does not.
    assert.equal(session.closed, false);
    session.close();
  });

  it('task-failed falls back to "task failed" and accepts a numeric code', async () => {
    const ws = new FakeWsPort();
    const session = await openRealtime(ws);
    ws.last().push(result('task-failed', { errorMessage: '', errorCode: 400 }));
    await assert.rejects(
      async () => {
        for await (const _event of session.events()) {
          // drain
        }
      },
      (err: unknown) => {
        const error = err as DashScopeError;
        assert.equal(error.message, 'task failed');
        assert.equal(error.code, '400');
        return true;
      },
    );
    session.close();
  });

  it('a drifted non-string header request_id still yields the service error', async () => {
    const ws = new FakeWsPort();
    const session = await openRealtime(ws);
    const failed = result('task-failed', { errorMessage: 'bad', errorCode: 'X' });
    (failed['header'] as Record<string, unknown>)['request_id'] = 123;
    ws.last().push(failed);
    await assert.rejects(
      async () => {
        for await (const _event of session.events()) {
          // drain
        }
      },
      (err: unknown) => {
        assert.equal(kindOf(err), 'service');
        const error = err as DashScopeError;
        assert.equal(error.message, 'bad');
        assert.equal(error.requestId, undefined);
        assert.deepEqual(error.body, failed);
        return true;
      },
    );
    session.close();
  });

  it('a header-level task-failed still surfaces through events', async () => {
    const ws = new FakeWsPort();
    const session = await openRealtime(ws);
    ws.last().push({
      header: {
        event: 'task-failed',
        task_id: 'task-1',
        request_id: 'r-1',
        error_code: 'InternalError',
      },
      payload: { error_message: 'boom' },
    });
    await assert.rejects(
      async () => {
        for await (const _event of session.events()) {
          // drain
        }
      },
      (err: unknown) => kindOf(err) === 'service',
    );
    session.close();
  });

  it('a run-task failure closes the socket and rejects realtime()', async () => {
    const ws = new FakeWsPort();
    const original = ws.open.bind(ws);
    ws.open = async (options) => {
      const session = (await original(options)) as FakeWsSession;
      session.failRun = new Error('bad app');
      return session;
    };
    await assert.rejects(() => openRealtime(ws), /bad app/);
    assert.equal(ws.last().closed, true);
  });

  it('close is idempotent; the session getter rejects afterwards', async () => {
    const ws = new FakeWsPort();
    const session = await openRealtime(ws);
    assert.ok(session.session.taskId);
    session.close();
    session.close();
    assert.equal(session.closed, true);
    assert.throws(() => session.session, (err: unknown) => kindOf(err) === 'closed');
    await assert.rejects(
      () => session.sendAudioFrame(new Uint8Array([1])),
      (err: unknown) => kindOf(err) === 'closed',
    );
  });

  it('session options pass through to the transport open', async () => {
    const ws = new FakeWsPort();
    const controller = new AbortController();
    const session = await openRealtime(ws, {
      url: 'ws://example.test/inference',
      apiKey: 'sk-session',
      workspace: 'ws-1',
      timeoutMs: 4321,
      signal: controller.signal,
    });
    const options = ws.options[0];
    assert.equal(options?.url, 'ws://example.test/inference');
    assert.equal(options?.apiKey, 'sk-session');
    assert.equal(options?.workspace, 'ws-1');
    assert.equal(options?.timeoutMs, 4321);
    assert.equal(options?.signal, controller.signal);
    session.close();
  });

  it('realtime rides a real socket end to end', async () => {
    const server = new WebSocketServer({ port: 0 });
    server.on('connection', (ws) => {
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (isBinary) return;
        const frame = JSON.parse(data.toString('utf-8')) as {
          header: { action: string; task_id: string };
        };
        const { action, task_id: taskId } = frame.header;
        const reply = (event: string, payload: Record<string, unknown> = {}) =>
          JSON.stringify({
            header: { event, task_id: taskId, request_id: 'r-real' },
            payload,
          });
        if (action === 'run-task') ws.send(reply('task-started'));
        if (action === 'finish-task') {
          ws.send(reply('result-generated', { output: { action: 'transcription', text: '好' } }));
          ws.send(reply('result-generated', { output: { action: 'speech-end' } }));
        }
      });
    });
    try {
      const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const transport = new WsTransport(resolveConfig({ apiKey: 'sk-test' }));
      const session = await new TingWu(httpStub, transport).realtime({
        model: 'tingwu-turbo',
        appId: 'app-1',
        url,
        timeoutMs: 5000,
      });
      try {
        await session.sendAudioFrame(new Uint8Array([1]));
        await session.stop();
        const actions: unknown[] = [];
        for await (const event of session.events()) {
          const payload = event['payload'] as Record<string, unknown>;
          actions.push((payload['output'] as Record<string, unknown>)['action']);
        }
        assert.deepEqual(actions, ['transcription', 'speech-end']);
      } finally {
        session.close();
      }
    } finally {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await sleep(10);
    }
  });
});