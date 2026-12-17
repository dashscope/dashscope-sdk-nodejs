import assert from 'node:assert/strict';
import {
  Client,
  DashScopeError,
  isDashScopeError,
  SDK_VERSION,
  type ChatCompletion,
  type ChatStream,
} from '../../src/index.js';

const KEY = { apiKey: 'sk-test' };

describe('integration/client', () => {
  it('exposes the public surface without side effects', async () => {
    const mod = await import('../../src/index.js');
    assert.equal(typeof mod.Client, 'function');
    assert.equal(typeof mod.ChatStream, 'function');
    assert.equal(typeof mod.DashScopeError, 'function');
    assert.equal(typeof mod.isDashScopeError, 'function');
    assert.equal(mod.SDK_VERSION, SDK_VERSION);
  });

  it('assembles chat.completions.create', () => {
    const client = new Client(KEY);
    try {
      assert.equal(typeof client.chat.completions.create, 'function');
      assert.equal(typeof client.close, 'function');
    } finally {
      client.close();
    }
  });

  it('mounts every GA resource on the public surface', () => {
    const client = new Client(KEY);
    try {
      assert.equal(typeof client.multimodal.chat.create, 'function');
      assert.equal(typeof client.multimodal.embeddings.create, 'function');
      assert.equal(typeof client.embeddings.create, 'function');
      assert.equal(typeof client.rerank.create, 'function');
      assert.equal(typeof client.tokenization.count, 'function');
      assert.equal(typeof client.decision.create, 'function');
      assert.equal(typeof client.models.list, 'function');
      assert.equal(typeof client.models.get, 'function');
      assert.equal(typeof client.files.upload, 'function');
      assert.equal(typeof client.files.list, 'function');
      assert.equal(typeof client.files.get, 'function');
      assert.equal(typeof client.files.delete, 'function');
      assert.equal(typeof client.fineTunes.create, 'function');
      assert.equal(typeof client.fineTunes.wait, 'function');
      assert.equal(typeof client.deployments.create, 'function');
      assert.equal(typeof client.deployments.scale, 'function');
      assert.equal(typeof client.embeddings.jobs.create, 'function');
      assert.equal(typeof client.embeddings.jobs.wait, 'function');
      assert.equal(typeof client.audio.tts.http.synthesize, 'function');
      assert.equal(typeof client.audio.tts.http.stream, 'function');
      assert.equal(typeof client.audio.vocabularies.create, 'function');
      assert.equal(typeof client.audio.voices.create, 'function');
      assert.equal(typeof client.audio.voiceDesign.create, 'function');
      assert.equal(typeof client.audio.phrases.create, 'function');
      assert.equal(typeof client.apps.completions.create, 'function');
      assert.equal(typeof client.tingwu.call, 'function');
    } finally {
      client.close();
    }
  });

  it('constructs with the openai protocol and enforces protocolBaseURL on custom gateways', () => {
    const client = new Client({ protocol: 'openai', ...KEY });
    try {
      assert.equal(typeof client.chat.completions.create, 'function');
    } finally {
      client.close();
    }
    assert.throws(
      () =>
        new Client({
          protocol: 'openai',
          baseURL: 'https://gw.example.com/api/v1',
          apiKey: 'sk-gw',
        }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'configuration');
        assert.match(err.message, /protocolBaseURL/);
        return true;
      },
    );
    const gateway = new Client({
      protocol: 'openai',
      baseURL: 'https://gw.example.com/api/v1',
      protocolBaseURL: 'https://gw.example.com/compatible-mode/v1',
      apiKey: 'sk-gw',
    });
    gateway.close();
  });

  it('constructs with the anthropic protocol and enforces protocolBaseURL on custom gateways', () => {
    const client = new Client({ protocol: 'anthropic', ...KEY });
    try {
      assert.equal(typeof client.chat.completions.create, 'function');
    } finally {
      client.close();
    }
    assert.throws(
      () =>
        new Client({
          protocol: 'anthropic',
          baseURL: 'https://gw.example.com/api/v1',
          apiKey: 'sk-gw',
        }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'configuration');
        assert.match(err.message, /protocolBaseURL/);
        return true;
      },
    );
    const gateway = new Client({
      protocol: 'anthropic',
      baseURL: 'https://gw.example.com/api/v1',
      protocolBaseURL: 'https://gw.example.com/apps/anthropic',
      apiKey: 'sk-gw',
    });
    gateway.close();
  });

  it('fails fast on configuration errors at construction', () => {
    assert.throws(
      () => new Client({ region: 'mars-1', ...KEY }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'configuration');
        return true;
      },
    );
    assert.throws(
      () => new Client({}),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'configuration');
        return true;
      },
    );
  });

  it('close() is idempotent and later calls reject locally with closed', async () => {
    const client = new Client(KEY);
    client.close();
    client.close();
    await assert.rejects(
      () =>
        client.chat.completions.create({
          model: 'qwen-plus',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'closed');
        return true;
      },
    );
    // Streaming calls are rejected the same way, before any network I/O.
    await assert.rejects(
      () =>
        client.chat.completions.create({
          model: 'qwen-plus',
          messages: [{ role: 'user', content: 'hi' }],
          stream: true,
        }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'closed');
        return true;
      },
    );
  });

  it('keeps two clients isolated: closing one leaves the other usable', async () => {
    const a = new Client(KEY);
    const b = new Client({
      apiKey: 'sk-test',
      baseURL: 'https://gw.example.com/api/v1',
    });
    a.close();
    await assert.rejects(
      () =>
        a.chat.completions.create({
          model: 'qwen-plus',
          messages: [{ role: 'user', content: 'hi' }],
        }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'closed');
        return true;
      },
    );
    // b is still open: local validation passes and the call proceeds to
    // the network layer (which we cancel immediately via close).
    const pending = b.chat.completions.create({
      model: 'qwen-plus',
      messages: [{ role: 'user', content: 'hi' }],
    });
    b.close();
    await assert.rejects(
      () => pending,
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.ok(err.kind === 'closed' || err.kind === 'connection');
        return true;
      },
    );
  });

  it('DashScopeError is exported and brand-discriminable', () => {
    const err = new DashScopeError('x', { kind: 'protocol' });
    assert.equal(isDashScopeError(err), true);
    assert.equal(err.kind, 'protocol');
  });
});

// Compile-time contract: the create() overloads resolve by literal type.
// Never executed; typecheck is the assertion.
async function _overloadContract(client: Client, flag: boolean): Promise<void> {
  const base = { model: 'qwen-plus', messages: [{ role: 'user' as const, content: 'hi' }] };
  const nonStream: ChatCompletion = await client.chat.completions.create(base);
  const explicitFalse: ChatCompletion = await client.chat.completions.create({
    ...base,
    stream: false,
  });
  const stream: ChatStream = await client.chat.completions.create({
    ...base,
    stream: true,
  });
  const dynamic: ChatCompletion | ChatStream = await client.chat.completions.create({
    ...base,
    stream: flag,
  });
  void nonStream;
  void explicitFalse;
  void stream;
  void dynamic;
}
void _overloadContract;