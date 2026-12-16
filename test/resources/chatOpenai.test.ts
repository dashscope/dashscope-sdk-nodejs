import assert from 'node:assert/strict';
import type http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chat } from '../../src/resources/chat/index.js';
import { openaiProtocol } from '../../src/protocols/openai/codec.js';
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
      readFileSync(join(__dirname, '../contracts/fixtures/openai', name), 'utf8'),
    ),
  );
}

function sseFrame(payload: string): string {
  return `data: ${payload}\n\n`;
}

const STREAM_BODY =
  sseFrame(fixture('chunk-first.json')) +
  sseFrame(fixture('chunk-last.json')) +
  sseFrame(fixture('chunk-usage.json')) +
  'data: [DONE]\n\n';

function input<T extends Partial<ChatCompletionCreateInput> = Record<string, never>>(
  overrides?: T,
): Omit<ChatCompletionCreateInput, 'stream'> & T {
  return {
    model: 'qwen-plus',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  } as Omit<ChatCompletionCreateInput, 'stream'> & T;
}

describe('resources/chat on the openai protocol', () => {
  let server: TestServer;
  let client: HttpClient;
  let chat: Chat;
  let lastRequest: { url: string; headers: http.IncomingHttpHeaders; body: string } | undefined;

  afterEach(async () => {
    client?.close();
    await server?.close();
  });

  async function setup(handler: http.RequestListener) {
    lastRequest = undefined;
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
    chat = new Chat(client, openaiProtocol);
  }

  it('posts to the compatible-mode chat endpoint without the native envelope', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(fixture('completion.json'));
    });
    const completion = await chat.completions.create(input());
    assert.equal(lastRequest!.url, '/compatible-mode/v1/chat/completions');
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.model, 'qwen-plus');
    assert.equal(body.input, undefined);
    assert.equal(body.parameters, undefined);
    assert.equal(completion.requestId, 'chatcmpl-abc123');
    assert.equal(completion.choices[0]!.message.content, 'Hello! How can I help you today?');
    assert.equal(completion.usage!.totalTokens, 8);
  });

  it('streams with stream_options and aggregates via getFinalMessage()', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(STREAM_BODY);
    });
    const stream = await chat.completions.create(input({ stream: true }));
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.stream, true);
    assert.deepEqual(body.stream_options, { include_usage: true });
    const final = await stream.getFinalMessage();
    assert.equal(final.choices[0]!.message.content, 'Hello!');
    assert.equal(final.usage!.totalTokens, 8);
    assert.equal(final.requestId, 'chatcmpl-s1');
  });

  it('incrementalOutput=false always merges client-side on this protocol', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(STREAM_BODY);
    });
    const stream = await chat.completions.create(
      input({ stream: true, incrementalOutput: false }),
    );
    const body = JSON.parse(lastRequest!.body);
    // No native incremental_output flag exists on the OpenAI wire.
    assert.equal(body.incremental_output, undefined);
    assert.equal(stream.cumulative, true);
    const contents: Array<string | null | undefined> = [];
    for await (const chunk of stream) {
      if (chunk.choices.length > 0) {
        contents.push(chunk.choices[0]!.delta.content);
      }
    }
    assert.deepEqual(contents, ['Hel', 'Hello!']);
    const final = await stream.getFinalMessage();
    assert.equal(final.choices[0]!.message.content, 'Hello!');
  });

  it('extracts nested error envelopes from non-2xx responses', async () => {
    await setup((_req, res) => {
      res.writeHead(400);
      res.end(
        JSON.stringify({
          error: {
            message: 'model not found',
            type: 'invalid_request_error',
            code: 'InvalidParameter',
          },
        }),
      );
    });
    await assert.rejects(
      () => chat.completions.create(input()),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'http');
        assert.equal(err.status, 400);
        assert.equal(err.code, 'InvalidParameter');
        assert.equal(err.message, 'model not found');
        return true;
      },
    );
  });

  it('keeps numeric codes from non-2xx envelopes', async () => {
    await setup((_req, res) => {
      res.writeHead(400);
      res.end(JSON.stringify({ code: 400, message: 'bad request' }));
    });
    await assert.rejects(
      () => chat.completions.create(input()),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'http');
        assert.equal(err.code, '400');
        return true;
      },
    );
  });

  it('falls back to error.type when the nested envelope has no code', async () => {
    await setup((_req, res) => {
      res.writeHead(401);
      res.end(
        JSON.stringify({
          error: { message: 'bad key', type: 'invalid_api_key' },
        }),
      );
    });
    await assert.rejects(
      () => chat.completions.create(input()),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'http');
        assert.equal(err.code, 'invalid_api_key');
        return true;
      },
    );
  });
});