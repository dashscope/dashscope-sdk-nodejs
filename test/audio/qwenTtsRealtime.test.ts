import { deepStrictEqual, ok, strictEqual, throws } from 'assert';
import { Configuration, QwenTtsRealtime, QwenTtsAudioFormat } from '../../src/index';
import { testDashscopeConfig } from '../helpers/mockConfig';
import { MockWsServer, startMockWsServer } from '../helpers/wsServer';

/** Poll until `cond()` is true or timeout (ms) elapses. */
async function waitFor(cond: () => boolean, timeout = 2000): Promise<void> {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > timeout) {
      throw new Error('waitFor timed out');
    }
    await new Promise((r) => setTimeout(r, 10));
  }
}

function makeConfig(): Configuration {
  return new Configuration(testDashscopeConfig());
}

describe('QwenTtsRealtime (qwen_tts_realtime)', function() {
  this.timeout(10000);
  let server: MockWsServer;

  before(async () => {
    server = await startMockWsServer();
  });

  after(async () => {
    await server.close();
  });

  it('requires model and callback', function() {
    throws(() => new QwenTtsRealtime(makeConfig(), { model: '', callback: { onEvent: () => undefined } }));
    throws(() => new QwenTtsRealtime(makeConfig(), { model: 'qwen-tts-realtime' } as never));
  });

  it('throws when sending before connect', function() {
    const client = new QwenTtsRealtime(makeConfig(), { model: 'qwen-tts-realtime', callback: { onEvent: () => undefined } });
    throws(() => client.appendText('hello'));
  });

  it('connects, updates session, streams text and tracks ids/metrics', async function() {
    const events: Record<string, unknown>[] = [];
    let opened = false;
    const client = new QwenTtsRealtime(makeConfig(), {
      model: 'qwen-tts-realtime',
      url: server.url,
      callback: {
        onOpen: () => { opened = true; },
        onEvent: (e) => events.push(e),
      },
    });

    server.received.length = 0;
    await client.connect();
    ok(opened, 'onOpen should fire');

    server.send({ type: 'session.created', session: { id: 'sess-tts-1' } });
    await waitFor(() => events.some((e) => e.type === 'session.created'));
    strictEqual(client.getSessionId(), 'sess-tts-1');

    client.updateSession({
      voice: 'Cherry',
      responseFormat: QwenTtsAudioFormat.PCM_24000HZ_MONO_16BIT,
      mode: 'commit',
      volume: 80,
      speechRate: 1.2,
      languageType: 'zh',
      extra_flag: true,
    });
    await waitFor(() => server.received.some((m) => m.type === 'session.update'));
    const update = server.received.find((m) => m.type === 'session.update')!;
    const session = update.session as Record<string, unknown>;
    strictEqual(session.voice, 'Cherry');
    strictEqual(session.mode, 'commit');
    strictEqual(session.response_format, 'pcm');
    strictEqual(session.sample_rate, 24000);
    strictEqual(session.volume, 80);
    strictEqual(session.speech_rate, 1.2);
    strictEqual(session.language_type, 'zh');
    strictEqual(session.extra_flag, true, 'unknown keys should merge verbatim');
    ok(typeof update.event_id === 'string' && (update.event_id as string).startsWith('event_'));

    client.appendText('你好');
    server.send({ type: 'response.created', response: { id: 'resp-1' } });
    server.send({ type: 'response.audio.delta', delta: 'BASE64AUDIO' });
    await waitFor(() => events.some((e) => e.type === 'response.audio.delta'));
    strictEqual(client.getLastResponseId(), 'resp-1');
    ok(client.getFirstAudioDelay() !== null && client.getFirstAudioDelay()! >= 0);
    ok(client.getLastMessage(), 'last message should be tracked');

    client.commit();
    client.clearAppendedText();
    client.cancelResponse();
    client.finish();
    await waitFor(() => server.received.some((m) => m.type === 'session.finish'));
    ok(server.received.some((m) => m.type === 'input_text_buffer.append' && m.text === '你好'));
    ok(server.received.some((m) => m.type === 'input_text_buffer.commit'));
    ok(server.received.some((m) => m.type === 'input_text_buffer.clear'));
    ok(server.received.some((m) => m.type === 'response.cancel'));

    client.close();
  });

  it('updateSession defaults to server_commit and pcm 24000', async function() {
    const client = new QwenTtsRealtime(makeConfig(), {
      model: 'qwen-tts-realtime',
      url: server.url,
      callback: { onEvent: () => undefined },
    });
    server.received.length = 0;
    await client.connect();
    client.updateSession({ voice: 'Cherry', audioFormat: 'mp3', sampleRate: 16000 });
    await waitFor(() => server.received.some((m) => m.type === 'session.update'));
    const session = (server.received.find((m) => m.type === 'session.update')!.session) as Record<string, unknown>;
    strictEqual(session.mode, 'server_commit');
    strictEqual(session.response_format, 'mp3', 'audioFormat overrides responseFormat');
    strictEqual(session.sample_rate, 16000, 'sampleRate overrides preset');
    client.close();
  });

  it('sendRaw forwards the raw string', async function() {
    const client = new QwenTtsRealtime(makeConfig(), {
      model: 'qwen-tts-realtime',
      url: server.url,
      callback: { onEvent: () => undefined },
    });
    server.received.length = 0;
    await client.connect();
    client.sendRaw(JSON.stringify({ type: 'custom.event', foo: 'bar' }));
    await waitFor(() => server.received.some((m) => m.type === 'custom.event'));
    deepStrictEqual(server.received.find((m) => m.type === 'custom.event')!.foo, 'bar');
    client.close();
  });

  it('user callback errors do not crash the process or stop event delivery', async function() {
    const seen: string[] = [];
    const client = new QwenTtsRealtime(makeConfig(), {
      model: 'qwen-tts-realtime',
      url: server.url,
      callback: {
        onEvent: (e) => {
          seen.push(e.type as string);
          if (e.type === 'response.audio.delta') throw new Error('boom from user callback');
        },
      },
    });
    await client.connect();
    server.send({ type: 'response.audio.delta', delta: 'X' });
    server.send({ type: 'session.created', session: { id: 'sess-after-error' } });
    await waitFor(() => seen.includes('session.created'));
    strictEqual(client.getSessionId(), 'sess-after-error', 'connection should stay alive after callback error');
    client.close();
  });

  it('callback error on session.created does not lose session id tracking', async function() {
    let thrown = false;
    const client = new QwenTtsRealtime(makeConfig(), {
      model: 'qwen-tts-realtime',
      url: server.url,
      callback: {
        onEvent: (e) => {
          if (e.type === 'session.created') {
            thrown = true;
            throw new Error('boom on one-shot event');
          }
        },
      },
    });
    await client.connect();
    server.send({ type: 'session.created', session: { id: 'sess-one-shot' } });
    await waitFor(() => thrown);
    strictEqual(client.getSessionId(), 'sess-one-shot', 'one-shot event tracking must survive callback errors');
    client.close();
  });
});