import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildChatRequest,
  parseCompletion,
  parseChunk,
  isTerminalChunk,
  NATIVE_CHAT_PATH,
  NATIVE_MULTIMODAL_PATH,
} from '../../src/protocols/native/codec.js';
import type { ChatCompletionCreateInput } from '../../src/protocols/chatContract.js';
import { isDashScopeError } from '../../src/core/errors.js';

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      join(__dirname, '../contracts/fixtures/native', name),
      'utf8',
    ),
  );
}

function input(
  overrides: Partial<ChatCompletionCreateInput> = {},
): ChatCompletionCreateInput {
  return {
    model: 'qwen-plus',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  };
}

function expectKind(fn: () => unknown, kind: string): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(isDashScopeError(err), `expected DashScopeError, got ${err}`);
    assert.equal(err.kind, kind);
    return true;
  });
}

describe('protocols/native buildChatRequest', () => {
  it('builds the text-generation body with result_format=message', () => {
    const request = buildChatRequest(input(), false);
    assert.equal(request.path, NATIVE_CHAT_PATH);
    assert.deepEqual(request.headers, {});
    assert.deepEqual(request.body, {
      model: 'qwen-plus',
      input: { messages: [{ role: 'user', content: 'hi' }] },
      parameters: { result_format: 'message' },
    });
  });

  it('adds incremental_output and the SSE header for streaming', () => {
    const request = buildChatRequest(input(), true);
    assert.deepEqual(request.headers, { 'X-DashScope-SSE': 'enable' });
    assert.deepEqual(request.body['parameters'], {
      result_format: 'message',
      incremental_output: true,
    });
  });

  it('maps camelCase parameters to snake_case, skipping absent values', () => {
    const request = buildChatRequest(
      input({
        temperature: 0.7,
        topP: 0.9,
        topK: 20,
        maxTokens: 1024,
        stop: ['END'],
        seed: 42,
        repetitionPenalty: 1.1,
        presencePenalty: 0.5,
        enableThinking: true,
        thinkingBudget: 4096,
        responseFormat: { type: 'json_object' },
        n: 2,
        logprobs: true,
        topLogprobs: 3,
        enableSearch: true,
        searchOptions: { forced_search: true },
        parallelToolCalls: false,
        toolChoice: 'auto',
      }),
      false,
    );
    assert.deepEqual(request.body['parameters'], {
      result_format: 'message',
      temperature: 0.7,
      top_p: 0.9,
      max_tokens: 1024,
      stop: ['END'],
      seed: 42,
      repetition_penalty: 1.1,
      presence_penalty: 0.5,
      enable_thinking: true,
      response_format: { type: 'json_object' },
      top_k: 20,
      tool_choice: 'auto',
      n: 2,
      logprobs: true,
      top_logprobs: 3,
      thinking_budget: 4096,
      enable_search: true,
      search_options: { forced_search: true },
      parallel_tool_calls: false,
    });
  });

  it('merges extraParameters last, able to override defaults', () => {
    const request = buildChatRequest(
      input({ extraParameters: { result_format: 'text', custom_flag: 1 } }),
      true,
    );
    const parameters = request.body['parameters'] as Record<string, unknown>;
    assert.equal(parameters['result_format'], 'text');
    assert.equal(parameters['custom_flag'], 1);
    assert.equal(parameters['incremental_output'], true);
  });

  it('translates tools and tool calls to wire shape', () => {
    const request = buildChatRequest(
      input({
        tools: [
          {
            type: 'function',
            function: {
              name: 'get_weather',
              description: 'Get weather',
              parameters: { type: 'object', properties: {} },
            },
          },
        ],
        messages: [
          { role: 'user', content: 'weather?' },
          {
            role: 'assistant',
            content: null,
            toolCalls: [
              {
                id: 'call-1',
                type: 'function',
                function: { name: 'get_weather', arguments: '{"city":"BJ"}' },
              },
            ],
          },
          { role: 'tool', content: 'sunny', toolCallId: 'call-1' },
        ],
      }),
      false,
    );
    const parameters = request.body['parameters'] as Record<string, unknown>;
    assert.deepEqual(parameters['tools'], [
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get weather',
          parameters: { type: 'object', properties: {} },
        },
      },
    ]);
    const messages = (request.body['input'] as Record<string, unknown>)[
      'messages'
    ] as Array<Record<string, unknown>>;
    assert.deepEqual(messages[1], {
      role: 'assistant',
      content: null,
      tool_calls: [
        {
          type: 'function',
          function: { name: 'get_weather', arguments: '{"city":"BJ"}' },
          id: 'call-1',
        },
      ],
    });
    assert.equal(messages[2]!['tool_call_id'], 'call-1');
  });

  it('routes media parts to the multimodal endpoint', () => {
    const request = buildChatRequest(
      input({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'what is this?' },
              { type: 'image', url: 'https://example.com/a.png', minPixels: 100, maxPixels: 2000 },
            ],
          },
        ],
      }),
      false,
    );
    assert.equal(request.path, NATIVE_MULTIMODAL_PATH);
    const messages = (request.body['input'] as Record<string, unknown>)[
      'messages'
    ] as Array<Record<string, unknown>>;
    assert.deepEqual(messages[0]!['content'], [
      { text: 'what is this?' },
      { image: 'https://example.com/a.png', min_pixels: 100, max_pixels: 2000 },
    ]);
  });

  it('keeps pure-text parts on the text endpoint', () => {
    const request = buildChatRequest(
      input({
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      }),
      false,
    );
    assert.equal(request.path, NATIVE_CHAT_PATH);
  });

  it('translates audio data URIs, video frames and cache_control', () => {
    const request = buildChatRequest(
      input({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'audio', data: 'QUJD', format: 'wav' },
              { type: 'video', frames: ['f1', 'f2'], fps: 2 },
              { type: 'text', text: 'cached', cacheControl: { type: 'ephemeral' } },
            ],
          },
        ],
      }),
      false,
    );
    const messages = (request.body['input'] as Record<string, unknown>)[
      'messages'
    ] as Array<Record<string, unknown>>;
    assert.deepEqual(messages[0]!['content'], [
      { audio: 'data:audio/wav;base64,QUJD' },
      { video: ['f1', 'f2'], fps: 2 },
      { text: 'cached', cache_control: { type: 'ephemeral' } },
    ]);
  });

  it('rejects invalid local input as invalid_request', () => {
    expectKind(() => buildChatRequest(input({ model: '' }), false), 'invalid_request');
    expectKind(() => buildChatRequest(input({ messages: [] }), false), 'invalid_request');
    expectKind(
      () => buildChatRequest(input({ messages: [{ role: '', content: 'x' }] }), false),
      'invalid_request',
    );
    expectKind(
      () =>
        buildChatRequest(
          input({ messages: [{ role: 'user', content: [{ type: 'audio', data: 'QUJD' }] }] }),
          false,
        ),
      'invalid_request',
    );
    expectKind(
      () =>
        buildChatRequest(
          input({ messages: [{ role: 'user', content: [{ type: 'video' }] }] }),
          false,
        ),
      'invalid_request',
    );
  });
});

describe('protocols/native parseCompletion', () => {
  it('parses the anchor completion fixture into camelCase DTOs', () => {
    const completion = parseCompletion(fixture('completion.json'));
    assert.equal(completion.requestId, 'req-1');
    assert.equal(completion.choices.length, 1);
    const choice = completion.choices[0]!;
    assert.equal(choice.index, 0);
    assert.equal(choice.finishReason, 'stop');
    assert.equal(choice.message.role, 'assistant');
    assert.equal(choice.message.content, 'Hello! How can I help you today?');
    assert.equal(choice.message.reasoningContent, 'The user greeted me.');
    assert.deepEqual(completion.usage, {
      inputTokens: 5,
      outputTokens: 3,
      totalTokens: 8,
    });
  });

  it('raises service for HTTP-200 business rejections', () => {
    assert.throws(
      () => parseCompletion(fixture('business-error.json')),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidParameter');
        assert.equal(err.requestId, 'req-b');
        return true;
      },
    );
  });

  it('falls back to output.text when choices are absent', () => {
    const completion = parseCompletion(fixture('text-fallback.json'));
    assert.equal(completion.choices[0]!.message.content, 'legacy text format');
    assert.equal(completion.choices[0]!.finishReason, 'stop');
  });

  it('flattens list-form text and keeps media parts; passes extra usage keys', () => {
    const completion = parseCompletion(fixture('multimodal-completion.json'));
    const message = completion.choices[0]!.message;
    assert.equal(message.content, 'Here is the image. Enjoy!');
    assert.deepEqual(message.contentParts, [
      { image: 'https://example.com/generated.png' },
    ]);
    assert.equal(completion.usage!['image_count'], 1);
    assert.equal(completion.usage!.inputTokens, 10);
  });

  it('keeps empty text parts as text, not media', () => {
    const completion = parseCompletion({
      output: {
        choices: [
          { finish_reason: 'stop', message: { role: 'assistant', content: [{ text: '' }] } },
        ],
      },
    });
    const message = completion.choices[0]!.message;
    assert.equal(message.content, '');
    assert.equal(message.contentParts, undefined);
  });

  it('raises protocol for malformed key fields', () => {
    expectKind(() => parseCompletion('not an object'), 'protocol');
    expectKind(() => parseCompletion({ output: { choices: 'drifted' } }), 'protocol');
    expectKind(() => parseCompletion({ output: { choices: [{}] } }), 'protocol');
    expectKind(
      () => parseCompletion({ output: { choices: [{ message: { content: 42 } }] } }),
      'protocol',
    );
    expectKind(() => parseCompletion({ usage: 'drifted' }), 'protocol');
  });

  it('tolerates a drifted output and unknown fields', () => {
    const completion = parseCompletion({
      output: 'drifted',
      request_id: 'req-x',
      future_field: { nested: true },
    });
    assert.deepEqual(completion.choices, []);
    assert.equal(completion.requestId, 'req-x');
  });
});

describe('protocols/native parseChunk', () => {
  it('renames message to delta and keeps intermediate finish_reason', () => {
    const chunk = parseChunk(fixture('chunk-first.json'));
    assert.equal(chunk.choices[0]!.delta.content, 'Hel');
    assert.equal(chunk.choices[0]!.finishReason, 'null');
    assert.equal(isTerminalChunk(chunk), false);
  });

  it('detects terminal evidence on the final chunk', () => {
    const chunk = parseChunk(fixture('chunk-last.json'));
    assert.equal(chunk.choices[0]!.delta.content, 'lo!');
    assert.equal(chunk.choices[0]!.finishReason, 'stop');
    assert.equal(chunk.usage!.totalTokens, 8);
    assert.equal(isTerminalChunk(chunk), true);
  });

  it('treats JSON null finish_reason as no evidence', () => {
    const chunk = parseChunk({
      output: { choices: [{ finish_reason: null, message: { content: 'x' } }] },
    });
    assert.equal(chunk.choices[0]!.finishReason, undefined);
    assert.equal(isTerminalChunk(chunk), false);
  });

  it('raises service for in-stream error frames', () => {
    assert.throws(
      () => parseChunk(fixture('error-frame.json')),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'Throttling');
        assert.equal(err.requestId, 'req-e');
        return true;
      },
    );
  });

  it('parses native cumulative tool-call snapshots (no index)', () => {
    const chunk = parseChunk({
      output: {
        choices: [
          {
            finish_reason: 'null',
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'call-1',
                  type: 'function',
                  function: { name: 'get_weather', arguments: '{"city":' },
                },
              ],
            },
          },
        ],
      },
    });
    const calls = chunk.choices[0]!.delta.toolCalls!;
    assert.equal(calls[0]!.id, 'call-1');
    assert.equal(calls[0]!.function.name, 'get_weather');
    assert.equal(calls[0]!.function.arguments, '{"city":');
    assert.equal(calls[0]!.index, undefined);
  });
});