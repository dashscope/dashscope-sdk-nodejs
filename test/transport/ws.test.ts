import assert from 'node:assert/strict';
import { WebSocketServer, type WebSocket } from 'ws';
import type { IncomingMessage } from 'node:http';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createNetServer, type AddressInfo } from 'node:net';
import { getEventListeners } from 'node:events';
import { WsSession } from '../../src/transport/ws/session.js';
import { WsTransport } from '../../src/transport/ws/index.js';
import { resolveConfig } from '../../src/config/resolve.js';
import {
  WS_PATHS,
  resetLegacyNotice,
  resolveWsBaseURL,
} from '../../src/config/endpoints.js';
import { isDashScopeError, type DashScopeError } from '../../src/core/errors.js';
import { SDK_VERSION } from '../../src/core/version.js';

interface Peer {
  ws: WebSocket;
  req: IncomingMessage;
  frames: { data: Buffer; isBinary: boolean }[];
  closeCode: number | undefined;
}

interface Harness {
  url: string;
  nextPeer(): Promise<Peer>;
  close(): Promise<void>;
}

function startWsServer(
  onMessage?: (peer: Peer, data: Buffer, isBinary: boolean) => void,
): Harness {
  const server = new WebSocketServer({ port: 0 });
  const peers: Peer[] = [];
  const pending: ((peer: Peer) => void)[] = [];
  let consumed = 0;
  server.on('connection', (ws, req) => {
    const peer: Peer = { ws, req, frames: [], closeCode: undefined };
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      peer.frames.push({ data, isBinary });
      onMessage?.(peer, data, isBinary);
    });
    ws.on('close', (code) => {
      peer.closeCode = code;
    });
    peers.push(peer);
    const resolve = pending.shift();
    if (resolve !== undefined) resolve(peer);
  });
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    nextPeer(): Promise<Peer> {
      const existing = peers[consumed];
      if (existing !== undefined) {
        consumed += 1;
        return Promise.resolve(existing);
      }
      return new Promise((resolve) => {
        pending.push((peer) => {
          consumed += 1;
          resolve(peer);
        });
      });
    },
    close(): Promise<void> {
      for (const peer of peers) peer.ws.terminate();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

/** run-task → task-started, finish-task → task-finished, wire task_id kept. */
function echoTask(peer: Peer, data: Buffer, isBinary: boolean): void {
  if (isBinary) return;
  const frame = JSON.parse(data.toString('utf-8')) as {
    header: { action: string; task_id: string };
  };
  const { action, task_id: taskId } = frame.header;
  if (action === 'run-task') {
    peer.ws.send(event('task-started', taskId));
  } else if (action === 'finish-task') {
    peer.ws.send(event('task-finished', taskId));
  }
}

function event(
  name: string,
  taskId: string,
  extra?: Record<string, unknown>,
  payload?: Record<string, unknown>,
): string {
  return JSON.stringify({
    header: { event: name, task_id: taskId, request_id: 'r-1', ...extra },
    payload: payload ?? {},
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(check: () => boolean, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await sleep(5);
  }
}

function kindOf(err: unknown): string {
  assert.ok(isDashScopeError(err), `expected DashScopeError, got ${String(err)}`);
  return (err as DashScopeError).kind;
}

const sessions: WsSession[] = [];
let harness: Harness | undefined;

async function openSession(
  url: string,
  overrides?: Partial<Parameters<typeof WsSession.open>[0]>,
): Promise<WsSession> {
  const session = await WsSession.open({ url, timeoutMs: 5000, ...overrides });
  sessions.push(session);
  return session;
}

/** Open + run-task against an auto-echo server; returns started session. */
async function startedSession(
  overrides?: Partial<Parameters<typeof WsSession.open>[0]>,
): Promise<{ session: WsSession; peer: Peer }> {
  harness = startWsServer(echoTask);
  const session = await openSession(harness.url, overrides);
  const peer = await harness.nextPeer();
  await session.runTask({
    taskGroup: 'audio',
    task: 'tts',
    function: 'SpeechSynthesizer',
    model: 'cosyvoice-v1',
  });
  return { session, peer };
}

afterEach(async () => {
  for (const session of sessions.splice(0)) session.close();
  if (harness !== undefined) {
    await harness.close();
    harness = undefined;
  }
  // Let terminated sockets finish so mocha does not hang on handles.
  await sleep(10);
});

describe('transport/ws WsSession', () => {
  it('assembles handshake headers: auth wins, caller overrides defaults', async () => {
    harness = startWsServer();
    const session = await openSession(harness.url, {
      apiKey: 'sk-test',
      workspace: 'ws-test',
      module: 'audio',
      headers: {
        'X-Test': 'forward-me',
        'user-agent': 'custom-agent',
        authorization: 'Bearer evil',
        'x-dashscope-workspace': 'evil-space',
      },
    });
    const peer = await harness.nextPeer();
    const headers = peer.req.headers;
    assert.equal(headers['authorization'], 'Bearer sk-test');
    assert.equal(headers['x-dashscope-workspace'], 'ws-test');
    assert.equal(headers['x-test'], 'forward-me');
    assert.equal(headers['user-agent'], 'custom-agent');
    assert.equal(
      headers['x-dashscope-sdk-client'],
      `node-sdk/${SDK_VERSION}/audio2`,
    );
    assert.ok(headers['x-dashscope-sdk-session-id']);
    assert.equal(headers['x-dashscope-client-request-id'], undefined);
    session.close();
  });

  it('sends default user-agent and honors the sdk-header kill switch', async () => {
    harness = startWsServer();
    const first = await openSession(harness.url, { module: 'audio' });
    const peer = await harness.nextPeer();
    assert.equal(
      peer.req.headers['user-agent'],
      `dashscope-sdk-nodejs/${SDK_VERSION}`,
    );
    first.close();
    process.env['DASHSCOPE_DISABLE_SDK_HEADERS'] = '1';
    try {
      const second = await openSession(harness.url, { module: 'audio' });
      const peer2 = await harness.nextPeer();
      assert.equal(peer2.req.headers['x-dashscope-sdk-client'], undefined);
      assert.equal(peer2.req.headers['x-dashscope-sdk-session-id'], undefined);
      second.close();
    } finally {
      delete process.env['DASHSCOPE_DISABLE_SDK_HEADERS'];
    }
  });

  it('run-task wire shape, task-started wait and request id adoption', async () => {
    harness = startWsServer(echoTask);
    const session = await openSession(harness.url);
    const peer = await harness.nextPeer();
    const started = await session.runTask({
      taskGroup: 'audio',
      task: 'tts',
      function: 'SpeechSynthesizer',
      model: 'cosyvoice-v1',
      parameters: { voice: 'longxiaochun' },
    });
    const sent = JSON.parse(peer.frames[0]!.data.toString('utf-8'));
    assert.deepEqual(sent, {
      header: {
        action: 'run-task',
        task_id: session.taskId,
        streaming: 'duplex',
      },
      payload: {
        task_group: 'audio',
        task: 'tts',
        function: 'SpeechSynthesizer',
        model: 'cosyvoice-v1',
        input: {},
        parameters: { voice: 'longxiaochun' },
      },
    });
    assert.equal(
      (started['header'] as Record<string, unknown>)['event'],
      'task-started',
    );
    assert.equal(session.requestId, 'r-1');
    assert.equal(session.finished, false);
    // a second run-task on the same session is a state violation
    await assert.rejects(session.runTask({
      taskGroup: 'audio',
      task: 'tts',
      function: 'SpeechSynthesizer',
      model: 'm',
    }), (err) => kindOf(err) === 'closed');
  });

  it('run-task passes resources and streaming override when provided', async () => {
    harness = startWsServer(echoTask);
    const session = await openSession(harness.url);
    const peer = await harness.nextPeer();
    await session.runTask({
      taskGroup: 'a',
      task: 't',
      function: 'f',
      model: 'm',
      input: { text: 'hi' },
      resources: [{ resource_id: 'r', resource_type: 'vocabulary' }],
      streaming: 'out',
    });
    const sent = JSON.parse(peer.frames[0]!.data.toString('utf-8'));
    assert.equal(sent.header.streaming, 'out');
    assert.deepEqual(sent.payload.input, { text: 'hi' });
    assert.deepEqual(sent.payload.resources, [
      { resource_id: 'r', resource_type: 'vocabulary' },
    ]);
    assert.equal(sent.payload.parameters, undefined);
  });

  it('run-task rejects a wrong first event and closes the session', async () => {
    harness = startWsServer((peer, data, isBinary) => {
      if (isBinary) return;
      const frame = JSON.parse(data.toString('utf-8'));
      peer.ws.send(event('result-generated', frame.header.task_id));
    });
    const session = await openSession(harness.url);
    await harness.nextPeer();
    await assert.rejects(
      session.runTask({ taskGroup: 'a', task: 't', function: 'f', model: 'm' }),
      (err) => kindOf(err) === 'protocol' && /expected task-started/.test((err as Error).message),
    );
    await assert.rejects(session.recv(), (err) => kindOf(err) === 'closed');
  });

  it('task-failed during handshake surfaces service code/message/body', async () => {
    harness = startWsServer((peer, data, isBinary) => {
      if (isBinary) return;
      const frame = JSON.parse(data.toString('utf-8'));
      peer.ws.send(
        event('task-failed', frame.header.task_id, {
          error_code: 'InvalidParameter',
          error_message: 'bad text',
        }),
      );
    });
    const session = await openSession(harness.url);
    await harness.nextPeer();
    await assert.rejects(
      session.runTask({ taskGroup: 'a', task: 't', function: 'f', model: 'm' }),
      (err) => {
        assert.ok(isDashScopeError(err));
        const e = err as DashScopeError;
        assert.equal(e.kind, 'service');
        assert.equal(e.code, 'InvalidParameter');
        assert.equal(e.message, 'bad text');
        assert.equal(e.requestId, 'r-1');
        assert.ok(e.body);
        return true;
      },
    );
  });

  it('binary/continue/finish wire frames and input state guards', async () => {
    // Only run-task is answered: the terminal event must not race the
    // cancel-after-stop assertions below.
    harness = startWsServer((peer, data, isBinary) => {
      if (isBinary) return;
      const frame = JSON.parse(data.toString('utf-8'));
      if (frame.header.action === 'run-task') {
        peer.ws.send(event('task-started', frame.header.task_id));
      }
    });
    const session = await openSession(harness.url);
    const peer = await harness.nextPeer();
    await session.runTask({ taskGroup: 'a', task: 't', function: 'f', model: 'm' });
    await session.sendBinary(new Uint8Array([1, 2, 3]));
    await session.continueTask({ text: '你' });
    await session.finishTask();
    await waitFor(() => peer.frames.length >= 4);
    assert.equal(peer.frames[1]!.isBinary, true);
    assert.deepEqual(new Uint8Array(peer.frames[1]!.data), new Uint8Array([1, 2, 3]));
    assert.deepEqual(JSON.parse(peer.frames[2]!.data.toString('utf-8')).payload, {
      input: { text: '你' },
    });
    assert.deepEqual(JSON.parse(peer.frames[3]!.data.toString('utf-8')).payload, {
      input: {},
    });
    // input finished: no more text/binary; finish again is a no-op
    await assert.rejects(session.continueTask({ text: 'late' }), (err) => kindOf(err) === 'closed');
    await assert.rejects(session.sendBinary(new Uint8Array([9])), (err) => kindOf(err) === 'closed');
    await session.finishTask();
    assert.equal(peer.frames.length, 4);
    // cancel still allowed once after a plain finish
    await session.finishTask({ directive: 'cancel' });
    await waitFor(() => peer.frames.length >= 5);
    assert.deepEqual(JSON.parse(peer.frames[4]!.data.toString('utf-8')).payload, {
      input: { directive: 'cancel' },
    });
    await session.finishTask({ directive: 'cancel' });
    await session.finishTask();
    assert.equal(peer.frames.length, 5);
    // the server then reports the terminal event; drain to completion
    peer.ws.send(event('task-finished', session.taskId));
    for (;;) {
      const frame = await session.recv();
      if (frame === null) break;
    }
    assert.equal(session.finished, true);
    // cancel after terminal sends nothing
    await session.finishTask({ directive: 'cancel' });
    assert.equal(peer.frames.length, 5);
  });

  it('rejects input before start, non-bytes, and everything after close', async () => {
    harness = startWsServer(echoTask);
    const session = await openSession(harness.url);
    await harness.nextPeer();
    await assert.rejects(session.sendBinary(new Uint8Array([1])), (err) => kindOf(err) === 'closed');
    await assert.rejects(session.continueTask({}), (err) => kindOf(err) === 'closed');
    await assert.rejects(session.finishTask(), (err) => kindOf(err) === 'closed');
    await session.runTask({ taskGroup: 'a', task: 't', function: 'f', model: 'm' });
    await assert.rejects(
      session.sendBinary('not bytes' as unknown as Uint8Array),
      (err) => kindOf(err) === 'invalid_request',
    );
    session.close();
    session.close(); // idempotent
    await assert.rejects(session.recv(), (err) => kindOf(err) === 'closed');
    await assert.rejects(session.sendBinary(new Uint8Array([1])), (err) => kindOf(err) === 'closed');
    await assert.rejects(session.finishTask(), (err) => kindOf(err) === 'closed');
  });

  it('recv delivers JSON and binary via isBinary, null after finished', async () => {
    harness = startWsServer(echoTask);
    const session = await openSession(harness.url);
    const peer = await harness.nextPeer();
    await session.runTask({ taskGroup: 'a', task: 't', function: 'f', model: 'm' });
    peer.ws.send(event('result-generated', session.taskId, { request_id: 'r-2' }, { output: { sentence: '你好' } }));
    peer.ws.send(Buffer.from([0, 255]), { binary: true });
    peer.ws.send(event('task-finished', session.taskId, { request_id: '' }, { usage: { characters: 2 } }));
    const first = await session.recv();
    assert.ok(!(first instanceof Uint8Array));
    assert.equal(session.requestId, 'r-2');
    const second = await session.recv();
    assert.ok(second instanceof Uint8Array);
    assert.deepEqual(new Uint8Array(second), new Uint8Array([0, 255]));
    const third = await session.recv();
    assert.ok(!(third instanceof Uint8Array));
    // empty request_id must not clobber the adopted one
    assert.equal(session.requestId, 'r-2');
    assert.equal(session.finished, true);
    assert.equal(await session.recv(), null);
    await assert.rejects(session.recvEvent(), (err) => kindOf(err) === 'closed');
  });

  it('recvEvent skips binary frames', async () => {
    const { session, peer } = await startedSession();
    peer.ws.send(Buffer.from([7]), { binary: true });
    peer.ws.send(event('result-generated', session.taskId));
    const evt = await session.recvEvent();
    assert.equal((evt['header'] as Record<string, unknown>)['event'], 'result-generated');
  });

  it('premature EOF is a connection error, never success', async () => {
    harness = startWsServer(echoTask);
    const session = await openSession(harness.url);
    const peer = await harness.nextPeer();
    await session.runTask({ taskGroup: 'a', task: 't', function: 'f', model: 'm' });
    peer.ws.terminate();
    await assert.rejects(session.recv(), (err) => {
      assert.equal(kindOf(err), 'connection');
      assert.match((err as Error).message, /closed before task-finished/);
      return true;
    });
    await assert.rejects(session.recv(), (err) => kindOf(err) === 'closed');
  });

  it('malformed frames fail with protocol: non-JSON, missing header, foreign task', async () => {
    for (const raw of ['not json', '{"no_header":1}', JSON.stringify({ header: { event: 'task-started', task_id: 'other' } })]) {
      harness = startWsServer(echoTask);
      const session = await openSession(harness.url);
      const peer = await harness.nextPeer();
      await session.runTask({ taskGroup: 'a', task: 't', function: 'f', model: 'm' });
      peer.ws.send(raw);
      await assert.rejects(session.recv(), (err) => kindOf(err) === 'protocol');
      session.close();
      await harness.close();
      harness = undefined;
      await sleep(10);
    }
  });

  it('empty text frame counts as premature EOF', async () => {
    const { session, peer } = await startedSession();
    peer.ws.send('');
    await assert.rejects(session.recv(), (err) => kindOf(err) === 'connection');
  });

  it('task-failed mid-stream: message fallback and numeric code', async () => {
    const { session, peer } = await startedSession();
    peer.ws.send(event('task-failed', session.taskId, { error_code: 42, error_message: '' }));
    await assert.rejects(session.recv(), (err) => {
      assert.ok(isDashScopeError(err));
      const e = err as DashScopeError;
      assert.equal(e.kind, 'service');
      assert.equal(e.code, '42');
      assert.equal(e.message, 'task failed');
      return true;
    });
    assert.equal(session.finished, true);
  });

  it('close performs the Close handshake and settles pending reads', async () => {
    const { session, peer } = await startedSession();
    const pending = session.recv();
    const rejected = assert.rejects(pending, (err) => kindOf(err) === 'closed');
    session.close();
    await rejected;
    await waitFor(() => peer.closeCode !== undefined);
    assert.equal(peer.closeCode, 1000);
    // stale frames after close are shutdown echoes, not caller errors
    peer.ws.send(event('result-generated', session.taskId));
    await sleep(20);
  });

  it('concurrent waiters settle FIFO in frame order', async () => {
    const { session, peer } = await startedSession();
    const first = session.recv();
    const second = session.recv();
    peer.ws.send(Buffer.from([1]), { binary: true });
    peer.ws.send(Buffer.from([2]), { binary: true });
    const a = await first;
    const b = await second;
    assert.deepEqual(new Uint8Array(a as Uint8Array), new Uint8Array([1]));
    assert.deepEqual(new Uint8Array(b as Uint8Array), new Uint8Array([2]));
  });

  it('bounded queue: overflow fails the session, oldest frame evicted', async () => {
    const { session, peer } = await startedSession();
    // Wait for every frame to flush to the socket before draining, so
    // the overflow premise does not depend on a fixed sleep duration.
    const flushed: Promise<void>[] = [];
    for (let i = 0; i < 1100; i += 1) {
      const buf = Buffer.alloc(4);
      buf.writeUInt32LE(i);
      flushed.push(
        new Promise<void>((resolve, reject) => {
          peer.ws.send(buf, { binary: true }, (err) =>
            err ? reject(err) : resolve(),
          );
        }),
      );
    }
    await Promise.all(flushed);
    // Let the client's message events run to completion.
    await sleep(100);
    let count = 0;
    let firstIndex = -1;
    for (;;) {
      try {
        const frame = await session.recv();
        if (frame === null) break;
        const bytes = frame as Uint8Array;
        const index = new DataView(
          bytes.buffer,
          bytes.byteOffset,
          bytes.byteLength,
        ).getUint32(0, true);
        if (firstIndex < 0) firstIndex = index;
        count += 1;
      } catch (err) {
        assert.equal(kindOf(err), 'connection');
        assert.match((err as Error).message, /queue capacity exceeded/);
        break;
      }
    }
    assert.equal(count, 1023);
    assert.equal(firstIndex, 1);
  });

  it('idle read timeout closes the session', async () => {
    const { session } = await startedSession({ timeoutMs: 120 });
    await assert.rejects(session.recv(), (err) => kindOf(err) === 'timeout');
    await assert.rejects(session.recv(), (err) => kindOf(err) === 'closed');
  });

  it('abort signal rejects pending reads with aborted', async () => {
    const controller = new AbortController();
    const { session } = await startedSession({ signal: controller.signal });
    const pending = assert.rejects(session.recv(), (err) => kindOf(err) === 'aborted');
    controller.abort();
    await pending;
    await assert.rejects(session.recv(), (err) => kindOf(err) === 'closed');
  });

  it('handshake timeout maps to kind timeout', async () => {
    // A TCP peer that never answers the upgrade.
    const net = createNetServer(() => {});
    await new Promise<void>((resolve) => net.listen(0, '127.0.0.1', resolve));
    const url = `ws://127.0.0.1:${(net.address() as AddressInfo).port}`;
    try {
      await assert.rejects(
        WsSession.open({ url, timeoutMs: 80 }),
        (err) => kindOf(err) === 'timeout',
      );
    } finally {
      net.close();
    }
  });

  it('handshake HTTP rejection keeps status and body request id', async () => {
    const body = '{"request_id":"rid-401"}';
    const http = createHttpServer();
    http.on('upgrade', (_req, socket) => {
      socket.end(
        `HTTP/1.1 401 Unauthorized\r\nx-request-id: rid-header\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      );
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}`;
    try {
      await assert.rejects(WsSession.open({ url, timeoutMs: 2000 }), (err) => {
        assert.ok(isDashScopeError(err));
        const e = err as DashScopeError;
        assert.equal(e.kind, 'http');
        assert.equal(e.status, 401);
        assert.equal(e.requestId, 'rid-401');
        return true;
      });
    } finally {
      http.close();
    }
  });

  it('handshake rejection body stall still resolves under the deadline', async () => {
    const http = createHttpServer();
    http.on('upgrade', (_req, socket) => {
      // Headers promise a body that never arrives.
      socket.write(
        'HTTP/1.1 401 Unauthorized\r\nx-request-id: rid-stall\r\ncontent-length: 100\r\n\r\n',
      );
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}`;
    try {
      await assert.rejects(WsSession.open({ url, timeoutMs: 120 }), (err) => {
        assert.ok(isDashScopeError(err));
        const e = err as DashScopeError;
        assert.equal(e.kind, 'http');
        assert.equal(e.status, 401);
        assert.equal(e.requestId, 'rid-stall');
        return true;
      });
    } finally {
      http.close();
    }
  });

  it('abort during handshake body read rejects with aborted', async () => {
    const http = createHttpServer();
    http.on('upgrade', (_req, socket) => {
      socket.write(
        'HTTP/1.1 401 Unauthorized\r\ncontent-length: 100\r\n\r\n',
      );
    });
    await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve));
    const url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const controller = new AbortController();
    try {
      const pending = assert.rejects(
        WsSession.open({ url, timeoutMs: 5000, signal: controller.signal }),
        (err) => kindOf(err) === 'aborted',
      );
      setTimeout(() => controller.abort(), 50);
      await pending;
    } finally {
      http.close();
    }
  });

  it('handshake abort listeners do not accumulate on a shared signal', async () => {
    harness = startWsServer();
    const controller = new AbortController();
    for (let i = 0; i < 12; i += 1) {
      const session = await openSession(harness.url, {
        signal: controller.signal,
      });
      session.close();
    }
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
  });

  it('send failure closes the session', async () => {
    const { session, peer } = await startedSession();
    peer.ws.terminate();
    await sleep(30);
    await assert.rejects(
      session.continueTask({ text: 'late' }),
      (err) => kindOf(err) === 'connection' || kindOf(err) === 'closed',
    );
    // The queued EOF error drains before the closed-state check.
    await assert.rejects(
      session.recv(),
      (err) => kindOf(err) === 'closed' || kindOf(err) === 'connection',
    );
  });
});

describe('transport/ws WsTransport', () => {
  it('binds config defaults and validates overrides', async () => {
    const config = resolveConfig(
      { apiKey: 'sk-test', workspace: 'ws-test', timeoutMs: 5000 },
      {},
    );
    const transport = new WsTransport(config);
    harness = startWsServer();
    const session = await transport.open({ url: harness.url, module: 'audio' });
    sessions.push(session as WsSession);
    const peer = await harness.nextPeer();
    assert.equal(peer.req.headers['authorization'], 'Bearer sk-test');
    assert.equal(peer.req.headers['x-dashscope-workspace'], 'ws-test');
    session.close();
    await assert.rejects(transport.open({ url: harness.url, timeoutMs: 0 }), (err) => kindOf(err) === 'configuration');
    await assert.rejects(transport.open({ url: harness.url, region: 'mars-1' }), (err) => kindOf(err) === 'configuration');
  });
});

describe('config ws endpoint derivation', () => {
  it('workspace gateway, legacy fallback and workspace validation', () => {
    assert.equal(
      resolveWsBaseURL('llm-x', 'cn-beijing', WS_PATHS.inference),
      'wss://llm-x.cn-beijing.maas.aliyuncs.com/api-ws/v1/inference',
    );
    assert.equal(
      resolveWsBaseURL('llm-x', 'ap-southeast-1', WS_PATHS.realtime),
      'wss://llm-x.ap-southeast-1.maas.aliyuncs.com/api-ws/v1/realtime',
    );
    resetLegacyNotice();
    assert.equal(
      resolveWsBaseURL(undefined, 'ap-southeast-1', WS_PATHS.inference),
      'wss://dashscope-intl.aliyuncs.com/api-ws/v1/inference',
    );
    assert.equal(
      resolveWsBaseURL(undefined, 'cn-beijing', WS_PATHS.inference),
      'wss://dashscope.aliyuncs.com/api-ws/v1/inference',
    );
    assert.throws(
      () => resolveWsBaseURL('bad.space', 'cn-beijing', WS_PATHS.inference),
      (err) => kindOf(err) === 'configuration',
    );
  });
});