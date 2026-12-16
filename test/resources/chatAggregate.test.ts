import assert from 'node:assert/strict';
import type http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chat } from '../../src/resources/chat/index.js';
import { mergeToolCalls } from '../../src/resources/chat/aggregate.js';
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
      readFileSync(join(__dirname, '../contracts/fixtures/native', name), 'utf8'),
    ),
  );
}

function sseFrame(payload: string, id?: number): string {
  return `${id !== undefined ? `id: ${id}\n` : ''}data: ${payload}\n\n`;
}

/** Hand-built native chunk frame; expectations below are written by hand. */
function nativeFrame(
  message: Record<string, unknown>,
  finishReason: string,
  extra?: Record<string, unknown>,
): string {
  return JSON.stringify({
    output: { choices: [{ finish_reason: finishReason, message }] },
    request_id: 'req-s',
    ...extra,
  });
}

const USAGE = { usage: { input_tokens: 5, output_tokens: 3, total_tokens: 8 } };

const STREAM_BODY =
  sseFrame(fixture('chunk-first.json'), 1) +
  sseFrame(fixture('chunk-last.json'), 2);

/** Server-cumulative frames: each carries the whole text so far. */
const CUMULATIVE_BODY =
  sseFrame(nativeFrame({ role: 'assistant', content: 'Hel' }, 'null'), 1) +
  sseFrame(nativeFrame({ role: 'assistant', content: 'Hello!' }, 'stop', USAGE), 2);

function input<T extends Partial<ChatCompletionCreateInput> = Record<string, never>>(
  overrides?: T,
): Omit<ChatCompletionCreateInput, 'stream'> & T {
  return {
    model: 'qwen-plus',
    messages: [{ role: 'user', content: 'hi' }],
    ...overrides,
  } as Omit<ChatCompletionCreateInput, 'stream'> & T;
}

describe('resources/chat aggregation', () => {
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
    chat = new Chat(client);
  }

  function serveStream(body: string) {
    return setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(body);
    });
  }

  it('getFinalMessage() drains an untouched stream and concatenates deltas', async () => {
    await serveStream(STREAM_BODY);
    const stream = await chat.completions.create(input({ stream: true }));
    assert.equal(stream.cumulative, false);
    const final = await stream.getFinalMessage();
    assert.equal(final.choices.length, 1);
    assert.equal(final.choices[0]!.message.role, 'assistant');
    assert.equal(final.choices[0]!.message.content, 'Hello!');
    assert.equal(final.choices[0]!.finishReason, 'stop');
    assert.equal(final.requestId, 'req-s');
    assert.equal(final.usage!.totalTokens, 8);
    // Cached afterwards: a second call resolves without touching the wire.
    const again = await stream.getFinalMessage();
    assert.equal(again.choices[0]!.message.content, 'Hello!');
  });

  it('concurrent getFinalMessage() calls share one drain', async () => {
    await serveStream(STREAM_BODY);
    const stream = await chat.completions.create(input({ stream: true }));
    const [a, b] = await Promise.all([
      stream.getFinalMessage(),
      stream.getFinalMessage(),
    ]);
    assert.deepEqual(a, b);
    assert.equal(a.choices[0]!.message.content, 'Hello!');
  });

  it('getFinalMessage() rejects while iteration is in progress', async () => {
    await serveStream(STREAM_BODY);
    const stream = await chat.completions.create(input({ stream: true }));
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    await assert.rejects(
      () => stream.getFinalMessage(),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        return true;
      },
    );
    stream.close();
  });

  it('getFinalMessage() serves the cache after for-await drains', async () => {
    await serveStream(STREAM_BODY);
    const stream = await chat.completions.create(input({ stream: true }));
    for await (const _chunk of stream) {
      void _chunk;
    }
    const final = await stream.getFinalMessage();
    assert.equal(final.choices[0]!.message.content, 'Hello!');
  });

  it('getFinalMessage() rejects after an early close()', async () => {
    await serveStream(STREAM_BODY);
    const stream = await chat.completions.create(input({ stream: true }));
    stream.close();
    await assert.rejects(
      () => stream.getFinalMessage(),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'closed');
        return true;
      },
    );
  });

  it('getFinalMessage() rejects after a mid-stream failure', async () => {
    await serveStream(
      sseFrame(fixture('chunk-first.json'), 1) +
        sseFrame(fixture('error-frame.json')),
    );
    const stream = await chat.completions.create(input({ stream: true }));
    const iterator = stream[Symbol.asyncIterator]();
    await iterator.next();
    await assert.rejects(() => iterator.next());
    await assert.rejects(
      () => stream.getFinalMessage(),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'Throttling');
        return true;
      },
    );
  });

  it('getFinalMessage() rejects when EOF lacks terminal evidence', async () => {
    await serveStream(sseFrame(fixture('chunk-first.json'), 1));
    const stream = await chat.completions.create(input({ stream: true }));
    await assert.rejects(
      () => stream.getFinalMessage(),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
  });

  it('rejects a non-string model as invalid_request, never a raw TypeError', async () => {
    await serveStream(STREAM_BODY);
    await assert.rejects(
      () =>
        chat.completions.create(
          input({
            stream: true,
            incrementalOutput: false,
            model: 42 as unknown as string,
          }),
        ),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        assert.match(err.message, /model/);
        return true;
      },
    );
  });

  it('incrementalOutput=false merges client-side for incremental-only models', async () => {
    await serveStream(STREAM_BODY);
    const stream = await chat.completions.create(
      input({ stream: true, incrementalOutput: false }),
    );
    // The wire stays incremental so the server never double-merges.
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.parameters.incremental_output, true);
    assert.equal(stream.cumulative, true);
    const contents: Array<string | null | undefined> = [];
    for await (const chunk of stream) {
      contents.push(chunk.choices[0]!.delta.content);
    }
    assert.deepEqual(contents, ['Hel', 'Hello!']);
    const final = await stream.getFinalMessage();
    assert.equal(final.choices[0]!.message.content, 'Hello!');
  });

  it('incrementalOutput=false is honored server-side for exempt models', async () => {
    await serveStream(CUMULATIVE_BODY);
    const stream = await chat.completions.create(
      input({ stream: true, model: 'qwen-omni-turbo', incrementalOutput: false }),
    );
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.parameters.incremental_output, false);
    assert.equal(stream.cumulative, true);
    const contents: Array<string | null | undefined> = [];
    for await (const chunk of stream) {
      contents.push(chunk.choices[0]!.delta.content);
    }
    // Snapshots pass through verbatim, never concatenated.
    assert.deepEqual(contents, ['Hel', 'Hello!']);
    const final = await stream.getFinalMessage();
    assert.equal(final.choices[0]!.message.content, 'Hello!');
    assert.equal(final.usage!.totalTokens, 8);
  });

  it('escape-hatch incremental_output=false marks the stream server-cumulative', async () => {
    await serveStream(CUMULATIVE_BODY);
    const stream = await chat.completions.create(
      input({ stream: true, extraParameters: { incremental_output: false } }),
    );
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.parameters.incremental_output, false);
    assert.equal(stream.cumulative, true);
    const final = await stream.getFinalMessage();
    // Last snapshot wins; concatenating would yield "HelHello!".
    assert.equal(final.choices[0]!.message.content, 'Hello!');
  });

  it('incrementalOutput=false overrides a conflicting escape hatch', async () => {
    await serveStream(STREAM_BODY);
    const stream = await chat.completions.create(
      input({
        stream: true,
        incrementalOutput: false,
        extraParameters: { incremental_output: false },
      }),
    );
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.parameters.incremental_output, true);
    const final = await stream.getFinalMessage();
    assert.equal(final.choices[0]!.message.content, 'Hello!');
  });

  it('incrementalOutput=true keeps delta frames and the wire flag', async () => {
    await serveStream(STREAM_BODY);
    const stream = await chat.completions.create(
      input({ stream: true, incrementalOutput: true }),
    );
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.parameters.incremental_output, true);
    assert.equal(stream.cumulative, false);
    const contents: Array<string | null | undefined> = [];
    for await (const chunk of stream) {
      contents.push(chunk.choices[0]!.delta.content);
    }
    assert.deepEqual(contents, ['Hel', 'lo!']);
  });

  it('tool call fragments merge by index (name and arguments concatenate)', async () => {
    const first = nativeFrame(
      {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            index: 0,
            id: 'call_1',
            type: 'function',
            function: { name: 'get_', arguments: '{"ci' },
          },
        ],
      },
      'null',
    );
    const last = nativeFrame(
      {
        tool_calls: [
          { index: 0, function: { name: 'weather', arguments: 'ty":"SF"}' } },
        ],
      },
      'tool_calls',
      USAGE,
    );
    await serveStream(sseFrame(first, 1) + sseFrame(last, 2));
    const stream = await chat.completions.create(input({ stream: true }));
    const final = await stream.getFinalMessage();
    assert.deepEqual(final.choices[0]!.message.toolCalls, [
      {
        id: 'call_1',
        type: 'function',
        function: { name: 'get_weather', arguments: '{"city":"SF"}' },
      },
    ]);
    assert.equal(final.choices[0]!.finishReason, 'tool_calls');
    // Empty content folds to null, matching the anchor.
    assert.equal(final.choices[0]!.message.content, null);
  });

  it('index-less tool call snapshots replace the accumulated list wholesale', async () => {
    const first = nativeFrame(
      {
        role: 'assistant',
        tool_calls: [
          { id: 'call_a', type: 'function', function: { name: 'f', arguments: '{}' } },
        ],
      },
      'null',
    );
    const last = nativeFrame(
      {
        tool_calls: [
          { id: 'call_b', type: 'function', function: { name: 'g', arguments: '{"x":1}' } },
        ],
      },
      'tool_calls',
    );
    await serveStream(sseFrame(first, 1) + sseFrame(last, 2));
    const stream = await chat.completions.create(input({ stream: true }));
    const final = await stream.getFinalMessage();
    assert.deepEqual(final.choices[0]!.message.toolCalls, [
      { id: 'call_b', type: 'function', function: { name: 'g', arguments: '{"x":1}' } },
    ]);
  });

  it('folds reasoning across frames and sorts choices by index', async () => {
    const frame = (
      index: number,
      message: Record<string, unknown>,
      finishReason: string,
    ) =>
      JSON.stringify({
        output: { choices: [{ index, finish_reason: finishReason, message }] },
        request_id: 'req-s',
      });
    // Choice 1 arrives before choice 0; reasoning splits across frames.
    const body =
      sseFrame(frame(1, { role: 'assistant', content: 'B' }, 'null'), 1) +
      sseFrame(frame(0, { role: 'assistant', content: 'A', reasoning_content: 'think' }, 'null'), 2) +
      sseFrame(frame(0, { reasoning_content: 'ing' }, 'stop'), 3) +
      sseFrame(frame(1, {}, 'stop'), 4);
    await serveStream(body);
    const stream = await chat.completions.create(input({ stream: true }));
    const final = await stream.getFinalMessage();
    assert.deepEqual(final.choices.map((c) => c.index), [0, 1]);
    assert.equal(final.choices[0]!.message.content, 'A');
    assert.equal(final.choices[0]!.message.reasoningContent, 'thinking');
    assert.equal(final.choices[1]!.message.content, 'B');
  });
});

describe('chat/aggregate mergeToolCalls', () => {
  it('pads missing slots when fragments address a later index', () => {
    const merged = mergeToolCalls(undefined, [
      { index: 1, id: 'c2', type: 'function', function: { name: 'f', arguments: '{}' } },
    ]);
    assert.deepEqual(merged, [
      { type: 'function', function: { arguments: '' } },
      { id: 'c2', type: 'function', function: { name: 'f', arguments: '{}' } },
    ]);
  });

  it('id/type overwrite while name/arguments concatenate per slot', () => {
    const merged = mergeToolCalls(
      [{ id: 'old', type: 'function', function: { name: 'get_', arguments: '{"a' } }],
      [{ index: 0, id: 'new', type: 'function', function: { name: 'f', arguments: '":1}' } }],
    );
    assert.deepEqual(merged, [
      { id: 'new', type: 'function', function: { name: 'get_f', arguments: '{"a":1}' } },
    ]);
  });
});