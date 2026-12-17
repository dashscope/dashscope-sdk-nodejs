import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildChatRequest,
  parseCompletion,
  makeChunkParser,
  anthropicProtocol,
  ANTHROPIC_CHAT_PATH,
  ANTHROPIC_VERSION,
  DEFAULT_MAX_TOKENS,
} from '../../src/protocols/anthropic/codec.js';
import type {
  ChatCompletionCreateInput,
  ChatMessage,
  Tool,
} from '../../src/protocols/chatContract.js';
import { isDashScopeError } from '../../src/core/errors.js';

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(join(__dirname, '../contracts/fixtures/anthropic', name), 'utf8'),
  );
}

function input(
  overrides?: Partial<ChatCompletionCreateInput>,
): ChatCompletionCreateInput {
  return {
    model: 'qwen3-max',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  };
}

function build(overrides?: Partial<ChatCompletionCreateInput>, stream = false) {
  return buildChatRequest(input(overrides), stream);
}

function expectInvalidRequest(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(isDashScopeError(err));
    assert.equal(err.kind, 'invalid_request');
    assert.match(err.message, pattern);
    return true;
  });
}

function expectProtocol(fn: () => unknown, pattern: RegExp): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(isDashScopeError(err));
    assert.equal(err.kind, 'protocol');
    assert.match(err.message, pattern);
    return true;
  });
}

describe('protocols/anthropic buildChatRequest', () => {
  it('moves system messages into the system field (anchor conformance)', () => {
    const request = build({
      messages: [
        { role: 'system', content: 'You are helpful.' },
        { role: 'user', content: 'Hello' },
      ],
    });
    assert.equal(request.path, ANTHROPIC_CHAT_PATH);
    assert.deepEqual(request.headers, { 'anthropic-version': ANTHROPIC_VERSION });
    const body = request.body;
    assert.equal(body['system'], 'You are helpful.');
    assert.deepEqual(body['messages'], [{ role: 'user', content: 'Hello' }]);
    assert.equal(body['max_tokens'], DEFAULT_MAX_TOKENS);
  });

  it('joins multiple system messages with blank lines', () => {
    const body = build({
      messages: [
        { role: 'system', content: 'one' },
        { role: 'system', content: 'two' },
        { role: 'user', content: 'hi' },
      ],
    }).body;
    assert.equal(body['system'], 'one\n\ntwo');
  });

  it('keeps the block-list system form when a cache_control marker is present', () => {
    const body = build({
      messages: [
        {
          role: 'system',
          content: [
            { type: 'text', text: 'cached preamble', cacheControl: { type: 'ephemeral' } },
            { type: 'text', text: 'tail' },
          ],
        },
        { role: 'user', content: 'hi' },
      ],
    }).body;
    assert.deepEqual(body['system'], [
      { type: 'text', text: 'cached preamble', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'tail' },
    ]);
  });

  it('rejects non-text system parts', () => {
    expectInvalidRequest(
      () =>
        build({
          messages: [
            {
              role: 'system',
              content: [{ type: 'image', url: 'https://x.test/a.png' }],
            },
            { role: 'user', content: 'hi' },
          ],
        }),
      /system messages support text parts only/,
    );
  });

  it('translates assistant tool_calls and tool results (anchor conformance)', () => {
    const body = build({
      messages: [
        { role: 'user', content: 'Weather in Hangzhou?' },
        {
          role: 'assistant',
          content: 'Checking.',
          toolCalls: [
            {
              id: 'call_1',
              type: 'function',
              function: {
                name: 'get_weather',
                arguments: JSON.stringify({ city: 'Hangzhou' }),
              },
            },
          ],
        },
        { role: 'tool', toolCallId: 'call_1', content: 'sunny' },
      ],
    }).body;
    assert.deepEqual(body['messages'], [
      { role: 'user', content: 'Weather in Hangzhou?' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Checking.' },
          {
            type: 'tool_use',
            id: 'call_1',
            name: 'get_weather',
            input: { city: 'Hangzhou' },
          },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_1', content: 'sunny' },
        ],
      },
    ]);
    assert.equal('system' in body, false);
  });

  it('merges parallel tool results and a following user text into one user turn', () => {
    const body = build({
      messages: [
        {
          role: 'assistant',
          content: null,
          toolCalls: [
            { id: 'call_a', type: 'function', function: { name: 'f', arguments: '{}' } },
            { id: 'call_b', type: 'function', function: { name: 'g', arguments: '{}' } },
          ],
        },
        { role: 'tool', toolCallId: 'call_a', content: 'a' },
        { role: 'tool', toolCallId: 'call_b', content: 'b' },
        { role: 'user', content: 'continue' },
      ],
    }).body;
    assert.deepEqual(body['messages'], [
      {
        role: 'assistant',
        content: [
          { type: 'tool_use', id: 'call_a', name: 'f', input: {} },
          { type: 'tool_use', id: 'call_b', name: 'g', input: {} },
        ],
      },
      {
        role: 'user',
        content: [
          { type: 'tool_result', tool_use_id: 'call_a', content: 'a' },
          { type: 'tool_result', tool_use_id: 'call_b', content: 'b' },
          { type: 'text', text: 'continue' },
        ],
      },
    ]);
  });

  it('flushes pending tool results before an empty-content user turn', () => {
    const body = build({
      messages: [
        {
          role: 'assistant',
          content: null,
          toolCalls: [
            { id: 'call_a', type: 'function', function: { name: 'f', arguments: '{}' } },
          ],
        },
        { role: 'tool', toolCallId: 'call_a', content: 'a' },
        { role: 'user', content: '' },
      ],
    }).body;
    const messages = body['messages'] as Array<Record<string, unknown>>;
    assert.equal(messages.length, 3);
    assert.deepEqual(messages[1], {
      role: 'user',
      content: [{ type: 'tool_result', tool_use_id: 'call_a', content: 'a' }],
    });
    assert.deepEqual(messages[2], { role: 'user', content: '' });
  });

  it('keeps unparseable tool arguments recoverable as _raw', () => {
    const body = build({
      messages: [
        {
          role: 'assistant',
          content: null,
          toolCalls: [
            { id: 'c', type: 'function', function: { name: 'f', arguments: 'not json' } },
          ],
        },
      ],
    }).body;
    const messages = body['messages'] as Array<{ content: Array<Record<string, unknown>> }>;
    assert.deepEqual(messages[0]!.content[0]!['input'], { _raw: 'not json' });
  });

  it('translates wrapped and flat tools with a default input_schema', () => {
    const schema = { type: 'object', properties: { city: { type: 'string' } } };
    const body = build({
      tools: [
        {
          type: 'function',
          function: { name: 'get_weather', description: 'Get weather', parameters: schema },
        },
      ],
    }).body;
    assert.deepEqual(body['tools'], [
      { name: 'get_weather', input_schema: schema, description: 'Get weather' },
    ]);
    const flat = build({
      tools: [{ name: 'ping' } as unknown as Tool],
    }).body;
    assert.deepEqual(flat['tools'], [
      { name: 'ping', input_schema: { type: 'object', properties: {} } },
    ]);
    // An empty parameters bag is no schema (anchor falsy default).
    const emptySchema = build({
      tools: [{ type: 'function', function: { name: 'ping', parameters: {} } }],
    }).body;
    assert.deepEqual(emptySchema['tools'], [
      { name: 'ping', input_schema: { type: 'object', properties: {} } },
    ]);
    // Empty / null tool lists never reach the wire (anchor `if tools:`).
    assert.equal('tools' in build({ tools: [] }).body, false);
    assert.equal(
      'tools' in build({ tools: null as unknown as Tool[] }).body,
      false,
    );
    expectInvalidRequest(
      () => build({ tools: 'nope' as unknown as Tool[] }),
      /tools must be an array/,
    );
  });

  it('translates the canonical tool_choice matrix', () => {
    const cases: Array<[ChatCompletionCreateInput['toolChoice'], unknown]> = [
      ['auto', { type: 'auto' }],
      ['none', { type: 'none' }],
      ['required', { type: 'any' }],
      [
        { type: 'function', function: { name: 'get_weather' } },
        { type: 'tool', name: 'get_weather' },
      ],
      [
        { type: 'tool', name: 'get_weather' },
        { type: 'tool', name: 'get_weather' },
      ],
      [
        { type: 'any', disable_parallel_tool_use: true },
        { type: 'any', disable_parallel_tool_use: true },
      ],
    ];
    for (const [toolChoice, expected] of cases) {
      const body = build({ toolChoice }).body;
      assert.deepEqual(body['tool_choice'], expected);
    }
    assert.equal('tool_choice' in build().body, false);
  });

  it('rejects untranslatable tool_choice shapes and nameless function dicts', () => {
    expectInvalidRequest(
      () => build({ toolChoice: 'sometimes' as 'auto' }),
      /no Anthropic translation/,
    );
    expectInvalidRequest(
      () =>
        build({
          toolChoice: { type: 'function', function: { name: '' } },
        }),
      /function\.name/,
    );
  });

  it('translates tool_choice smuggled via extraParameters without mutating the caller', () => {
    const extraParameters = { tool_choice: 'required', metadata: { trace: 'test-only' } };
    const body = build({ toolChoice: 'auto', extraParameters }).body;
    // The hatch wins, but goes through the same translator first.
    assert.deepEqual(body['tool_choice'], { type: 'any' });
    assert.deepEqual(body['metadata'], { trace: 'test-only' });
    assert.equal(extraParameters.tool_choice, 'required');
  });

  it('rejects unsupported canonical parameters, directly and via extraParameters', () => {
    const direct: Array<Partial<ChatCompletionCreateInput>> = [
      { seed: 1 },
      { repetitionPenalty: 1.1 },
      { presencePenalty: 0.5 },
      { enableThinking: true },
      { responseFormat: { type: 'json_object' } },
      { n: 2 },
      { logprobs: true },
      { topLogprobs: 3 },
      { thinkingBudget: 1024 },
      { enableSearch: true },
      { searchOptions: {} },
      { parallelToolCalls: false },
    ];
    for (const overrides of direct) {
      expectInvalidRequest(() => build(overrides), /not supported by protocol 'anthropic'/);
    }
    expectInvalidRequest(
      () => build({ extraParameters: { seed: 1, metadata: {} } }),
      /seed/,
    );
    expectInvalidRequest(
      () => build({ enableThinking: true }),
      /thinking' object via extraParameters/,
    );
    // null is a placeholder, not a value (anchor `value is not None`):
    // full parameter bags with null entries pass.
    const bag = build({
      extraParameters: { seed: null, enable_thinking: null, metadata: {} },
    }).body;
    assert.deepEqual(bag['metadata'], {});
  });

  it('passes the native thinking object and other extras through verbatim', () => {
    const body = build({
      extraParameters: {
        thinking: { type: 'enabled', budget_tokens: 2048 },
        metadata: { user_id: 'u1' },
      },
    }).body;
    assert.deepEqual(body['thinking'], { type: 'enabled', budget_tokens: 2048 });
    assert.deepEqual(body['metadata'], { user_id: 'u1' });
  });

  it('maps sampling parameters, stop sequences and the stream flag', () => {
    const body = build(
      { temperature: 0.2, topP: 0.9, topK: 20, stop: 'END', maxTokens: 128 },
      true,
    ).body;
    assert.equal(body['temperature'], 0.2);
    assert.equal(body['top_p'], 0.9);
    assert.equal(body['top_k'], 20);
    assert.deepEqual(body['stop_sequences'], ['END']);
    assert.equal(body['max_tokens'], 128);
    assert.equal(body['stream'], true);
    assert.deepEqual(build({ stop: ['a', 'b'] }).body['stop_sequences'], ['a', 'b']);
    assert.equal('stream' in build().body, false);
  });

  it('translates image parts to url sources and rejects pixel hints / media parts', () => {
    const body = build({
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'what is this?' },
            { type: 'image', url: 'https://x.test/a.png', cacheControl: { type: 'ephemeral' } },
          ],
        },
      ],
    }).body;
    assert.deepEqual(body['messages'], [
      {
        role: 'user',
        content: [
          { type: 'text', text: 'what is this?' },
          {
            type: 'image',
            source: { type: 'url', url: 'https://x.test/a.png' },
            cache_control: { type: 'ephemeral' },
          },
        ],
      },
    ]);
    expectInvalidRequest(
      () =>
        build({
          messages: [
            { role: 'user', content: [{ type: 'image', url: 'https://x.test/a.png', minPixels: 100 }] },
          ],
        }),
      /pixel hints/,
    );
    expectInvalidRequest(
      () =>
        build({
          messages: [{ role: 'user', content: [{ type: 'audio', url: 'https://x.test/a.wav' }] }],
        }),
      /no Anthropic equivalent/,
    );
    expectInvalidRequest(
      () =>
        build({
          messages: [{ role: 'user', content: [{ type: 'video', url: 'https://x.test/a.mp4' }] }],
        }),
      /no Anthropic equivalent/,
    );
  });

  it('replays signed thinking blocks verbatim with precedence over the flat pair', () => {
    const blocks = [
      { type: 'thinking', thinking: 'prior', signature: 'sig-1' },
      { type: 'redacted_thinking', data: 'opaque' },
    ];
    const messages: ChatMessage[] = [
      {
        role: 'assistant',
        content: null,
        reasoningBlocks: blocks,
        reasoningContent: 'ignored when blocks exist',
        toolCalls: [
          { id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } },
        ],
      },
      { role: 'user', content: 'continue' },
    ];
    const wire = build({ messages }).body['messages'] as Array<{ content: unknown }>;
    assert.deepEqual(wire[0]!.content, [
      ...blocks,
      { type: 'tool_use', id: 'c', name: 'f', input: {} },
    ]);
    const flat = build({
      messages: [
        {
          role: 'assistant',
          content: 'answer',
          reasoningContent: 'thought',
          reasoningSignature: 'sig-2',
        },
        { role: 'user', content: 'next' },
      ],
    }).body['messages'] as Array<{ content: unknown }>;
    assert.deepEqual(flat[0]!.content, [
      { type: 'thinking', thinking: 'thought', signature: 'sig-2' },
      { type: 'text', text: 'answer' },
    ]);
    expectInvalidRequest(
      () =>
        build({
          messages: [
            { role: 'assistant', content: null, reasoningBlocks: 'nope' as unknown as [] },
          ],
        }),
      /reasoningBlocks must be a list of objects/,
    );
  });

  it('keeps image parts on assistant turns that carry tool calls', () => {
    const wire = build({
      messages: [
        {
          role: 'assistant',
          content: [{ type: 'image', url: 'https://x.test/a.png' }],
          toolCalls: [
            { id: 'c', type: 'function', function: { name: 'f', arguments: '{}' } },
          ],
        },
      ],
    }).body['messages'] as Array<{ content: Array<Record<string, unknown>> }>;
    assert.deepEqual(wire[0]!.content, [
      { type: 'image', source: { type: 'url', url: 'https://x.test/a.png' } },
      { type: 'tool_use', id: 'c', name: 'f', input: {} },
    ]);
  });

  it('validates model, messages and roles locally', () => {
    expectInvalidRequest(() => build({ model: '' }), /model/);
    expectInvalidRequest(() => build({ model: 42 as unknown as string }), /model/);
    expectInvalidRequest(() => build({ messages: [] }), /messages/);
    expectInvalidRequest(
      () => build({ messages: [{ role: '', content: 'x' }] }),
      /role/,
    );
  });

  it('honors an explicit path override', () => {
    const request = buildChatRequest(input(), false, { path: '/custom/messages' });
    assert.equal(request.path, '/custom/messages');
  });
});

describe('protocols/anthropic parseCompletion', () => {
  it('parses the text completion fixture with derived usage total', () => {
    const completion = parseCompletion(fixture('completion.json'));
    assert.equal(completion.requestId, 'msg_fixture_01');
    assert.equal(completion.model, 'qwen3-max');
    assert.equal(completion.choices.length, 1);
    assert.equal(completion.choices[0]!.finishReason, 'stop');
    assert.equal(completion.choices[0]!.message.role, 'assistant');
    assert.equal(
      completion.choices[0]!.message.content,
      'Hello! How can I help you today?',
    );
    assert.equal(completion.usage!.inputTokens, 5);
    assert.equal(completion.usage!.outputTokens, 9);
    assert.equal(completion.usage!.totalTokens, 14);
    assert.equal(completion.usage!['cache_read_input_tokens'], 0);
  });

  it('parses thinking, redacted thinking and tool_use blocks', () => {
    const completion = parseCompletion(fixture('completion-thinking.json'));
    const message = completion.choices[0]!.message;
    assert.equal(completion.choices[0]!.finishReason, 'tool_calls');
    assert.equal(message.content, 'Checking.');
    assert.equal(message.reasoningContent, 'Let me check the weather.');
    assert.deepEqual(message.reasoningBlocks, [
      { type: 'thinking', thinking: 'Let me check the weather.', signature: 'sig-abc' },
      { type: 'redacted_thinking', data: 'redacted-payload' },
    ]);
    // Exactly one signed thinking block → the flat signature is exposed.
    assert.equal(message.reasoningSignature, 'sig-abc');
    assert.deepEqual(message.toolCalls, [
      {
        id: 'toolu_01',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"Hangzhou"}' },
      },
    ]);
    assert.equal(completion.usage!.totalTokens, 35);
  });

  it('maps stop reasons and passes unknown ones through', () => {
    const base = fixture('completion.json') as Record<string, unknown>;
    for (const [stopReason, expected] of [
      ['end_turn', 'stop'],
      ['stop_sequence', 'stop'],
      ['tool_use', 'tool_calls'],
      ['max_tokens', 'length'],
      ['pause_turn', 'pause_turn'],
    ] as Array<[string, string]>) {
      const completion = parseCompletion({ ...base, stop_reason: stopReason });
      assert.equal(completion.choices[0]!.finishReason, expected);
    }
    const absent = parseCompletion({ ...base, stop_reason: null });
    assert.equal(absent.choices[0]!.finishReason, undefined);
  });

  it('leaves content null without text blocks and serializes empty tool input', () => {
    const completion = parseCompletion({
      id: 'm',
      content: [{ type: 'tool_use', id: 't', name: 'f', input: null }],
      stop_reason: 'tool_use',
    });
    assert.equal(completion.choices[0]!.message.content, null);
    assert.equal(completion.choices[0]!.message.toolCalls![0]!.function.arguments, '{}');
  });

  it('skips drifted block elements and rejects a non-list content', () => {
    const completion = parseCompletion({
      content: ['bare string', { type: 'text', text: 'ok' }],
    });
    assert.equal(completion.choices[0]!.message.content, 'ok');
    expectProtocol(() => parseCompletion({ content: 'not a list' }), /content/);
    expectProtocol(() => parseCompletion('not an object'), /object/);
  });

  it('rejects drifted usage shapes and omits an empty usage bag', () => {
    expectProtocol(
      () => parseCompletion({ content: [], usage: 'many' }),
      /usage/,
    );
    expectProtocol(
      () => parseCompletion({ content: [], usage: { input_tokens: 'many' } }),
      /input_tokens/,
    );
    const completion = parseCompletion({ content: [], usage: {} });
    assert.equal(completion.usage, undefined);
    // A partial bag still derives a total: missing counters default to 0.
    const partial = parseCompletion({ content: [], usage: { output_tokens: 9 } });
    assert.equal(partial.usage!.inputTokens, 0);
    assert.equal(partial.usage!.totalTokens, 9);
  });

  it('raises service for in-band error envelopes and gateway business codes', () => {
    assert.throws(
      () => parseCompletion(fixture('error-frame.json')),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'overloaded_error');
        assert.equal(err.message, 'Overloaded');
        return true;
      },
    );
    assert.throws(
      () => parseCompletion({ code: 'InvalidParameter', message: 'bad', request_id: 'r1' }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.requestId, 'r1');
        return true;
      },
    );
  });
});

describe('protocols/anthropic makeChunkParser', () => {
  function run(events: unknown[], requestId?: string) {
    const parse = makeChunkParser();
    const chunks = [];
    for (const event of events) {
      const chunk = parse(event, requestId);
      if (chunk !== undefined) {
        chunks.push(chunk);
      }
    }
    return chunks;
  }

  it('translates the text stream sequence, skipping control frames', () => {
    const events = fixture('stream-text.json') as unknown[];
    const chunks = run(events);
    // message_start + two text deltas + message_delta; ping / block
    // start(text) / block_stop / message_stop carry nothing.
    assert.equal(chunks.length, 4);
    assert.equal(chunks[0]!.requestId, 'msg_stream_01');
    assert.equal(chunks[0]!.model, 'qwen3-max');
    assert.deepEqual(chunks[0]!.choices, []);
    assert.equal(chunks[0]!.usage!.inputTokens, 5);
    assert.equal(chunks[0]!.usage!.totalTokens, 6);
    assert.equal(chunks[1]!.choices[0]!.delta.content, 'Hel');
    assert.equal(chunks[2]!.choices[0]!.delta.content, 'lo!');
    const last = chunks[3]!;
    assert.equal(last.choices[0]!.finishReason, 'stop');
    assert.equal(anthropicProtocol.isTerminalChunk(last), true);
    assert.equal(anthropicProtocol.isTerminalChunk(chunks[1]!), false);
    // Usage folds across events: input 5 (start) + output 9 (delta).
    assert.equal(last.usage!.inputTokens, 5);
    assert.equal(last.usage!.outputTokens, 9);
    assert.equal(last.usage!.totalTokens, 14);
  });

  it('accumulates thinking, signature, redacted blocks and tool JSON per stream', () => {
    const events = fixture('stream-tools-thinking.json') as unknown[];
    const chunks = run(events);
    const deltas = chunks.flatMap((chunk) => chunk.choices.map((c) => c.delta));
    const thinkingTexts = deltas
      .filter((d) => d.reasoningContent !== undefined)
      .map((d) => d.reasoningContent);
    assert.deepEqual(thinkingTexts, ['Let me ', 'check.']);
    const signatureDelta = deltas.find((d) => d.reasoningSignature !== undefined);
    assert.equal(signatureDelta!.reasoningSignature, 'sig-abc');
    assert.deepEqual(signatureDelta!.reasoningBlocks, [
      { type: 'thinking', thinking: 'Let me check.', signature: 'sig-abc' },
    ]);
    const redactedDelta = deltas.find(
      (d) =>
        d.reasoningBlocks !== undefined &&
        d.reasoningBlocks.some((b) => b['type'] === 'redacted_thinking'),
    );
    assert.deepEqual(redactedDelta!.reasoningBlocks, [
      { type: 'thinking', thinking: 'Let me check.', signature: 'sig-abc' },
      { type: 'redacted_thinking', data: 'redacted-payload' },
    ]);
    const toolSnapshots = deltas
      .filter((d) => d.toolCalls !== undefined)
      .map((d) => d.toolCalls![0]!.function.arguments);
    assert.deepEqual(toolSnapshots, ['', '{"city":', '{"city":"Hangzhou"}']);
    const lastTool = deltas.filter((d) => d.toolCalls !== undefined).at(-1);
    assert.equal(lastTool!.toolCalls![0]!.id, 'toolu_01');
    assert.equal(lastTool!.toolCalls![0]!.function.name, 'get_weather');
    const last = chunks.at(-1)!;
    assert.equal(last.choices[0]!.finishReason, 'tool_calls');
    assert.equal(last.usage!.inputTokens, 20);
    assert.equal(last.usage!.outputTokens, 15);
    assert.equal(last.usage!.totalTokens, 35);
  });

  it('keeps concurrent streams isolated', () => {
    const events = fixture('stream-tools-thinking.json') as unknown[];
    const a = makeChunkParser();
    const b = makeChunkParser();
    // Interleave two streams halfway; neither may see the other's state.
    const half = Math.floor(events.length / 2);
    for (let i = 0; i < events.length; i += 1) {
      a(events[i]);
      if (i < half) {
        b(events[i]);
      }
    }
    for (let i = half; i < events.length; i += 1) {
      b(events[i]);
    }
    const tailA = a(events[half - 1]);
    void tailA;
    const finalA = a({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } });
    const finalB = b({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 15 } });
    assert.equal(finalA!.usage!.totalTokens, 35);
    assert.equal(finalB!.usage!.totalTokens, 35);
  });

  it('raises service for in-stream error events', () => {
    const parse = makeChunkParser();
    assert.throws(
      () => parse(fixture('error-frame.json')),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'overloaded_error');
        return true;
      },
    );
  });

  it('skips unknown events and rejects malformed payloads', () => {
    const parse = makeChunkParser();
    assert.equal(parse({ type: 'ping' }), undefined);
    assert.equal(parse({ type: 'some_future_event' }), undefined);
    assert.equal(
      parse({ type: 'content_block_delta', index: 0, delta: { type: 'citations_delta' } }),
      undefined,
    );
    expectProtocol(() => parse('nope'), /object/);
    expectProtocol(() => parse({}), /type/);
    expectProtocol(
      () => parse({ type: 'message_delta', usage: 'many' }),
      /usage/,
    );
  });

  it('message_start and message_stop reset per-message accumulation', () => {
    const parse = makeChunkParser();
    parse({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 't1', name: 'f' },
    });
    parse({ type: 'message_stop' });
    const chunk = parse({
      type: 'content_block_start',
      index: 0,
      content_block: { type: 'tool_use', id: 't2', name: 'g' },
    });
    assert.deepEqual(chunk!.choices[0]!.delta.toolCalls, [
      { id: 't2', type: 'function', function: { name: 'g', arguments: '' } },
    ]);
  });

  it('falls back to the transport request id when events carry none', () => {
    const parse = makeChunkParser();
    const chunk = parse(
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'x' } },
      'req-transport',
    );
    assert.equal(chunk!.requestId, 'req-transport');
  });
});