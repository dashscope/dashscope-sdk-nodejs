import assert from 'node:assert/strict';
import { decodeSse, MAX_EVENT_BYTES, type SseDecodeOptions } from '../../src/transport/sse/decoder.js';
import type { ByteStream } from '../../src/core/request.js';
import { isDashScopeError } from '../../src/core/errors.js';

/** ByteStream over fixed chunks, tracking destroy calls. */
function byteStream(chunks: Array<string | Uint8Array>): ByteStream & {
  destroyed: boolean;
} {
  const state = {
    destroyed: false,
    async *[Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
      for (const chunk of chunks) {
        yield typeof chunk === 'string'
          ? new TextEncoder().encode(chunk)
          : chunk;
      }
    },
    destroy() {
      state.destroyed = true;
    },
  };
  return state;
}

async function events(chunks: Array<string | Uint8Array>) {
  const out = [];
  for await (const event of decodeSse(byteStream(chunks))) {
    out.push(event);
  }
  return out;
}

async function eventsWith(chunks: Array<string | Uint8Array>, options: SseDecodeOptions) {
  const out = [];
  for await (const event of decodeSse(byteStream(chunks), options)) {
    out.push(event);
  }
  return out;
}

describe('transport/sse decoder', () => {
  it('splits basic frames with id and event fields', async () => {
    const result = await events([
      'id: 1\nevent: result\ndata: {"a":1}\n\n',
      'data: {"b":2}\n\n',
    ]);
    assert.deepEqual(result, [
      { data: '{"a":1}', event: 'result', id: '1' },
      { data: '{"b":2}' },
    ]);
  });

  it('handles CRLF and lone CR line endings', async () => {
    const result = await events([
      'data: one\r\n\r\ndata: two\r\rdata: three\n\n',
    ]);
    assert.deepEqual(
      result.map((e) => e.data),
      ['one', 'two', 'three'],
    );
  });

  it('joins multi-line data with newlines', async () => {
    const result = await events(['data: line1\ndata: line2\n\n']);
    assert.equal(result[0]!.data, 'line1\nline2');
  });

  it('ignores comments and unknown fields, strips one leading space', async () => {
    const result = await events([
      ': keep-alive\nretry: 100\nfoo: bar\ndata:  spaced\n\n',
    ]);
    assert.deepEqual(result, [{ data: ' spaced' }]);
  });

  it('does not dispatch events without data lines', async () => {
    const result = await events(['event: ping\n\ndata: x\n\n']);
    assert.deepEqual(result, [{ data: 'x' }]);
  });

  it('reassembles frames split across chunks', async () => {
    const result = await events([
      'id: 7\nda',
      'ta: {"part":',
      'true}\n',
      '\ndata: next\n\n',
    ]);
    assert.deepEqual(result, [
      { data: '{"part":true}', id: '7' },
      { data: 'next' },
    ]);
  });

  it('handles CRLF split across chunk boundary', async () => {
    const result = await events(['data: a\r', '\n\r\n', 'data: b\n\n']);
    assert.deepEqual(
      result.map((e) => e.data),
      ['a', 'b'],
    );
  });

  it('decodes multi-byte UTF-8 split across chunks', async () => {
    const encoded = new TextEncoder().encode('data: 你好\n\n');
    const cut = 8; // inside the first multi-byte sequence
    const result = await events([
      encoded.subarray(0, cut),
      encoded.subarray(cut),
    ]);
    assert.equal(result[0]!.data, '你好');
  });

  it('discards an incomplete trailing event at EOF', async () => {
    const result = await events(['data: complete\n\ndata: partial']);
    assert.deepEqual(result, [{ data: 'complete' }]);
  });

  it('rejects a single event larger than 1 MiB with a protocol error', async () => {
    const big = 'x'.repeat(MAX_EVENT_BYTES + 1);
    await assert.rejects(
      () => events([`data: ${big}\n\n`]),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
  });

  it('caps an event even when no newline ever arrives', async () => {
    const half = 'x'.repeat(MAX_EVENT_BYTES / 2 + 1024);
    await assert.rejects(
      () => events([`data: ${half}`, half]),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
  });

  it('destroys the underlying stream when iteration completes', async () => {
    const stream = byteStream(['data: x\n\n']);
    for await (const _ of decodeSse(stream)) {
      void _;
    }
    assert.equal(stream.destroyed, true);
  });

  it('destroys the underlying stream when the consumer breaks early', async () => {
    const stream = byteStream(['data: x\n\ndata: y\n\n']);
    for await (const _ of decodeSse(stream)) {
      void _;
      break;
    }
    assert.equal(stream.destroyed, true);
  });

  it('captures integer status lines only with captureStatus', async () => {
    const framed = 'status: 400\nevent: error\ndata: {"code":"Bad"}\n\n';
    const captured = await eventsWith([framed], { captureStatus: true });
    assert.deepEqual(captured, [
      { data: '{"code":"Bad"}', event: 'error', status: 400 },
    ]);
    const plain = await events([framed]);
    assert.deepEqual(plain, [{ data: '{"code":"Bad"}', event: 'error' }]);
  });

  it('rejects a malformed status line as protocol when captured', async () => {
    for (const raw of ['status: abc', 'status: 4.5', 'status: 0x20', 'status:']) {
      await assert.rejects(
        () => eventsWith([`${raw}\ndata: x\n\n`], { captureStatus: true }),
        (err: unknown) => {
          assert.ok(isDashScopeError(err));
          assert.equal(err.kind, 'protocol');
          assert.match(err.message, /invalid SSE status line/);
          return true;
        },
      );
    }
  });

  it('flushes the pending event at EOF without the trailing blank line', async () => {
    const result = await eventsWith(
      ['data: first\n\ndata: last\n'],
      { flushAtEof: true },
    );
    assert.deepEqual(result, [{ data: 'first' }, { data: 'last' }]);
  });

  it('keeps the final unterminated line at EOF (httpx iter_lines parity)', async () => {
    const result = await eventsWith(['data: tail'], { flushAtEof: true });
    assert.deepEqual(result, [{ data: 'tail' }]);
    const cr = await eventsWith(['data: cr\r'], { flushAtEof: true });
    assert.deepEqual(cr, [{ data: 'cr' }]);
  });

  it('flushAtEof keeps multi-line data and status of the tail event', async () => {
    const result = await eventsWith(
      ['status: 200\ndata: {"a":\n', 'data: 1}'],
      { captureStatus: true, flushAtEof: true },
    );
    assert.deepEqual(result, [{ data: '{"a":\n1}', status: 200 }]);
  });
});