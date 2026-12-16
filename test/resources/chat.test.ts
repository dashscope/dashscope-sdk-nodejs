import assert from 'node:assert/strict';
import type http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chat } from '../../src/resources/chat/index.js';
import { ChatStream } from '../../src/resources/chat/stream.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import type { ChatCompletionCreateInput } from '../../src/protocols/chatContract.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

function fixture(name: string): string {
  // Compact: SSE data fields must stay on a single line.
  return JSON.stringify(
    JSON.parse(
      readFileSync(join(__dirname, '../contracts/fixtures/native', name), 'utf8'),
    ),
  );
}

function sseFrame(payload: string, id?: number): string {
  return `${id !== undefined ? `id: ${id}\n` : ''}data: ${payload}\n\n`;
}

const STREAM_BODY =
  sseFrame(fixture('chunk-first.json'), 1) +
  sseFrame(fixture('chunk-last.json'), 2);

/** Preserves literal `stream` types so the create() overloads resolve. */
function input<T extends Partial<ChatCompletionCreateInput> = Record<string, never>>(
  overrides?: T,
): Omit<ChatCompletionCreateInput, 'stream'> & T {
  return {
    model: 'qwen-plus',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  } as Omit<ChatCompletionCreateInput, 'stream'> & T;
}

describe('resources/chat', () => {
  let server: TestServer;
  let client: HttpClient;
  let chat: Chat;
  let lastRequest: { url: string; headers: http.IncomingHttpHeaders; body: string } | undefined;

  afterEach(async () => {
    client?.close();
    await server?.close();
  });

  async function setup(handler: http.RequestListener) {
    server = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        lastRequest = {
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        };
        handler(req, res);
      });
    });
    client = new HttpClient(testConfig(server.url), {});
    chat = new Chat(client);
  }

  it('creates a non-streaming completion against the native endpoint', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'x-request-id': 'req-1' });
      res.end(fixture('completion.json'));
    });
    const completion = await chat.completions.create(input());
    assert.equal(completion.requestId, 'req-1');
    assert.equal(completion.choices[0]!.message.content, 'Hello! How can I help you today?');
    assert.equal(completion.usage!.totalTokens, 8);

    assert.equal(
      lastRequest!.url,
      '/api/v1/services/aigc/text-generation/generation',
    );
    assert.equal(lastRequest!.headers['x-dashscope-sse'], undefined);
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.parameters.result_format, 'message');
    assert.equal(body.parameters.incremental_output, undefined);
  });

  it('raises service for HTTP-200 business rejections', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(fixture('business-error.json'));
    });
    await assert.rejects(
      () => chat.completions.create(input()),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidParameter');
        return true;
      },
    );
  });

  it('raises service for numeric business codes on HTTP 200', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(JSON.stringify({ code: 429, message: 'throttled', request_id: 'req-n' }));
    });
    await assert.rejects(
      () => chat.completions.create(input()),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, '429');
        return true;
      },
    );
  });

  it('raises protocol for wire type drift in non-streaming completions', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          output: {
            choices: [
              { finish_reason: 'stop', message: { role: 'assistant', content: 'hi' } },
            ],
          },
          usage: { input_tokens: '5' },
        }),
      );
    });
    await assert.rejects(
      () => chat.completions.create(input()),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
  });

  it('streams chunks with the SSE header and incremental_output', async () => {
    await setup((_req, res) => {
      res.writeHead(200, {
        'content-type': 'text/event-stream',
        'x-request-id': 'req-s',
      });
      res.end(STREAM_BODY);
    });
    const stream = await chat.completions.create(input({ stream: true }));
    assert.ok(stream instanceof ChatStream);
    assert.equal(lastRequest!.headers['x-dashscope-sse'], 'enable');
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.parameters.incremental_output, true);

    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    assert.equal(chunks.length, 2);
    assert.equal(chunks[0]!.choices[0]!.delta.content, 'Hel');
    assert.equal(chunks[1]!.choices[0]!.delta.content, 'lo!');
    assert.equal(chunks[1]!.choices[0]!.finishReason, 'stop');
    assert.equal(chunks[1]!.usage!.totalTokens, 8);
    assert.equal(chunks[0]!.requestId, 'req-s');
  });

  it('accepts [DONE] after terminal evidence', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(STREAM_BODY + 'data: [DONE]\n\n');
    });
    const stream = await chat.completions.create(input({ stream: true }));
    const chunks = [];
    for await (const chunk of stream) {
      chunks.push(chunk);
    }
    assert.equal(chunks.length, 2);
  });

  it('rejects EOF without finish_reason evidence as protocol', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(sseFrame(fixture('chunk-first.json'), 1));
    });
    const stream = await chat.completions.create(input({ stream: true }));
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next(); // intermediate chunk
    await assert.rejects(
      () => iterator.next(),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        assert.match(err.message, /finish_reason/);
        return true;
      },
    );
  });

  it('rejects [DONE] without terminal evidence as protocol', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(sseFrame(fixture('chunk-first.json'), 1) + 'data: [DONE]\n\n');
    });
    const stream = await chat.completions.create(input({ stream: true }));
    const chunks: unknown[] = [];
    await assert.rejects(
      async () => {
        for await (const chunk of stream) {
          chunks.push(chunk);
        }
      },
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
    assert.equal(chunks.length, 1);
  });

  it('surfaces in-stream error frames to the consumer as service', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(
        sseFrame(fixture('chunk-first.json'), 1) +
          sseFrame(fixture('error-frame.json')),
      );
    });
    const stream = await chat.completions.create(input({ stream: true }));
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    await assert.rejects(
      () => iterator.next(),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'Throttling');
        assert.equal(err.requestId, 'req-e');
        return true;
      },
    );
    // First termination cause wins on subsequent calls.
    await assert.rejects(
      () => iterator.next(),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        return true;
      },
    );
  });

  it('rejects a second iterator (single consumer)', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(STREAM_BODY);
    });
    const stream = await chat.completions.create(input({ stream: true }));
    stream[Symbol.asyncIterator]();
    assert.throws(
      () => stream[Symbol.asyncIterator](),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'closed');
        return true;
      },
    );
    stream.close();
  });

  it('rejects concurrent next() calls', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      // Delay both frames so the first next() stays in flight.
      setTimeout(() => {
        res.write(sseFrame(fixture('chunk-first.json'), 1));
        setTimeout(() => res.end(sseFrame(fixture('chunk-last.json'), 2)), 50);
      }, 50);
    });
    const stream = await chat.completions.create(input({ stream: true }));
    const iterator = stream[Symbol.asyncIterator]();
    const first = iterator.next();
    await assert.rejects(
      () => iterator.next(),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        return true;
      },
    );
    await first;
    stream.close();
  });

  it('close() cancels immediately and ends iteration gracefully', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.write(sseFrame(fixture('chunk-first.json'), 1));
      // Never ends on its own; close() must terminate it.
    });
    const stream = await chat.completions.create(input({ stream: true }));
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    stream.close();
    stream.close(); // idempotent
    const result = await iterator.next();
    assert.equal(result.done, true);
  });

  it('close() during a pending next() ends that read gracefully', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.write(sseFrame(fixture('chunk-first.json'), 1));
      // The second frame never arrives; the read parks until close().
    });
    const stream = await chat.completions.create(input({ stream: true }));
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    const pending = iterator.next();
    await new Promise((resolve) => setTimeout(resolve, 20));
    stream.close();
    const result = await pending;
    assert.equal(result.done, true);
    assert.equal((await iterator.next()).done, true);
  });

  it('for-await break cancels the underlying response', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.write(sseFrame(fixture('chunk-first.json'), 1));
      setTimeout(() => res.end(sseFrame(fixture('chunk-last.json'), 2)), 500);
    });
    const stream = await chat.completions.create(input({ stream: true }));
    for await (const chunk of stream) {
      assert.equal(chunk.choices[0]!.delta.content, 'Hel');
      break;
    }
    const result = await stream.next();
    assert.equal(result.done, true);
  });

  it('routes media messages to the multimodal endpoint', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(fixture('multimodal-completion.json'));
    });
    const completion = await chat.completions.create(
      input({
        model: 'qwen-vl-plus',
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'describe' },
              { type: 'image', url: 'https://example.com/a.png' },
            ],
          },
        ],
      }),
    );
    assert.equal(
      lastRequest!.url,
      '/api/v1/services/aigc/multimodal-generation/generation',
    );
    assert.equal(completion.choices[0]!.message.content, 'Here is the image. Enjoy!');
    assert.deepEqual(completion.choices[0]!.message.contentParts, [
      { image: 'https://example.com/generated.png' },
    ]);
  });

  it('never replays a failed chat POST', async () => {
    let calls = 0;
    await setup((_req, res) => {
      calls += 1;
      res.writeHead(500);
      res.end(JSON.stringify({ code: 'InternalError', message: 'down' }));
    });
    await assert.rejects(
      () => chat.completions.create(input()),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'http');
        return true;
      },
    );
    assert.equal(calls, 1);
  });

  it('delivers the stream Promise only after HTTP status admission', async () => {
    await setup((_req, res) => {
      res.writeHead(401);
      res.end(JSON.stringify({ code: 'InvalidApiKey', message: 'bad key' }));
    });
    await assert.rejects(
      () => chat.completions.create(input({ stream: true })),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'http');
        assert.equal(err.status, 401);
        return true;
      },
    );
  });
});