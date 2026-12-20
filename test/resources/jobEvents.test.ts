import assert from 'node:assert/strict';
import { decodeJobLines } from '../../src/resources/jobEvents.js';
import { isDashScopeError } from '../../src/core/errors.js';
import type { ByteStream } from '../../src/core/request.js';

/** In-memory byte stream tracking whether the decoder released it. */
function byteStream(chunks: Array<string | Uint8Array>) {
  let destroyed = false;
  const stream: ByteStream = {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        if (destroyed) return;
        yield typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      }
    },
    destroy: () => {
      destroyed = true;
    },
  };
  return { stream, destroyed: () => destroyed };
}

async function drain(stream: ByteStream) {
  const lines: Array<{ isError: boolean; status?: number; data: string }> = [];
  for await (const line of decodeJobLines(stream)) lines.push(line);
  return lines;
}

describe('resources/jobEvents framing', () => {
  it('dispatches every data line immediately without a blank terminator', async () => {
    const { stream, destroyed } = byteStream(['data:{"a":1}\ndata:plain\n']);
    const lines = await drain(stream);
    assert.deepEqual(lines, [
      { isError: false, data: '{"a":1}' },
      { isError: false, data: 'plain' },
    ]);
    assert.equal(destroyed(), true);
  });

  it('reassembles CRLF endings split across chunks and bare CR endings', async () => {
    const { stream } = byteStream(['data:a\r', '\ndata:b\r\ndata:c\rdata:d\n']);
    const lines = await drain(stream);
    assert.deepEqual(lines.map((l) => l.data), ['a', 'b', 'c', 'd']);
  });

  it('reassembles UTF-8 code points split across chunks', async () => {
    const full = Buffer.from('data:你好\n', 'utf8');
    // 'data:' is 5 bytes; cutting at 7 lands inside the first code point.
    const { stream } = byteStream([full.subarray(0, 7), full.subarray(7)]);
    const lines = await drain(stream);
    assert.deepEqual(lines.map((l) => l.data), ['你好']);
  });

  it('flips the error flag and stops reading after the error frame', async () => {
    const { stream, destroyed } = byteStream([
      'data:a\nevent:error\ndata:boom\n',
      'data:never\n',
    ]);
    const lines = await drain(stream);
    assert.deepEqual(lines, [
      { isError: false, data: 'a' },
      { isError: true, data: 'boom' },
    ]);
    assert.equal(destroyed(), true);
  });

  it('parses the optional status line and attaches it to later frames', async () => {
    const { stream } = byteStream(['status: 500 \ndata:a\nstatus:404\ndata:b\n']);
    const lines = await drain(stream);
    assert.deepEqual(lines, [
      { isError: false, status: 500, data: 'a' },
      { isError: false, status: 404, data: 'b' },
    ]);
  });

  it('a blank line clears the status for the next frame', async () => {
    const { stream } = byteStream(['status: 201\ndata:first\ndata:second\n\ndata:third\n']);
    const lines = await drain(stream);
    assert.deepEqual(lines, [
      { isError: false, status: 201, data: 'first' },
      { isError: false, status: 201, data: 'second' },
      { isError: false, data: 'third' },
    ]);
  });

  it('a blank line clears a pending error flag too', async () => {
    const { stream } = byteStream(['event:error\n\ndata:ok\n']);
    const lines = await drain(stream);
    assert.deepEqual(lines, [{ isError: false, data: 'ok' }]);
  });

  it('accepts the SSE optional single space after event:', async () => {
    const { stream, destroyed } = byteStream([
      'event: error\ndata: payload \ndata:never\n',
    ]);
    const lines = await drain(stream);
    assert.deepEqual(lines, [{ isError: true, data: 'payload' }]);
    assert.equal(destroyed(), true);
    // Two spaces are not the optional single space: no error.
    const double = byteStream(['event:  error\ndata:ok\n']);
    assert.deepEqual(await drain(double.stream), [{ isError: false, data: 'ok' }]);
  });

  it('an error-prefixed event value is not terminal and keeps its status', async () => {
    const { stream } = byteStream(['event:errorish\nstatus: 400\ndata:first\n\ndata:next\n']);
    const lines = await drain(stream);
    assert.deepEqual(lines, [
      { isError: false, status: 400, data: 'first' },
      { isError: false, data: 'next' },
    ]);
  });

  it('a later event line clears the error flag within the same frame', async () => {
    const { stream } = byteStream(['event:error\nevent:progress\ndata:ok\n']);
    assert.deepEqual(await drain(stream), [{ isError: false, data: 'ok' }]);
    // A bare `event` line (no colon) clears the flag as well.
    const bare = byteStream(['event:error\nevent\ndata:ok\n']);
    assert.deepEqual(await drain(bare.stream), [{ isError: false, data: 'ok' }]);
  });

  it('a status in a previous data-less frame never leaks past the blank line', async () => {
    const { stream } = byteStream(['status: 400\n\nevent:error\ndata:boom\n']);
    const lines = await drain(stream);
    assert.deepEqual(lines, [{ isError: true, data: 'boom' }]);
  });

  it('raises protocol on a non-integer status line', async () => {
    for (const raw of ['status:abc\n', 'status:\n', 'status:1.5\n', 'status:0x10\n']) {
      const { stream, destroyed } = byteStream([raw]);
      await assert.rejects(
        () => drain(stream),
        (err: unknown) => {
          assert.ok(isDashScopeError(err));
          assert.equal(err.kind, 'protocol');
          assert.match(err.message, /invalid SSE status line/);
          return true;
        },
      );
      assert.equal(destroyed(), true);
    }
  });

  it('ignores ids, comments, unknown fields and blank lines', async () => {
    const { stream } = byteStream(['\nid:1\n:comment\nfoo:bar\n\ndata:a\n\n']);
    const lines = await drain(stream);
    assert.deepEqual(lines.map((l) => l.data), ['a']);
  });

  it('discards a trailing line without its newline', async () => {
    const { stream } = byteStream(['data:a\ndata:incomplete']);
    const lines = await drain(stream);
    assert.deepEqual(lines.map((l) => l.data), ['a']);
  });

  it('dispatches a final frame terminated by a lone CR at EOF', async () => {
    const { stream, destroyed } = byteStream(['data:a\ndata:final\r']);
    const lines = await drain(stream);
    assert.deepEqual(lines.map((l) => l.data), ['a', 'final']);
    assert.equal(destroyed(), true);

    const errored = byteStream(['event:error\rdata:boom\r']);
    const errorLines = await drain(errored.stream);
    assert.deepEqual(errorLines, [{ isError: true, data: 'boom' }]);
  });

  it('raises protocol beyond the 1 MiB line ceiling', async () => {
    const oversized = `data:${'x'.repeat(1024 * 1024)}\n`;
    const { stream, destroyed } = byteStream([oversized]);
    await assert.rejects(
      () => drain(stream),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        assert.match(err.message, /exceeds/);
        return true;
      },
    );
    assert.equal(destroyed(), true);
  });

  it('raises protocol on an unterminated oversized buffer', async () => {
    const { stream } = byteStream([`data:${'x'.repeat(1024 * 1024 + 1)}`]);
    await assert.rejects(
      () => drain(stream),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        return true;
      },
    );
  });
});