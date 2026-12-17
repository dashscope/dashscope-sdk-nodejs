import assert from 'node:assert/strict';
import type http from 'node:http';
import { Apps } from '../../src/resources/apps/index.js';
import { AppStream } from '../../src/resources/apps/stream.js';
import type { AppCompletion } from '../../src/resources/apps/codec.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const APP_URL = '/api/v1/apps/app-1/completion';

function completionBody(text = 'Hello from app') {
  return {
    request_id: 'req-1',
    output: { text, finish_reason: 'stop', session_id: 'sess-1' },
    usage: { models: [{ output_tokens: 5 }] },
  };
}

function chunksSse(...texts: string[]) {
  return texts
    .map((text, index) => `id: ${index + 1}\ndata: ${JSON.stringify(completionBody(text))}\n\n`)
    .join('');
}

describe('resources/apps', () => {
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

  function sse(res: http.ServerResponse, text: string, headers: Record<string, string> = {}) {
    res.writeHead(200, { 'content-type': 'text/event-stream', ...headers });
    res.end(text);
  }

  function apps() {
    return new Apps(client);
  }

  async function collect(stream: AsyncIterable<AppCompletion>) {
    const out: AppCompletion[] = [];
    for await (const event of stream) out.push(event);
    return out;
  }

  it('create posts the wire body and parses the flattened envelope', async () => {
    await setup((_req, res) => json(res, completionBody()));
    const result = await apps().completions.create({
      appId: 'app-1',
      prompt: 'hi',
      sessionId: 'sess-1',
      temperature: 0.2,
      parameters: { flow_id: 'flow-1' },
    });
    const req = seen[0]!;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, APP_URL);
    assert.deepEqual(JSON.parse(req.body), {
      input: { prompt: 'hi', session_id: 'sess-1' },
      parameters: { temperature: 0.2, flow_id: 'flow-1' },
    });
    assert.equal(result.text, 'Hello from app');
    assert.equal(result.finishReason, 'stop');
    assert.equal(result.sessionId, 'sess-1');
    assert.equal(result.requestId, 'req-1');
    assert.equal(result.usage?.models[0]?.outputTokens, 5);
  });

  it('messages transcript is copied and the prompt appended as a user turn', async () => {
    await setup((_req, res) => json(res, completionBody()));
    const messages = [
      { role: 'user', content: 'first', meta: { nested: true } },
      { role: 'assistant', content: 'second' },
    ];
    await apps().completions.create({ appId: 'app-1', prompt: 'next', messages });
    const body = JSON.parse(seen[0]!.body) as { input: { messages: unknown[] } };
    assert.deepEqual(body.input.messages, [
      { role: 'user', content: 'first', meta: { nested: true } },
      { role: 'assistant', content: 'second' },
      { role: 'user', content: 'next' },
    ]);
    // The caller's transcript stays untouched, nested bags included.
    assert.equal(messages.length, 2);
    assert.equal((messages[0] as { content: string }).content, 'first');
  });

  it('messages without prompt sends no extra turn; empty prompt is skipped', async () => {
    await setup((_req, res) => json(res, completionBody()));
    await apps().completions.create({
      appId: 'app-1',
      prompt: '',
      messages: [{ role: 'user', content: 'only' }],
    });
    const body = JSON.parse(seen[0]!.body) as { input: Record<string, unknown> };
    assert.deepEqual(body.input, { messages: [{ role: 'user', content: 'only' }] });
  });

  it('parameters escape hatch wins over the named knobs', async () => {
    await setup((_req, res) => json(res, completionBody()));
    await apps().completions.create({
      appId: 'app-1',
      prompt: 'hi',
      temperature: 0.2,
      hasThoughts: true,
      parameters: { temperature: 0.9, has_thoughts: false, custom: 1 },
    });
    const body = JSON.parse(seen[0]!.body) as { parameters: Record<string, unknown> };
    assert.deepEqual(body.parameters, { temperature: 0.9, has_thoughts: false, custom: 1 });
  });

  it('parameters escape hatch with an own __proto__ key rides the wire as a plain key', async () => {
    await setup((_req, res) => json(res, completionBody()));
    const parameters = JSON.parse('{"__proto__":{"polluted":true},"custom":1}') as Record<string, unknown>;
    await apps().completions.create({ appId: 'app-1', prompt: 'hi', parameters });
    const body = JSON.parse(seen[0]!.body) as { parameters: Record<string, unknown> };
    assert.deepEqual(body.parameters['__proto__'], { polluted: true });
    assert.equal(body.parameters['custom'], 1);
    assert.equal(Object.getPrototypeOf(body.parameters), Object.prototype);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  });

  it('named false/0 values are still sent; parameters {} stays on the wire', async () => {
    await setup((_req, res) => json(res, completionBody()));
    await apps().completions.create({
      appId: 'app-1',
      prompt: 'hi',
      hasThoughts: false,
      seed: 0,
      topK: 0,
      incrementalOutput: false,
      parameters: {},
    });
    const body = JSON.parse(seen[0]!.body) as { parameters: Record<string, unknown> };
    assert.deepEqual(body.parameters, {
      has_thoughts: false,
      seed: 0,
      top_k: 0,
      incremental_output: false,
    });
  });

  it('truthy gates skip empty bags and strings; docTagCodes [] is sent', async () => {
    await setup((_req, res) => json(res, completionBody()));
    await apps().completions.create({
      appId: 'app-1',
      prompt: 'hi',
      sessionId: '',
      memoryId: '',
      docReferenceType: '',
      bizParams: {},
      imageList: [],
      fileList: [],
      docTagCodes: [],
    });
    const body = JSON.parse(seen[0]!.body) as { input: Record<string, unknown> };
    assert.deepEqual(body.input, { prompt: 'hi', doc_tag_codes: [] });
  });

  it('sends the truthy optional input bags under wire keys', async () => {
    await setup((_req, res) => json(res, completionBody()));
    await apps().completions.create({
      appId: 'app-1',
      prompt: 'hi',
      memoryId: 'mem-1',
      docReferenceType: 'simple',
      bizParams: { flow: 'f-1' },
      imageList: ['https://img.example/a.png'],
      fileList: ['file-1'],
      docTagCodes: ['tag-1'],
      ragOptions: { pipeline_ids: ['p-1'] },
    });
    const body = JSON.parse(seen[0]!.body) as {
      input: Record<string, unknown>;
      parameters: Record<string, unknown>;
    };
    assert.deepEqual(body.input, {
      prompt: 'hi',
      doc_reference_type: 'simple',
      doc_tag_codes: ['tag-1'],
      memory_id: 'mem-1',
      biz_params: { flow: 'f-1' },
      image_list: ['https://img.example/a.png'],
      file_list: ['file-1'],
    });
    assert.deepEqual(body.parameters, { rag_options: { pipeline_ids: ['p-1'] } });
  });

  it('rejects missing prompt/messages, empty appId and bad docTagCodes locally', async () => {
    await setup((_req, res) => json(res, completionBody()));
    const completions = apps().completions;
    await assert.rejects(
      () => completions.create({ appId: 'app-1' }),
      (err: unknown) => isDashScopeError(err) && err.kind === 'invalid_request',
    );
    await assert.rejects(
      () => completions.create({ appId: '', prompt: 'hi' }),
      (err: unknown) => isDashScopeError(err) && err.kind === 'invalid_request',
    );
    await assert.rejects(
      () => completions.create({ appId: 'app-1', prompt: '', messages: [] }),
      (err: unknown) => isDashScopeError(err) && err.kind === 'invalid_request',
    );
    await assert.rejects(
      () => completions.create({
        appId: 'app-1',
        prompt: 'hi',
        docTagCodes: [1] as unknown as string[],
      }),
      (err: unknown) => isDashScopeError(err) && err.kind === 'invalid_request',
    );
    assert.equal(seen.length, 0);
  });

  it('percent-encodes the app id in the path', async () => {
    await setup((_req, res) => json(res, completionBody()));
    await apps().completions.create({ appId: 'app/1 x', prompt: 'hi' });
    assert.equal(seen[0]!.url, '/api/v1/apps/app%2F1%20x/completion');
  });

  it('parses workflow_message and per-model usage detail', async () => {
    const body = completionBody();
    (body.output as Record<string, unknown>)['workflow_message'] = {
      node_id: 'node-1',
      node_name: 'LLM',
      node_type: 'llm',
      node_status: 'running',
      node_is_completed: 'false',
      node_msg_seq_id: 3,
      message: { role: 'assistant', content: 'partial' },
    };
    body.usage = {
      models: [{ model_id: 'qwen-max', input_tokens: 7, output_tokens: 5 }],
    } as unknown as typeof body.usage;
    await setup((_req, res) => json(res, body));
    const result = await apps().completions.create({ appId: 'app-1', prompt: 'hi' });
    const node = result.workflowMessage;
    assert.equal(node?.nodeId, 'node-1');
    assert.equal(node?.nodeName, 'LLM');
    // The wire spells the completion flag as a string, not a bool.
    assert.equal(node?.nodeIsCompleted, 'false');
    assert.equal(node?.nodeMsgSeqId, 3);
    assert.equal(node?.message?.role, 'assistant');
    assert.equal(node?.message?.content, 'partial');
    assert.equal(result.usage?.models[0]?.modelId, 'qwen-max');
    assert.equal(result.usage?.models[0]?.inputTokens, 7);
    assert.equal(result.usage?.models[0]?.outputTokens, 5);
    assert.equal(result.usage?.inputTokens, 0);
  });

  it('parses thoughts and doc_references with defaults and passthrough', async () => {
    const body = completionBody();
    (body.output as Record<string, unknown>)['thoughts'] = [
      {
        thought: 'plan',
        action_type: 'api',
        action_name: 'search',
        action: 'search',
        action_input: { query: 'q' },
        action_input_stream: '{"query":',
        response: 'ok',
        observation: 'done',
        extra_thought: 1,
      },
    ];
    (body.output as Record<string, unknown>)['doc_references'] = [
      { index_id: 'idx-1', doc_id: 'doc-1', title: 'T', text: 'body', images: ['a', 2], page_number: [1, 'x'] },
      { doc_name: 'bare' },
    ];
    await setup((_req, res) => json(res, body));
    const result = await apps().completions.create({ appId: 'app-1', prompt: 'hi' });
    const thought = result.thoughts?.[0];
    assert.equal(thought?.thought, 'plan');
    assert.equal(thought?.actionType, 'api');
    assert.deepEqual(thought?.actionInput, { query: 'q' });
    assert.equal(thought?.actionInputStream, '{"query":');
    assert.equal(thought?.['extra_thought'], 1);
    const doc = result.docReferences?.[0];
    assert.equal(doc?.indexId, 'idx-1');
    assert.deepEqual(doc?.images, ['a']);
    assert.deepEqual(doc?.pageNumber, [1]);
    assert.deepEqual(result.docReferences?.[1]?.images, []);
    assert.deepEqual(result.docReferences?.[1]?.pageNumber, []);
  });

  it('unknown wire keys pass through; typed fields and __proto__ stay protected', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      // Raw text: a literal `__proto__:` key would set the prototype
      // instead of riding the wire; JSON.parse keeps it as a plain key.
      res.end('{"request_id":"req-1","output":{"text":"real","finishReason":"evil","custom_out":1},"usage":{"input_tokens":3,"models":[],"inputTokens":99},"custom_top":2,"__proto__":{"polluted":true}}');
    });
    const result = await apps().completions.create({ appId: 'app-1', prompt: 'hi' });
    assert.equal(result.text, 'real');
    // A camelCase wire key must not overwrite the typed field.
    assert.equal(result.finishReason, undefined);
    assert.equal(result['finishReason'], undefined);
    assert.equal(result['custom_out'], 1);
    assert.equal(result['custom_top'], 2);
    assert.equal(result.usage?.inputTokens, 3);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.equal(Object.getPrototypeOf(result), Object.prototype);
  });

  it('raises service on a HTTP-200 business code, body request id winning', async () => {
    await setup((_req, res) => json(res, {
      request_id: 'req-body',
      code: 'InvalidParameter',
      message: 'bad input',
    }, { 'x-request-id': 'req-header' }));
    await assert.rejects(
      () => apps().completions.create({ appId: 'app-1', prompt: 'hi' }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidParameter');
        assert.equal(err.message, 'bad input');
        assert.equal(err.requestId, 'req-body');
        return true;
      },
    );
  });

  it('a non-object body raises protocol; an empty body id yields to the header', async () => {
    await setup((_req, res) => json(res, [1, 2]));
    await assert.rejects(
      () => apps().completions.create({ appId: 'app-1', prompt: 'hi' }),
      (err: unknown) => isDashScopeError(err) && err.kind === 'protocol',
    );
    await setup((_req, res) => json(res, { request_id: '', output: { text: 't' } }, { 'x-request-id': 'req-h' }));
    const result = await apps().completions.create({ appId: 'app-1', prompt: 'hi' });
    assert.equal(result.requestId, 'req-h');
  });

  it('streaming yields chunks with the SSE admission header and wrapper headers', async () => {
    await setup((_req, res) => sse(res, chunksSse('Hel', 'Hello'), { 'x-request-id': 'req-s' }));
    const stream = await apps().completions.create({ appId: 'app-1', prompt: 'hi', stream: true });
    assert.ok(stream instanceof AppStream);
    assert.equal(seen[0]!.headers['x-dashscope-sse'], 'enable');
    assert.equal(stream.headers['x-request-id'], 'req-s');
    const events = await collect(stream);
    assert.deepEqual(events.map((e) => e.text), ['Hel', 'Hello']);
    // Frame events carry the frame body's id, not the envelope header.
    assert.equal(events[0]?.requestId, 'req-1');
  });

  it('textStream yields only non-empty texts', async () => {
    const empty = 'data: {"output":{"text":""}}\n\n';
    await setup((_req, res) => sse(res, chunksSse('Hel') + empty + chunksSse('Hello')));
    const stream = await apps().completions.create({ appId: 'app-1', prompt: 'hi', stream: true });
    const texts: string[] = [];
    for await (const text of stream.textStream()) texts.push(text);
    assert.deepEqual(texts, ['Hel', 'Hello']);
  });

  it('an error frame raises service and ends the stream', async () => {
    const sseText = chunksSse('Hel')
      + 'id: 2\nevent:error\ndata: {"code":"Throttling","message":"slow down","request_id":"req-err"}\n\n'
      + chunksSse('never');
    await setup((_req, res) => sse(res, sseText));
    const stream = await apps().completions.create({ appId: 'app-1', prompt: 'hi', stream: true });
    const texts: string[] = [];
    await assert.rejects(
      async () => {
        for await (const event of stream) texts.push(event.text ?? '');
      },
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'Throttling');
        assert.equal(err.message, 'slow down');
        assert.equal(err.requestId, 'req-err');
        return true;
      },
    );
    assert.deepEqual(texts, ['Hel']);
  });

  it('a business code on a normal data frame does not raise', async () => {
    // Only an event:error frame raises; a plain data frame carrying a
    // business code parses through with the code as a passthrough key.
    await setup((_req, res) => sse(res, 'data: {"code":"X","message":"m"}\n\n' + chunksSse('ok')));
    const stream = await apps().completions.create({ appId: 'app-1', prompt: 'hi', stream: true });
    const events = await collect(stream);
    assert.equal(events.length, 2);
    assert.equal(events[0]?.['code'], 'X');
    assert.equal(events[0]?.['message'], 'm');
    assert.equal(events[1]?.text, 'ok');
  });

  it('an error frame with non-JSON data falls back to the raw text message', async () => {
    await setup((_req, res) => sse(res, 'event:error\ndata: plain failure\n\n'));
    const stream = await apps().completions.create({ appId: 'app-1', prompt: 'hi', stream: true });
    await assert.rejects(
      () => collect(stream),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.message, 'plain failure');
        assert.equal(err.code, undefined);
        return true;
      },
    );
  });

  it('error frame request id never falls back to the envelope header', async () => {
    await setup((_req, res) => sse(
      res,
      'event:error\ndata: {"code":"X","message":"m"}\n\n',
      { 'x-request-id': 'req-h' },
    ));
    const stream = await apps().completions.create({ appId: 'app-1', prompt: 'hi', stream: true });
    await assert.rejects(
      () => collect(stream),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.requestId, undefined);
        assert.deepEqual(err.headers, {});
        return true;
      },
    );
  });

  it('a non-JSON data frame degrades to an empty event instead of raising', async () => {
    await setup((_req, res) => sse(res, 'data: not-json\n\n' + chunksSse('ok')));
    const stream = await apps().completions.create({ appId: 'app-1', prompt: 'hi', stream: true });
    const events = await collect(stream);
    assert.equal(events.length, 2);
    assert.deepEqual(events[0], {});
    assert.equal(events[1]?.text, 'ok');
  });

  it('close() releases the stream before iteration and is idempotent', async () => {
    await setup((_req, res) => sse(res, chunksSse('one', 'two')));
    const stream = await apps().completions.create({ appId: 'app-1', prompt: 'hi', stream: true });
    stream.close();
    stream.close();
    const events = await collect(stream);
    assert.deepEqual(events, []);
  });
});