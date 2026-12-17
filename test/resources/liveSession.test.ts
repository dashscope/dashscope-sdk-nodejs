/**
 * LiveSession lifecycle: event_id guards, finish policy with rejected
 * close retry, the always-raise EOF contract, recoverable vs fatal
 * business errors, malformed-frame policy, close/cancel semantics,
 * events() iteration and real-socket transport behavior (anchor
 * tests/test_audio_live_session.py).
 */
import assert from 'node:assert/strict';
import type http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { Live } from '../../src/resources/audio/live/index.js';
import { LiveSession } from '../../src/resources/audio/live/session.js';
import { WsTransport } from '../../src/transport/ws/index.js';
import { resolveConfig } from '../../src/config/resolve.js';
import { DashScopeError, isDashScopeError } from '../../src/core/errors.js';
import type { WsEvent, WsRawSessionPort } from '../../src/core/ws.js';
import { FakeRawWsPort, FakeRawWsSession } from '../helpers/fakeRawWs.js';
import { sleep, waitFor } from '../helpers/fakeWs.js';

const MODEL = 'qwen-live';

function kindOf(err: unknown): string {
  assert.ok(isDashScopeError(err), `expected DashScopeError, got ${String(err)}`);
  return (err as DashScopeError).kind;
}

async function open(port = new FakeRawWsPort()): Promise<LiveSession> {
  return new Live(port).connect({ model: MODEL });
}

describe('resources/audio/live sendEvent guards', () => {
  it('mints unique event_ ids in the anchor format', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    const first = await session.muteInputAudio();
    const second = await session.muteInputAudio();
    assert.match(first, /^event_[0-9a-f]{32}$/);
    assert.match(second, /^event_[0-9a-f]{32}$/);
    assert.notEqual(first, second);
    session.close();
  });

  it('keeps an explicit event_id and never mutates the input', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    const event = { type: 'session.update', session: { model: 'm' } };
    const snapshot = structuredClone(event);
    const id = await session.sendEvent({ ...event, event_id: 'mine' });
    assert.equal(id, 'mine');
    assert.deepEqual(event, snapshot);
    assert.deepEqual(port.last().sent[0], { ...snapshot, event_id: 'mine' });
    session.close();
  });

  it('rejects invalid event_id values and stays usable', async () => {
    for (const eventId of [null, '', 'x'.repeat(129), 1]) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      await assert.rejects(
        async () => session.sendEvent({ type: 'x', event_id: eventId }),
        (err: unknown) =>
          kindOf(err) === 'invalid_request' &&
          /1 to 128/.test((err as DashScopeError).message),
      );
      assert.equal(port.last().sent.length, 0);
      await session.muteInputAudio();
      assert.equal(port.last().sent.length, 1);
      session.close();
    }
  });

  it('accepts a 128-character event_id', async () => {
    const session = await open();
    const id = 'x'.repeat(128);
    assert.equal(await session.sendEvent({ type: 'x', event_id: id }), id);
    session.close();
  });

  it('rejects missing, blank and non-string types and stays usable', async () => {
    for (const type of [undefined, null, '', '   ', 123]) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      await assert.rejects(
        async () => session.sendEvent({ type }),
        (err: unknown) =>
          kindOf(err) === 'invalid_request' &&
          /nonempty string/.test((err as DashScopeError).message),
      );
      assert.equal(port.last().sent.length, 0);
      await session.muteInputAudio();
      assert.equal(port.last().sent.length, 1);
      session.close();
    }
  });

  it('an unserializable close does not poison the finish state', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    const circular: Record<string, unknown> = { type: 'session.close' };
    circular['self'] = circular;
    await assert.rejects(
      async () => session.sendEvent(circular),
      (err: unknown) => kindOf(err) === 'invalid_request',
    );
    assert.equal(port.last().sent.length, 0);
    const id = await session.endSession('close_1');
    assert.equal(id, 'close_1');
    assert.equal(port.last().sent.length, 1);
    session.close();
  });

  it('an uplink failure closes the session and rethrows on later reads', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    const failure = new DashScopeError('socket gone', { kind: 'connection' });
    port.last().failSend = failure;
    await assert.rejects(
      async () => session.muteInputAudio(),
      (err: unknown) => err === failure,
    );
    assert.equal(session.closed, true);
    await assert.rejects(
      async () => session.recvEvent(),
      (err: unknown) => err === failure,
    );
  });

  it('sending on a closed session rejects with closed', async () => {
    const session = await open();
    session.close();
    await assert.rejects(
      async () => session.muteInputAudio(),
      (err: unknown) =>
        kindOf(err) === 'closed' && /not open/.test((err as DashScopeError).message),
    );
  });

  it('finish blocks other sends but repeats return the original id', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.endSession('close_1');
    await assert.rejects(
      async () => session.muteInputAudio(),
      (err: unknown) =>
        kindOf(err) === 'closed' && /finishing/.test((err as DashScopeError).message),
    );
    assert.equal(await session.endSession(), 'close_1');
    assert.equal(port.last().sent.length, 1);
    session.close();
  });
});

describe('resources/audio/live recvEvent tracking', () => {
  it('tracks session ids and tolerates missing session nodes', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    port.last().push({ type: 'session.created', session: { id: 's-1' } });
    await session.recvEvent();
    assert.equal(session.sessionId, 's-1');
    port.last().push({ type: 'session.updated' });
    await session.recvEvent();
    assert.equal(session.sessionId, 's-1');
    port.last().push({ type: 'session.updated', session: null });
    await session.recvEvent();
    assert.equal(session.sessionId, 's-1');
    port.last().push({ type: 'session.updated', session: { id: null } });
    await session.recvEvent();
    assert.equal(session.sessionId, null);
    session.close();
  });

  it('a non-object session node is a protocol failure', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    port.last().push({ type: 'session.created', session: [] });
    let first: unknown;
    await assert.rejects(
      async () => session.recvEvent(),
      (err: unknown) => {
        first = err;
        return (
          kindOf(err) === 'protocol' &&
          /JSON session object/.test((err as DashScopeError).message)
        );
      },
    );
    assert.equal(session.closed, true);
    await assert.rejects(
      async () => session.recvEvent(),
      (err: unknown) => err === first,
    );
  });

  it('session.closed records the reason and ends the session', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.endSession();
    const closedFrame = { type: 'session.closed', reason: 'normal' };
    port.last().push(closedFrame);
    assert.deepEqual(await session.recvEvent(), closedFrame);
    assert.equal(session.closeReason, 'normal');
    assert.equal(session.finished, true);
    assert.equal(session.closed, true);
    assert.deepEqual(session.lastMessage, closedFrame);
    // Late frames after the terminal event are never consumed.
    port.last().push({ type: 'session.output_audio.delta', delta: 'QQ==' });
    assert.equal(await session.recvEvent(), null);
  });

  it('rejects malformed event types and rethrows the stored failure', async () => {
    const shapes: WsEvent[] = [
      {},
      { type: null },
      { type: '' },
      { type: 123 },
      { type: false },
      { type: [] },
      { type: {} },
    ];
    for (const shape of shapes) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      port.last().push(shape);
      let first: unknown;
      await assert.rejects(
        async () => session.recvEvent(),
        (err: unknown) => {
          first = err;
          return (
            kindOf(err) === 'protocol' &&
            /non-empty string event type/.test((err as DashScopeError).message)
          );
        },
      );
      assert.equal(session.closed, true);
      await assert.rejects(
        async () => session.recvEvent(),
        (err: unknown) => err === first,
      );
    }
  });

  it('a whitespace-only received type passes the non-empty check', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    port.last().push({ type: '  ' });
    assert.deepEqual(await session.recvEvent(), { type: '  ' });
    session.close();
  });
});

describe('resources/audio/live EOF contract', () => {
  for (const finishing of [false, true]) {
    it(`EOF raises before session.closed (finishing=${finishing})`, async () => {
      const port = new FakeRawWsPort();
      const session = await open(port);
      if (finishing) await session.endSession();
      port.last().pushEof();
      let first: unknown;
      await assert.rejects(
        async () => session.recvEvent(),
        (err: unknown) => {
          first = err;
          return (
            kindOf(err) === 'connection' &&
            /disconnected before session\.closed/.test((err as DashScopeError).message)
          );
        },
      );
      assert.equal(session.closeReason, undefined);
      // The stored failure rethrows on every later read.
      await assert.rejects(
        async () => session.recvEvent(),
        (err: unknown) => err === first,
      );
    });

    it(`events() raises on EOF instead of ending (finishing=${finishing})`, async () => {
      const port = new FakeRawWsPort();
      const session = await open(port);
      if (finishing) await session.endSession();
      port.last().pushEof();
      await assert.rejects(
        async () => {
          for await (const event of session.events()) {
            assert.ok(event);
          }
        },
        (err: unknown) =>
          kindOf(err) === 'connection' &&
          /disconnected before session\.closed/.test((err as DashScopeError).message),
      );
    });
  }

  it('an explicit close ends reads cleanly even while finishing', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.endSession();
    session.close();
    assert.equal(await session.recvEvent(), null);
    const seen: WsEvent[] = [];
    for await (const event of session.events()) seen.push(event);
    assert.deepEqual(seen, []);
    assert.equal(port.last().closeCalls, 1);
  });

  it('cancel aborts immediately and is idempotent', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    session.cancel();
    assert.equal(port.last().aborted, true);
    assert.equal(port.last().closeCalls, 1);
    assert.equal(await session.recvEvent(), null);
    session.cancel();
    assert.equal(port.last().closeCalls, 1);
  });

  for (const mode of ['close', 'cancel'] as const) {
    it(`${mode}() wakes a blocked events() reader cleanly`, async () => {
      const port = new FakeRawWsPort();
      const session = await open(port);
      const seen: WsEvent[] = [];
      const draining = (async () => {
        for await (const event of session.events()) seen.push(event);
      })();
      // Let the reader block on recv before detaching the socket.
      await sleep(10);
      session[mode]();
      await draining;
      assert.deepEqual(seen, []);
      assert.equal(await session.recvEvent(), null);
    });
  }

  it('cancel() wakes a blocked recvEvent to null, not an EOF failure', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    const pending = session.recvEvent();
    await sleep(10);
    session.cancel();
    assert.equal(await pending, null);
    assert.equal(await session.recvEvent(), null);
  });

  it('a late uplink failure does not replace the stored fatal error', async () => {
    const raw = new FakeRawWsSession();
    const delayed: WsRawSessionPort = {
      url: raw.url,
      get closed() {
        return raw.closed;
      },
      sendText: async (text) => {
        await sleep(20);
        await raw.sendText(text);
      },
      recv: () => raw.recv(),
      close: (abort) => raw.close(abort),
    };
    const session = new LiveSession(delayed, MODEL);
    const sending = session.muteInputAudio();
    raw.push({ type: 'error', error: { message: 'fatal boom' } });
    let stored: unknown;
    await assert.rejects(
      async () => session.recvEvent(),
      (err: unknown) => {
        stored = err;
        return kindOf(err) === 'service';
      },
    );
    // The in-flight send fails after the reader stored the fatal error.
    await assert.rejects(async () => sending);
    await assert.rejects(
      async () => session.recvEvent(),
      (err: unknown) => err === stored,
    );
  });
});

describe('resources/audio/live business errors', () => {
  const recoverableFrame = {
    type: 'error',
    error: {
      type: 'invalid_request_error',
      message: 'bad parameter',
      code: 'InvalidParameter',
    },
  };

  it('a recoverable error raises but keeps the session open', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    port.last().push(recoverableFrame);
    await assert.rejects(
      async () => session.recvEvent(),
      (err: unknown) => {
        const error = err as DashScopeError;
        return (
          kindOf(err) === 'service' &&
          error.message === 'bad parameter' &&
          error.code === 'InvalidParameter' &&
          error.status === undefined &&
          error.body === recoverableFrame
        );
      },
    );
    assert.equal(port.last().closeCalls, 0);
    assert.equal(session.closed, false);
    assert.deepEqual(session.lastMessage, recoverableFrame);
    await session.muteInputAudio();
    assert.equal(port.last().sent.length, 1);
    session.close();
  });

  it('events() yields recoverable errors and keeps iterating', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    const closedFrame = { type: 'session.closed', reason: 'normal' };
    port.last().push(recoverableFrame);
    port.last().push(closedFrame);
    const seen: WsEvent[] = [];
    for await (const event of session.events()) {
      seen.push(event);
      if (seen.length === 1) assert.deepEqual(session.lastMessage, recoverableFrame);
    }
    assert.deepEqual(seen, [recoverableFrame, closedFrame]);
    assert.equal(session.closeReason, 'normal');
  });

  it('defaults the message and tolerates missing error nodes', async () => {
    for (const frame of [
      { type: 'error' },
      { type: 'error', error: null },
      { type: 'error', error: {} },
      { type: 'error', error: { message: '' } },
    ]) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      port.last().push(frame);
      await assert.rejects(
        async () => session.recvEvent(),
        (err: unknown) =>
          kindOf(err) === 'service' && (err as DashScopeError).message === 'live error',
      );
      session.close();
    }
  });

  it('falls back to the top-level code when error.code is absent or empty', async () => {
    for (const error of [{ message: 'x' }, { message: 'x', code: '' }, { message: 'x', code: null }]) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      port.last().push({ type: 'error', error, code: 'TopCode' });
      await assert.rejects(
        async () => session.recvEvent(),
        (err: unknown) => (err as DashScopeError).code === 'TopCode',
      );
      session.close();
    }
  });

  it('carries the real request id on the failure', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    port.last().push({
      type: 'error',
      request_id: 'r-1',
      error: { message: 'x', code: 'SomeCode' },
    });
    await assert.rejects(
      async () => session.recvEvent(),
      (err: unknown) => (err as DashScopeError).requestId === 'r-1',
    );
    session.close();
  });

  it('a fatal error closes the session and rethrows on later reads', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    const frame = {
      type: 'error',
      error: { type: 'server_error', message: 'boom', code: 'InternalError' },
    };
    port.last().push(frame);
    let first: unknown;
    await assert.rejects(
      async () => session.recvEvent(),
      (err: unknown) => {
        first = err;
        const error = err as DashScopeError;
        return (
          kindOf(err) === 'service' &&
          error.message === 'boom' &&
          error.code === 'InternalError' &&
          error.status === undefined &&
          error.body === frame
        );
      },
    );
    assert.equal(session.closed, true);
    await assert.rejects(
      async () => session.recvEvent(),
      (err: unknown) => err === first,
    );
  });

  it('events() raises fatal errors', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    port.last().push({ type: 'error', error: { message: 'boom' } });
    await assert.rejects(
      async () => {
        for await (const event of session.events()) assert.ok(event);
      },
      (err: unknown) => kindOf(err) === 'service' && /boom/.test((err as DashScopeError).message),
    );
  });

  it('a rejected session.close clears the finish state for a retry', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    await session.endSession('close_1');
    port.last().push({
      type: 'error',
      error: {
        type: 'invalid_request_error',
        event_id: 'close_1',
        message: 'cannot close yet',
      },
    });
    await assert.rejects(
      async () => session.recvEvent(),
      (err: unknown) => kindOf(err) === 'service',
    );
    assert.equal(session.closed, false);
    const retried = await session.endSession('close_2');
    assert.equal(retried, 'close_2');
    assert.equal(port.last().sent.length, 2);
    session.close();
  });

  it('unrelated recoverable errors do not interrupt the close drain', async () => {
    for (const eventId of [undefined, 'earlier_request']) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      await session.endSession('close_1');
      const error: Record<string, unknown> = {
        type: 'invalid_request_error',
        message: 'unrelated',
      };
      if (eventId !== undefined) error['event_id'] = eventId;
      port.last().push({ type: 'error', error });
      await assert.rejects(
        async () => session.recvEvent(),
        (err: unknown) => kindOf(err) === 'service',
      );
      // Still finishing: the repeat returns the original id, no resend.
      assert.equal(await session.endSession(), 'close_1');
      assert.equal(port.last().sent.length, 1);
      await assert.rejects(
        async () => session.muteInputAudio(),
        (err: unknown) => kindOf(err) === 'closed' && /finishing/.test((err as DashScopeError).message),
      );
      session.close();
    }
  });

  it('rejects malformed error nodes and codes', async () => {
    const cases: [WsEvent, RegExp][] = [
      [{ type: 'error', error: [] }, /JSON error object/],
      [{ type: 'error', error: { code: 123 } }, /string error code/],
      [{ type: 'error', error: { code: '' }, code: [] }, /string error code/],
      [{ type: 'error', error: { code: '' }, code: {} }, /string error code/],
      [{ type: 'error', error: { code: '' }, code: 123 }, /string error code/],
    ];
    for (const [frame, pattern] of cases) {
      const port = new FakeRawWsPort();
      const session = await open(port);
      port.last().push(frame);
      let first: unknown;
      await assert.rejects(
        async () => session.recvEvent(),
        (err: unknown) => {
          first = err;
          return kindOf(err) === 'protocol' && pattern.test((err as DashScopeError).message);
        },
      );
      assert.equal(session.closed, true);
      await assert.rejects(
        async () => session.recvEvent(),
        (err: unknown) => err === first,
      );
    }
  });
});

describe('resources/audio/live events() ownership', () => {
  it('allows only one active iterator', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    const iterator = session.events();
    const pending = iterator.next();
    await assert.rejects(
      async () => {
        for await (const event of session.events()) assert.ok(event);
      },
      (err: unknown) => kindOf(err) === 'closed',
    );
    port.last().push({ type: 'session.closed' });
    const first = await pending;
    assert.equal(first.done, false);
    assert.deepEqual(first.value, { type: 'session.closed' });
    assert.equal((await iterator.next()).done, true);
  });

  it('stops at session.closed without consuming late frames', async () => {
    const port = new FakeRawWsPort();
    const session = await open(port);
    port.last().push({ type: 'session.output_audio.delta', delta: 'QQ==' });
    port.last().push({ type: 'session.closed', reason: 'normal' });
    port.last().push({ type: 'session.output_audio.delta', delta: 'RQ==' });
    const seen: WsEvent[] = [];
    for await (const event of session.events()) seen.push(event);
    assert.equal(seen.length, 2);
    assert.equal(seen[1]?.['type'], 'session.closed');
    assert.equal(session.closeReason, 'normal');
    assert.equal(await session.recvEvent(), null);
  });
});

async function withWsServer(
  onConnect: (ws: WebSocket, req: http.IncomingMessage) => void,
  run: (url: string) => Promise<void>,
): Promise<void> {
  const server = new WebSocketServer({ port: 0 });
  server.on('connection', onConnect);
  try {
    const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}`;
    await run(url);
  } finally {
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await sleep(10);
  }
}

function transport(): WsTransport {
  return new WsTransport(resolveConfig({ apiKey: 'sk-test', workspace: 'ws-test' }));
}

describe('resources/audio/live real socket', () => {
  it('runs a full live session end to end', async () => {
    let seenUrl = '';
    let seenAuth = '';
    let seenWorkspace = '';
    await withWsServer(
      (ws, req) => {
        seenUrl = req.url ?? '';
        seenAuth = String(req.headers['authorization'] ?? '');
        seenWorkspace = String(req.headers['x-dashscope-workspace'] ?? '');
        ws.on('message', (data: Buffer) => {
          const event = JSON.parse(data.toString('utf-8')) as { type: string };
          if (event.type === 'session.update') {
            ws.send(JSON.stringify({ type: 'session.updated', session: { id: 's-live' } }));
          } else if (event.type === 'session.close') {
            ws.send(JSON.stringify({ type: 'session.closed', reason: 'normal' }));
          }
        });
      },
      async (url) => {
        const session = await new Live(transport()).connect({
          model: MODEL,
          url: `${url}/api-ws/v1/realtime`,
          timeoutMs: 5000,
        });
        assert.equal(seenUrl, `/api-ws/v1/realtime?model=${MODEL}`);
        assert.equal(seenAuth, 'Bearer sk-test');
        assert.equal(seenWorkspace, 'ws-test');
        await session.updateSession({
          model: 'qwen-audio-realtime',
          delegation: { type: 'client' },
        });
        const closedId = await session.endSession();
        const seen: WsEvent[] = [];
        for await (const event of session.events()) seen.push(event);
        assert.deepEqual(
          seen.map((event) => event['type']),
          ['session.updated', 'session.closed'],
        );
        assert.equal(session.sessionId, 's-live');
        assert.equal(session.closeReason, 'normal');
        assert.equal(session.finished, true);
        assert.match(closedId, /^event_[0-9a-f]{32}$/);
      },
    );
  });

  it('a premature server disconnect raises the live EOF failure', async () => {
    await withWsServer(
      (ws) => {
        ws.close();
      },
      async (url) => {
        const session = await new Live(transport()).connect({
          model: MODEL,
          url: `${url}/api-ws/v1/realtime`,
          timeoutMs: 5000,
        });
        await assert.rejects(
          async () => session.recvEvent(),
          (err: unknown) =>
            kindOf(err) === 'connection' &&
            /disconnected before session\.closed/.test((err as DashScopeError).message),
        );
        assert.equal(session.closed, true);
      },
    );
  });

  it('malformed text and binary frames are protocol failures', async () => {
    const frames: [Buffer | string, string][] = [
      ['not json', 'protocol'],
      ['[]', 'protocol'],
      [Buffer.from([0xff]), 'protocol'],
      ['', 'connection'],
    ];
    for (const [frame, kind] of frames) {
      await withWsServer(
        (ws) => {
          ws.send(frame);
        },
        async (url) => {
          const session = await new Live(transport()).connect({
            model: MODEL,
            url: `${url}/api-ws/v1/realtime`,
            timeoutMs: 5000,
          });
          await assert.rejects(
            async () => session.recvEvent(),
            (err: unknown) => kindOf(err) === kind,
          );
          assert.equal(session.closed, true);
        },
      );
    }
  });

  it('cancel tears the socket down without a Close handshake', async () => {
    let serverCode: number | undefined;
    await withWsServer(
      (ws) => {
        ws.on('close', (code: number) => {
          serverCode = code;
        });
      },
      async (url) => {
        const session = await new Live(transport()).connect({
          model: MODEL,
          url: `${url}/api-ws/v1/realtime`,
          timeoutMs: 5000,
        });
        session.cancel();
        await waitFor(() => serverCode !== undefined);
        // Abnormal closure: no 1000 Close frame was exchanged.
        assert.equal(serverCode, 1006);
        assert.equal(await session.recvEvent(), null);
      },
    );
  });

  it('close performs the graceful 1000 handshake', async () => {
    let serverCode: number | undefined;
    await withWsServer(
      (ws) => {
        ws.on('close', (code: number) => {
          serverCode = code;
        });
      },
      async (url) => {
        const session = await new Live(transport()).connect({
          model: MODEL,
          url: `${url}/api-ws/v1/realtime`,
          timeoutMs: 5000,
        });
        session.close();
        await waitFor(() => serverCode !== undefined);
        assert.equal(serverCode, 1000);
      },
    );
  });
});