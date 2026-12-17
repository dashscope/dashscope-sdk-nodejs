/**
 * Wire-contract matrix for LiveSession.updateSession / append helpers /
 * item and response senders, mirroring the anchor
 * tests/test_audio_live_session.py builder assertions. Every helper
 * returns the wire event_id (generated or supplied).
 */
import assert from 'node:assert/strict';
import { Live } from '../../src/resources/audio/live/index.js';
import type {
  LiveSession,
  LiveUpdateSessionInput,
  LiveCommentaryInput,
} from '../../src/resources/audio/live/session.js';
import { isDashScopeError, type DashScopeError } from '../../src/core/errors.js';
import { FakeRawWsPort } from '../helpers/fakeRawWs.js';

const MODEL = 'qwen-live';

function kindOf(err: unknown): string {
  assert.ok(isDashScopeError(err), `expected DashScopeError, got ${String(err)}`);
  return (err as DashScopeError).kind;
}

async function open(port = new FakeRawWsPort()): Promise<LiveSession> {
  return new Live(port).connect({ model: MODEL });
}

/** Last sent payload with the event_id removed. */
function lastSent(port: FakeRawWsPort): Record<string, unknown> {
  const payload = port.last().sent[port.last().sent.length - 1];
  assert.ok(payload !== undefined, 'expected a sent frame');
  const { event_id: _eventId, ...rest } = payload;
  return rest;
}

async function wireSession(
  input: LiveUpdateSessionInput,
): Promise<Record<string, unknown>> {
  const port = new FakeRawWsPort();
  const session = await open(port);
  await session.updateSession(input);
  const payload = lastSent(port);
  assert.equal(payload['type'], 'session.update');
  session.close();
  return payload['session'] as Record<string, unknown>;
}

describe('resources/audio/live connect', () => {
  it('targets the realtime endpoint with the model query', async () => {
    const port = new FakeRawWsPort();
    const session = await new Live(port).connect({ model: MODEL });
    assert.equal(session.model, MODEL);
    assert.equal(session.url, `wss://fake.test/api-ws/v1/realtime?model=${MODEL}`);
    assert.equal(port.options[0]?.model, MODEL);
    assert.equal(port.options[0]?.module, 'audio');
    session.close();
  });

  it('rejects a non-string model but allows a blank one', async () => {
    const port = new FakeRawWsPort();
    await assert.rejects(
      async () => new Live(port).connect({ model: 123 as unknown as string }),
      (err: unknown) => kindOf(err) === 'invalid_request',
    );
    const session = await new Live(port).connect({ model: '' });
    session.close();
  });

  it('forwards overrides to the raw port', async () => {
    const port = new FakeRawWsPort();
    const controller = new AbortController();
    const session = await new Live(port).connect({
      model: MODEL,
      url: 'wss://x.test/api-ws/v1/realtime?model=pinned',
      apiKey: 'sk-other',
      workspace: 'ws-other',
      timeoutMs: 12500,
      headers: { 'X-Extra': '1' },
      signal: controller.signal,
    });
    const options = port.options[0];
    assert.equal(options?.url, 'wss://x.test/api-ws/v1/realtime?model=pinned');
    assert.equal(options?.apiKey, 'sk-other');
    assert.equal(options?.workspace, 'ws-other');
    assert.equal(options?.timeoutMs, 12500);
    assert.deepEqual(options?.headers, { 'X-Extra': '1' });
    assert.equal(options?.signal, controller.signal);
    session.close();
  });
});

describe('resources/audio/live updateSession', () => {
  it('matches the document client envelope', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    const returned = await session.updateSession({
      model: 'qwen-audio-realtime',
      delegation: { type: 'client' },
      voice: '星悦',
      tts: { system_prompt: '请用清晰自然的女声说话' },
      tools: [],
      eventId: 'evt_update_client_001',
    });
    assert.equal(returned, 'evt_update_client_001');
    assert.deepEqual(port.last().sent[0], {
      type: 'session.update',
      event_id: 'evt_update_client_001',
      session: {
        model: 'qwen-audio-realtime',
        delegation: { type: 'client' },
        voice: '星悦',
        tts: { system_prompt: '请用清晰自然的女声说话' },
        tools: [],
      },
    });
    session.close();
  });

  it('passes through context configuration, including empty objects', async () => {
    for (const context of [{}, { compaction: { enabled: false, mode: 'local' } }]) {
      const session = await wireSession({
        model: 'audio-live',
        delegation: { type: 'none' },
        context,
        eventId: 'configure_context_1',
      });
      assert.deepEqual(session, {
        model: 'audio-live',
        delegation: { type: 'none' },
        context,
      });
    }
  });

  it('merges parameters passthrough without touching typed fields', async () => {
    const session = await wireSession({
      model: 'audio-live',
      delegation: { type: 'none' },
      parameters: { future_field: 1, another_new_field: { nested: true } },
    });
    assert.deepEqual(session, {
      model: 'audio-live',
      delegation: { type: 'none' },
      future_field: 1,
      another_new_field: { nested: true },
    });
  });

  it('an empty parameters object merges nothing', async () => {
    const session = await wireSession({
      model: 'audio-live',
      delegation: { type: 'none' },
      parameters: {},
    });
    assert.deepEqual(session, { model: 'audio-live', delegation: { type: 'none' } });
  });

  it('parameters cannot shadow typed session fields', async () => {
    for (const parameters of [
      { model: 'other' },
      { delegation: { type: 'client' } },
      { instructions: 'x', context: {} },
    ]) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      await assert.rejects(
        async () =>
          session.updateSession({
            model: 'audio-live',
            delegation: { type: 'none' },
            parameters,
          }),
        (err: unknown) =>
          kindOf(err) === 'invalid_request' &&
          /parameters cannot override/.test((err as DashScopeError).message),
      );
      assert.equal(port.last().sent.length, 0);
      session.close();
    }
  });

  it('lists every shadowed field in sorted order', async () => {
    const session = await open();
    await assert.rejects(
      async () =>
        session.updateSession({
          model: 'audio-live',
          delegation: { type: 'none' },
          parameters: { voice: 'x', instructions: 'y', context: {} },
        }),
      (err: unknown) =>
        /context, instructions, voice/.test((err as DashScopeError).message),
    );
    session.close();
  });

  it('rejects non-object parameters', async () => {
    for (const parameters of ['duplex', 1, []]) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      await assert.rejects(
        async () =>
          session.updateSession({
            model: 'audio-live',
            delegation: { type: 'none' },
            parameters: parameters as unknown as Record<string, unknown>,
          }),
        (err: unknown) =>
          kindOf(err) === 'invalid_request' &&
          /parameters must be an object/.test((err as DashScopeError).message),
      );
      assert.equal(port.last().sent.length, 0);
      session.close();
    }
  });

  it('passes through responses delegation configuration', async () => {
    const delegation = {
      type: 'responses',
      responses: {
        model: 'qwen3.8-max',
        instructions: 'be brief',
        tools: [{ type: 'web_search' }],
        metadata: { purpose: 'travel' },
      },
    };
    const session = await wireSession({ model: 'audio-live', delegation });
    assert.deepEqual(session, { model: 'audio-live', delegation });
  });

  it('requires model and delegation', async () => {
    for (const input of [
      {},
      { model: 'audio-live' },
      { delegation: { type: 'client' } },
    ]) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      await assert.rejects(
        async () => session.updateSession(input as unknown as LiveUpdateSessionInput),
        (err: unknown) => kindOf(err) === 'invalid_request',
      );
      assert.equal(port.last().sent.length, 0);
      session.close();
    }
  });

  it('omits unset fields and preserves explicit values', async () => {
    for (const kind of ['client', 'none']) {
      for (const options of [
        {},
        { instructions: '', tools: [] },
        { turnDetection: null },
        { transport: { type: 'aoq', aoq: { ws_audio: false } } },
        { inputAudioFormat: 'pcm', outputAudioFormat: 'pcm' },
      ]) {
        const session = await wireSession({
          model: 'audio-live',
          delegation: { type: kind },
          ...options,
        });
        const wireOptions: Record<string, unknown> = {};
        if ('instructions' in options) wireOptions['instructions'] = '';
        if ('tools' in options) wireOptions['tools'] = [];
        if ('turnDetection' in options) wireOptions['turn_detection'] = null;
        if ('transport' in options) {
          wireOptions['transport'] = { type: 'aoq', aoq: { ws_audio: false } };
        }
        if ('inputAudioFormat' in options) {
          wireOptions['input_audio_format'] = 'pcm';
          wireOptions['output_audio_format'] = 'pcm';
        }
        assert.deepEqual(session, {
          model: 'audio-live',
          delegation: { type: kind },
          ...wireOptions,
        });
      }
    }
  });

  it('preserves an explicit null input_audio_transcription', async () => {
    const session = await wireSession({
      model: 'audio-live',
      delegation: { type: 'none' },
      inputAudioTranscription: null,
    });
    assert.deepEqual(session, {
      model: 'audio-live',
      delegation: { type: 'none' },
      input_audio_transcription: null,
    });
  });

  it('rejects structurally invalid delegation', async () => {
    const invalid = [
      null,
      {},
      { responses: { model: 'qwen3.8-max' } },
      { type: 'delegate' },
      { type: 'client', responses: { model: 'qwen3.8-max' } },
      { type: 'none', responses: {} },
      { type: 'responses' },
      { type: 'responses', responses: null },
      { type: 'responses', responses: {} },
      { type: 'responses', responses: { model: '' } },
      { type: 'responses', responses: { model: '   ' } },
      { type: 'responses', responses: { model: null } },
      { type: 'responses', responses: { model: 123 } },
    ];
    for (const delegation of invalid) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      await assert.rejects(
        async () =>
          session.updateSession({
            model: 'audio-live',
            delegation: delegation as unknown as Record<string, unknown>,
          }),
        (err: unknown) =>
          kindOf(err) === 'invalid_request' &&
          /delegation/.test((err as DashScopeError).message),
      );
      assert.equal(port.last().sent.length, 0);
      session.close();
    }
  });

  it('rejects native realtime audio formats', async () => {
    for (const field of ['inputAudioFormat', 'outputAudioFormat']) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      await assert.rejects(
        async () =>
          session.updateSession({
            model: 'audio-live',
            delegation: { type: 'client' },
            [field]: 'pcm16',
          }),
        (err: unknown) =>
          kindOf(err) === 'invalid_request' && /pcm/.test((err as DashScopeError).message),
      );
      assert.equal(port.last().sent.length, 0);
      session.close();
    }
  });
});

describe('resources/audio/live appendAudio', () => {
  it('encodes raw bytes and passes base64 through', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.appendAudio(new Uint8Array([0x00, 0x01]));
    await session.appendAudio('AAAAAA==');
    assert.deepEqual(port.last().sent.map(({ event_id: _id, ...rest }) => rest), [
      { type: 'session.input_audio.append', audio: 'AAE=' },
      { type: 'session.input_audio.append', audio: 'AAAAAA==' },
    ]);
    session.close();
  });

  it('rejects empty, odd-length and invalid base64 audio', async () => {
    for (const audio of [
      new Uint8Array(0),
      new Uint8Array([0]),
      '',
      'AAEC',
      'not base64',
    ]) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      await assert.rejects(
        async () => session.appendAudio(audio),
        (err: unknown) => kindOf(err) === 'invalid_request',
      );
      assert.equal(port.last().sent.length, 0);
      // Validation failures leave the session usable.
      await session.appendAudio('AAE=');
      assert.equal(port.last().sent.length, 1);
      session.close();
    }
  });

  it('rejects non-string non-bytes input', async () => {
    const session = await open();
    await assert.rejects(
      async () => session.appendAudio(42 as unknown as string),
      (err: unknown) => kindOf(err) === 'invalid_request',
    );
    session.close();
  });
});

describe('resources/audio/live task append helpers', () => {
  it('mute and unmute send the wire events', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.muteInputAudio();
    await session.unmuteInputAudio();
    assert.deepEqual(port.last().sent.map(({ event_id: _id, ...rest }) => rest), [
      { type: 'session.input_audio.mute' },
      { type: 'session.input_audio.unmute' },
    ]);
    session.close();
  });

  it('append_instruction carries delegation, task and window', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.appendInstruction('请总结', {
      delegationId: 'd-1',
      taskId: 't-1',
      startMs: 1200,
      endMs: 1400,
    });
    assert.deepEqual(lastSent(port), {
      type: 'session.instruction.append',
      content: '请总结',
      delegation_id: 'd-1',
      task_id: 't-1',
      start_ms: 1200,
      end_ms: 1400,
    });
    session.close();
  });

  it('append_thinking has no task_id', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.appendThinking('正在检索', { delegationId: 'd-1' });
    assert.deepEqual(lastSent(port), {
      type: 'session.thinking.append',
      content: '正在检索',
      delegation_id: 'd-1',
    });
    session.close();
  });

  it('append_commentary sends plain user text without delegation', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.appendCommentary({ content: '你好' });
    assert.deepEqual(lastSent(port), {
      type: 'session.commentary.append',
      content: '你好',
    });
    session.close();
  });

  it('append_commentary keeps empty content and omits unset content', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.appendCommentary({ content: '' });
    assert.deepEqual(lastSent(port), { type: 'session.commentary.append', content: '' });
    await session.appendCommentary();
    assert.deepEqual(lastSent(port), { type: 'session.commentary.append' });
    session.close();
  });

  it('append_commentary reports a client-task error with delegation', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.appendCommentary({
      delegationId: 'd-1',
      error: { code: 'tool_failed', message: 'boom' },
    });
    assert.deepEqual(lastSent(port), {
      type: 'session.commentary.append',
      delegation_id: 'd-1',
      error: { code: 'tool_failed', message: 'boom' },
    });
    session.close();
  });

  it('error requires a delegation_id', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await assert.rejects(
      async () => session.appendCommentary({ error: { code: 'x' } }),
      (err: unknown) =>
        kindOf(err) === 'invalid_request' &&
        /require a delegation_id/.test((err as DashScopeError).message),
    );
    assert.equal(port.last().sent.length, 0);
    session.close();
  });

  it('instruction and thinking require a nonempty delegation_id', async () => {
    for (const delegationId of [undefined, null, '']) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      const input = { delegationId: delegationId as unknown as string };
      await assert.rejects(
        async () => session.appendInstruction('x', input),
        (err: unknown) =>
          kindOf(err) === 'invalid_request' &&
          /delegation_id/.test((err as DashScopeError).message),
      );
      await assert.rejects(
        async () => session.appendThinking('x', input),
        (err: unknown) => kindOf(err) === 'invalid_request',
      );
      assert.equal(port.last().sent.length, 0);
      session.close();
    }
  });

  it('commentary with a blank delegation_id is rejected', async () => {
    const session = await open();
    await assert.rejects(
      async () => session.appendCommentary({ content: 'x', delegationId: '' }),
      (err: unknown) =>
        kindOf(err) === 'invalid_request' &&
        /delegation_id/.test((err as DashScopeError).message),
    );
    session.close();
  });

  it('validates the millisecond window matrix', async () => {
    const cases: [number | undefined, number | undefined, RegExp][] = [
      [1200, undefined, /together/],
      [undefined, 1400, /together/],
      [-1, 1400, /non-negative/],
      [1400, 1200, /end_ms must be >=/],
      [Number.NaN, 1400, /finite/],
      [Number.POSITIVE_INFINITY, 1400, /finite/],
      [false as unknown as number, 1400, /finite/],
    ];
    for (const [startMs, endMs, pattern] of cases) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      const input: LiveCommentaryInput = { delegationId: 'd-1' };
      if (startMs !== undefined) input.startMs = startMs;
      if (endMs !== undefined) input.endMs = endMs;
      await assert.rejects(
        async () => session.appendCommentary(input),
        (err: unknown) =>
          kindOf(err) === 'invalid_request' && pattern.test((err as DashScopeError).message),
      );
      assert.equal(port.last().sent.length, 0);
      session.close();
    }
  });

  it('a valid window rides on commentary', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.appendCommentary({
      content: 'x',
      delegationId: 'd-1',
      startMs: 0,
      endMs: 0,
    });
    assert.deepEqual(lastSent(port), {
      type: 'session.commentary.append',
      content: 'x',
      delegation_id: 'd-1',
      start_ms: 0,
      end_ms: 0,
    });
    session.close();
  });
});

describe('resources/audio/live item and response senders', () => {
  it('create_session_item omits or keeps the item', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.createSessionItem();
    assert.deepEqual(lastSent(port), { type: 'session.item.create' });
    await session.createSessionItem({});
    assert.deepEqual(lastSent(port), { type: 'session.item.create', item: {} });
    session.close();
  });

  it('submit_function_output serializes non-string output', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.submitFunctionOutput('call_1', { online: true });
    assert.deepEqual(lastSent(port), {
      type: 'session.item.create',
      item: {
        type: 'function_call_output',
        call_id: 'call_1',
        // Node JSON.stringify emits compact JSON (anchor json.dumps spaces).
        output: '{"online":true}',
      },
    });
    await session.submitFunctionOutput('call_2', 'plain text');
    const payload = lastSent(port);
    const item = payload['item'] as Record<string, unknown>;
    assert.equal(item['output'], 'plain text');
    await session.submitFunctionOutput('call_3', { text: '你好' });
    const unicode = (lastSent(port)['item'] as Record<string, unknown>)['output'];
    assert.equal(unicode, '{"text":"你好"}');
    session.close();
  });

  it('submit_function_output maps undefined to null and rejects unserializable output', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.submitFunctionOutput('call_1', undefined);
    const item = lastSent(port)['item'] as Record<string, unknown>;
    assert.equal(item['output'], 'null');
    const circular: Record<string, unknown> = {};
    circular['self'] = circular;
    await assert.rejects(
      async () => session.submitFunctionOutput('call_2', circular),
      (err: unknown) => kindOf(err) === 'invalid_request',
    );
    session.close();
  });

  it('create_response_item buffers the item', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.createResponseItem({ type: 'message', content: 'hi' });
    assert.deepEqual(lastSent(port), {
      type: 'response.item.create',
      item: { type: 'message', content: 'hi' },
    });
    session.close();
  });

  it('create_response omits a null response and keeps an explicit one', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.createResponse();
    assert.deepEqual(lastSent(port), { type: 'response.create' });
    await session.createResponse(null);
    assert.deepEqual(lastSent(port), { type: 'response.create' });
    await session.createResponse({ instructions: 'be brief' });
    assert.deepEqual(lastSent(port), {
      type: 'response.create',
      response: { instructions: 'be brief' },
    });
    session.close();
  });
});

describe('resources/audio/live event_id contract', () => {
  const senders: [string, (s: LiveSession, eventId?: string) => Promise<string>][] = [
    ['updateSession', (s, id) => s.updateSession({ model: 'm', delegation: { type: 'none' }, eventId: id })],
    ['appendAudio', (s, id) => s.appendAudio('AAE=', id)],
    ['muteInputAudio', (s, id) => s.muteInputAudio(id)],
    ['unmuteInputAudio', (s, id) => s.unmuteInputAudio(id)],
    ['appendInstruction', (s, id) => s.appendInstruction('x', { delegationId: 'd', eventId: id })],
    ['appendThinking', (s, id) => s.appendThinking('x', { delegationId: 'd', eventId: id })],
    ['appendCommentary', (s, id) => s.appendCommentary({ content: 'x', eventId: id })],
    ['createSessionItem', (s, id) => s.createSessionItem(undefined, id)],
    ['submitFunctionOutput', (s, id) => s.submitFunctionOutput('c', 'o', id)],
    ['createResponseItem', (s, id) => s.createResponseItem({}, id)],
    ['createResponse', (s, id) => s.createResponse(undefined, id)],
    ['endSession', (s, id) => s.endSession(id)],
  ];

  for (const [name, send] of senders) {
    it(`${name} returns the generated or supplied event_id`, async () => {
      const port = new FakeRawWsPort();
      const session = await open(port);
      const generated = await send(session);
      assert.match(generated, /^event_[0-9a-f]{32}$/);
      assert.equal(port.last().sent[0]?.['event_id'], generated);
      session.close();

      const port2 = new FakeRawWsPort();
      const session2 = await open(port2);
      const supplied = await send(session2, 'client_event_001');
      assert.equal(supplied, 'client_event_001');
      assert.equal(port2.last().sent[0]?.['event_id'], 'client_event_001');
      session2.close();
    });
  }

  it('repeated end_session returns the original id without resending', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    const first = await session.endSession('close_1');
    const second = await session.endSession('close_2');
    assert.equal(first, 'close_1');
    assert.equal(second, 'close_1');
    assert.equal(port.last().sent.length, 1);
    session.close();
  });
});