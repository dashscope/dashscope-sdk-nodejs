import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import { Asr } from '../../src/resources/audio/asr/index.js';
import {
  RecognitionResult,
  mergeRecognitionParameters,
} from '../../src/resources/audio/asr/session.js';
import { WsTransport } from '../../src/transport/ws/index.js';
import { resolveConfig } from '../../src/config/resolve.js';
import type { RequestPort } from '../../src/core/request.js';
import type { WsEvent, WsPort } from '../../src/core/ws.js';
import { isDashScopeError, type DashScopeError } from '../../src/core/errors.js';
import { FakeWsPort, FakeWsSession, waitFor, sleep } from '../helpers/fakeWs.js';

const httpStub: RequestPort = {
  json: () => Promise.reject(new Error('unused')),
  stream: () => Promise.reject(new Error('unused')),
  close: () => {},
};

function ev(
  name: string,
  payload: Record<string, unknown> = {},
  header?: Record<string, unknown>,
): WsEvent {
  return {
    header: { event: name, task_id: 'task-1', request_id: 'r-1', ...header },
    payload,
  };
}

function kindOf(err: unknown): string {
  assert.ok(isDashScopeError(err), `expected DashScopeError, got ${String(err)}`);
  return (err as DashScopeError).kind;
}

function asr(ws: FakeWsPort): Asr {
  return new Asr(httpStub, ws);
}

async function drain(events: AsyncGenerator<WsEvent, void, undefined>): Promise<WsEvent[]> {
  const out: WsEvent[] = [];
  for await (const event of events) out.push(event);
  return out;
}

describe('resources/audio/asr session', () => {
  let dir: string | undefined;

  afterEach(async () => {
    if (dir !== undefined) {
      await rm(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  async function tmpFile(name: string, bytes: Buffer): Promise<string> {
    dir ??= await mkdtemp(join(tmpdir(), 'asr-test-'));
    const path = join(dir, name);
    await writeFile(path, bytes);
    return path;
  }

  it('recognize sends the anchor run-task wire with defaults', async () => {
    const ws = new FakeWsPort();
    const rec = await asr(ws).recognize({ model: 'paraformer-realtime-v2' });
    const fake = ws.last();
    assert.deepEqual(fake.runSpec, {
      taskGroup: 'audio',
      task: 'asr',
      function: 'recognition',
      model: 'paraformer-realtime-v2',
      parameters: { format: 'pcm', sample_rate: 16000 },
      input: {},
    });
    assert.equal(ws.options[0]?.module, 'audio');
    // task-started is recorded; usage/metrics stay unset until events.
    assert.equal((rec.lastResponse?.['header'] as Record<string, unknown>)['event'], 'task-started');
    assert.equal(rec.usage, undefined);
    assert.equal(rec.firstPackageDelay, undefined);
    assert.equal(rec.lastPackageDelay, undefined);
    assert.equal(rec.requestId, fake.requestId);
    rec.close();
    assert.equal(fake.closed, true);
  });

  it('a failed start closes the socket and leaves the session unusable', async () => {
    const session = new FakeWsSession();
    session.failRun = new Error('handshake broke');
    const port: WsPort = { open: async () => session };
    await assert.rejects(
      () => new Asr(httpStub, port).recognize({ model: 'm' }),
      /handshake broke/,
    );
    assert.equal(session.closed, true);
    await assert.rejects(
      () => session.sendBinary(new Uint8Array([1])),
      (err: unknown) => {
        assert.equal(kindOf(err), 'closed');
        return true;
      },
    );
  });

  it('named parameters win over the escape hatch; base keys stay overridable', async () => {
    const ws = new FakeWsPort();
    const parameters = {
      format: 'wav',
      sample_rate: 8000,
      vocabulary_id: 'old',
      diarization_enabled: true,
      disfluency_removal_enabled: true,
      language_hints: ['zh'],
      speaker_count: 2,
    };
    const original = { ...parameters };
    const rec = await asr(ws).recognize({
      model: 'fun-asr-realtime',
      format: 'pcm',
      sampleRate: 16000,
      vocabularyId: 'new',
      diarizationEnabled: false,
      disfluencyRemovalEnabled: false,
      parameters,
    });
    assert.deepEqual(ws.last().runSpec?.parameters, {
      ...original,
      vocabulary_id: 'new',
      diarization_enabled: false,
      disfluency_removal_enabled: false,
    });
    // The caller bag is never mutated.
    assert.deepEqual(parameters, original);
    rec.close();
  });

  it('a wire __proto__ key stays an own property, never a prototype write', () => {
    const merged = mergeRecognitionParameters({
      model: 'm',
      parameters: JSON.parse('{"__proto__": {"polluted": true}, "speaker_count": 2}') as Record<string, unknown>,
    });
    assert.equal(Object.prototype.hasOwnProperty.call(merged, '__proto__'), true);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.equal(merged['speaker_count'], 2);
  });

  it('a phrase id rides as top-level resources; the input bag is copied', async () => {
    const ws = new FakeWsPort();
    const input = { custom: 'value' };
    const rec = await asr(ws).recognize({ model: 'm', phraseId: 'phrase-1', input });
    assert.deepEqual(ws.last().runSpec?.resources, [
      { resource_id: 'phrase-1', resource_type: 'asr_phrase' },
    ]);
    assert.deepEqual(ws.last().runSpec?.input, { custom: 'value' });
    assert.notEqual(ws.last().runSpec?.input, input);
    input['custom'] = 'mutated';
    assert.deepEqual(ws.last().runSpec?.input, { custom: 'value' });
    // A falsy phrase id carries no resources key.
    const bare = await asr(ws).recognize({ model: 'm', phraseId: '' });
    assert.equal(ws.last().runSpec?.resources, undefined);
    rec.close();
    bare.close();
  });

  it('lifecycle: binary up, continue-task context, finish-task, terminal event yielded', async () => {
    const ws = new FakeWsPort();
    const rec = await asr(ws).recognize({ model: 'paraformer-realtime-v2' });
    const fake = ws.last();
    await rec.sendAudioFrame(new Uint8Array([1, 2]));
    await rec.updateContext({ context: 'next' });
    await rec.stop();
    fake.push(ev('result-generated', { output: { sentence: { text: '你好', end_time: 900 } } }));
    fake.push(ev('task-finished'));
    const events = await drain(rec.events());
    assert.deepEqual(events.map((e) => (e['header'] as Record<string, unknown>)['event']), [
      'result-generated',
      'task-finished',
    ]);
    assert.deepEqual(fake.frames[0], { action: 'binary', data: new Uint8Array([1, 2]) });
    assert.deepEqual(fake.frames[1], { action: 'continue-task', input: { context: 'next' } });
    assert.deepEqual(fake.frames[2], { action: 'finish-task', input: {} });
    rec.close();
    assert.equal(fake.closed, true);
    assert.equal(rec.closed, true);
    assert.throws(() => rec.session, /not open/);
  });

  it('metrics: heartbeat skips first delay, text starts it, usage stays raw', async () => {
    const ws = new FakeWsPort();
    const rec = await asr(ws).recognize({ model: 'm' });
    const fake = ws.last();
    await rec.sendAudioFrame(new Uint8Array([1]));
    fake.push(ev('result-generated', { output: { sentence: { heartbeat: true } } }));
    fake.push(ev('result-generated', {
      output: { sentence: { text: '你好', end_time: 0 } },
      usage: { duration: 1 },
    }));
    fake.push(ev('result-generated', {
      output: { sentence: { text: '你好世界', end_time: 900 } },
      usage: { duration: 2, extra: 'keep' },
    }));
    await rec.stop();
    fake.push(ev('task-finished'));
    await drain(rec.events());
    assert.ok(rec.firstPackageDelay !== undefined && rec.firstPackageDelay >= 0);
    assert.ok(rec.lastPackageDelay !== undefined && rec.lastPackageDelay >= 0);
    // Raw payload dict, not the canonical Usage shape (anchor parity).
    assert.deepEqual(rec.usage, { duration: 2, extra: 'keep' });
    const last = rec.lastResponse?.['header'] as Record<string, unknown>;
    assert.equal(last['event'], 'task-finished');
    rec.close();
  });

  it('no audio sent yet: a text sentence leaves firstPackageDelay unset', async () => {
    const ws = new FakeWsPort();
    const rec = await asr(ws).recognize({ model: 'm' });
    const fake = ws.last();
    fake.push(ev('result-generated', { output: { sentence: { text: '你好' } } }));
    fake.push(ev('task-finished'));
    await drain(rec.events());
    assert.equal(rec.firstPackageDelay, undefined);
    // stop() never ran: no last Package delay either.
    assert.equal(rec.lastPackageDelay, undefined);
    rec.close();
  });

  it('stop is idempotent; input is finished for send and context afterwards', async () => {
    const ws = new FakeWsPort();
    const rec = await asr(ws).recognize({ model: 'm' });
    const fake = ws.last();
    await rec.stop();
    await rec.stop();
    assert.equal(fake.frames.filter((f) => f.action === 'finish-task').length, 1);
    await assert.rejects(() => rec.sendAudioFrame(new Uint8Array([1])), (err: unknown) => {
      assert.equal(kindOf(err), 'closed');
      return true;
    });
    await assert.rejects(() => rec.updateContext({ a: 1 }), (err: unknown) => {
      assert.equal(kindOf(err), 'closed');
      return true;
    });
    rec.close();
  });

  it('local validation rejects a non-dict context and a non-binary frame', async () => {
    const ws = new FakeWsPort();
    const rec = await asr(ws).recognize({ model: 'm' });
    await assert.rejects(
      () => rec.updateContext('x' as unknown as Record<string, unknown>),
      (err: unknown) => {
        assert.equal(kindOf(err), 'invalid_request');
        return true;
      },
    );
    await assert.rejects(
      () => rec.sendAudioFrame('x' as unknown as Uint8Array),
      (err: unknown) => {
        assert.equal(kindOf(err), 'invalid_request');
        return true;
      },
    );
    assert.equal(ws.last().frames.length, 0);
    rec.close();
  });

  it('results yields typed results, dropping heartbeats and non-result events', async () => {
    const ws = new FakeWsPort();
    const rec = await asr(ws).recognize({ model: 'm' });
    const fake = ws.last();
    await rec.stop();
    fake.push(ev('result-generated', { output: { sentence: { text: '你' } } }));
    fake.push(ev('result-generated', {
      output: { sentence: { text: '你好', end_time: 900 } },
      usage: { duration: 1 },
    }));
    fake.push(ev('result-generated', { output: { sentence: { heartbeat: true } } }));
    fake.push(ev('task-finished'));
    const results: RecognitionResult[] = [];
    for await (const result of rec.results()) results.push(result);
    assert.equal(results.length, 2);
    const [partial, final] = results as [RecognitionResult, RecognitionResult];
    assert.ok(partial instanceof RecognitionResult);
    assert.deepEqual(partial.getSentence(), { text: '你' });
    assert.equal(partial.isSentenceEnd(), false);
    assert.equal(partial.getUsage(), undefined);
    assert.deepEqual(final.getSentence(), { text: '你好', end_time: 900 });
    assert.equal(final.isSentenceEnd(), true);
    assert.deepEqual(final.getUsage(), { duration: 1 });
    assert.equal(final.requestId, 'r-1');
    rec.close();
  });

  it('results keep extra fields, end_time=0 and an absent request_id', async () => {
    const ws = new FakeWsPort();
    const rec = await asr(ws).recognize({ model: 'm' });
    const fake = ws.last();
    fake.requestId = 'r-server';
    await rec.stop();
    fake.push(ev(
      'result-generated',
      {
        output: { sentence: { text: 'final', end_time: 0 } },
        usage: { duration: 0 },
        future_field: { ok: true },
      },
      { request_id: undefined },
    ));
    fake.push(ev('task-finished'));
    const results: RecognitionResult[] = [];
    for await (const result of rec.results()) results.push(result);
    const result = results[0]!;
    assert.equal(result.getSentence()?.['end_time'], 0);
    assert.equal(result.isSentenceEnd(), true);
    assert.deepEqual(result.getUsage(), { duration: 0 });
    assert.deepEqual(result['future_field'], { ok: true });
    assert.equal(result.requestId, undefined);
    // An event without request_id must not erase the session's id.
    assert.equal(rec.requestId, 'r-server');
    rec.close();
  });

  it('a payload __proto__ key never reaches the prototype through results', async () => {
    const ws = new FakeWsPort();
    const rec = await asr(ws).recognize({ model: 'm' });
    const fake = ws.last();
    await rec.stop();
    const payload = JSON.parse(
      '{"__proto__": {"polluted": true}, "output": {"sentence": {"text": "x"}}}',
    ) as Record<string, unknown>;
    fake.push(ev('result-generated', payload));
    fake.push(ev('task-finished'));
    const results: RecognitionResult[] = [];
    for await (const result of rec.results()) results.push(result);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.equal(results.length, 1);
    rec.close();
  });

  it('events has no single-reader lock: re-iteration after drain is allowed', async () => {
    const ws = new FakeWsPort();
    const rec = await asr(ws).recognize({ model: 'm' });
    const fake = ws.last();
    await rec.stop();
    fake.push(ev('result-generated', { output: { sentence: { text: '你好' } } }));
    fake.push(ev('task-finished'));
    assert.equal((await drain(rec.events())).length, 2);
    // The anchor Recognition has no reader lock: a second pass just
    // finds the task ended, and results() still works afterwards.
    assert.equal((await drain(rec.events())).length, 0);
    const results: RecognitionResult[] = [];
    for await (const result of rec.results()) results.push(result);
    assert.equal(results.length, 0);
    rec.close();
  });

  it('a header task-failed surfaces as service and closes the session', async () => {
    const ws = new FakeWsPort();
    const rec = await asr(ws).recognize({ model: 'm' });
    const fake = ws.last();
    fake.push(ev('task-failed', { error_message: 'bad', error_code: 'InvalidParameter' }));
    await assert.rejects(() => drain(rec.events()), (err: unknown) => {
      assert.equal(kindOf(err), 'service');
      return true;
    });
    assert.equal(fake.closed, true);
    assert.equal(rec.closed, true);
  });

  it('a receive error closes the session', async () => {
    const ws = new FakeWsPort();
    const rec = await asr(ws).recognize({ model: 'm' });
    const fake = ws.last();
    fake.pushError(new Error('premature EOF'));
    await assert.rejects(() => drain(rec.events()), /premature EOF/);
    assert.equal(fake.closed, true);
  });

  it('a failed binary send closes the session; later operations reject', async () => {
    const ws = new FakeWsPort();
    const rec = await asr(ws).recognize({ model: 'm' });
    const fake = ws.last();
    fake.failSend = new Error('send failed');
    await assert.rejects(() => rec.sendAudioFrame(new Uint8Array([1])), /send failed/);
    assert.equal(fake.closed, true);
    await assert.rejects(() => rec.sendAudioFrame(new Uint8Array([2])), (err: unknown) => {
      assert.equal(kindOf(err), 'closed');
      return true;
    });
  });

  it('open options carry url/apiKey/workspace/timeoutMs/headers/signal', async () => {
    const ws = new FakeWsPort();
    const controller = new AbortController();
    const rec = await asr(ws).recognize({
      model: 'm',
      url: 'wss://example.com/ws',
      apiKey: 'call-key',
      workspace: 'call-workspace',
      timeoutMs: 1500,
      headers: { 'x-custom': 'yes' },
      signal: controller.signal,
    });
    assert.deepEqual(ws.options[0], {
      url: 'wss://example.com/ws',
      apiKey: 'call-key',
      workspace: 'call-workspace',
      headers: { 'x-custom': 'yes' },
      module: 'audio',
      timeoutMs: 1500,
      signal: controller.signal,
    });
    rec.close();
  });

  it('recognizeFile chunks 12800 bytes per frame and drives to completion', async () => {
    const path = await tmpFile('sample.pcm', Buffer.alloc(12800 * 2 + 100, 1));
    const ws = new FakeWsPort();
    const events = asr(ws).recognizeFile(path, { model: 'paraformer-realtime-v2' });
    // The session opens on first iteration, not at call time.
    assert.equal(ws.sessions.length, 0);
    const next = events.next();
    await waitFor(() => ws.sessions.length === 1);
    const session = ws.last();
    // The generator sends all chunks and stops before its first yield;
    // only then may the terminal frame flip the fake to finished.
    await waitFor(() => session.frames.some((f) => f.action === 'finish-task'));
    session.push(ev('result-generated', { output: { sentence: { text: '你好', end_time: 900 } } }));
    session.push(ev('task-finished'));
    const first = await next;
    const rest = await drain(events);
    const all = [first.value as WsEvent, ...rest];
    assert.deepEqual(all.map((e) => (e['header'] as Record<string, unknown>)['event']), [
      'result-generated',
      'task-finished',
    ]);
    const binary = session.frames.filter((f) => f.action === 'binary');
    assert.deepEqual(binary.map((f) => f.data?.byteLength), [12800, 12800, 100]);
    assert.equal(session.runSpec?.task, 'asr');
    assert.equal(session.frames[session.frames.length - 1]?.action, 'finish-task');
    assert.equal(session.closed, true);
  });

  it('recognizeFile validates the path eagerly without opening a session', async () => {
    const ws = new FakeWsPort();
    const missing = join(tmpdir(), 'asr-missing-file.pcm');
    assert.throws(
      () => asr(ws).recognizeFile(missing, { model: 'm' }),
      (err: unknown) => {
        assert.equal(kindOf(err), 'invalid_request');
        assert.match((err as DashScopeError).message, /not found/);
        return true;
      },
    );
    const empty = await tmpFile('empty.pcm', Buffer.alloc(0));
    assert.throws(
      () => asr(ws).recognizeFile(empty, { model: 'm' }),
      (err: unknown) => {
        assert.equal(kindOf(err), 'invalid_request');
        assert.match((err as DashScopeError).message, /empty/);
        return true;
      },
    );
    assert.equal(ws.sessions.length, 0);
  });

  it('recognizeFile releases the socket after partial iteration', async () => {
    const path = await tmpFile('local.pcm', Buffer.from('audio'));
    const ws = new FakeWsPort();
    const events = asr(ws).recognizeFile(path, { model: 'm' });
    const next = events.next();
    await waitFor(() => ws.sessions.length === 1);
    const session = ws.last();
    session.push(ev('result-generated', { output: { sentence: { text: 'partial' } } }));
    const first = await next;
    assert.equal(((first.value as WsEvent)['header'] as Record<string, unknown>)['event'], 'result-generated');
    await events.return(undefined);
    assert.equal(session.closed, true);
  });

  it('recognizeFile closes the opened socket when the file vanished', async () => {
    const path = await tmpFile('local.pcm', Buffer.from('audio'));
    const ws = new FakeWsPort();
    const events = asr(ws).recognizeFile(path, { model: 'm' });
    await rm(path);
    await assert.rejects(() => events.next(), /ENOENT/);
    assert.equal(ws.last().closed, true);
  });

  it('a fresh recognize call starts a new task with fresh state', async () => {
    const ws = new FakeWsPort();
    const facade = asr(ws);
    const first = await facade.recognize({ model: 'm' });
    const firstSession = ws.last();
    await first.sendAudioFrame(new Uint8Array([1]));
    await first.stop();
    firstSession.push(ev('result-generated', {
      output: { sentence: { text: 'hello', end_time: 0 } },
      usage: { duration: 1 },
    }));
    firstSession.push(ev('task-finished'));
    await drain(first.events());
    assert.deepEqual(first.usage, { duration: 1 });
    first.close();
    // Node has no same-object restart: recognize() again is a new task.
    const second = await facade.recognize({ model: 'm' });
    assert.notEqual(second.session, firstSession);
    assert.equal(second.usage, undefined);
    assert.equal(second.firstPackageDelay, undefined);
    assert.equal(second.lastPackageDelay, undefined);
    assert.equal(
      (second.lastResponse?.['header'] as Record<string, unknown>)['event'],
      'task-started',
    );
    second.close();
    assert.equal(ws.sessions.length, 2);
    assert.ok(ws.sessions.every((s) => s.closed));
  });

  it('recognize rides a real socket end to end', async () => {
    const server = new WebSocketServer({ port: 0 });
    let binarySeen = 0;
    server.on('connection', (ws) => {
      ws.on('message', (data: Buffer, isBinary: boolean) => {
        if (isBinary) {
          binarySeen += 1;
          return;
        }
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
          ws.send(reply('result-generated', {
            output: { sentence: { text: '你好', end_time: 900 } },
            usage: { duration: 1 },
          }));
          ws.send(reply('task-finished'));
        }
      });
    });
    try {
      const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const transport = new WsTransport(resolveConfig({ apiKey: 'sk-test' }));
      const rec = await new Asr(httpStub, transport).recognize({
        model: 'paraformer-realtime-v2',
        url,
        timeoutMs: 5000,
      });
      try {
        await rec.sendAudioFrame(new Uint8Array([1, 2, 3]));
        await rec.stop();
        const events = await drain(rec.events());
        assert.deepEqual(events.map((e) => (e['header'] as Record<string, unknown>)['event']), [
          'result-generated',
          'task-finished',
        ]);
        assert.equal(binarySeen, 1);
        assert.equal(rec.requestId, 'r-real');
        assert.deepEqual(rec.usage, { duration: 1 });
        assert.ok(rec.firstPackageDelay !== undefined && rec.firstPackageDelay >= 0);
        assert.ok(rec.lastPackageDelay !== undefined && rec.lastPackageDelay >= 0);
      } finally {
        rec.close();
      }
    } finally {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await sleep(10);
    }
  });
});