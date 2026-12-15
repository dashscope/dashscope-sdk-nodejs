import { deepStrictEqual, ok, rejects, strictEqual, throws } from 'assert';
import nock from 'nock';
import {
  Configuration,
  TtsV2Synthesizer,
  TtsV2AudioFormat,
  VoiceEnrollment,
  VoiceEnrollmentException,
} from '../../src/index';
import { MOCK_HTTP_ORIGIN, testDashscopeConfig } from '../helpers/mockConfig';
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

describe('TtsV2Synthesizer (tts_v2)', function() {
  this.timeout(10000);
  let server: MockWsServer;
  let failOnStart = false;
  let closeOnStart = false;

  before(async () => {
    server = await startMockWsServer((msg, ws) => {
      const header = (msg.header || {}) as Record<string, unknown>;
      const taskId = header.task_id;
      if (header.action === 'run-task') {
        if (closeOnStart) {
          ws.close();
          return;
        }
        if (failOnStart) {
          return { header: { event: 'task-failed', task_id: taskId, error_code: 'InvalidParameter', error_message: 'bad voice' } };
        }
        return { header: { event: 'task-started', task_id: taskId } };
      }
      if (header.action === 'continue-task') {
        const input = ((msg.payload as Record<string, unknown>)?.input || {}) as Record<string, unknown>;
        if (input.text) {
          ws.send(Buffer.from([0x01, 0x02, 0x03]));
        }
        return;
      }
      if (header.action === 'finish-task') {
        return { header: { event: 'task-finished', task_id: taskId }, payload: { usage: { characters: 5 } } };
      }
    });
  });

  after(async () => {
    await server.close();
  });

  it('requires model and voice', function() {
    throws(() => new TtsV2Synthesizer(makeConfig(), { model: '', voice: 'longxiaochun' }));
    throws(() => new TtsV2Synthesizer(makeConfig(), { model: 'cosyvoice-v2', voice: '' }));
  });

  it('blocking call returns complete audio and sends correct wire format', async function() {
    server.received.length = 0;
    const synth = new TtsV2Synthesizer(makeConfig(), {
      model: 'cosyvoice-v2',
      voice: 'longxiaochun',
      format: TtsV2AudioFormat.WAV_24000HZ_MONO_16BIT,
      url: server.url,
      instruction: '温柔一点',
      language_hints: ['zh'],
    });
    const audio = await synth.call('你好世界');
    ok(audio, 'audio should be returned in blocking mode');
    deepStrictEqual([...audio!], [0x01, 0x02, 0x03]);

    const start = server.received.find((m) => (m.header as Record<string, unknown>)?.action === 'run-task')!;
    const payload = start.payload as Record<string, unknown>;
    strictEqual(payload.model, 'cosyvoice-v2');
    strictEqual(payload.task_group, 'audio');
    strictEqual(payload.task, 'tts');
    strictEqual(payload.function, 'SpeechSynthesizer');
    const params = payload.parameters as Record<string, unknown>;
    strictEqual(params.voice, 'longxiaochun');
    strictEqual(params.format, 'wav');
    strictEqual(params.sample_rate, 24000);
    strictEqual(params.text_type, 'PlainText');
    strictEqual(params.volume, 50);
    strictEqual(params.rate, 1.0);
    strictEqual(params.pitch, 1.0);
    strictEqual(params.instruction, '温柔一点');
    deepStrictEqual(params.language_hints, ['zh']);
    strictEqual(params.enable_ssml, true, 'call() should enable ssml');
    strictEqual((start.header as Record<string, unknown>).streaming, 'duplex');

    const cont = server.received.find((m) => (m.header as Record<string, unknown>)?.action === 'continue-task')!;
    strictEqual(((cont.payload as Record<string, unknown>).input as Record<string, unknown>).text, '你好世界');
    ok(server.received.some((m) => (m.header as Record<string, unknown>)?.action === 'finish-task'));
    ok(synth.getLastRequestId().length > 0);
    ok(synth.getFirstPackageDelay() >= 0);
  });

  it('opus format sends bit_rate and hot_fix is merged into parameters', async function() {
    server.received.length = 0;
    const synth = new TtsV2Synthesizer(makeConfig(), {
      model: 'cosyvoice-v2',
      voice: 'longxiaochun',
      format: TtsV2AudioFormat.OGG_OPUS_16KHZ_MONO_32KBPS,
      url: server.url,
      hot_fix: { pronunciation: [{ 草地: 'cao3 di4' }], replace: [{ 草地: '草弟' }] },
      additional_params: { enable_markdown_filter: true },
    });
    await synth.call('草地');
    const start = server.received.find((m) => (m.header as Record<string, unknown>)?.action === 'run-task')!;
    const params = (start.payload as Record<string, unknown>).parameters as Record<string, unknown>;
    strictEqual(params.format, 'opus');
    strictEqual(params.bit_rate, 32);
    strictEqual(params.enable_markdown_filter, true);
    deepStrictEqual(params.hot_fix, { pronunciation: [{ 草地: 'cao3 di4' }], replace: [{ 草地: '草弟' }] });
  });

  it('streaming input: multiple texts, flush and complete', async function() {
    server.received.length = 0;
    const synth = new TtsV2Synthesizer(makeConfig(), {
      model: 'cosyvoice-v2',
      voice: 'longxiaochun',
      url: server.url,
    });
    await synth.streamingCall('第一段');
    await synth.streamingCall('第二段');
    synth.streamingFlush();
    await synth.streamingComplete();
    const continues = server.received.filter((m) => (m.header as Record<string, unknown>)?.action === 'continue-task');
    strictEqual(continues.length, 3);
    strictEqual(((continues[0].payload as Record<string, unknown>).input as Record<string, unknown>).text, '第一段');
    strictEqual(((continues[1].payload as Record<string, unknown>).input as Record<string, unknown>).text, '第二段');
    strictEqual(((continues[2].payload as Record<string, unknown>).input as Record<string, unknown>).flush, true);
    ok(server.received.some((m) => (m.header as Record<string, unknown>)?.action === 'finish-task'));
  });

  it('callback mode delivers audio via onData and completes via onComplete', async function() {
    const chunks: Buffer[] = [];
    let completed = false;
    let opened = false;
    const synth = new TtsV2Synthesizer(makeConfig(), {
      model: 'cosyvoice-v2',
      voice: 'longxiaochun',
      url: server.url,
      callback: {
        onOpen: () => { opened = true; },
        onData: (data) => chunks.push(data),
        onComplete: () => { completed = true; },
      },
    });
    const result = await synth.call('你好');
    strictEqual(result, null, 'callback mode call() resolves with null');
    await waitFor(() => completed);
    ok(opened, 'onOpen should fire');
    strictEqual(chunks.length, 1);
    deepStrictEqual([...chunks[0]], [0x01, 0x02, 0x03]);
  });

  it('task-failed rejects the blocking call', async function() {
    failOnStart = true;
    try {
      const synth = new TtsV2Synthesizer(makeConfig(), {
        model: 'cosyvoice-v2',
        voice: 'bad-voice',
        url: server.url,
      });
      await rejects(() => synth.call('你好'), /InvalidParameter/);
    } finally {
      failOnStart = false;
    }
  });

  it('streamingCancel sends finish-task with directive=cancel', async function() {
    server.received.length = 0;
    const synth = new TtsV2Synthesizer(makeConfig(), {
      model: 'cosyvoice-v2',
      voice: 'longxiaochun',
      url: server.url,
    });
    await synth.streamingCall('你好');
    await synth.streamingCancel();
    const finish = server.received.find((m) => (m.header as Record<string, unknown>)?.action === 'finish-task')!;
    strictEqual(((finish.payload as Record<string, unknown>).input as Record<string, unknown>).directive, 'cancel');
  });

  it('flush before start throws', function() {
    const synth = new TtsV2Synthesizer(makeConfig(), {
      model: 'cosyvoice-v2',
      voice: 'longxiaochun',
      url: server.url,
    });
    throws(() => synth.streamingFlush(), /not been started/);
  });

  it('reuses the instance across consecutive calls with fresh task ids', async function() {
    server.received.length = 0;
    const synth = new TtsV2Synthesizer(makeConfig(), {
      model: 'cosyvoice-v2',
      voice: 'longxiaochun',
      url: server.url,
    });
    const first = await synth.call('第一句');
    const firstId = synth.getLastRequestId();
    // Immediately reuse: the previous socket may still be CLOSING.
    const second = await synth.call('第二句');
    ok(first && second, 'both calls should return audio');
    const starts = server.received.filter((m) => (m.header as Record<string, unknown>)?.action === 'run-task');
    strictEqual(starts.length, 2, 'each call should start its own task');
    const secondId = (starts[1].header as Record<string, unknown>).task_id;
    ok(secondId !== firstId, 'task id should be regenerated per task');
    strictEqual(synth.getLastRequestId(), secondId);
  });

  it('concurrent streamingCall starts only one task', async function() {
    server.received.length = 0;
    const synth = new TtsV2Synthesizer(makeConfig(), {
      model: 'cosyvoice-v2',
      voice: 'longxiaochun',
      url: server.url,
    });
    await Promise.all([synth.streamingCall('甲'), synth.streamingCall('乙')]);
    await waitFor(() => server.received.filter((m) => (m.header as Record<string, unknown>)?.action === 'continue-task').length === 2);
    const starts = server.received.filter((m) => (m.header as Record<string, unknown>)?.action === 'run-task');
    strictEqual(starts.length, 1, 'concurrent calls must share one start');
    const continues = server.received.filter((m) => (m.header as Record<string, unknown>)?.action === 'continue-task');
    strictEqual(continues.length, 2);
    await synth.streamingComplete();
  });

  it('user callback errors do not crash the process', async function() {
    let completed = false;
    const synth = new TtsV2Synthesizer(makeConfig(), {
      model: 'cosyvoice-v2',
      voice: 'longxiaochun',
      url: server.url,
      callback: {
        onData: () => { throw new Error('boom from user callback'); },
        onComplete: () => { completed = true; },
      },
    });
    const result = await synth.call('你好');
    strictEqual(result, null);
    await waitFor(() => completed, 3000);
  });

  it('abnormal connection close rejects the blocking call quickly', async function() {
    closeOnStart = true;
    try {
      const synth = new TtsV2Synthesizer(makeConfig(), {
        model: 'cosyvoice-v2',
        voice: 'longxiaochun',
        url: server.url,
      });
      await rejects(() => synth.call('你好'), /closed before task finished/);
    } finally {
      closeOnStart = false;
    }
  });

  it('abnormal connection close notifies callback-mode users via onError/onClose', async function() {
    closeOnStart = true;
    let errorNotified = false;
    let closedNotified = false;
    try {
      const synth = new TtsV2Synthesizer(makeConfig(), {
        model: 'cosyvoice-v2',
        voice: 'longxiaochun',
        url: server.url,
        callback: {
          onError: () => { errorNotified = true; },
          onClose: () => { closedNotified = true; },
        },
      });
      await rejects(() => synth.call('你好'), /closed before task finished/);
      await waitFor(() => errorNotified && closedNotified);
    } finally {
      closeOnStart = false;
    }
  });
});

describe('VoiceEnrollment (tts_v2)', function() {
  const path = '/api/v1/services/audio/tts/customization';
  let svc: VoiceEnrollment;

  before(function() {
    svc = new VoiceEnrollment(makeConfig());
  });

  afterEach(function() {
    nock.cleanAll();
  });

  it('createVoice returns voice_id and sends action input', async function() {
    let body: Record<string, unknown> | undefined;
    nock(MOCK_HTTP_ORIGIN)
      .post(path, (b) => { body = b; return true; })
      .reply(200, { output: { voice_id: 'cosyvoice-v2-prefix-abc' }, request_id: 've-1' });
    const voiceId = await svc.createVoice({
      target_model: 'cosyvoice-v2',
      prefix: 'prefix',
      url: 'https://example.com/voice.wav',
      language_hints: ['zh'],
    });
    strictEqual(voiceId, 'cosyvoice-v2-prefix-abc');
    strictEqual(body!.model, 'voice-enrollment');
    const input = body!.input as Record<string, unknown>;
    strictEqual(input.action, 'create_voice');
    strictEqual(input.target_model, 'cosyvoice-v2');
    deepStrictEqual(input.language_hints, ['zh']);
    strictEqual(svc.getLastRequestId(), 've-1');
  });

  it('listVoices uses default paging', async function() {
    let body: Record<string, unknown> | undefined;
    nock(MOCK_HTTP_ORIGIN)
      .post(path, (b) => { body = b; return true; })
      .reply(200, { output: { voice_list: [{ voice_id: 'v1', status: 'OK' }] }, request_id: 've-2' });
    const list = await svc.listVoices();
    strictEqual(list.length, 1);
    const input = body!.input as Record<string, unknown>;
    strictEqual(input.action, 'list_voice');
    strictEqual(input.page_index, 0);
    strictEqual(input.page_size, 10);
  });

  it('queryVoice / updateVoice / deleteVoice send correct actions', async function() {
    nock(MOCK_HTTP_ORIGIN).post(path).reply(200, { output: { voice_id: 'v1', status: 'OK' }, request_id: 've-3' });
    const detail = await svc.queryVoice('v1');
    strictEqual(detail.voice_id, 'v1');

    let updateBody: Record<string, unknown> | undefined;
    nock(MOCK_HTTP_ORIGIN).post(path, (b) => { updateBody = b; return true; }).reply(200, { output: {}, request_id: 've-4' });
    await svc.updateVoice('v1', 'https://example.com/new.wav');
    strictEqual((updateBody!.input as Record<string, unknown>).action, 'update_voice');

    let deleteBody: Record<string, unknown> | undefined;
    nock(MOCK_HTTP_ORIGIN).post(path, (b) => { deleteBody = b; return true; }).reply(200, { output: {}, request_id: 've-5' });
    await svc.deleteVoice('v1');
    strictEqual((deleteBody!.input as Record<string, unknown>).action, 'delete_voice');
  });

  it('non-200 response throws VoiceEnrollmentException', async function() {
    nock(MOCK_HTTP_ORIGIN)
      .post(path)
      .reply(400, { code: 'InvalidParameter', message: 'bad prefix', request_id: 've-err' });
    try {
      await svc.createVoice({ target_model: 'cosyvoice-v2', prefix: 'x', url: 'https://example.com/a.wav' });
      throw new Error('should have thrown');
    } catch (e) {
      ok(e instanceof VoiceEnrollmentException);
      strictEqual((e as VoiceEnrollmentException).code, 'InvalidParameter');
      strictEqual((e as VoiceEnrollmentException).requestId, 've-err');
    }
  });
});