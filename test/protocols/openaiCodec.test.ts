import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  buildChatRequest,
  parseCompletion,
  parseChunk,
  openaiProtocol,
} from '../../src/protocols/openai/codec.js';
import type { ChatCompletionCreateInput } from '../../src/protocols/chatContract.js';
import { isDashScopeError } from '../../src/core/errors.js';

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(join(__dirname, '../contracts/fixtures/openai', name), 'utf8'),
  );
}

function input(overrides?: Partial<ChatCompletionCreateInput>): ChatCompletionCreateInput {
  return {
    model: 'qwen-plus',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  };
}

function expectInvalid(fn: () => unknown, match?: RegExp): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(isDashScopeError(err));
    assert.equal(err.kind, 'invalid_request');
    if (match) assert.match(err.message, match);
    return true;
  });
}

describe('protocols/openai buildChatRequest', () => {
  it('maps camelCase parameters to OpenAI wire keys', () => {
    const request = buildChatRequest(
      input({
        temperature: 0.5,
        topP: 0.9,
        maxTokens: 128,
        presencePenalty: 0.1,
        seed: 42,
        topK: 20,
        thinkingBudget: 1024,
        enableSearch: true,
        searchOptions: { forced_search: true },
      }),
      false,
    );
    assert.equal(request.path, '/chat/completions');
    const body = request.body as Record<string, unknown>;
    assert.equal(body['model'], 'qwen-plus');
    assert.equal(body['temperature'], 0.5);
    assert.equal(body['top_p'], 0.9);
    assert.equal(body['max_tokens'], 128);
    assert.equal(body['presence_penalty'], 0.1);
    assert.equal(body['seed'], 42);
    assert.equal(body['top_k'], 20);
    assert.equal(body['thinking_budget'], 1024);
    assert.equal(body['enable_search'], true);
    assert.deepEqual(body['search_options'], { forced_search: true });
    // No native envelope on this wire.
    assert.equal(body['input'], undefined);
    assert.equal(body['parameters'], undefined);
    assert.equal(body['stream'], undefined);
  });

  it('asks for usage in streams via stream_options', () => {
    const body = buildChatRequest(input(), true).body as Record<string, unknown>;
    assert.equal(body['stream'], true);
    assert.deepEqual(body['stream_options'], { include_usage: true });
  });

  it('translates tools and tool messages', () => {
    const body = buildChatRequest(
      input({
        messages: [
          {
            role: 'assistant',
            content: null,
            reasoningContent: 'prior turn reasoning',
            toolCalls: [
              { id: 'call_1', type: 'function', function: { name: 'f', arguments: '{}' } },
            ],
          },
          { role: 'tool', content: 'result', toolCallId: 'call_1' },
        ],
        tools: [
          {
            type: 'function',
            function: { name: 'f', description: 'd', parameters: { type: 'object' } },
          },
        ],
        toolChoice: 'auto',
      }),
      false,
    ).body as Record<string, unknown>;
    assert.deepEqual(body['tools'], [
      {
        type: 'function',
        function: { name: 'f', description: 'd', parameters: { type: 'object' } },
      },
    ]);
    assert.equal(body['tool_choice'], 'auto');
    const messages = body['messages'] as Array<Record<string, unknown>>;
    assert.equal(messages[0]!['reasoning_content'], 'prior turn reasoning');
    assert.deepEqual(messages[0]!['tool_calls'], [
      { id: 'call_1', type: 'function', function: { name: 'f', arguments: '{}' } },
    ]);
    assert.equal(messages[1]!['tool_call_id'], 'call_1');
  });

  it('translates media parts to the OpenAI shapes', () => {
    const body = buildChatRequest(
      input({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'describe' },
              { type: 'image', url: 'https://example.com/a.png', minPixels: 100 },
              { type: 'audio', data: 'https://example.com/a.wav', format: 'wav' },
              { type: 'video', url: 'https://example.com/v.mp4', fps: 2 },
            ],
          },
        ],
      }),
      false,
    ).body as Record<string, unknown>;
    const parts = (body['messages'] as Array<Record<string, unknown>>)[0]![
      'content'
    ] as Array<Record<string, unknown>>;
    assert.deepEqual(parts[0], { type: 'text', text: 'describe' });
    assert.deepEqual(parts[1], {
      type: 'image_url',
      image_url: { url: 'https://example.com/a.png' },
      min_pixels: 100,
    });
    assert.deepEqual(parts[2], {
      type: 'input_audio',
      input_audio: { data: 'https://example.com/a.wav', format: 'wav' },
    });
    assert.deepEqual(parts[3], {
      type: 'video_url',
      video_url: { url: 'https://example.com/v.mp4' },
      fps: 2,
    });
  });

  it('maps a video frame list to the video part', () => {
    const body = buildChatRequest(
      input({
        messages: [
          {
            role: 'user',
            content: [{ type: 'video', frames: ['https://a/1.png', 'https://a/2.png'] }],
          },
        ],
      }),
      false,
    ).body as Record<string, unknown>;
    const parts = (body['messages'] as Array<Record<string, unknown>>)[0]![
      'content'
    ] as Array<Record<string, unknown>>;
    assert.deepEqual(parts[0], {
      type: 'video',
      video: ['https://a/1.png', 'https://a/2.png'],
    });
  });

  it('passes non-OpenAI parameters through and applies extraParameters last', () => {
    const body = buildChatRequest(
      input({
        repetitionPenalty: 1.1,
        enableThinking: true,
        extraParameters: { temperature: 0.9, custom_flag: 'x' },
        temperature: 0.5,
      }),
      false,
    ).body as Record<string, unknown>;
    assert.equal(body['repetition_penalty'], 1.1);
    assert.equal(body['enable_thinking'], true);
    assert.equal(body['temperature'], 0.9);
    assert.equal(body['custom_flag'], 'x');
  });

  it('rejects empty messages, empty model and malformed media parts', () => {
    expectInvalid(() => buildChatRequest(input({ messages: [] }), false), /messages/);
    expectInvalid(() => buildChatRequest(input({ model: '' }), false), /model/);
    expectInvalid(
      () =>
        buildChatRequest(
          input({ messages: [{ role: 'user', content: [{ type: 'image' } as never] }] }),
          false,
        ),
      /url/,
    );
    expectInvalid(
      () =>
        buildChatRequest(
          input({ messages: [{ role: 'user', content: [{ type: 'audio' } as never] }] }),
          false,
        ),
      /audio/,
    );
  });
});

describe('protocols/openai response parsing', () => {
  it('parses a completion fixture into the canonical DTO', () => {
    const completion = parseCompletion(fixture('completion.json'));
    assert.equal(completion.requestId, 'chatcmpl-abc123');
    assert.equal(completion.model, 'qwen-plus');
    assert.equal(completion.choices[0]!.message.content, 'Hello! How can I help you today?');
    assert.equal(completion.choices[0]!.finishReason, 'stop');
    assert.deepEqual(completion.usage, {
      inputTokens: 5,
      outputTokens: 3,
      totalTokens: 8,
    });
  });

  it('prefers request_id over id and keeps the header id as fallback', () => {
    const payload = {
      ...(fixture('completion.json') as Record<string, unknown>),
      request_id: 'req-gw',
    };
    assert.equal(parseCompletion(payload).requestId, 'req-gw');
    const bare = { choices: [] };
    assert.equal(parseCompletion(bare, 'req-header').requestId, 'req-header');
  });

  it('derives totalTokens when the gateway omits it and passes detail keys through', () => {
    const completion = parseCompletion({
      choices: [],
      usage: {
        prompt_tokens: 2,
        completion_tokens: 3,
        prompt_tokens_details: { cached_tokens: 1 },
      },
    });
    assert.equal(completion.usage!.totalTokens, 5);
    assert.deepEqual(completion.usage!['prompt_tokens_details'], { cached_tokens: 1 });
    // A partial bag still derives a total: missing counters default to 0.
    const partial = parseCompletion({ choices: [], usage: { completion_tokens: 9 } });
    assert.equal(partial.usage!.inputTokens, 0);
    assert.equal(partial.usage!.totalTokens, 9);
  });

  it('parses chunk fixtures including the usage-only trailing frame', () => {
    const first = parseChunk(fixture('chunk-first.json'));
    assert.equal(first.choices[0]!.delta.content, 'Hel');
    assert.equal(first.choices[0]!.delta.role, 'assistant');
    assert.equal(first.choices[0]!.finishReason, undefined);
    assert.equal(openaiProtocol.isTerminalChunk(first), false);

    const last = parseChunk(fixture('chunk-last.json'));
    assert.equal(last.choices[0]!.delta.content, 'lo!');
    assert.equal(last.choices[0]!.finishReason, 'stop');
    assert.equal(openaiProtocol.isTerminalChunk(last), true);

    const usageFrame = parseChunk(fixture('chunk-usage.json'));
    assert.deepEqual(usageFrame.choices, []);
    assert.equal(usageFrame.usage!.totalTokens, 8);
  });

  it('raises service for HTTP-200 business rejections', () => {
    assert.throws(
      () => parseCompletion({ code: 'InvalidParameter', message: 'bad', request_id: 'req-b' }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidParameter');
        assert.equal(err.requestId, 'req-b');
        return true;
      },
    );
  });

  it('raises protocol for malformed choices', () => {
    assert.throws(
      () => parseCompletion({ choices: 'nope' }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
  });

  it('converts wire type drift into protocol errors on the non-streaming path', () => {
    assert.throws(
      () => parseCompletion({ choices: [], usage: { prompt_tokens: '12' } }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
  });

  it('accepts numeric business codes as service rejections', () => {
    assert.throws(
      () => parseCompletion({ code: 429, message: 'throttled' }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, '429');
        return true;
      },
    );
  });
});