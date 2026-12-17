import assert from 'node:assert/strict';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'node:net';
import { Tts } from '../../src/resources/audio/tts/index.js';
import { mergeSynthesisParameters } from '../../src/resources/audio/tts/session.js';
import { WsTransport } from '../../src/transport/ws/index.js';
import { resolveConfig } from '../../src/config/resolve.js';
import type { RequestPort } from '../../src/core/request.js';
import type { WsEvent } from '../../src/core/ws.js';
import { isDashScopeError, type DashScopeError } from '../../src/core/errors.js';
import { FakeWsPort, waitFor, sleep, type FakeWsSession } from '../helpers/fakeWs.js';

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

function tts(ws: FakeWsPort): Tts {
  return new Tts(httpStub, ws);
}

describe('resources/audio/tts session', () => {
  it('connect sends the anchor run-task wire with defaults', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect();
    const fake = ws.last();
    assert.deepEqual(fake.runSpec, {
      taskGroup: 'audio',
      task: 'tts',
      function: 'SpeechSynthesizer',
      model: 'cosyvoice-v1',
      parameters: {
        voice: 'longxiaochun',
        format: 'mp3',
        sample_rate: 22050,
        text_type: 'PlainText',
      },
      input: {},
    });
    assert.equal(ws.options[0]?.module, 'audio');
    assert.equal(session.closed, false);
    // Anchor start() records the task-started frame as last_response.
    const startedHeader = session.lastResponse?.['header'] as Record<string, unknown>;
    assert.equal(startedHeader['event'], 'task-started');
    session.close();
  });

  it('named knobs win over the escape hatch; base keys stay overridable', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect({
      model: 'cosyvoice-v2',
      voice: 'named-voice',
      volume: 50,
      parameters: {
        voice: 'hatch-voice',
        format: 'wav',
        sample_rate: 8000,
        volume: 10,
        custom: true,
      },
    });
    const params = ws.last().runSpec?.parameters;
    // voice/format/sample_rate are base-only: the hatch wins over them.
    assert.equal(params?.['voice'], 'hatch-voice');
    assert.equal(params?.['format'], 'wav');
    assert.equal(params?.['sample_rate'], 8000);
    assert.equal(params?.['volume'], 50);
    assert.equal(params?.['custom'], true);
    assert.equal(ws.last().runSpec?.model, 'cosyvoice-v2');
    session.close();
  });

  it('enableSsml rides as a wire key and flips text_type last', () => {
    const on = mergeSynthesisParameters({
      enableSsml: true,
      parameters: { text_type: 'PlainText' },
    });
    assert.equal(on['text_type'], 'SSML');
    assert.equal(on['enable_ssml'], true);
    const off = mergeSynthesisParameters({
      enableSsml: false,
      parameters: { text_type: 'SSML' },
    });
    assert.equal(off['text_type'], 'PlainText');
    assert.equal(off['enable_ssml'], false);
    assert.equal(
      mergeSynthesisParameters({ parameters: { text_type: 'SSML' } })['text_type'],
      'SSML',
    );
    assert.equal('enable_ssml' in mergeSynthesisParameters({}), false);
  });

  it('rate/pitch/languageHints ride only when non-null', () => {
    const params = mergeSynthesisParameters({
      rate: 1.2,
      pitch: 0.8,
      languageHints: ['zh'],
    });
    assert.equal(params['rate'], 1.2);
    assert.equal(params['pitch'], 0.8);
    assert.deepEqual(params['language_hints'], ['zh']);
    const bare = mergeSynthesisParameters({});
    assert.equal('rate' in bare, false);
    assert.equal('pitch' in bare, false);
    assert.equal('language_hints' in bare, false);
    assert.equal('volume' in bare, false);
  });

  it('a wire __proto__ parameter stays an own key without pollution', () => {
    const hatch = JSON.parse('{"__proto__":{"polluted":true},"voice":"v"}') as Record<
      string,
      unknown
    >;
    const params = mergeSynthesisParameters({ parameters: hatch });
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.equal(Object.getPrototypeOf(params), Object.prototype);
    assert.deepEqual(params['__proto__'], { polluted: true });
  });

  it('sendText/flush/stop produce the anchor action sequence', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect();
    const fake = ws.last();
    await session.sendText('你好');
    await session.sendText('世界');
    await session.flush();
    await session.stop();
    assert.deepEqual(fake.frames, [
      { action: 'continue-task', input: { text: '你好' } },
      { action: 'continue-task', input: { text: '世界' } },
      { action: 'continue-task', input: { flush: true } },
      { action: 'finish-task', input: {} },
    ]);
    session.close();
  });

  it('sendText rejects a non-string locally without a frame', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect();
    await assert.rejects(
      () => session.sendText(42 as unknown as string),
      (err: unknown) => kindOf(err) === 'invalid_request',
    );
    assert.equal(ws.last().frames.length, 0);
    session.close();
  });

  it('after stop the input is unusable; a failed send closes the session', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect();
    const fake = ws.last();
    await session.stop();
    await assert.rejects(() => session.sendText('late'), (err: unknown) => kindOf(err) === 'closed');
    await assert.rejects(() => session.flush(), (err: unknown) => kindOf(err) === 'closed');
    // Anchor send_text/flush close on any exception: everything is unusable.
    assert.equal(session.closed, true);
    await assert.rejects(() => session.cancel(), (err: unknown) => kindOf(err) === 'closed');
    assert.deepEqual(fake.frames, [{ action: 'finish-task', input: {} }]);
  });

  it('cancel is sent once, even after stop', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect();
    const fake = ws.last();
    await session.stop();
    await session.cancel();
    await session.cancel();
    assert.deepEqual(fake.frames, [
      { action: 'finish-task', input: {} },
      { action: 'finish-task', input: { directive: 'cancel' } },
    ]);
    session.close();
  });

  it('stop and cancel send nothing after the task terminal', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect();
    const fake = ws.last();
    await session.stop();
    fake.push(ev('task-finished'));
    for await (const _frame of session.audioChunks()) {
      // drain
    }
    await session.stop();
    await session.cancel();
    assert.deepEqual(fake.frames, [{ action: 'finish-task', input: {} }]);
    session.close();
  });

  it('cancel before stop wins; a later stop is a no-op', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect();
    await session.cancel();
    await session.stop();
    assert.deepEqual(ws.last().frames, [
      { action: 'finish-task', input: { directive: 'cancel' } },
    ]);
    session.close();
  });

  it('events yields mixed frames, records usage/lastResponse and firstPackageDelay', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect();
    const fake = ws.last();
    await session.sendText('你好');
    fake.push(ev('result-generated', { output: { sentence: '你好' } }));
    fake.push(new Uint8Array([1, 2, 3]));
    fake.push(ev('task-finished', { usage: { characters: 2 } }));
    const seen: unknown[] = [];
    for await (const frame of session.events()) seen.push(frame);
    assert.equal(seen.length, 3);
    assert.ok(seen[1] instanceof Uint8Array);
    const lastHeader = session.lastResponse?.['header'] as Record<string, unknown>;
    assert.equal(lastHeader['event'], 'task-finished');
    assert.equal(session.usage?.characters, 2);
    assert.ok(session.firstPackageDelay !== undefined && session.firstPackageDelay >= 0);
    session.close();
  });

  it('only one reader at a time; the lock releases for a new iterator', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect();
    const fake = ws.last();
    const first = session.events();
    const pending = first.next();
    fake.push(new Uint8Array([1]));
    await pending;
    const second = session.audioChunks();
    await assert.rejects(
      () => second.next(),
      (err: unknown) =>
        kindOf(err) === 'closed' &&
        (err as DashScopeError).message.includes('only one'),
    );
    await first.return(undefined);
    fake.push(new Uint8Array([2]));
    fake.finish();
    const third = session.audioChunks();
    const chunk = await third.next();
    assert.deepEqual(chunk.value, new Uint8Array([2]));
    assert.equal((await third.next()).done, true);
    session.close();
  });

  it('audioChunks yields binary only and keeps the latest usage', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect();
    const fake = ws.last();
    fake.push(ev('result-generated', { usage: { characters: 1 } }));
    fake.push(new Uint8Array([7]));
    fake.push(ev('task-finished', { usage: { characters: 3 } }));
    const chunks: Uint8Array[] = [];
    for await (const chunk of session.audioChunks()) chunks.push(chunk);
    assert.deepEqual(chunks, [new Uint8Array([7])]);
    assert.equal(session.usage?.characters, 3);
    session.close();
  });

  it('a mid-stream task-failed surfaces as service with the frame body', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect();
    const fake = ws.last();
    const failed = ev('task-failed', { error_message: 'bad voice' }, { error_code: 'InvalidParameter' });
    fake.push(new Uint8Array([1]));
    fake.push(failed);
    const iterator = session.events();
    await iterator.next();
    await assert.rejects(
      () => iterator.next(),
      (err: unknown) => {
        assert.equal(kindOf(err), 'service');
        assert.deepEqual((err as DashScopeError).body, failed);
        return true;
      },
    );
    assert.deepEqual(session.lastResponse, failed);
    assert.equal(session.closed, true);
  });

  it('a run-task failure closes the socket and rejects connect', async () => {
    const ws = new FakeWsPort();
    const boom = new Error('handshake rejected');
    // Script the failure on the session the port is about to mint.
    const original = ws.open.bind(ws);
    ws.open = async (options) => {
      const session = (await original(options)) as FakeWsSession;
      session.failRun = boom;
      return session;
    };
    await assert.rejects(() => tts(ws).connect(), /handshake rejected/);
    assert.equal(ws.last().closed, true);
  });

  it('an open failure rejects connect without a session', async () => {
    const ws = new FakeWsPort();
    ws.failOpen = new Error('connect refused');
    await assert.rejects(() => tts(ws).connect(), /connect refused/);
    assert.equal(ws.sessions.length, 0);
  });

  it('an uplink failure closes the session', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect();
    ws.last().failSend = new Error('socket gone');
    await assert.rejects(() => session.sendText('你好'), /socket gone/);
    assert.equal(session.closed, true);
    await assert.rejects(() => session.flush(), (err: unknown) => kindOf(err) === 'closed');
  });

  it('stream runs send-text → stop → drain and always closes', async () => {
    const ws = new FakeWsPort();
    const iterator = tts(ws).stream('你好');
    const first = iterator.next();
    await waitFor(() => ws.last().frames.some((f) => f.action === 'finish-task'));
    const fake = ws.last();
    assert.deepEqual(fake.frames[0], { action: 'continue-task', input: { text: '你好' } });
    fake.push(new Uint8Array([1, 2]));
    fake.push(ev('task-finished'));
    const chunk = await first;
    assert.deepEqual(chunk.value, new Uint8Array([1, 2]));
    assert.equal((await iterator.next()).done, true);
    assert.equal(fake.closed, true);
  });

  it('an early break from stream still closes the session', async () => {
    const ws = new FakeWsPort();
    const iterator = tts(ws).stream('你好');
    const first = iterator.next();
    await waitFor(() => ws.last().frames.some((f) => f.action === 'finish-task'));
    ws.last().push(new Uint8Array([1]));
    await first;
    await iterator.return(undefined);
    assert.equal(ws.last().closed, true);
  });

  it('synthesize concatenates the audio chunks', async () => {
    const ws = new FakeWsPort();
    const pending = tts(ws).synthesize('你好');
    await waitFor(() => ws.sessions.length === 1 && ws.last().frames.some((f) => f.action === 'finish-task'));
    const fake = ws.last();
    fake.push(new Uint8Array([1, 2]));
    fake.push(new Uint8Array([3]));
    fake.push(ev('task-finished'));
    assert.deepEqual(await pending, new Uint8Array([1, 2, 3]));
    assert.equal(fake.closed, true);
  });

  it('close is idempotent; the session getter rejects afterwards', async () => {
    const ws = new FakeWsPort();
    const session = await tts(ws).connect();
    assert.ok(session.session.taskId);
    session.close();
    session.close();
    assert.equal(session.closed, true);
    assert.throws(() => session.session, (err: unknown) => kindOf(err) === 'closed');
    await assert.rejects(() => session.stop(), (err: unknown) => kindOf(err) === 'closed');
    await assert.rejects(() => session.cancel(), (err: unknown) => kindOf(err) === 'closed');
  });

  it('session options pass through to the transport open', async () => {
    const ws = new FakeWsPort();
    const controller = new AbortController();
    const session = await tts(ws).connect({
      url: 'ws://example.test/inference',
      apiKey: 'sk-session',
      workspace: 'ws-1',
      timeoutMs: 1234,
      headers: { 'x-custom': 'yes' },
      signal: controller.signal,
    });
    const options = ws.options[0];
    assert.equal(options?.url, 'ws://example.test/inference');
    assert.equal(options?.apiKey, 'sk-session');
    assert.equal(options?.workspace, 'ws-1');
    assert.equal(options?.timeoutMs, 1234);
    assert.deepEqual(options?.headers, { 'x-custom': 'yes' });
    assert.equal(options?.signal, controller.signal);
    session.close();
  });

  it('synthesize rides a real socket end to end', async () => {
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
          ws.send(Buffer.from([9, 8]));
          ws.send(reply('task-finished', { usage: { characters: 2 } }));
        }
      });
    });
    try {
      const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const transport = new WsTransport(resolveConfig({ apiKey: 'sk-test' }));
      const audio = await new Tts(httpStub, transport).synthesize('你好', {
        url,
        timeoutMs: 5000,
      });
      assert.deepEqual(audio, new Uint8Array([9, 8]));
    } finally {
      for (const client of server.clients) client.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await sleep(10);
    }
  });
});