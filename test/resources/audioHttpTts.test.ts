import assert from 'node:assert/strict';
import type http from 'node:http';
import { HttpTts } from '../../src/resources/audio/httpTts/index.js';
import { HttpSynthesis, type HttpSynthesisChunk } from '../../src/resources/audio/httpTts/codec.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const TTS_URL = '/api/v1/services/audio/tts/SpeechSynthesizer';
const QWEN_URL = '/api/v1/services/aigc/multimodal-generation/generation';

const INPUT = { text: '你好', model: 'cosyvoice-v1', voice: 'longxiaochun' };

function synthesisBody(extra: Record<string, unknown> = {}) {
  return {
    request_id: 'req-outer',
    output: {
      request_id: 'req-inner',
      audio: { url: 'https://audio.example/a.mp3', id: 'audio-1', expires_at: 1700000000 },
      ...extra,
    },
    usage: { characters: 2 },
  };
}

describe('resources/audio httpTts', () => {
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

  function tts() {
    return new HttpTts(client);
  }

  async function collect(stream: AsyncIterable<unknown>) {
    const out = [];
    for await (const chunk of stream) out.push(chunk);
    return out;
  }

  it('synthesize posts the envelope with named args winning extraInput', async () => {
    await setup((_req, res) => json(res, synthesisBody()));
    const result = await tts().synthesize({
      ...INPUT,
      format: 'mp3',
      sampleRate: 22050,
      languageType: 'zh',
      parameters: {},
      extraInput: { text: 'evil', voice: 'evil', custom: 1 },
    });
    const req = seen[0]!;
    assert.equal(req.method, 'POST');
    assert.equal(req.url, TTS_URL);
    assert.deepEqual(JSON.parse(req.body), {
      model: 'cosyvoice-v1',
      input: { custom: 1, text: '你好', voice: 'longxiaochun', format: 'mp3', sample_rate: 22050, language_type: 'zh' },
      // An explicit {} still goes on the wire.
      parameters: {},
    });
    assert.equal(result.audioUrl, 'https://audio.example/a.mp3');
    assert.equal(result.audioId, 'audio-1');
    assert.equal(result.expiresAt, 1700000000);
    assert.deepEqual(result.usage, { characters: 2 });
    // Body top level wins over output.request_id.
    assert.equal(result.requestId, 'req-outer');
  });

  it('routes qwen-tts to multimodal-generation but qwen-audio- to SpeechSynthesizer', async () => {
    await setup((_req, res) => json(res, synthesisBody()));
    await tts().synthesize({ ...INPUT, model: 'qwen-tts' });
    assert.equal(seen[0]!.url, QWEN_URL);
    await tts().synthesize({ ...INPUT, model: 'qwen-audio-tts' });
    assert.equal(seen[1]!.url, TTS_URL);
    await tts().synthesize({ ...INPUT, model: 'sambert-zhichu-v1' });
    assert.equal(seen[2]!.url, TTS_URL);
  });

  it('request id falls back output then header, skipping empty strings', async () => {
    await setup((_req, res) => json(res, {
      request_id: '',
      output: { request_id: 'req-inner', audio: {} },
    }, { 'x-request-id': 'req-header' }));
    const inner = await tts().synthesize(INPUT);
    assert.equal(inner.requestId, 'req-inner');

    await setup((_req, res) => json(res, { output: { audio: {} } }, { 'x-request-id': 'req-header' }));
    const header = await tts().synthesize(INPUT);
    assert.equal(header.requestId, 'req-header');
  });

  it('a HTTP-200 business code raises service with the audio request id', async () => {
    await setup((_req, res) => json(res, {
      code: 'InvalidParameter',
      message: 'bad voice',
      output: { request_id: 'req-inner' },
    }, { 'x-request-id': 'req-header' }));
    await assert.rejects(() => tts().synthesize(INPUT), (err: unknown) => {
      assert.ok(isDashScopeError(err));
      assert.equal(err.kind, 'service');
      assert.equal(err.code, 'InvalidParameter');
      assert.equal(err.message, 'bad voice');
      assert.equal(err.requestId, 'req-inner');
      return true;
    });
  });

  it('a transport failure keeps the body request id over the header', async () => {
    await setup((_req, res) => {
      res.writeHead(400, { 'content-type': 'application/json', 'x-request-id': 'req-header' });
      res.end(JSON.stringify({ request_id: 'req-body', code: 'BadRequest', message: 'nope' }));
    });
    await assert.rejects(() => tts().synthesize(INPUT), (err: unknown) => {
      assert.ok(isDashScopeError(err));
      assert.equal(err.kind, 'http');
      assert.equal(err.status, 400);
      assert.equal(err.requestId, 'req-body');
      return true;
    });
  });

  it('rejects illegal input locally without touching the network', async () => {
    await setup((_req, res) => json(res, synthesisBody()));
    await assert.rejects(() => tts().synthesize({ ...INPUT, model: '' }), /model/);
    await assert.rejects(() => tts().synthesize({ ...INPUT, text: 5 as unknown as string }), /text/);
    await assert.rejects(() => tts().synthesize({ ...INPUT, voice: null as unknown as string }), /voice/);
    await assert.rejects(() => tts().synthesize({ ...INPUT, sampleRate: 'x' as unknown as number }), /sampleRate/);
    await assert.rejects(
      () => tts().synthesize({ ...INPUT, parameters: 'x' as unknown as Record<string, unknown> }),
      /parameters/,
    );
    assert.equal(seen.length, 0);
  });

  it('passes unknown keys through but never over getters or the prototype', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"output":{},"debug":true,"audioUrl":"fake","__proto__":{"polluted":true}}');
    });
    const result = await tts().synthesize(INPUT);
    assert.equal(result['debug'], true);
    // The getter wins: a wire "audioUrl" cannot shadow it.
    assert.equal(result.audioUrl, undefined);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.equal(Object.getPrototypeOf(result), HttpSynthesis.prototype);
  });

  it('stream sends the SSE admission header and yields decoded parts', async () => {
    const frames = [
      'data: {"request_id":"req-outer","output":{"sentence":{"begin":true}}}\n\n',
      'data: {"output":{"audio":{"data":"aGVsbG8="}}}\n\n',
      'data: {"output":{"finish_reason":"stop","audio":{"url":"https://audio.example/all.mp3","id":"a-9","expires_at":1700000001}},"usage":{"characters":2}}\n\n',
      // A chunk never reads output.request_id: this one falls to the header.
      'data: {"output":{"request_id":"from-output"}}\n\n',
    ].join('');
    await setup((_req, res) => sse(res, frames, { 'x-request-id': 'req-header' }));
    const stream = await tts().stream(INPUT);
    const req = seen[0]!;
    assert.equal(req.headers['x-dashscope-sse'], 'enable');
    assert.equal(stream.headers['x-request-id'], 'req-header');
    const chunks = await collect(stream);
    assert.equal(chunks.length, 4);
    const [first, middle, last, outputOnly] = chunks as HttpSynthesisChunk[];
    assert.deepEqual(first!.sentence, { begin: true });
    assert.equal(first!.audio, undefined);
    // A chunk reads the body top level then the header, never output.
    assert.equal(first!.requestId, 'req-outer');
    assert.equal(middle!.requestId, 'req-header');
    assert.deepEqual(middle!.audio, new TextEncoder().encode('hello'));
    assert.equal(last!.isFinal, true);
    assert.equal(last!.finishReason, 'stop');
    assert.equal(last!.audioUrl, 'https://audio.example/all.mp3');
    assert.equal(last!.audioId, 'a-9');
    assert.equal(last!.expiresAt, 1700000001);
    assert.deepEqual(last!.usage, { characters: 2 });
    assert.equal(outputOnly!.requestId, 'req-header');
  });

  it('keeps wire status_code as data; only non-2xx marks isError', async () => {
    const codes = [0, 200, 302, 503, 'drift', null];
    const frames = codes
      .map((code) => `data: ${JSON.stringify({ output: {}, status_code: code })}\n\n`)
      .join('');
    await setup((_req, res) => sse(res, frames));
    const chunks = await collect(await tts().stream(INPUT)) as HttpSynthesisChunk[];
    assert.equal(chunks.length, codes.length);
    assert.deepEqual(chunks.map((c) => c.statusCode), [0, 200, 302, 503, undefined, undefined]);
    assert.deepEqual(chunks.map((c) => c.isError), [true, false, true, true, false, false]);
  });

  it('an event:error frame with status raises http with nested error fields', async () => {
    await setup((_req, res) => sse(res,
      'event: error\nstatus: 429\ndata: {"error":{"code":"Throttling","message":"slow down"},"request_id":"req-e"}\n\n',
      { 'x-request-id': 'req-header' },
    ));
    const stream = await tts().stream(INPUT);
    await assert.rejects(() => collect(stream), (err: unknown) => {
      assert.ok(isDashScopeError(err));
      assert.equal(err.kind, 'http');
      assert.equal(err.status, 429);
      assert.equal(err.code, 'Throttling');
      assert.equal(err.message, 'slow down');
      assert.equal(err.requestId, 'req-e');
      return true;
    });
  });

  it('an error frame reads output.request_id over the header', async () => {
    await setup((_req, res) => sse(res,
      'event: error\nstatus: 400\ndata: {"code":"BadRequest","message":"m","output":{"request_id":"from-output"}}\n\n',
      { 'x-request-id': 'req-header' },
    ));
    await assert.rejects(async () => collect(await tts().stream(INPUT)), (err: unknown) => {
      assert.ok(isDashScopeError(err));
      assert.equal(err.kind, 'http');
      assert.equal(err.requestId, 'from-output');
      return true;
    });
  });

  it('a truthy code without status raises service on the 200 stream', async () => {
    await setup((_req, res) => sse(res,
      'data: {"code":"InternalError","message":"boom"}\n\n',
    ));
    await assert.rejects(async () => collect(await tts().stream(INPUT)), (err: unknown) => {
      assert.ok(isDashScopeError(err));
      assert.equal(err.kind, 'service');
      assert.equal(err.status, 200);
      assert.equal(err.code, 'InternalError');
      assert.equal(err.message, 'boom');
      return true;
    });
  });

  it('a non-JSON error frame reads its raw text as the message', async () => {
    await setup((_req, res) => sse(res, 'event: error\ndata: plain failure\n\n'));
    await assert.rejects(async () => collect(await tts().stream(INPUT)), (err: unknown) => {
      assert.ok(isDashScopeError(err));
      assert.equal(err.kind, 'service');
      assert.equal(err.message, 'plain failure');
      return true;
    });
  });

  it('a 200 JSON envelope raises instead of yielding zero chunks', async () => {
    await setup((_req, res) => json(res, { code: 'InvalidParameter', message: 'bad', request_id: 'req-j' }));
    await assert.rejects(async () => collect(await tts().stream(INPUT)), (err: unknown) => {
      assert.ok(isDashScopeError(err));
      assert.equal(err.kind, 'service');
      assert.equal(err.requestId, 'req-j');
      return true;
    });
  });

  it('a 200 JSON envelope without a code is an empty success', async () => {
    await setup((_req, res) => json(res, { output: {}, request_id: 'req-j' }));
    const chunks = await collect(await tts().stream(INPUT));
    assert.deepEqual(chunks, []);
  });

  it('keeps the final part when the trailing blank line is missing', async () => {
    await setup((_req, res) => sse(res,
      'data: {"output":{"sentence":{"begin":true}}}\n\ndata: {"output":{"finish_reason":"stop"}}',
    ));
    const chunks = await collect(await tts().stream(INPUT)) as HttpSynthesisChunk[];
    assert.equal(chunks.length, 2);
    assert.equal(chunks[1]!.isFinal, true);
  });

  it('joins multi-line data into one part', async () => {
    await setup((_req, res) => sse(res,
      'data: {"output":\ndata: {"finish_reason":"stop"}}\n\n',
    ));
    const chunks = await collect(await tts().stream(INPUT)) as HttpSynthesisChunk[];
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0]!.isFinal, true);
  });

  it('rejects invalid base64 audio and non-object stream data as protocol', async () => {
    await setup((_req, res) => sse(res, 'data: {"output":{"audio":{"data":"%%%"}}}\n\n'));
    await assert.rejects(async () => collect(await tts().stream(INPUT)), (err: unknown) => {
      assert.ok(isDashScopeError(err));
      assert.equal(err.kind, 'protocol');
      assert.match(err.message, /invalid synthesis audio data/);
      return true;
    });

    await setup((_req, res) => sse(res, 'data: {"output":{"audio":{"data":"QQ"}}}\n\n'));
    await assert.rejects(async () => collect(await tts().stream(INPUT)), /invalid synthesis audio data/);

    await setup((_req, res) => sse(res, 'data: [1,2]\n\n', { 'x-request-id': 'req-header' }));
    await assert.rejects(async () => collect(await tts().stream(INPUT)), (err: unknown) => {
      assert.ok(isDashScopeError(err));
      assert.equal(err.kind, 'protocol');
      assert.match(err.message, /invalid synthesis stream data/);
      assert.equal(err.requestId, 'req-header');
      return true;
    });

    await setup((_req, res) => sse(res, 'data: not json\n\n'));
    await assert.rejects(async () => collect(await tts().stream(INPUT)), /invalid synthesis stream data/);
  });

  it('rejects a malformed SSE status line as protocol', async () => {
    await setup((_req, res) => sse(res, 'status: abc\ndata: {"output":{}}\n\n'));
    await assert.rejects(async () => collect(await tts().stream(INPUT)), (err: unknown) => {
      assert.ok(isDashScopeError(err));
      assert.equal(err.kind, 'protocol');
      assert.match(err.message, /invalid SSE status line/);
      return true;
    });
  });

  it('close() releases the response before the first part is read', async () => {
    let released: () => void = () => {};
    const closed = new Promise<void>((resolve) => { released = resolve; });
    await setup((req, res) => {
      req.on('close', () => released());
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"output":{}}\n\n');
      // Keep the response open: only close() can end the iteration.
    });
    const stream = await tts().stream(INPUT);
    stream.close();
    stream.close(); // Idempotent.
    const chunks = await collect(stream);
    assert.deepEqual(chunks, []);
    await closed;
  });
});