import assert from 'node:assert/strict';
import type http from 'node:http';
import net from 'node:net';
import { HttpClient, ERROR_BODY_CAP_BYTES } from '../../src/transport/http/httpClient.js';
import type { RequestSpec } from '../../src/core/request.js';
import { isDashScopeError, type DashScopeError } from '../../src/core/errors.js';
import { SDK_VERSION } from '../../src/core/version.js';
import {
  startServer,
  testConfig,
  collectBytes,
  type TestServer,
} from '../helpers/httpServer.js';

function spec(overrides: Partial<RequestSpec> = {}): RequestSpec {
  return {
    route: 'native',
    method: 'POST',
    path: '/services/aigc/text-generation/generation',
    body: { model: 'qwen-plus', input: { messages: [] } },
    responseMode: 'json',
    retryable: false,
    module: 'aigc',
    ...overrides,
  };
}

async function expectKind(
  promise: Promise<unknown>,
  kind: string,
): Promise<DashScopeError> {
  try {
    await promise;
  } catch (err) {
    assert.ok(isDashScopeError(err), `expected DashScopeError, got ${err}`);
    assert.equal(err.kind, kind);
    return err;
  }
  return assert.fail(`expected a ${kind} error, but the call succeeded`);
}

describe('transport/http client', () => {
  let server: TestServer;
  let client: HttpClient;
  let requests: Array<{
    method: string;
    url: string;
    headers: http.IncomingHttpHeaders;
    body: string;
  }>;

  afterEach(async () => {
    client?.close();
    await server?.close();
  });

  async function setup(
    handler: http.RequestListener,
    env: Readonly<Record<string, string | undefined>> = {},
  ) {
    requests = [];
    server = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        requests.push({
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        handler(req, res);
      });
    });
    client = new HttpClient(testConfig(server.url), env);
  }

  it('sends auth, workspace and identification headers; parses JSON response', async () => {
    await setup((_req, res) => {
      res.writeHead(200, {
        'content-type': 'application/json',
        'x-request-id': 'req-1',
      });
      res.end(JSON.stringify({ output: { text: 'hi' }, request_id: 'req-1' }));
    });
    const cfg = testConfig(server.url);
    cfg.workspace = 'ws-1';
    client.close();
    client = new HttpClient(cfg, {});

    const response = await client.json(spec());
    assert.equal(response.status, 200);
    assert.equal(response.requestId, 'req-1');
    assert.deepEqual(response.body, { output: { text: 'hi' }, request_id: 'req-1' });

    const sent = requests[0]!;
    assert.equal(sent.method, 'POST');
    assert.equal(sent.url, '/api/v1/services/aigc/text-generation/generation');
    assert.equal(sent.headers['authorization'], 'Bearer sk-test');
    assert.equal(sent.headers['x-dashscope-workspace'], 'ws-1');
    assert.equal(sent.headers['x-dashscope-sdk-client'], `node-sdk/${SDK_VERSION}/aigc2`);
    assert.match(sent.headers['x-dashscope-sdk-session-id'] as string, /^[0-9a-f]{32}$/);
    assert.match(sent.headers['x-dashscope-client-request-id'] as string, /^[0-9a-f]{32}$/);
    assert.equal(sent.headers['user-agent'], `dashscope-sdk-nodejs/${SDK_VERSION}`);
    assert.equal(sent.headers['content-type'], 'application/json');
    assert.deepEqual(JSON.parse(sent.body), { model: 'qwen-plus', input: { messages: [] } });
  });

  it('reports non-2xx as a typed http error preserving wire facts', async () => {
    await setup((_req, res) => {
      res.writeHead(429, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ code: 'Throttling', message: 'rate limited', request_id: 'req-e' }));
    });
    const err = await expectKind(client.json(spec()), 'http');
    assert.equal(err.code, 'Throttling');
    assert.equal(err.status, 429);
    assert.equal(err.requestId, 'req-e');
    assert.match(err.clientRequestId!, /^[0-9a-f]{32}$/);
    assert.deepEqual(err.body, { code: 'Throttling', message: 'rate limited', request_id: 'req-e' });
    assert.equal(requests.length, 1); // chat POST is never replayed
  });

  it('caps the error body at 64 KiB and reads it once', async () => {
    const big = JSON.stringify({ code: 'InternalError', message: 'x'.repeat(200 * 1024) });
    await setup((_req, res) => {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(big);
    });
    const err = await expectKind(client.json(spec()), 'http');
    assert.equal(err.status, 500);
    assert.ok(typeof err.body === 'string');
    assert.ok((err.body as string).length <= ERROR_BODY_CAP_BYTES);
    assert.equal(requests.length, 1);
  });

  it('retries eligible reads with the same client request id, honoring retry-after-ms', async () => {
    let calls = 0;
    await setup((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(503, { 'retry-after-ms': '10' });
        res.end(JSON.stringify({ code: 'ServiceUnavailable', message: 'busy' }));
        return;
      }
      res.writeHead(200, { 'x-request-id': 'req-ok' });
      res.end(JSON.stringify({ ok: true }));
    });
    const response = await client.json(
      spec({ method: 'GET', body: undefined, retryable: true }),
    );
    assert.equal(response.status, 200);
    assert.equal(requests.length, 2);
    const id1 = requests[0]!.headers['x-dashscope-client-request-id'];
    const id2 = requests[1]!.headers['x-dashscope-client-request-id'];
    assert.equal(id1, id2);
  });

  it('gives up after 2 retries and surfaces the last error', async () => {
    await setup((_req, res) => {
      res.writeHead(500, { 'retry-after-ms': '1' });
      res.end(JSON.stringify({ code: 'InternalError', message: 'down' }));
    });
    const err = await expectKind(
      client.json(spec({ method: 'GET', body: undefined, retryable: true })),
      'http',
    );
    assert.equal(err.status, 500);
    assert.equal(requests.length, 3); // initial + 2 retries
  });

  it('never retries non-replayable requests even on 500', async () => {
    await setup((_req, res) => {
      res.writeHead(500);
      res.end('{}');
    });
    await expectKind(client.json(spec()), 'http');
    assert.equal(requests.length, 1);
  });

  it('replays a transient connection reset for eligible reads', async () => {
    let calls = 0;
    await setup((_req, res) => {
      calls += 1;
      if (calls === 1) {
        // Drop the socket before any response byte: ECONNRESET / hang up.
        res.socket?.destroy();
        return;
      }
      res.writeHead(200, { 'x-request-id': 'req-ok' });
      res.end(JSON.stringify({ ok: true }));
    });
    const response = await client.json(
      spec({ method: 'GET', body: undefined, retryable: true }),
    );
    assert.equal(response.status, 200);
    assert.equal(requests.length, 2);
    assert.equal(
      requests[0]!.headers['x-dashscope-client-request-id'],
      requests[1]!.headers['x-dashscope-client-request-id'],
    );
  });

  it('does not replay persistent connection failures (malformed response)', async () => {
    let connections = 0;
    const raw = net.createServer((socket) => {
      connections += 1;
      socket.on('data', () => socket.end('NOT-HTTP/1.1 garbage\r\n\r\n'));
    });
    await new Promise<void>((resolve) => raw.listen(0, '127.0.0.1', resolve));
    const port = (raw.address() as net.AddressInfo).port;
    client = new HttpClient(testConfig(`http://127.0.0.1:${port}`), {});
    try {
      await expectKind(
        client.json(spec({ method: 'GET', body: undefined, retryable: true })),
        'connection',
      );
      assert.equal(connections, 1); // parse failure is persistent: no replay
    } finally {
      await new Promise<void>((resolve) => raw.close(() => resolve()));
    }
  });

  it('does not retry non-retryable statuses like 401', async () => {
    await setup((_req, res) => {
      res.writeHead(401);
      res.end(JSON.stringify({ code: 'InvalidApiKey', message: 'bad key' }));
    });
    const err = await expectKind(
      client.json(spec({ method: 'GET', body: undefined, retryable: true })),
      'http',
    );
    assert.equal(err.code, 'InvalidApiKey');
    assert.equal(requests.length, 1);
  });

  it('enforces the shared deadline as a timeout error', async () => {
    await setup((_req, res) => {
      setTimeout(() => {
        res.writeHead(200);
        res.end('{}');
      }, 300);
    });
    const err = await expectKind(client.json(spec(), { timeoutMs: 50 }), 'timeout');
    assert.match(err.message, /50ms/);
  });

  it('maps caller cancellation to aborted', async () => {
    await setup((_req, res) => {
      setTimeout(() => {
        res.writeHead(200);
        res.end('{}');
      }, 300);
    });
    const controller = new AbortController();
    const pending = client.json(spec(), { signal: controller.signal });
    setTimeout(() => controller.abort(), 20);
    await expectKind(pending, 'aborted');
  });

  it('rejects calls after close with closed, idempotently', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end('{}');
    });
    client.close();
    client.close();
    await expectKind(client.json(spec()), 'closed');
    assert.equal(requests.length, 0);
  });

  it('aborts an in-flight stream with closed when the client closes', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: first\n\n');
      // Keep the connection open; the client close must terminate it.
    });
    const response = await client.stream(spec({ responseMode: 'stream' }));
    const iterator = response.stream[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(first.done, false);
    client.close();
    await assert.rejects(
      () => iterator.next(),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'closed');
        return true;
      },
    );
  });

  it('delivers a byte stream that can be collected and destroyed', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: a\n\ndata: b\n\n');
    });
    const response = await client.stream(spec({ responseMode: 'stream' }));
    assert.equal(response.status, 200);
    const text = await collectBytes(response.stream);
    assert.equal(text, 'data: a\n\ndata: b\n\n');
    response.stream.destroy(); // idempotent after natural end
  });

  it('rejects a second consumer of the same byte stream', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end('data: a\n\n');
    });
    const response = await client.stream(spec({ responseMode: 'stream' }));
    await collectBytes(response.stream);
    await assert.rejects(
      () => collectBytes(response.stream),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'closed');
        return true;
      },
    );
  });

  it('reports invalid JSON on 200 as a protocol error', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('<html>gateway</html>');
    });
    await expectKind(client.json(spec()), 'protocol');
  });

  it('never follows redirects', async () => {
    await setup((_req, res) => {
      res.writeHead(302, { location: 'https://evil.example.com/' });
      res.end();
    });
    const err = await expectKind(client.json(spec()), 'http');
    assert.equal(err.status, 302);
    assert.equal(requests.length, 1);
  });

  it('rejects paths that escape the service root', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end('{}');
    });
    await expectKind(client.json(spec({ path: '/../../etc' })), 'invalid_request');
    await expectKind(client.json(spec({ path: 'https://evil.example.com/x' })), 'invalid_request');
    assert.equal(requests.length, 0);
  });

  it('protocol admission headers pass; auth headers cannot be overridden', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end('{}');
    });
    await client.json(
      spec({
        responseMode: 'stream',
        headers: {
          'X-DashScope-SSE': 'enable',
          Authorization: 'Bearer evil',
          'X-DashScope-WorkSpace': 'evil-ws',
        },
      }),
    );
    const sent = requests[0]!;
    assert.equal(sent.headers['x-dashscope-sse'], 'enable');
    assert.equal(sent.headers['authorization'], 'Bearer sk-test');
    assert.equal(sent.headers['x-dashscope-workspace'], undefined);
  });

  it('DASHSCOPE_DISABLE_SDK_HEADERS omits identification headers', async () => {
    await setup(
      (_req, res) => {
        res.writeHead(200);
        res.end('{}');
      },
      { DASHSCOPE_DISABLE_SDK_HEADERS: '1' },
    );
    await client.json(spec());
    const sent = requests[0]!;
    assert.equal(sent.headers['x-dashscope-sdk-client'], undefined);
    assert.equal(sent.headers['x-dashscope-sdk-session-id'], undefined);
    assert.equal(sent.headers['x-dashscope-client-request-id'], undefined);
    assert.equal(sent.headers['user-agent'], `dashscope-sdk-nodejs/${SDK_VERSION}`);
  });

  it('maps connection refusal to a connection error', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end('{}');
    });
    const port = Number(new URL(server.url).port);
    await server.close();
    // Point a fresh client at the now-closed port.
    client.close();
    client = new HttpClient(testConfig(`http://127.0.0.1:${port}`), {});
    await expectKind(client.json(spec()), 'connection');
  });
});