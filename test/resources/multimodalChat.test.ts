import assert from 'node:assert/strict';
import type http from 'node:http';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Chat } from '../../src/resources/chat/index.js';
import { MultimodalChat } from '../../src/resources/multimodal/chat.js';
import { openaiProtocol } from '../../src/protocols/openai/codec.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

function fixture(name: string): string {
  return JSON.stringify(
    JSON.parse(
      readFileSync(join(__dirname, '../contracts/fixtures/native', name), 'utf8'),
    ),
  );
}

const MULTIMODAL_URL = '/api/v1/services/aigc/multimodal-generation/generation';

describe('resources/multimodal.chat', () => {
  let server: TestServer;
  let client: HttpClient;
  let lastRequest: { url: string; headers: http.IncomingHttpHeaders; body: string } | undefined;

  afterEach(async () => {
    client?.close();
    await server?.close();
  });

  async function setup(handler?: http.RequestListener) {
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
        if (handler) {
          handler(req, res);
        } else {
          res.writeHead(200);
          res.end(fixture('multimodal-completion.json'));
        }
      });
    });
    client = new HttpClient(testConfig(server.url), {});
  }

  it('forces the multimodal endpoint even for text-only messages', async () => {
    await setup();
    const mm = new MultimodalChat(client);
    const completion = await mm.create({
      model: 'qwen-plus',
      messages: [{ role: 'user', content: 'hi' }],
    });
    assert.equal(lastRequest!.url, MULTIMODAL_URL);
    assert.equal(completion.choices[0]!.message.content, 'Here is the image. Enjoy!');
  });

  it('allows omitting messages when extraInput carries the input bag', async () => {
    await setup();
    const mm = new MultimodalChat(client);
    await mm.create({ model: 'qwen-vl-plus', extraInput: { prompt: 'hi' } });
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.input.messages, undefined);
    assert.equal(body.input.prompt, 'hi');
  });

  it('allows an empty messages list on the native protocol', async () => {
    await setup();
    const mm = new MultimodalChat(client);
    await mm.create({ model: 'qwen-vl-plus', messages: [] });
    const body = JSON.parse(lastRequest!.body);
    assert.deepEqual(body.input.messages, []);
  });

  it('merges extraInput alongside messages verbatim', async () => {
    await setup();
    const mm = new MultimodalChat(client);
    await mm.create({
      model: 'qwen-vl-plus',
      messages: [{ role: 'user', content: 'hi' }],
      extraInput: { session_id: 's-1' },
    });
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.input.session_id, 's-1');
    assert.equal(body.input.messages.length, 1);
  });

  it('rejects extraInput on chat.completions', async () => {
    await setup();
    const chat = new Chat(client);
    await assert.rejects(
      () =>
        chat.completions.create({
          model: 'qwen-plus',
          messages: [{ role: 'user', content: 'hi' }],
          extraInput: { prompt: 'hi' },
        } as never),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        assert.match(err.message, /extraInput/);
        return true;
      },
    );
    assert.equal(lastRequest, undefined);
  });

  describe('on the openai protocol', () => {
    it('behaves like chat.completions: same endpoint, messages required', async () => {
      await setup((_req, res) => {
        res.writeHead(200);
        res.end(fixture('completion.json'));
      });
      const mm = new MultimodalChat(client, openaiProtocol);
      await mm.create({
        model: 'qwen-vl-plus',
        messages: [{ role: 'user', content: 'hi' }],
      });
      assert.equal(lastRequest!.url, '/compatible-mode/v1/chat/completions');
    });

    it('rejects extraInput and missing messages before any network I/O', async () => {
      await setup();
      const mm = new MultimodalChat(client, openaiProtocol);
      await assert.rejects(
        () =>
          mm.create({
            model: 'qwen-vl-plus',
            messages: [{ role: 'user', content: 'hi' }],
            extraInput: { prompt: 'hi' },
          }),
        (err: unknown) => {
          assert.ok(isDashScopeError(err));
          assert.equal(err.kind, 'invalid_request');
          return true;
        },
      );
      await assert.rejects(
        () => mm.create({ model: 'qwen-vl-plus' }),
        (err: unknown) => {
          assert.ok(isDashScopeError(err));
          assert.equal(err.kind, 'invalid_request');
          assert.match(err.message, /messages/);
          return true;
        },
      );
      assert.equal(lastRequest, undefined);
    });
  });
});