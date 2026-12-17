import assert from 'node:assert/strict';
import type http from 'node:http';
import {
  Vocabularies,
  Voices,
  VoiceDesign,
} from '../../src/resources/audio/customization/index.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const VOCAB_URL = '/api/v1/services/audio/asr/customization';
const VOICE_URL = '/api/v1/services/audio/tts/customization';

describe('resources/audio customization', () => {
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

  function vocabularies() {
    return new Vocabularies(client);
  }

  function voices() {
    return new Voices(client);
  }

  function voiceDesign() {
    return new VoiceDesign(client);
  }

  function wireInput(index = 0): Record<string, unknown> {
    return JSON.parse(seen[index]!.body).input as Record<string, unknown>;
  }

  it('vocabulary create posts the exact envelope with the action appended last', async () => {
    await setup((_req, res) => json(res, {
      request_id: 'req-outer',
      output: { request_id: 'req-inner', vocabulary_id: 'vocab-1' },
    }));
    const table = [{ text: '热词', weight: 4 }];
    const result = await vocabularies().create({
      targetModel: 'paraformer-v2',
      prefix: 'demo',
      vocabulary: table,
    });
    const req = seen[0]!;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, VOCAB_URL);
    assert.deepEqual(JSON.parse(req.body), {
      model: 'speech-biasing',
      input: { target_model: 'paraformer-v2', prefix: 'demo', vocabulary: table, action: 'create_vocabulary' },
    });
    assert.equal(Object.keys(wireInput()).at(-1), 'action');
    assert.equal(result.vocabularyId, 'vocab-1');
    assert.equal(result.requestId, 'req-outer');
  });

  it('model overrides win, empty model falls back, parameters {} still sends', async () => {
    await setup((_req, res) => json(res, { output: { vocabulary_id: 'v' } }));
    await vocabularies().create({
      targetModel: 'm', prefix: 'p', vocabulary: [], model: 'custom-model', parameters: {},
    });
    assert.equal(JSON.parse(seen[0]!.body).model, 'custom-model');
    assert.deepEqual(JSON.parse(seen[0]!.body).parameters, {});
    await vocabularies().create({ targetModel: 'm', prefix: 'p', vocabulary: [], model: '' });
    const second = JSON.parse(seen[1]!.body);
    assert.equal(second.model, 'speech-biasing');
    assert.equal('parameters' in second, false);
  });

  it('list keeps zero offsets, omits an empty prefix and reads both aliases', async () => {
    await setup((_req, res) => json(res, {
      output: { vocabulary_list: [{ vocabulary_id: 'v-1' }] },
    }, { 'x-request-id': 'req-header' }));
    const page = await vocabularies().list({ pageIndex: 0, pageSize: 5, prefix: '' });
    assert.deepEqual(wireInput(), { page_index: 0, page_size: 5, action: 'list_vocabulary' });
    assert.deepEqual(page.vocabularies, [{ vocabulary_id: 'v-1' }]);
    assert.equal(page.requestId, 'req-header');

    await setup((_req, res) => json(res, { output: { vocabularies: [{ vocabulary_id: 'v-2' }] } }));
    const defaults = await vocabularies().list();
    assert.deepEqual(wireInput(), { page_index: 0, page_size: 10, action: 'list_vocabulary' });
    assert.deepEqual(defaults.vocabularies, [{ vocabulary_id: 'v-2' }]);
  });

  it('get/update/delete hit their actions; update/delete read JobStatus', async () => {
    await setup((_req, res) => json(res, { output: { status: 'OK', vocabulary_id: 'v-1' } }));
    const got = await vocabularies().get('v-1');
    assert.deepEqual(wireInput(), { vocabulary_id: 'v-1', action: 'query_vocabulary' });
    assert.equal(got.vocabularyId, 'v-1');

    const updated = await vocabularies().update('v-1', { vocabulary: [{ text: 'x' }] });
    assert.deepEqual(wireInput(1), {
      vocabulary_id: 'v-1', vocabulary: [{ text: 'x' }], action: 'update_vocabulary',
    });
    assert.equal(updated.status, 'OK');

    const deleted = await vocabularies().delete('v-1');
    assert.deepEqual(wireInput(2), { vocabulary_id: 'v-1', action: 'delete_vocabulary' });
    assert.equal(deleted.status, 'OK');
  });

  it('rejects empty ids and illegal input locally without network', async () => {
    await setup((_req, res) => json(res, { output: {} }));
    await assert.rejects(() => vocabularies().get('  '), /vocabulary_id/);
    await assert.rejects(() => vocabularies().delete(''), /vocabulary_id/);
    await assert.rejects(
      () => vocabularies().create({ targetModel: 'm', prefix: 'p', vocabulary: [1] as unknown as Record<string, unknown>[] }),
      /vocabulary/,
    );
    await assert.rejects(() => vocabularies().list({ pageIndex: -1 }), /pageIndex/);
    await assert.rejects(() => voices().get(''), /voice_id/);
    assert.equal(seen.length, 0);
  });

  it('voice create requires exactly one of audio or url', async () => {
    await setup((_req, res) => json(res, { output: { voice_id: 'v' } }));
    const base = { targetModel: 'cosyvoice-v2', prefix: 'demo' };
    await assert.rejects(() => voices().create(base), /exactly one of audio or url/);
    await assert.rejects(
      () => voices().create({ ...base, audio: 'a', url: 'u' }),
      /exactly one of audio or url/,
    );
    await assert.rejects(() => voices().create({ ...base, audio: '   ' }), /audio/);
    assert.equal(seen.length, 0);
  });

  it('voice create merges extraInput, named args win, the opposite sample key drops', async () => {
    await setup((_req, res) => json(res, {
      output: { voice_id: 'voice-1', status: 'OK', preview_audio: { url: 'https://p.example/a.wav' } },
    }));
    const extraInput = {
      action: 'delete_voice',
      url: 'https://evil.example',
      audio: 'evil',
      target_model: 'evil',
      prefix: 'evil',
      custom: 1,
    };
    const result = await voices().create({
      targetModel: 'cosyvoice-v2',
      prefix: 'demo',
      audio: 'data:audio/wav;base64,AAAA',
      languageHints: [],
      maxPromptAudioLength: 0,
      extraInput,
    });
    assert.deepEqual(wireInput(), {
      custom: 1,
      target_model: 'cosyvoice-v2',
      prefix: 'demo',
      audio: 'data:audio/wav;base64,AAAA',
      language_hints: [],
      max_prompt_audio_length: 0,
      action: 'create_voice',
    });
    // The caller's dict is never mutated.
    assert.equal(extraInput.action, 'delete_voice');
    assert.equal(extraInput.url, 'https://evil.example');
    assert.equal(result.voiceId, 'voice-1');
    assert.deepEqual(result.previewAudio, { url: 'https://p.example/a.wav' });

    await voices().create({ targetModel: 'm', prefix: 'p', url: 'https://ok.example/a.wav', extraInput: { audio: 'evil' } });
    const urlInput = wireInput(1);
    assert.equal(urlInput['url'], 'https://ok.example/a.wav');
    assert.equal('audio' in urlInput, false);
    assert.equal('language_hints' in urlInput, false);
  });

  it('voice list/get/update/delete ride the shared registry actions', async () => {
    await setup((_req, res) => json(res, { output: { voice_list: [{ voice_id: 'v-1' }] } }));
    const page = await voices().list({ prefix: 'demo' });
    assert.deepEqual(wireInput(), { page_index: 0, page_size: 10, prefix: 'demo', action: 'list_voice' });
    assert.deepEqual(page.voices, [{ voice_id: 'v-1' }]);

    await voices().get('v-1');
    assert.deepEqual(wireInput(1), { voice_id: 'v-1', action: 'query_voice' });
    const updated = await voices().update('v-1', { url: 'https://ok.example/new.wav' });
    assert.deepEqual(wireInput(2), { voice_id: 'v-1', url: 'https://ok.example/new.wav', action: 'update_voice' });
    assert.equal(updated.requestId, undefined);
    await voices().delete('v-1');
    assert.deepEqual(wireInput(3), { voice_id: 'v-1', action: 'delete_voice' });
    assert.equal(seen[0]!.url, VOICE_URL);
  });

  it('voiceDesign create sends the design texts and keeps preview audio raw', async () => {
    await setup((_req, res) => json(res, {
      output: {
        voice_id: 'dv-1',
        status: 'OK',
        target_model: 'cosyvoice-v2',
        voice_prompt: '温柔女声',
        preview_text: '你好',
        gmt_create: '2026-01-01',
        gmt_modified: '2026-01-02',
        // Preview audio stays a raw dict; "%%%" is never base64-decoded.
        preview_audio: { data: '%%%', format: 'wav' },
        voice: 'wire-voice-key',
      },
    }));
    const result = await voiceDesign().create({
      targetModel: 'cosyvoice-v2',
      prefix: 'demo',
      voicePrompt: '温柔女声',
      previewText: '你好',
      languageHints: ['zh'],
    });
    assert.equal(seen[0]!.url, VOICE_URL);
    assert.deepEqual(wireInput(), {
      target_model: 'cosyvoice-v2',
      prefix: 'demo',
      voice_prompt: '温柔女声',
      preview_text: '你好',
      language_hints: ['zh'],
      action: 'create_voice',
    });
    assert.equal(result.voiceId, 'dv-1');
    assert.equal(result.voicePrompt, '温柔女声');
    assert.equal(result.previewText, '你好');
    assert.equal(result.gmtCreate, '2026-01-01');
    assert.equal(result.gmtModified, '2026-01-02');
    assert.deepEqual(result.previewAudio, { data: '%%%', format: 'wav' });
    // Unknown wire keys pass through, including a wire "voice" key.
    assert.equal(result['voice'], 'wire-voice-key');
  });

  it('voiceDesign shares list/get/delete and has no update', async () => {
    await setup((_req, res) => json(res, { output: { voices: [{ voice_id: 'dv-1' }] } }));
    const page = await voiceDesign().list();
    assert.deepEqual(wireInput(), { page_index: 0, page_size: 10, action: 'list_voice' });
    assert.deepEqual(page.voices, [{ voice_id: 'dv-1' }]);
    await voiceDesign().get('dv-1');
    assert.deepEqual(wireInput(1), { voice_id: 'dv-1', action: 'query_voice' });
    await voiceDesign().delete('dv-1');
    assert.deepEqual(wireInput(2), { voice_id: 'dv-1', action: 'delete_voice' });
    assert.equal('update' in voiceDesign(), false);
  });

  it('business errors carry the audio request id from output or header', async () => {
    await setup((_req, res) => json(res, {
      code: 'QuotaExceeded',
      message: 'too many voices',
      output: { request_id: 'req-inner' },
    }, { 'x-request-id': 'req-header' }));
    await assert.rejects(
      () => voices().create({ targetModel: 'm', prefix: 'p', url: 'u' }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'QuotaExceeded');
        assert.equal(err.requestId, 'req-inner');
        return true;
      },
    );

    await setup((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json', 'x-request-id': 'req-header' });
      res.end(JSON.stringify({ code: 'InternalError', message: 'boom' }));
    });
    await assert.rejects(() => vocabularies().delete('v-1'), (err: unknown) => {
      assert.ok(isDashScopeError(err));
      assert.equal(err.kind, 'http');
      assert.equal(err.requestId, 'req-header');
      return true;
    });
  });

  it('never lets a wire __proto__ replace the prototype', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"output":{"vocabulary_id":"v-1"},"__proto__":{"polluted":true}}');
    });
    const result = await vocabularies().get('v-1');
    assert.equal(result.vocabularyId, 'v-1');
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  });

  it('wire camelCase keys cannot overwrite mapped fields or the request id', async () => {
    await setup((_req, res) => json(res, {
      output: { vocabulary_id: 'real', request_id: 'req-inner' },
      vocabularyId: 'fake',
      requestId: 'fake-req',
    }, { 'x-request-id': 'req-header' }));
    const result = await vocabularies().get('v-1');
    assert.equal(result.vocabularyId, 'real');
    assert.equal(result.requestId, 'req-inner');
  });

  it('an empty wire request_id never beats the resolved audio fallback', async () => {
    await setup((_req, res) => json(res, {
      request_id: '',
      output: { request_id: 'req-inner', status: 'OK' },
    }, { 'x-request-id': 'req-header' }));
    const deleted = await vocabularies().delete('v-1');
    assert.equal(deleted.status, 'OK');
    assert.equal(deleted.requestId, 'req-inner');
  });
});