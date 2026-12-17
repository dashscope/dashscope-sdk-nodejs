import assert from 'node:assert/strict';
import { encodeMultipart, mintBoundary } from '../../src/transport/http/multipart.js';

describe('transport/http/multipart', () => {
  it('encodes text fields and the file part with the given boundary', () => {
    const body = encodeMultipart(
      {
        fields: { descriptions: 'train' },
        file: {
          field: 'files',
          filename: 't.jsonl',
          content: Buffer.from('{"a": 1}\n'),
        },
      },
      'B',
    ).toString('utf8');
    assert.equal(
      body,
      '--B\r\n' +
        'content-disposition: form-data; name="descriptions"\r\n\r\n' +
        'train\r\n' +
        '--B\r\n' +
        'content-disposition: form-data; name="files"; filename="t.jsonl"\r\n' +
        'content-type: application/octet-stream\r\n\r\n' +
        '{"a": 1}\n' +
        '\r\n--B--\r\n',
    );
  });

  it('honors an explicit part content type and omits absent fields', () => {
    const body = encodeMultipart(
      {
        file: {
          field: 'files',
          filename: 't.jsonl',
          content: Buffer.from('{}'),
          contentType: 'application/jsonl',
        },
      },
      'B',
    ).toString('utf8');
    assert.ok(body.includes('content-type: application/jsonl\r\n'));
    assert.ok(!body.includes('descriptions'));
    assert.ok(body.startsWith('--B\r\n'));
    assert.ok(body.endsWith('\r\n--B--\r\n'));
  });

  it('keeps binary content byte-exact', () => {
    const bytes = Buffer.from([0x00, 0xff, 0x0d, 0x0a, 0x2d, 0x2d]);
    const body = encodeMultipart(
      { file: { field: 'files', filename: 'b.bin', content: bytes } },
      'B',
    );
    const start = body.indexOf(Buffer.from('\r\n\r\n')) + 4;
    const end = body.indexOf(Buffer.from('\r\n--B--'));
    assert.deepEqual(body.subarray(start, end), bytes);
  });

  it('sanitizes quotes and CRLF out of disposition parameters', () => {
    const body = encodeMultipart(
      {
        fields: { 'a"b\r\nx': 'v' },
        file: { field: 'files', filename: 'e"vil\r\nname', content: Buffer.from('x') },
      },
      'B',
    ).toString('utf8');
    assert.ok(body.includes('name="a_b__x"'));
    assert.ok(body.includes('filename="e_vil__name"'));
    // Exactly two parts: injected headers must not create extra ones.
    assert.equal(body.split('content-disposition:').length - 1, 2);
  });

  it('sanitizes CRLF out of a caller-supplied part content type', () => {
    const body = encodeMultipart(
      {
        file: {
          field: 'files',
          filename: 't.jsonl',
          content: Buffer.from('x'),
          contentType: 'text/plain\r\nx-injected: yes',
        },
      },
      'B',
    ).toString('utf8');
    assert.ok(body.includes('content-type: text/plain__x-injected: yes\r\n'));
    assert.ok(!body.includes('\r\nx-injected:'));
  });

  it('mints distinct boundaries', () => {
    assert.notEqual(mintBoundary(), mintBoundary());
    assert.ok(mintBoundary().startsWith('----dashscope-'));
  });
});