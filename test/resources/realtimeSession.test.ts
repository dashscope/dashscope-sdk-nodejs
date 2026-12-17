/**
 * RealtimeSession lifecycle: event_id minting, finish policy, business
 * errors, unfinished-connection guards, response metrics, pending
 * response.create correlation, events() iteration and real-socket
 * transport semantics (anchor tests/test_audio_omni_session.py).
 */
import assert from 'node:assert/strict';
import type http from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { AddressInfo } from 'node:net';
import { Realtime } from '../../src/resources/audio/realtime/index.js';
import type { RealtimeSession } from '../../src/resources/audio/realtime/session.js';
import { WsTransport } from '../../src/transport/ws/index.js';
import { resolveConfig } from '../../src/config/resolve.js';
import { isDashScopeError, type DashScopeError } from '../../src/core/errors.js';
import type { WsEvent } from '../../src/core/ws.js';
import { FakeRawWsPort } from '../helpers/fakeRawWs.js';
import { sleep } from '../helpers/fakeWs.js';

const OMNI = 'qwen3-omni-flash-realtime';
const OMNI38 = 'qwen3.8-omni-flash-realtime';
const QWEN_AUDIO = 'qwen-audio-turbo-realtime';

function kindOf(err: unknown): string {
  assert.ok(isDashScopeError(err), `expected DashScopeError, got ${String(err)}`);
  return (err as DashScopeError).kind;
}

async function open(model = OMNI, port = new FakeRawWsPort()): Promise<RealtimeSession> {
  return new Realtime(port).connect({ model });
}

function sentIds(port: FakeRawWsPort): unknown[] {
  return port.last().sent.map((payload) => payload['event_id']);
}

describe('resources/audio/realtime sendEvent', () => {
  it('mints unique event_ ids in the anchor format', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    await session.commit();
    await session.commit();
    const ids = sentIds(port);
    for (const id of ids) {
      assert.match(String(id), /^event_[0-9a-f]{32}$/);
    }
    assert.notEqual(ids[0], ids[1]);
    session.close();
  });

  it('keeps explicit event_id values, including null and empty', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    await session.sendEvent({ type: 'x', event_id: 'mine' });
    await session.sendEvent({ type: 'x', event_id: null });
    await session.sendEvent({ type: 'x', event_id: '' });
    assert.deepEqual(sentIds(port), ['mine', null, '']);
    session.close();
  });

  it('finish is idempotent and late input is rejected', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    await session.endSession();
    await session.endSession();
    assert.equal(port.last().sent.length, 1);
    await assert.rejects(
      () => session.commit(),
      (err: unknown) =>
        kindOf(err) === 'closed' && /finishing/.test((err as DashScopeError).message),
    );
    assert.equal(port.last().sent.length, 1);
    session.close();
  });

  it('an unserializable event does not poison the session', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    const circular: Record<string, unknown> = { type: 'session.finish' };
    circular['self'] = circular;
    await assert.rejects(
      () => session.sendEvent(circular),
      (err: unknown) => kindOf(err) === 'invalid_request',
    );
    assert.equal(port.last().sent.length, 0);
    // finishRequested must not have been set by the failed send.
    await session.commit();
    assert.equal(port.last().sent.length, 1);
    session.close();
  });

  it('an uplink failure closes the session and drops the pending create', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    port.last().failSend = new Error('socket gone');
    await assert.rejects(() => session.createResponse(), /socket gone/);
    assert.equal(session.closed, true);
    // The failed create left no pending id: EOF is a clean null.
    assert.equal(await session.recvEvent(), null);
  });

  it('sending on a closed session rejects with closed', async () => {
    const session = await open();
    session.close();
    await assert.rejects(
      () => session.commit(),
      (err: unknown) =>
        kindOf(err) === 'closed' && /not open/.test((err as DashScopeError).message),
    );
  });
});

describe('resources/audio/realtime recvEvent tracking and errors', () => {
  it('tracks session ids and real request ids', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    port.last().push({ type: 'session.created', session: { id: 's-1' }, request_id: 'r-1' });
    await session.recvEvent();
    assert.equal(session.sessionId, 's-1');
    assert.equal(session.requestId, 'r-1');
    port.last().push({ type: 'session.updated', session: { id: 's-2' }, request_id: '  ' });
    await session.recvEvent();
    assert.equal(session.sessionId, 's-2');
    // Whitespace-only request ids are ignored.
    assert.equal(session.requestId, 'r-1');
    port.last().push({ type: 'session.updated', session: { id: null } });
    await session.recvEvent();
    assert.equal(session.sessionId, null);
    session.close();
  });

  it('a recoverable error keeps the session open and surfaces the frame', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    const frame: WsEvent = {
      type: 'error',
      event_id: 'outer',
      error: {
        type: 'invalid_request_error',
        code: 'InvalidParameter',
        message: 'bad voice',
        event_id: 'rejected-create',
        request_id: 'r-err',
      },
    };
    port.last().push(frame);
    await assert.rejects(
      () => session.recvEvent(),
      (err: unknown) => {
        assert.equal(kindOf(err), 'service');
        const failure = err as DashScopeError;
        assert.equal(failure.message, 'bad voice');
        assert.equal(failure.code, 'InvalidParameter');
        assert.equal(failure.status, 200);
        assert.equal(failure.requestId, 'r-err');
        assert.deepEqual(failure.body, frame);
        return true;
      },
    );
    assert.equal(session.closed, false);
    assert.deepEqual(session.lastMessage, frame);
    assert.equal(session.requestId, 'r-err');
    await session.commit();
    session.close();
  });

  it('a fatal error closes the session', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    port.last().push({ type: 'error', error: { type: 'server_error', message: 'boom' } });
    await assert.rejects(() => session.recvEvent(), (err: unknown) => kindOf(err) === 'service');
    assert.equal(session.closed, true);
  });

  it('a recoverable error after finish still closes the session', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    await session.endSession();
    port.last().push({ type: 'error', error: { type: 'invalid_request_error' } });
    await assert.rejects(() => session.recvEvent(), (err: unknown) => {
      assert.equal(kindOf(err), 'service');
      assert.equal((err as DashScopeError).message, 'realtime error');
      return true;
    });
    assert.equal(session.closed, true);
  });

  it('malformed error payloads are protocol errors and close', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    port.last().push({ type: 'error', error: 'not-an-object' });
    await assert.rejects(
      () => session.recvEvent(),
      (err: unknown) =>
        kindOf(err) === 'protocol' && /error object/.test((err as DashScopeError).message),
    );
    assert.equal(session.closed, true);

    const port2 = new FakeRawWsPort();
    const session2 = await open(OMNI, port2);
    port2.last().push({ type: 'error', error: { code: 42 } });
    await assert.rejects(
      () => session2.recvEvent(),
      (err: unknown) =>
        kindOf(err) === 'protocol' && /string error code/.test((err as DashScopeError).message),
    );
    assert.equal(session2.closed, true);
  });

  it('request ids also come from response.status_details.error', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    port.last().push({
      type: 'response.done',
      response: { status_details: { error: { request_id: 'r-deep' } } },
    });
    await session.recvEvent();
    assert.equal(session.requestId, 'r-deep');
    session.close();
  });
});

describe('resources/audio/realtime unfinished-connection guards', () => {
  it('a clean EOF without activity reads as null', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    port.last().pushEof();
    assert.equal(await session.recvEvent(), null);
    assert.equal(session.closed, true);
    assert.equal(await session.recvEvent(), null);
  });

  it('EOF with an active response is a connection error', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    port.last().push({ type: 'response.created', response: { id: 'resp-1' } });
    await session.recvEvent();
    port.last().pushEof();
    await assert.rejects(
      () => session.recvEvent(),
      (err: unknown) =>
        kindOf(err) === 'connection' && /response\.done/.test((err as DashScopeError).message),
    );
    // The guard fires again on later reads; state survives close.
    await assert.rejects(() => session.recvEvent(), /response\.done/);
  });

  it('response.done clears the active response before EOF', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    port.last().push({ type: 'response.created', response: { id: 'resp-1' } });
    await session.recvEvent();
    port.last().push({ type: 'response.done', response: { id: 'resp-1' } });
    await session.recvEvent();
    port.last().pushEof();
    assert.equal(await session.recvEvent(), null);
  });

  it('a response.done for another id does not clear the active response', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    port.last().push({ type: 'response.created', response: { id: 'resp-1' } });
    await session.recvEvent();
    port.last().push({ type: 'response.done', response: { id: 'other' } });
    await session.recvEvent();
    port.last().pushEof();
    await assert.rejects(() => session.recvEvent(), /response\.done/);
  });

  it('finish without the session.finished ACK is a connection error', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    await session.endSession();
    port.last().pushEof();
    await assert.rejects(
      () => session.recvEvent(),
      (err: unknown) =>
        kindOf(err) === 'connection' && /session\.finished/.test((err as DashScopeError).message),
    );
  });

  it('session.finished completes the finish handshake', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    await session.endSession();
    port.last().push({ type: 'session.finished' });
    const frame = await session.recvEvent();
    assert.equal(frame?.['type'], 'session.finished');
    assert.equal(session.closed, true);
    assert.equal(await session.recvEvent(), null);
  });

  it('omni 3.8 tolerates a missing finish ACK but not an unfinished response', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI38, port);
    await session.endSession();
    port.last().pushEof();
    assert.equal(await session.recvEvent(), null);

    const port2 = new FakeRawWsPort();
    const session2 = await open(OMNI38, port2);
    await session2.createResponse();
    // The optional ACK cannot hide a pending response.create: the guard
    // fires on the session.finished frame itself.
    port2.last().push({ type: 'session.finished' });
    await assert.rejects(() => session2.recvEvent(), /response\.done/);
    assert.equal(session2.closed, true);
  });

  it('an explicit close re-runs the unfinished guard on later reads', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    port.last().push({ type: 'response.created', response: { id: 'resp-1' } });
    await session.recvEvent();
    session.close();
    await assert.rejects(() => session.recvEvent(), /response\.done/);
  });
});

describe('resources/audio/realtime response metrics', () => {
  it('tracks first audio/text delays per response and resets on create', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    const fake = port.last();
    fake.push({ type: 'response.created', response: { id: 'resp-1' } });
    await session.recvEvent();
    assert.equal(session.lastResponseId, 'resp-1');
    assert.equal(typeof session.lastResponseCreateTime, 'number');
    assert.equal(session.lastFirstAudioDelay, undefined);
    assert.equal(session.lastFirstTextDelay, undefined);

    await sleep(5);
    fake.push({ type: 'response.audio.delta', response_id: 'resp-1', delta: 'QQ==' });
    await session.recvEvent();
    const audioDelay: number | undefined = session.lastFirstAudioDelay;
    assert.equal(typeof audioDelay, 'number');
    assert.ok(audioDelay !== undefined && audioDelay >= 0);
    fake.push({ type: 'response.audio.delta', response_id: 'resp-1', delta: 'Qg==' });
    await session.recvEvent();
    assert.equal(session.lastFirstAudioDelay, audioDelay);

    fake.push({ type: 'response.audio_transcript.delta', response_id: 'resp-1' });
    await session.recvEvent();
    assert.equal(typeof session.lastFirstTextDelay, 'number');

    fake.push({ type: 'response.done', response: { id: 'resp-1' } });
    await session.recvEvent();
    fake.push({ type: 'response.created', response: { id: 'resp-2' } });
    await session.recvEvent();
    assert.equal(session.lastResponseId, 'resp-2');
    assert.equal(session.lastFirstAudioDelay, undefined);
    assert.equal(session.lastFirstTextDelay, undefined);
    session.close();
  });

  it('deltas for an unrelated response id are not tracked', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    const fake = port.last();
    fake.push({ type: 'response.created', response: { id: 'resp-1' } });
    await session.recvEvent();
    fake.push({ type: 'response.audio.delta', response_id: 'other' });
    await session.recvEvent();
    fake.push({ type: 'response.text.delta', response_id: 'other' });
    await session.recvEvent();
    assert.equal(session.lastFirstAudioDelay, undefined);
    assert.equal(session.lastFirstTextDelay, undefined);
    session.close();
  });

  it('response.done falls back to the event response_id only without an id key', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    const fake = port.last();
    fake.push({ type: 'response.created', response: { id: 'resp-1' } });
    await session.recvEvent();
    fake.push({ type: 'response.done', response: {}, response_id: 'resp-1' });
    await session.recvEvent();
    fake.pushEof();
    assert.equal(await session.recvEvent(), null);
  });
});

describe('resources/audio/realtime pending response.create correlation', () => {
  it('response.created acknowledges pending creates in wire order', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    const fake = port.last();
    await session.createResponse();
    await session.createResponse();
    fake.push({ type: 'response.created', response: { id: 'resp-1' } });
    await session.recvEvent();
    fake.push({ type: 'response.done', response: { id: 'resp-1' } });
    await session.recvEvent();
    fake.pushEof();
    // One create is still pending.
    await assert.rejects(() => session.recvEvent(), /response\.done/);
  });

  it('a rejected create removes exactly its own pending id', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    const fake = port.last();
    await session.createResponse();
    await session.createResponse();
    const secondId = sentIds(port)[1];
    fake.push({
      type: 'error',
      event_id: 'outer-unrelated',
      error: { type: 'invalid_request_error', event_id: secondId },
    });
    await assert.rejects(() => session.recvEvent(), /realtime error/);
    fake.push({ type: 'response.created', response: { id: 'resp-1' } });
    await session.recvEvent();
    fake.push({ type: 'response.done', response: { id: 'resp-1' } });
    await session.recvEvent();
    fake.pushEof();
    assert.equal(await session.recvEvent(), null);
  });

  it('an unrelated error event_id does not consume a pending create', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    const fake = port.last();
    await session.createResponse();
    const createId = sentIds(port)[0];
    fake.push({
      type: 'error',
      event_id: createId,
      error: { type: 'invalid_request_error', event_id: 'something-else' },
    });
    await assert.rejects(() => session.recvEvent(), /realtime error/);
    fake.pushEof();
    await assert.rejects(() => session.recvEvent(), /response\.done/);
  });

  it('cancel does not drop pending creates', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    const fake = port.last();
    await session.createResponse();
    await session.cancelResponse();
    fake.pushEof();
    await assert.rejects(() => session.recvEvent(), /response\.done/);
  });

  it('qwen-audio reads through response.done then closes locally', async () => {
    const port = new FakeRawWsPort();
    const session = await open(QWEN_AUDIO, port);
    const fake = port.last();
    await session.createResponse();
    fake.push({ type: 'response.created', response: { id: 'resp-1' } });
    fake.push({ type: 'response.done', response: { id: 'resp-1' } });
    fake.pushEof();
    const seen: unknown[] = [];
    for await (const event of session.events()) seen.push(event['type']);
    assert.deepEqual(seen, ['response.created', 'response.done']);
    session.close();
    assert.equal(fake.closed, true);
  });
});

describe('resources/audio/realtime events()', () => {
  it('yields through session.finished and then completes', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    const fake = port.last();
    fake.push({ type: 'session.created', session: { id: 's-1' } });
    fake.push({ type: 'session.finished' });
    const seen: unknown[] = [];
    for await (const event of session.events()) seen.push(event['type']);
    assert.deepEqual(seen, ['session.created', 'session.finished']);
    assert.equal(session.closed, true);
  });

  it('enforces a single reader and releases the lock on early break', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    const fake = port.last();
    const first = session.events();
    const pending = first.next();
    await assert.rejects(
      () => session.events().next(),
      (err: unknown) => kindOf(err) === 'closed',
    );
    fake.push({ type: 'session.created' });
    await pending;
    await first.return(undefined);
    // The lock is free again; a fresh iterator drains to EOF.
    fake.pushEof();
    const second = session.events();
    assert.equal((await second.next()).done, true);
    session.close();
  });

  it('a transport error closes the session and propagates', async () => {
    const port = new FakeRawWsPort();
    const session = await open(OMNI, port);
    port.last().pushError(new Error('socket exploded'));
    await assert.rejects(() => session.recvEvent(), /socket exploded/);
    assert.equal(session.closed, true);
  });
});

describe('resources/audio/realtime facade', () => {
  it('rejects a non-string model before opening', async () => {
    const port = new FakeRawWsPort();
    await assert.rejects(
      () => new Realtime(port).connect({ model: 42 as unknown as string }),
      (err: unknown) => kindOf(err) === 'invalid_request',
    );
    assert.equal(port.sessions.length, 0);
  });

  it('accepts a blank model when the URL pins one', async () => {
    const port = new FakeRawWsPort();
    port.urlOverride = `wss://x.test/realtime?model=${QWEN_AUDIO}`;
    const session = await new Realtime(port).connect({ model: '' });
    assert.equal(session.protocol, 'qwen_audio');
    session.close();
  });

  it('passes session options through to openRaw', async () => {
    const port = new FakeRawWsPort();
    const controller = new AbortController();
    const session = await new Realtime(port).connect({
      model: OMNI,
      url: 'wss://example.test/realtime',
      apiKey: 'sk-session',
      workspace: 'ws-1',
      timeoutMs: 1234,
      headers: { 'x-custom': 'yes' },
      signal: controller.signal,
    });
    const options = port.options[0];
    assert.equal(options?.model, OMNI);
    assert.equal(options?.url, 'wss://example.test/realtime');
    assert.equal(options?.apiKey, 'sk-session');
    assert.equal(options?.workspace, 'ws-1');
    assert.equal(options?.timeoutMs, 1234);
    assert.deepEqual(options?.headers, { 'x-custom': 'yes' });
    assert.equal(options?.signal, controller.signal);
    assert.equal(options?.module, 'audio');
    session.close();
  });

  it('an open failure rejects connect without a session', async () => {
    const port = new FakeRawWsPort();
    port.failOpen = new Error('connect refused');
    await assert.rejects(() => new Realtime(port).connect({ model: OMNI }), /connect refused/);
    assert.equal(port.sessions.length, 0);
  });
});

/** Run one test against a real local websocket server. */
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
  return new WsTransport(resolveConfig({ apiKey: 'sk-test' }));
}

describe('resources/audio/realtime real socket', () => {
  it('runs a full omni session end to end', async () => {
    let seenUrl = '';
    let seenAuth = '';
    await withWsServer(
      (ws, req) => {
        seenUrl = req.url ?? '';
        seenAuth = String(req.headers['authorization'] ?? '');
        ws.on('message', (data: Buffer) => {
          const event = JSON.parse(data.toString('utf-8')) as { type: string };
          if (event.type === 'session.update') {
            ws.send(JSON.stringify({ type: 'session.updated', session: { id: 's-real' } }));
          } else if (event.type === 'response.create') {
            ws.send(JSON.stringify({ type: 'response.created', response: { id: 'resp-real' } }));
            ws.send(JSON.stringify({ type: 'response.audio.delta', response_id: 'resp-real', delta: 'QQ==' }));
            ws.send(JSON.stringify({ type: 'response.done', response: { id: 'resp-real' } }));
          } else if (event.type === 'session.finish') {
            ws.send(JSON.stringify({ type: 'session.finished' }));
          }
        });
      },
      async (url) => {
        const session = await new Realtime(transport()).connect({
          model: OMNI,
          url: `${url}/api-ws/v1/realtime`,
          timeoutMs: 5000,
        });
        try {
          await session.updateSession({ outputModalities: ['text', 'audio'] });
          assert.equal((await session.recvEvent())?.['type'], 'session.updated');
          assert.equal(session.sessionId, 's-real');
          await session.createResponse();
          const seen: unknown[] = [];
          for (;;) {
            const event = await session.recvEvent();
            assert.ok(event !== null);
            seen.push(event['type']);
            if (event['type'] === 'response.done') break;
          }
          assert.deepEqual(seen, ['response.created', 'response.audio.delta', 'response.done']);
          assert.equal(session.lastResponseId, 'resp-real');
          assert.equal(typeof session.lastFirstAudioDelay, 'number');
          await session.endSession();
          assert.equal((await session.recvEvent())?.['type'], 'session.finished');
        } finally {
          session.close();
        }
        assert.ok(seenUrl.startsWith('/api-ws/v1/realtime?'));
        assert.ok(seenUrl.includes(`model=${OMNI}`));
        assert.equal(seenAuth, 'Bearer sk-test');
      },
    );
  });

  it('decodes binary-framed JSON events as text (anchor parity)', async () => {
    await withWsServer(
      (ws) => {
        ws.send(Buffer.from(JSON.stringify({ type: 'session.created' })), { binary: true });
      },
      async (url) => {
        const session = await new Realtime(transport()).connect({ model: OMNI, url, timeoutMs: 5000 });
        try {
          assert.equal((await session.recvEvent())?.['type'], 'session.created');
        } finally {
          session.close();
        }
      },
    );
  });

  it('malformed and non-object frames are protocol errors', async () => {
    await withWsServer(
      (ws) => ws.send('not json'),
      async (url) => {
        const session = await new Realtime(transport()).connect({ model: OMNI, url, timeoutMs: 5000 });
        await assert.rejects(
          () => session.recvEvent(),
          (err: unknown) =>
            kindOf(err) === 'protocol' && /not valid JSON/.test((err as DashScopeError).message),
        );
        assert.equal(session.closed, true);
      },
    );
    await withWsServer(
      (ws) => ws.send('[1,2]'),
      async (url) => {
        const session = await new Realtime(transport()).connect({ model: OMNI, url, timeoutMs: 5000 });
        await assert.rejects(
          () => session.recvEvent(),
          (err: unknown) =>
            kindOf(err) === 'protocol' && /JSON event object/.test((err as DashScopeError).message),
        );
      },
    );
  });

  it('an empty text frame is EOF, not an error', async () => {
    await withWsServer(
      (ws) => ws.send(''),
      async (url) => {
        const session = await new Realtime(transport()).connect({ model: OMNI, url, timeoutMs: 5000 });
        assert.equal(await session.recvEvent(), null);
        assert.equal(session.closed, true);
      },
    );
  });

  it('close wakes a blocked reader to null', async () => {
    await withWsServer(
      () => {},
      async (url) => {
        const session = await new Realtime(transport()).connect({ model: OMNI, url, timeoutMs: 5000 });
        const pending = session.recvEvent();
        // The raw waiter registers synchronously before close() runs.
        session.close();
        assert.equal(await pending, null);
      },
    );
  });

  it('an idle read times out and abort rejects a blocked read', async () => {
    await withWsServer(
      () => {},
      async (url) => {
        const session = await new Realtime(transport()).connect({ model: OMNI, url, timeoutMs: 60 });
        await assert.rejects(
          () => session.recvEvent(),
          (err: unknown) => kindOf(err) === 'timeout',
        );
        assert.equal(session.closed, true);
      },
    );
    await withWsServer(
      () => {},
      async (url) => {
        const controller = new AbortController();
        const session = await new Realtime(transport()).connect({
          model: OMNI,
          url,
          timeoutMs: 5000,
          signal: controller.signal,
        });
        const pending = session.recvEvent();
        controller.abort();
        await assert.rejects(
          () => pending,
          (err: unknown) => kindOf(err) === 'aborted',
        );
        assert.equal(session.closed, true);
      },
    );
  });
});