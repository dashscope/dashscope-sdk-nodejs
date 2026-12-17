import assert from 'node:assert/strict';
import type http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chat } from '../../src/resources/chat/index.js';
import { MultimodalChat } from '../../src/resources/multimodal/chat.js';
import { anthropicProtocol } from '../../src/protocols/anthropic/codec.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import type { ChatCompletionCreateInput } from '../../src/protocols/chatContract.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

function fixture(name: string): string {
  return JSON.stringify(
    JSON.parse(
      readFileSync(join(__dirname, '../contracts/fixtures/anthropic', name), 'utf8'),
    ),
  );
}

/** Anthropic SSE frames carry an event name; the payload is what matters. */
function sseEvents(name: string): string {
  const events = JSON.parse(
    readFileSync(join(__dirname, '../contracts/fixtures/anthropic', name), 'utf8'),
  ) as Array<{ type: string }>;
  return events
    .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    .join('');
}

function input<T extends Partial<ChatCompletionCreateInput> = Record<string, never>>(
  overrides?: T,
): Omit<ChatCompletionCreateInput, 'stream'> & T {
  return {
    model: 'qwen3-max',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  } as Omit<ChatCompletionCreateInput, 'stream'> & T;
}

describe('resources/chat on the anthropic protocol', () => {
  let server: TestServer;
  let client: HttpClient;
  let chat: Chat;
  let lastRequest: { url: string; headers: http.IncomingHttpHeaders; body: string } | undefined;
  let requestCount = 0;

  afterEach(async () => {
    client?.close();
    await server?.close();
  });

  async function setup(handler: http.RequestListener) {
    lastRequest = undefined;
    requestCount = 0;
    server = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        requestCount += 1;
        lastRequest = {
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        handler(req, res);
      });
    });
    client = new HttpClient(testConfig(server.url), {});
    chat = new Chat(client, anthropicProtocol);
  }

  it('posts to the anthropic messages endpoint with the version header', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(fixture('completion.json'));
    });
    const completion = await chat.completions.create(input());
    assert.equal(lastRequest!.url, '/apps/anthropic/v1/messages');
    assert.equal(lastRequest!.headers['anthropic-version'], '2023-06-01');
    assert.equal(lastRequest!.headers['authorization'], 'Bearer sk-test');
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.model, 'qwen3-max');
    assert.equal(body.max_tokens, 4096);
    assert.equal(body.input, undefined);
    assert.equal(body.parameters, undefined);
    assert.equal(completion.requestId, 'msg_fixture_01');
    assert.equal(completion.choices[0]!.message.content, 'Hello! How can I help you today?');
    assert.equal(completion.choices[0]!.finishReason, 'stop');
    assert.equal(completion.usage!.totalTokens, 14);
  });

  it('streams named SSE events and aggregates via getFinalMessage()', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sseEvents('stream-text.json'));
    });
    const stream = await chat.completions.create(input({ stream: true }));
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.stream, true);
    assert.equal(body.stream_options, undefined);
    const final = await stream.getFinalMessage();
    assert.equal(final.choices[0]!.message.content, 'Hello!');
    assert.equal(final.choices[0]!.finishReason, 'stop');
    assert.equal(final.usage!.totalTokens, 14);
    assert.equal(final.requestId, 'msg_stream_01');
  });

  it('aggregates thinking blocks and cumulative tool snapshots from a stream', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sseEvents('stream-tools-thinking.json'));
    });
    const stream = await chat.completions.create(input({ stream: true }));
    const final = await stream.getFinalMessage();
    const message = final.choices[0]!.message;
    assert.equal(final.choices[0]!.finishReason, 'tool_calls');
    assert.equal(message.reasoningContent, 'Let me check.');
    assert.deepEqual(message.reasoningBlocks, [
      { type: 'thinking', thinking: 'Let me check.', signature: 'sig-abc' },
      { type: 'redacted_thinking', data: 'redacted-payload' },
    ]);
    assert.deepEqual(message.toolCalls, [
      {
        id: 'toolu_01',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"Hangzhou"}' },
      },
    ]);
    assert.equal(final.usage!.totalTokens, 35);
  });

  it('incrementalOutput=false always merges client-side on this protocol', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sseEvents('stream-text.json'));
    });
    const stream = await chat.completions.create(
      input({ stream: true, incrementalOutput: false }),
    );
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.incremental_output, undefined);
    assert.equal(stream.cumulative, true);
    const contents: Array<string | null | undefined> = [];
    for await (const chunk of stream) {
      if (chunk.choices.length > 0 && chunk.choices[0]!.delta.content !== undefined) {
        contents.push(chunk.choices[0]!.delta.content);
      }
    }
    // The terminal message_delta frame also carries a choice, so the
    // cumulative snapshot repeats once on the finish frame.
    assert.deepEqual(contents, ['Hel', 'Hello!', 'Hello!']);
    const final = await stream.getFinalMessage();
    assert.equal(final.choices[0]!.message.content, 'Hello!');
  });

  it('raises service for an HTTP-200 in-band error envelope', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(fixture('error-frame.json'));
    });
    await assert.rejects(
      () => chat.completions.create(input()),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'overloaded_error');
        assert.equal(err.message, 'Overloaded');
        return true;
      },
    );
  });

  it('surfaces in-stream error events to the consumer as service errors', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        `event: error\ndata: ${fixture('error-frame.json')}\n\n`,
      );
    });
    const stream = await chat.completions.create(input({ stream: true }));
    await assert.rejects(
      async () => {
        for await (const chunk of stream) {
          void chunk;
        }
      },
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'overloaded_error');
        return true;
      },
    );
    await assert.rejects(() => stream.getFinalMessage());
  });

  it('extracts nested anthropic error envelopes from non-2xx responses', async () => {
    await setup((_req, res) => {
      res.writeHead(400);
      res.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: 'model not found' },
        }),
      );
    });
    await assert.rejects(
      () => chat.completions.create(input()),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'http');
        assert.equal(err.status, 400);
        assert.equal(err.code, 'invalid_request_error');
        assert.equal(err.message, 'model not found');
        return true;
      },
    );
  });

  it('routes multimodal image parts through the same messages endpoint', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(fixture('completion.json'));
    });
    const multimodal = new MultimodalChat(client, anthropicProtocol);
    await multimodal.create(
      input({
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'what is this?' },
              { type: 'image', url: 'https://x.test/a.png' },
            ],
          },
        ],
      }),
    );
    assert.equal(lastRequest!.url, '/apps/anthropic/v1/messages');
    const body = JSON.parse(lastRequest!.body);
    assert.deepEqual(body.messages[0].content[1], {
      type: 'image',
      source: { type: 'url', url: 'https://x.test/a.png' },
    });
  });

  it('rejects extraInput locally without sending a request', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(fixture('completion.json'));
    });
    const multimodal = new MultimodalChat(client, anthropicProtocol);
    await assert.rejects(
      () => multimodal.create({ ...input(), extraInput: { foo: 'bar' } }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        return true;
      },
    );
    assert.equal(requestCount, 0);
  });

  it('rejects unsupported canonical parameters before any network call', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(fixture('completion.json'));
    });
    await assert.rejects(
      () => chat.completions.create(input({ enableThinking: true })),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        assert.match(err.message, /not supported by protocol 'anthropic'/);
        return true;
      },
    );
    assert.equal(requestCount, 0);
  });

  it('never replays a chat POST on a retryable status', async () => {
    await setup((_req, res) => {
      res.writeHead(500);
      res.end(JSON.stringify({ error: { type: 'api_error', message: 'boom' } }));
    });
    await assert.rejects(
      () => chat.completions.create(input()),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'http');
        assert.equal(err.status, 500);
        return true;
      },
    );
    assert.equal(requestCount, 1);
  });
});