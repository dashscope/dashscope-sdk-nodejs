/**
 * Wire-contract matrix for RealtimeSession.updateSession /
 * createResponse / convenience senders, mirroring the anchor
 * tests/test_audio_omni_session.py session-builder assertions across
 * all five protocol families.
 */
import assert from 'node:assert/strict';
import { Realtime } from '../../src/resources/audio/realtime/index.js';
import {
  realtimeProtocol,
  type RealtimeSession,
  type UpdateSessionOptions,
  type CreateResponseOptions,
} from '../../src/resources/audio/realtime/session.js';
import { isDashScopeError, type DashScopeError } from '../../src/core/errors.js';
import { FakeRawWsPort } from '../helpers/fakeRawWs.js';

const OMNI = 'qwen3-omni-flash-realtime';
const OMNI38 = 'qwen3.8-omni-flash-realtime';
const QWEN_AUDIO = 'qwen-audio-turbo-realtime';
const LIVE = 'qwen3-livetranslate-flash-realtime';
const LIVE38 = 'qwen3.8-livetranslate-flash-realtime';

function kindOf(err: unknown): string {
  assert.ok(isDashScopeError(err), `expected DashScopeError, got ${String(err)}`);
  return (err as DashScopeError).kind;
}

async function open(model: string, port = new FakeRawWsPort()): Promise<RealtimeSession> {
  return new Realtime(port).connect({ model });
}

/** Last sent payload with the minted event_id removed. */
function lastSent(port: FakeRawWsPort): Record<string, unknown> {
  const payload = port.last().sent[port.last().sent.length - 1];
  assert.ok(payload !== undefined, 'expected a sent frame');
  const { event_id: _eventId, ...rest } = payload;
  return rest;
}

async function wireSession(
  model: string,
  options: UpdateSessionOptions,
): Promise<Record<string, unknown>> {
  const port = new FakeRawWsPort();
  const session = await open(model, port);
  await session.updateSession(options);
  const payload = lastSent(port);
  assert.equal(payload['type'], 'session.update');
  session.close();
  return payload['session'] as Record<string, unknown>;
}

async function wireResponse(
  model: string,
  options: CreateResponseOptions,
): Promise<Record<string, unknown>> {
  const port = new FakeRawWsPort();
  const session = await open(model, port);
  await session.createResponse(options);
  const payload = lastSent(port);
  assert.equal(payload['type'], 'response.create');
  session.close();
  return payload;
}

describe('resources/audio/realtime protocol routing', () => {
  it('routes the wire model prefix to the protocol family', () => {
    assert.equal(realtimeProtocol(OMNI), 'omni');
    assert.equal(realtimeProtocol('qwen-omni-turbo-realtime'), 'omni');
    assert.equal(realtimeProtocol(OMNI38), 'omni_v38');
    assert.equal(realtimeProtocol(QWEN_AUDIO), 'qwen_audio');
    assert.equal(realtimeProtocol(LIVE), 'livetranslate');
    assert.equal(realtimeProtocol('qwen3.5-livetranslate-flash'), 'livetranslate');
    assert.equal(realtimeProtocol(LIVE38), 'livetranslate_v38');
    assert.equal(realtimeProtocol(''), 'omni');
  });

  it('a URL-pinned model selects the protocol; the public model stays', async () => {
    const port = new FakeRawWsPort();
    port.urlOverride = `wss://x.test/realtime?model=${QWEN_AUDIO}`;
    const session = await new Realtime(port).connect({ model: OMNI });
    assert.equal(session.protocol, 'qwen_audio');
    assert.equal(session.model, OMNI);
    session.close();
  });

  it('a blank pinned model still wins and routes to legacy omni', async () => {
    const port = new FakeRawWsPort();
    port.urlOverride = 'wss://x.test/realtime?model=';
    const session = await new Realtime(port).connect({ model: LIVE38 });
    assert.equal(session.protocol, 'omni');
    session.close();
  });
});

describe('resources/audio/realtime legacy omni session builder', () => {
  it('fills the anchor default session', async () => {
    const session = await wireSession(OMNI, { outputModalities: ['text', 'audio'] });
    assert.deepEqual(session, {
      modalities: ['text', 'audio'],
      voice: null,
      input_audio_format: 'pcm16',
      output_audio_format: 'pcm16',
      input_audio_transcription: { model: null },
      turn_detection: {
        type: 'server_vad',
        threshold: 0.2,
        prefix_padding_ms: 300,
        silence_duration_ms: 800,
      },
    });
  });

  it('requires outputModalities', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    await assert.rejects(
      () => session.updateSession(),
      (err: unknown) => kindOf(err) === 'invalid_request',
    );
    assert.equal(port.last().sent.length, 0);
    session.close();
  });

  it('preserves zero and empty values instead of defaulting them', async () => {
    const session = await wireSession(OMNI, {
      outputModalities: [],
      voice: '',
      turnDetectionThreshold: 0,
      prefixPaddingMs: 0,
      turnDetectionSilenceDurationMs: 0,
    });
    assert.deepEqual(session['modalities'], []);
    assert.equal(session['voice'], '');
    assert.deepEqual(session['turn_detection'], {
      type: 'server_vad',
      threshold: 0,
      prefix_padding_ms: 0,
      silence_duration_ms: 0,
    });
  });

  it('disabled helpers send explicit nulls', async () => {
    const session = await wireSession(OMNI, {
      outputModalities: ['text'],
      enableTurnDetection: false,
      enableInputAudioTranscription: false,
    });
    assert.equal(session['turn_detection'], null);
    assert.equal(session['input_audio_transcription'], null);
  });

  it('merges turnDetectionParam over the defaults', async () => {
    const session = await wireSession(OMNI, {
      outputModalities: ['text'],
      turnDetectionParam: { threshold: 0.9, custom: 1 },
    });
    assert.deepEqual(session['turn_detection'], {
      type: 'server_vad',
      threshold: 0.9,
      prefix_padding_ms: 300,
      silence_duration_ms: 800,
      custom: 1,
    });
  });

  it('audio configs replace the flat format keys', async () => {
    const session = await wireSession(OMNI, {
      outputModalities: ['text'],
      inputAudioConfig: { type: 'pcm', sample_rate: 24000 },
    });
    assert.deepEqual(session['audio'], {
      input: { format: { type: 'pcm', sample_rate: 24000 } },
    });
    assert.equal('input_audio_format' in session, false);
    assert.equal('output_audio_format' in session, false);
  });

  it('explicitly null audio configs keep the flat defaults', async () => {
    const session = await wireSession(OMNI, {
      outputModalities: ['text'],
      inputAudioConfig: null,
      outputAudioConfig: null,
    });
    assert.equal(session['input_audio_format'], 'pcm16');
    assert.equal(session['output_audio_format'], 'pcm16');
    assert.equal('audio' in session, false);
  });

  it('translationParams default the language to null', async () => {
    const session = await wireSession(OMNI, {
      outputModalities: ['text'],
      translationParams: {},
    });
    assert.deepEqual(session['translation'], { language: null });
  });

  it('transcriptionParams filter promoted keys and null values', async () => {
    const session = await wireSession(OMNI, {
      outputModalities: ['text'],
      transcriptionParams: {
        input_audio_format: 'pcm',
        sample_rate: 24000,
        corpus_text: '',
        language: 'zh',
        dropped: null,
      },
    });
    assert.deepEqual(session['input_audio_transcription'], {
      language: 'zh',
      corpus: { text: '' },
    });
    assert.equal(session['input_audio_format'], 'pcm');
    assert.equal(session['sample_rate'], 24000);
  });

  it('empty transcriptionParams still promote the pcm/16000 defaults', async () => {
    const session = await wireSession(OMNI, {
      outputModalities: ['text'],
      transcriptionParams: {},
    });
    assert.deepEqual(session['input_audio_transcription'], {});
    assert.equal(session['input_audio_format'], 'pcm');
    assert.equal(session['sample_rate'], 16000);
  });

  it('audio configs suppress the transcription format promotion', async () => {
    const session = await wireSession(OMNI, {
      outputModalities: ['text'],
      outputAudioConfig: { type: 'opus' },
      transcriptionParams: { sample_rate: 24000 },
    });
    assert.equal('input_audio_format' in session, false);
    assert.equal('sample_rate' in session, false);
    assert.deepEqual(session['audio'], { output: { format: { type: 'opus' } } });
  });

  it('video compact rides under video.input', async () => {
    const session = await wireSession(OMNI, {
      outputModalities: ['text'],
      inputVideoRepresentationCompact: 'jpeg',
    });
    assert.deepEqual(session['video'], {
      input: { representation_compact: 'jpeg' },
    });
  });

  it('extra keys override the named helpers and do not leak forward', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    await session.updateSession({
      outputModalities: ['text', 'audio'],
      voice: 'Chelsie',
      modalities: ['text'],
      custom_key: 0,
    });
    const first = lastSent(port)['session'] as Record<string, unknown>;
    assert.deepEqual(first['modalities'], ['text']);
    assert.equal(first['voice'], 'Chelsie');
    assert.equal(first['custom_key'], 0);
    assert.equal('outputModalities' in first, false);
    await session.updateSession({ outputModalities: ['text'] });
    const second = lastSent(port)['session'] as Record<string, unknown>;
    assert.equal('custom_key' in second, false);
    session.close();
  });
});

describe('resources/audio/realtime incremental session builder', () => {
  it('an empty update sends an empty session', async () => {
    assert.deepEqual(await wireSession(QWEN_AUDIO, {}), {});
  });

  it('falsey explicit values are preserved', async () => {
    const session = await wireSession(QWEN_AUDIO, {
      voice: null,
      turnDetectionParam: {},
      translationParams: {},
      instructions: '',
      temperature: 0,
      metadata: null,
      tools: [],
    });
    assert.deepEqual(session, {
      voice: null,
      turn_detection: {},
      translation: {},
      instructions: '',
      temperature: 0,
      metadata: null,
      tools: [],
    });
  });

  it('enabled vad sends only the explicit keys', async () => {
    const session = await wireSession(QWEN_AUDIO, {
      enableTurnDetection: true,
      turnDetectionThreshold: 0.5,
    });
    assert.deepEqual(session['turn_detection'], {
      type: 'server_vad',
      threshold: 0.5,
    });
  });

  it('explicit disables send turn_detection null', async () => {
    assert.equal(
      (await wireSession(QWEN_AUDIO, { enableTurnDetection: false }))['turn_detection'],
      null,
    );
    assert.equal(
      (await wireSession(QWEN_AUDIO, { turnDetectionParam: null }))['turn_detection'],
      null,
    );
  });

  it('transcription enable/model/params/disable map per protocol', async () => {
    assert.deepEqual(
      (await wireSession(QWEN_AUDIO, { enableInputAudioTranscription: true }))[
        'input_audio_transcription'
      ],
      {},
    );
    assert.deepEqual(
      (await wireSession(QWEN_AUDIO, { inputAudioTranscriptionModel: 'm' }))[
        'input_audio_transcription'
      ],
      { model: 'm' },
    );
    assert.deepEqual(
      (await wireSession(QWEN_AUDIO, { inputAudioTranscriptionModel: null }))[
        'input_audio_transcription'
      ],
      { model: null },
    );
    assert.equal(
      (await wireSession(QWEN_AUDIO, { transcriptionParams: null }))[
        'input_audio_transcription'
      ],
      null,
    );
    assert.equal(
      (await wireSession(QWEN_AUDIO, { enableInputAudioTranscription: false }))[
        'input_audio_transcription'
      ],
      null,
    );
    assert.equal(
      'input_audio_transcription' in (await wireSession(QWEN_AUDIO, {})),
      false,
    );
  });

  it('transcriptionParams merge without filtering null values', async () => {
    const session = await wireSession(QWEN_AUDIO, {
      enableInputAudioTranscription: true,
      transcriptionParams: {
        language: 'zh',
        corpus_text: 'c',
        input_audio_format: 'pcm',
        sample_rate: 24000,
        kept: null,
      },
    });
    assert.deepEqual(session['input_audio_transcription'], {
      language: 'zh',
      corpus: { text: 'c' },
      kept: null,
    });
    assert.equal(session['input_audio_format'], 'pcm');
    assert.equal(session['sample_rate'], 24000);
  });

  it('audio configs send null formats and drop the flat keys', async () => {
    const session = await wireSession(QWEN_AUDIO, {
      inputAudioFormat: 'pcm',
      inputAudioConfig: null,
      outputAudioConfig: { type: 'opus' },
    });
    assert.deepEqual(session['audio'], {
      input: { format: null },
      output: { format: { type: 'opus' } },
    });
    assert.equal('input_audio_format' in session, false);
  });

  it('extra keys win over the named helpers', async () => {
    const session = await wireSession(QWEN_AUDIO, {
      voice: 'A',
      modalities: ['text'],
      turn_detection: null,
      enableTurnDetection: true,
    });
    assert.deepEqual(session['modalities'], ['text']);
    assert.equal(session['voice'], 'A');
    assert.equal(session['turn_detection'], null);
  });
});

describe('resources/audio/realtime livetranslate builders', () => {
  it('enabled transcription defaults to the realtime ASR model', async () => {
    const session = await wireSession(LIVE, { enableInputAudioTranscription: true });
    assert.deepEqual(session['input_audio_transcription'], {
      model: 'qwen3-asr-flash-realtime',
    });
  });

  it('disabling transcription sends model null, not a bare null', async () => {
    assert.deepEqual(
      (await wireSession(LIVE, { enableInputAudioTranscription: false }))[
        'input_audio_transcription'
      ],
      { model: null },
    );
    assert.deepEqual(
      (await wireSession(LIVE, { transcriptionParams: null }))['input_audio_transcription'],
      { model: null },
    );
  });

  it('livetranslate 3.8 nests audio and renames modalities', async () => {
    const session = await wireSession(LIVE38, {
      outputModalities: ['text'],
      voice: 'Cherry',
      enableTurnDetection: true,
      inputAudioFormat: 'pcm',
      sample_rate: 24000,
      outputAudioFormat: 'opus',
    });
    assert.deepEqual(session, {
      output_modalities: ['text'],
      audio: {
        input: {
          format: { type: 'pcm', sample_rate: 24000 },
          turn_detection: { type: 'speaker_detection' },
        },
        output: { format: { type: 'opus' }, voice: 'Cherry' },
      },
    });
  });

  it('raw audio dicts deep-merge per direction; non-dict values pass through', async () => {
    const session = await wireSession(LIVE38, {
      inputAudioFormat: 'pcm',
      audio: {
        input: { format: { sample_rate: 24000 }, custom: 1 },
        output: 'raw-string',
      },
    });
    assert.deepEqual(session['audio'], {
      input: { format: { type: 'pcm', sample_rate: 24000 }, custom: 1 },
      output: 'raw-string',
    });
  });

  it('raw audio without helpers passes through untouched', async () => {
    const session = await wireSession(LIVE38, {
      audio: { input: { format: { type: 'opus' } } },
    });
    assert.deepEqual(session, {
      audio: { input: { format: { type: 'opus' } } },
    });
  });

  it('a non-dict raw audio value replaces the nested object', async () => {
    assert.deepEqual(await wireSession(LIVE38, { audio: null }), { audio: null });
    assert.deepEqual(await wireSession(LIVE38, { audio: 'x' }), { audio: 'x' });
  });

  it('rejects every ASR-disable shape and stays usable', async () => {
    const port = new FakeRawWsPort();
    const session = await open(LIVE38, port);
    const attempts: UpdateSessionOptions[] = [
      { enableInputAudioTranscription: false },
      { inputAudioTranscriptionModel: null },
      { transcriptionParams: null },
      { enableInputAudioTranscription: false, transcriptionParams: {} },
      { inputAudioTranscriptionModel: null, transcriptionParams: { language: 'zh' } },
      { input_audio_transcription: null },
      { input_audio_transcription: { model: null } },
      { input_audio_transcription: { model: null, language: 'zh' } },
    ];
    for (const options of attempts) {
      await assert.rejects(
        () => session.updateSession(options),
        (err: unknown) =>
          kindOf(err) === 'invalid_request' &&
          /ASR cannot be disabled/.test((err as DashScopeError).message),
      );
    }
    assert.equal(port.last().sent.length, 0);
    // The rejected updates must not poison the session.
    await session.updateSession({ outputModalities: ['text'] });
    assert.equal(port.last().sent.length, 1);
    session.close();
  });

  it('rejects same_language_skip_options with any value', async () => {
    for (const value of [0, null, {}, { enabled: true }]) {
      await assert.rejects(
        () => wireSession(LIVE38, { same_language_skip_options: value }),
        (err: unknown) =>
          kindOf(err) === 'invalid_request' &&
          /same_language_skip_options/.test((err as DashScopeError).message),
      );
    }
  });

  it('a missing transcription model key is not a disable', async () => {
    const session = await wireSession(LIVE38, { transcriptionParams: {} });
    assert.deepEqual(session['input_audio_transcription'], {});
  });

  it('raw sendEvent bypasses the builder validation', async () => {
    const port = new FakeRawWsPort();
    const session = await open(LIVE38, port);
    await session.sendEvent({
      type: 'session.update',
      session: { input_audio_transcription: null },
    });
    assert.equal(port.last().sent.length, 1);
    session.close();
  });
});

describe('resources/audio/realtime omni 3.8 builder', () => {
  it('modalities and turn_detection stay top-level; voice nests', async () => {
    const session = await wireSession(OMNI38, {
      outputModalities: ['text', 'audio'],
      voice: 'Cherry',
      enableTurnDetection: true,
      inputAudioFormat: 'pcm',
    });
    assert.deepEqual(session, {
      modalities: ['text', 'audio'],
      turn_detection: { type: 'server_vad' },
      audio: {
        input: { format: { type: 'pcm' } },
        output: { voice: 'Cherry' },
      },
    });
  });

  it('enabled transcription uses the realtime ASR model at top level', async () => {
    const session = await wireSession(OMNI38, { enableInputAudioTranscription: true });
    assert.deepEqual(session['input_audio_transcription'], {
      model: 'qwen3-asr-flash-realtime',
    });
  });
});

describe('resources/audio/realtime response.create builder', () => {
  it('legacy omni defaults instructions to null and drops null modalities', async () => {
    assert.deepEqual(await wireResponse(OMNI, {}), {
      type: 'response.create',
      response: { instructions: null },
    });
    assert.deepEqual(await wireResponse(OMNI, { modalities: null }), {
      type: 'response.create',
      response: { instructions: null },
    });
    assert.deepEqual(
      await wireResponse(OMNI, { instructions: 'be brief', modalities: ['text'] }),
      {
        type: 'response.create',
        response: { instructions: 'be brief', modalities: ['text'] },
      },
    );
  });

  it('qwen-audio keeps an empty response object', async () => {
    assert.deepEqual(await wireResponse(QWEN_AUDIO, {}), {
      type: 'response.create',
      response: {},
    });
  });

  it('omni 3.8 omits an empty response but keeps explicit nulls', async () => {
    assert.deepEqual(await wireResponse(OMNI38, {}), { type: 'response.create' });
    assert.deepEqual(await wireResponse(OMNI38, { modalities: null }), {
      type: 'response.create',
      response: { modalities: null },
    });
  });

  it('extra keys merge into the response object', async () => {
    assert.deepEqual(await wireResponse(QWEN_AUDIO, { temperature: 0, voice: 'A' }), {
      type: 'response.create',
      response: { temperature: 0, voice: 'A' },
    });
  });
});

describe('resources/audio/realtime convenience senders', () => {
  it('appendAudio passes base64 through and encodes bytes', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    await session.appendAudio('QUJD');
    await session.appendAudio(new Uint8Array([1, 2, 3]));
    const fake = port.last();
    assert.deepEqual(lastSentOf(fake, 0), {
      type: 'input_audio_buffer.append',
      audio: 'QUJD',
    });
    assert.deepEqual(lastSentOf(fake, 1), {
      type: 'input_audio_buffer.append',
      audio: 'AQID',
    });
    await assert.rejects(
      async () => session.appendAudio(42 as unknown as string),
      (err: unknown) => kindOf(err) === 'invalid_request',
    );
    session.close();
  });

  it('appendVideo targets the image buffer', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    await session.appendVideo(new Uint8Array([1, 2, 3]));
    assert.deepEqual(lastSent(port), {
      type: 'input_image_buffer.append',
      image: 'AQID',
    });
    session.close();
  });

  it('commit/clear/cancel send their bare event types', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    await session.commit();
    await session.clearAppendedAudio();
    await session.cancelResponse();
    const fake = port.last();
    assert.equal(lastSentOf(fake, 0)['type'], 'input_audio_buffer.commit');
    assert.equal(lastSentOf(fake, 1)['type'], 'input_audio_buffer.clear');
    assert.equal(lastSentOf(fake, 2)['type'], 'response.cancel');
    session.close();
  });

  it('item helpers carry ids; null previous_item_id is omitted', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    await session.createItem({ type: 'message', role: 'user' });
    await session.createItem({ type: 'message' }, 'item-0');
    await session.createItem({ type: 'message' }, null);
    await session.retrieveItem('item-1');
    await session.deleteItem('item-2');
    const fake = port.last();
    assert.deepEqual(lastSentOf(fake, 0), {
      type: 'conversation.item.create',
      item: { type: 'message', role: 'user' },
    });
    assert.equal(lastSentOf(fake, 1)['previous_item_id'], 'item-0');
    assert.equal('previous_item_id' in lastSentOf(fake, 2), false);
    assert.deepEqual(lastSentOf(fake, 3), {
      type: 'conversation.item.retrieve',
      item_id: 'item-1',
    });
    assert.deepEqual(lastSentOf(fake, 4), {
      type: 'conversation.item.delete',
      item_id: 'item-2',
    });
    session.close();
  });

  it('endSession sends session.finish except on qwen-audio', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    await session.endSession();
    assert.equal(lastSent(port)['type'], 'session.finish');
    session.close();

    const audioPort = new FakeRawWsPort();
    const audio = await open(QWEN_AUDIO, audioPort);
    await assert.rejects(
      async () => audio.endSession(),
      (err: unknown) => kindOf(err) === 'invalid_request',
    );
    // The refusal must not poison the session state.
    await audio.commit();
    assert.equal(audioPort.last().sent.length, 1);
    audio.close();
  });
});

function lastSentOf(fake: { sent: Record<string, unknown>[] }, index: number): Record<string, unknown> {
  const payload = fake.sent[index];
  assert.ok(payload !== undefined, `expected sent frame ${index}`);
  const { event_id: _eventId, ...rest } = payload;
  return rest;
}