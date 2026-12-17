import assert from 'node:assert/strict';
import type http from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Files } from '../../src/resources/files/index.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const FILES_URL = '/api/v1/files';

const UPLOAD_RESPONSE = JSON.stringify({
  request_id: 'req-u',
  data: { uploaded_files: [{ name: 't.jsonl', file_id: 'f-1' }] },
});

describe('resources/files', () => {
  let server: TestServer;
  let client: HttpClient;
  let files: Files;
  let dir: string;
  let lastRequest: { url: string; headers: http.IncomingHttpHeaders; body: string } | undefined;

  before(() => {
    dir = mkdtempSync(join(tmpdir(), 'dashscope-files-'));
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  afterEach(async () => {
    client?.close();
    await server?.close();
  });

  async function setup(handler: http.RequestListener) {
    // A test may re-setup; release the previous server/client first so
    // no listening handle keeps the mocha process alive.
    client?.close();
    await server?.close();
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
    files = new Files(client);
  }

  function json(res: http.ServerResponse, payload: unknown, headers?: Record<string, string>) {
    res.writeHead(200, { 'content-type': 'application/json', ...headers });
    res.end(JSON.stringify(payload));
  }

  function write(name: string, text: string): string {
    const path = join(dir, name);
    writeFileSync(path, text, 'utf8');
    return path;
  }

  it('uploads a buffered multipart form without a purpose field', async () => {
    const path = write('t.jsonl', '{"a": 1}\n');
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(UPLOAD_RESPONSE);
    });
    const file = await files.upload({ filePath: path, purpose: 'fine-tune', description: 'train' });
    assert.equal(lastRequest!.url, FILES_URL);
    assert.ok(lastRequest!.headers['content-type']!.startsWith('multipart/form-data'));
    assert.ok(!lastRequest!.body.includes('name="purpose"'));
    assert.ok(lastRequest!.body.includes('name="descriptions"'));
    assert.ok(lastRequest!.body.includes('train'));
    assert.ok(!lastRequest!.body.includes('["train"]'));
    assert.ok(lastRequest!.body.includes('filename="t.jsonl"'));
    assert.ok(lastRequest!.body.includes('{"a": 1}'));
    assert.equal(file.fileId, 'f-1');
    assert.equal(file.name, 't.jsonl');
    assert.equal(file.requestId, 'req-u');
  });

  it('omits the descriptions field when absent', async () => {
    const path = write('plain.jsonl', '{"a": 1}\n');
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(UPLOAD_RESPONSE);
    });
    await files.upload({ filePath: path });
    assert.ok(!lastRequest!.body.includes('descriptions'));
  });

  it('replays a 503 re-sending the full multipart body', async () => {
    const path = write('retry.jsonl', '{"a": 1}\n');
    const bodies: string[] = [];
    await setup((_req, res) => {
      bodies.push(lastRequest!.body);
      if (bodies.length === 1) {
        res.writeHead(503, { 'retry-after': '0' });
        res.end(JSON.stringify({ message: 'busy' }));
      } else {
        res.writeHead(200);
        res.end(JSON.stringify({ request_id: 'req-r', data: { uploaded_files: [{ file_id: 'f-r' }] } }));
      }
    });
    const file = await files.upload({ filePath: path });
    assert.equal(file.fileId, 'f-r');
    assert.equal(bodies.length, 2);
    for (const body of bodies) {
      assert.ok(body.includes('{"a": 1}'));
      assert.ok(body.includes('retry.jsonl'));
    }
  });

  it('reports a missing local file as sdk.IoError without touching the wire', async () => {
    await setup((_req, res) => json(res, { data: {} }));
    const missing = join(dir, 'nope.jsonl');
    await assert.rejects(
      () => files.upload({ filePath: missing }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        assert.equal(err.code, 'sdk.IoError');
        assert.ok(err.message.includes('nope.jsonl'));
        return true;
      },
    );
    assert.equal(lastRequest, undefined);
  });

  it('gates fine-tune uploads on jsonl validity; other purposes skip the gate', async () => {
    const bad = write('bad.jsonl', 'not json\n');
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(UPLOAD_RESPONSE);
    });
    await assert.rejects(
      () => files.upload({ filePath: bad }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        assert.match(err.message, /jsonl/);
        return true;
      },
    );
    assert.equal(lastRequest, undefined);

    const file = await files.upload({ filePath: bad, purpose: 'inference' });
    assert.equal(file.fileId, 'f-1');
  });

  it('accepts an empty file and multi-line jsonl for fine-tune', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(UPLOAD_RESPONSE);
    });
    await files.upload({ filePath: write('empty.jsonl', '') });
    await files.upload({ filePath: write('multi.jsonl', '{"a": 1}\n{"b": 2}\n') });
    // A blank interior line is not valid jsonl.
    await assert.rejects(
      () => files.upload({ filePath: write('blank.jsonl', '{"a": 1}\n\n') }),
      /jsonl/,
    );
  });

  it('accepts universal-newline jsonl and rejects bad UTF-8', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(UPLOAD_RESPONSE);
    });
    // CR-only and CRLF line endings pass (Python text-mode parity).
    await files.upload({ filePath: write('cr.jsonl', '{"a": 1}\r{"b": 2}\r') });
    await files.upload({ filePath: write('crlf.jsonl', '{"a": 1}\r\n') });
    const badBytes = join(dir, 'bad-utf8.jsonl');
    writeFileSync(badBytes, Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0xff, 0x7d]));
    await assert.rejects(
      () => files.upload({ filePath: badBytes }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        assert.match(err.message, /UTF-8/);
        return true;
      },
    );
  });

  it('rejects a non-object list input locally', async () => {
    await setup((_req, res) => json(res, { data: {} }));
    await assert.rejects(
      () => files.list(null as unknown as Record<string, never>),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        return true;
      },
    );
    assert.equal(lastRequest, undefined);
  });

  it('lists one page with pagination query and facts', async () => {
    await setup((_req, res) =>
      json(res, {
        request_id: 'r',
        data: {
          page_no: 2,
          page_size: 10,
          total: 21,
          files: [{ file_id: 'f-1', name: 't.jsonl' }],
        },
      }),
    );
    const page = await files.list({ pageNo: 2 });
    assert.equal(lastRequest!.url, `${FILES_URL}?page_no=2&page_size=10`);
    assert.equal(page.totalCount, 21);
    assert.equal(page.pageNo, 2);
    assert.equal(page.hasNextPage, true);
    assert.equal(page.files[0]!.fileId, 'f-1');
    assert.equal(page.requestId, 'r');
  });

  it('entry passthrough never pollutes the prototype or shadows methods', async () => {
    const malicious = JSON.parse(
      '{"data":{"files":[{"file_id":"f-1","__proto__":{"polluted":true},"toString":"evil","hasOwnProperty":"evil","custom":1}]}}',
    ) as unknown;
    await setup((_req, res) => json(res, malicious));
    const page = await files.list();
    const entry = page.files[0]!;
    assert.equal(entry.fileId, 'f-1');
    assert.equal(entry['custom'], 1);
    assert.equal(Object.getPrototypeOf(entry), Object.prototype);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
    assert.equal(Object.hasOwn(entry, 'toString'), false);
    assert.equal(Object.hasOwn(entry, 'hasOwnProperty'), false);
    assert.equal(typeof entry.toString, 'function');
  });

  it('degrades drifted and scalar pages without poisoning the total', async () => {
    await setup((_req, res) => json(res, { request_id: 'req-fs', data: { files: 'nope' } }));
    const drifted = await files.list();
    assert.deepEqual(drifted.files, []);
    assert.equal(drifted.totalCount, 0);

    await setup((_req, res) => json(res, { request_id: 'req-fn', data: 5 }));
    const scalar = await files.list();
    assert.deepEqual(scalar.files, []);
    assert.equal(scalar.totalCount, 0);
  });

  it('reads a bare-list page as one whole page and defaults total to the item count', async () => {
    await setup((_req, res) =>
      json(res, { data: [{ file_id: 'f-1' }, { file_id: 'f-2' }] }),
    );
    const page = await files.list();
    assert.equal(page.pageNo, 1);
    assert.equal(page.totalCount, 2);
    assert.equal(page.hasNextPage, false);
  });

  it('gets one file by id with envelope facts and aliases', async () => {
    await setup((_req, res) =>
      json(res, {
        request_id: 'req-g',
        data: {
          file_id: 'f-1',
          name: 't.jsonl',
          size: 10,
          upload_time: '2026-12-17T00:00:00Z',
          request_id: 'entry-own',
          custom: 'x',
        },
      }),
    );
    const file = await files.get('f-1');
    assert.equal(lastRequest!.url, `${FILES_URL}/f-1`);
    assert.equal(file.size, 10);
    assert.equal(file.uploadedAt, '2026-12-17T00:00:00Z');
    assert.equal(file.requestId, 'req-g');
    assert.equal(file['request_id'], undefined);
    assert.equal(file['custom'], 'x');
  });

  it('keeps the gateway facts when a missing file answers 400 InvalidParameter', async () => {
    await setup((_req, res) => {
      res.writeHead(400, { 'x-request-id': 'req-nf' });
      res.end(JSON.stringify({ code: 'InvalidParameter', message: 'File not found.', request_id: 'req-nf' }));
    });
    await assert.rejects(
      () => files.get('missing-id'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'http');
        assert.equal(err.code, 'InvalidParameter');
        // The server's own status, never an invented 404.
        assert.equal(err.status, 400);
        assert.equal(err.requestId, 'req-nf');
        assert.equal(err.message, 'File not found.');
        return true;
      },
    );
  });

  it('preserves the wire code regardless of status (400 or 404)', async () => {
    for (const status of [400, 404]) {
      await setup((_req, res) => {
        res.writeHead(status);
        res.end(JSON.stringify({ code: 'InvalidParameter', message: 'File not found.' }));
      });
      await assert.rejects(
        () => files.get('missing-id'),
        (err: unknown) => {
          assert.ok(isDashScopeError(err));
          assert.equal(err.kind, 'http');
          assert.equal(err.status, status);
          assert.equal(err.code, 'InvalidParameter');
          return true;
        },
      );
    }
  });

  it('other InvalidParameter failures stay unchanged', async () => {
    await setup((_req, res) => {
      res.writeHead(400);
      res.end(JSON.stringify({ code: 'InvalidParameter', message: 'file_id contains illegal characters' }));
    });
    await assert.rejects(
      () => files.get('bad id'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'http');
        assert.equal(err.message, 'file_id contains illegal characters');
        return true;
      },
    );
    assert.equal(lastRequest!.url, `${FILES_URL}/bad%20id`);
  });

  it('deletes by id; deleted defaults to true and honors data.deleted', async () => {
    await setup((_req, res) => json(res, { request_id: 'r' }));
    const gone = await files.delete('f-1');
    assert.equal(lastRequest!.url, `${FILES_URL}/f-1`);
    assert.equal(gone.deleted, true);
    assert.equal(gone.requestId, 'r');

    await setup((_req, res) => json(res, { data: { deleted: false } }));
    const kept = await files.delete('f-1');
    assert.equal(kept.deleted, false);
  });

  it('rejects empty or blank file ids locally on get and delete', async () => {
    await setup((_req, res) => json(res, { data: {} }));
    for (const fileId of ['', '   ']) {
      await assert.rejects(() => files.get(fileId), /file_id/);
      await assert.rejects(() => files.delete(fileId), /file_id/);
    }
    assert.equal(lastRequest, undefined);
  });

  it('surfaces a business code on a 200 body as service', async () => {
    await setup((_req, res) =>
      json(res, { code: 'InvalidApiKey', message: 'bad key', request_id: 'req-biz' }),
    );
    await assert.rejects(
      () => files.list(),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidApiKey');
        return true;
      },
    );
  });
});