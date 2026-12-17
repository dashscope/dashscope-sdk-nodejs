import assert from 'node:assert/strict';
import {
  resolveConfig,
  DEFAULT_TIMEOUT_MS,
} from '../../src/config/resolve.js';
import {
  resetLegacyNotice,
  validateBaseURL,
} from '../../src/config/endpoints.js';
import { isDashScopeError } from '../../src/core/errors.js';

const KEY_ENV = { DASHSCOPE_API_KEY: 'sk-env' };

function expectConfigurationError(fn: () => unknown, match?: RegExp): void {
  assert.throws(fn, (err: unknown) => {
    assert.ok(isDashScopeError(err), `expected DashScopeError, got ${err}`);
    assert.equal(err.kind, 'configuration');
    if (match) {
      assert.match(err.message, match);
    }
    return true;
  });
}

describe('config/resolve', () => {
  beforeEach(() => resetLegacyNotice());

  it('resolves explicit values over environment', () => {
    const cfg = resolveConfig(
      { apiKey: 'sk-explicit', workspace: 'ws1', region: 'ap-southeast-1' },
      {
        DASHSCOPE_API_KEY: 'sk-env',
        DASHSCOPE_WORKSPACE: 'ws-env',
        DASHSCOPE_REGION: 'us-east-1',
      },
    );
    assert.equal(cfg.apiKey, 'sk-explicit');
    assert.equal(cfg.workspace, 'ws1');
    assert.equal(cfg.region, 'ap-southeast-1');
    assert.equal(
      cfg.roots.native,
      'https://ws1.ap-southeast-1.maas.aliyuncs.com/api/v1',
    );
    assert.equal(cfg.customGateway, false);
  });

  it('falls back to env, then legacy aliases, per field', () => {
    const cfg = resolveConfig(
      {},
      {
        DASHSCOPE_API_KEY: 'sk-env',
        DASHSCOPE_WORKSPACE_ID: 'ws-legacy',
        DASHSCOPE_API_REGION: 'eu-central-1',
      },
    );
    assert.equal(cfg.apiKey, 'sk-env');
    assert.equal(cfg.workspace, 'ws-legacy');
    assert.equal(cfg.region, 'eu-central-1');
    assert.equal(
      cfg.roots.native,
      'https://ws-legacy.eu-central-1.maas.aliyuncs.com/api/v1',
    );
  });

  it('prefers new env vars over legacy aliases', () => {
    const cfg = resolveConfig(
      {},
      {
        ...KEY_ENV,
        DASHSCOPE_WORKSPACE: 'ws-new',
        DASHSCOPE_WORKSPACE_ID: 'ws-old',
        DASHSCOPE_REGION: 'cn-beijing',
        DASHSCOPE_API_REGION: 'us-east-1',
      },
    );
    assert.equal(cfg.workspace, 'ws-new');
    assert.equal(cfg.region, 'cn-beijing');
  });

  it('treats empty env values as unset', () => {
    const cfg = resolveConfig(
      {},
      { DASHSCOPE_API_KEY: 'sk-env', DASHSCOPE_WORKSPACE: '  ' },
    );
    assert.equal(cfg.workspace, undefined);
    assert.equal(cfg.region, 'cn-beijing');
  });

  it('defaults: cn-beijing legacy gateway and 300000ms deadline', () => {
    const cfg = resolveConfig({}, KEY_ENV);
    assert.equal(cfg.roots.native, 'https://dashscope.aliyuncs.com/api/v1');
    assert.equal(
      cfg.roots.compatible,
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    assert.equal(cfg.roots.usedLegacyGateway, true);
    assert.equal(cfg.timeoutMs, DEFAULT_TIMEOUT_MS);
    assert.equal(cfg.protocol, 'native');
  });

  it('maps overseas regions to their own legacy gateways, never Beijing', () => {
    const cases: Array<[string, string]> = [
      ['ap-southeast-1', 'https://dashscope-intl.aliyuncs.com/api/v1'],
      ['us-east-1', 'https://dashscope-intl.aliyuncs.com/api/v1'],
      ['eu-central-1', 'https://dashscope-intl.aliyuncs.com/api/v1'],
      ['ap-northeast-1', 'https://dashscope-intl.aliyuncs.com/api/v1'],
      ['cn-hongkong', 'https://cn-hongkong.dashscope.aliyuncs.com/api/v1'],
    ];
    for (const [region, expected] of cases) {
      const cfg = resolveConfig({ region }, KEY_ENV);
      assert.equal(cfg.roots.native, expected, `region ${region}`);
    }
  });

  it('emits the legacy-gateway notice once per process', async () => {
    const warnings: Error[] = [];
    const onWarning = (w: Error) => {
      if (w.name === 'DashScopeLegacyGatewayWarning') {
        warnings.push(w);
      }
    };
    process.on('warning', onWarning);
    try {
      resolveConfig({}, KEY_ENV);
      resolveConfig({}, KEY_ENV);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(warnings.length, 1);
      assert.match(warnings[0]!.message, /legacy shared gateway/);
    } finally {
      process.off('warning', onWarning);
    }
  });

  it('rejects a missing apiKey with a configuration error', () => {
    expectConfigurationError(() => resolveConfig({}, {}), /apiKey/);
    expectConfigurationError(
      () => resolveConfig({ apiKey: ' ' }, {}),
      /apiKey/,
    );
  });

  it('rejects invalid region without falling back', () => {
    expectConfigurationError(
      () => resolveConfig({ region: 'mars-1' }, KEY_ENV),
      /region/,
    );
    expectConfigurationError(
      () => resolveConfig({}, { ...KEY_ENV, DASHSCOPE_REGION: 'bad' }),
      /region/,
    );
  });

  it('rejects invalid workspace ids that could change the origin', () => {
    for (const ws of ['a.b', 'a/b', 'a@b', 'a b', '']) {
      expectConfigurationError(
        () => resolveConfig({ workspace: ws }, KEY_ENV),
        /workspace/,
      );
    }
  });

  it('validates timeoutMs as an integer in [1, 2147483647]', () => {
    assert.equal(resolveConfig({ timeoutMs: 1 }, KEY_ENV).timeoutMs, 1);
    assert.equal(
      resolveConfig({ timeoutMs: 2_147_483_647 }, KEY_ENV).timeoutMs,
      2_147_483_647,
    );
    for (const bad of [0, -1, 1.5, 2_147_483_648, NaN, Infinity]) {
      expectConfigurationError(
        () => resolveConfig({ timeoutMs: bad }, KEY_ENV),
        /timeoutMs/,
      );
    }
  });

  it('rejects unsupported protocols', () => {
    expectConfigurationError(
      () =>
        resolveConfig(
          { protocol: 'grpc' as 'native' },
          KEY_ENV,
        ),
      /protocol/,
    );
  });

  it('accepts the openai protocol on default gateways', () => {
    const cfg = resolveConfig({ protocol: 'openai' }, KEY_ENV);
    assert.equal(cfg.protocol, 'openai');
    assert.equal(
      cfg.roots.compatible,
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
  });

  it('accepts the anthropic protocol on default gateways', () => {
    const cfg = resolveConfig({ protocol: 'anthropic' }, KEY_ENV);
    assert.equal(cfg.protocol, 'anthropic');
    assert.equal(
      cfg.roots.anthropic,
      'https://dashscope.aliyuncs.com/apps/anthropic',
    );
  });

  describe('protocolBaseURL', () => {
    it('requires baseURL to be present', () => {
      expectConfigurationError(
        () =>
          resolveConfig(
            { protocolBaseURL: 'https://gw.example.com/compatible-mode/v1' },
            KEY_ENV,
          ),
        /protocolBaseURL requires baseURL/,
      );
    });

    it('is mandatory for openai on a custom gateway', () => {
      expectConfigurationError(
        () =>
          resolveConfig(
            {
              protocol: 'openai',
              baseURL: 'https://gw.example.com/api/v1',
              apiKey: 'sk-gw',
            },
            {},
          ),
        /protocolBaseURL/,
      );
    });

    it('is mandatory for anthropic on a custom gateway', () => {
      expectConfigurationError(
        () =>
          resolveConfig(
            {
              protocol: 'anthropic',
              baseURL: 'https://gw.example.com/api/v1',
              apiKey: 'sk-gw',
            },
            {},
          ),
        /protocolBaseURL/,
      );
    });

    it('names the compatible root verbatim; paths are never guessed', () => {
      const cfg = resolveConfig(
        {
          protocol: 'openai',
          baseURL: 'https://gw.example.com/api/v1',
          protocolBaseURL: 'https://other.example.com/compatible-mode/v1/',
          apiKey: 'sk-gw',
        },
        {},
      );
      assert.equal(cfg.roots.native, 'https://gw.example.com/api/v1');
      assert.equal(
        cfg.roots.compatible,
        'https://other.example.com/compatible-mode/v1',
      );
      assert.equal(cfg.roots.usedLegacyGateway, false);
    });

    it('leaves the compatible root empty for native without it', () => {
      const cfg = resolveConfig(
        { baseURL: 'https://gw.example.com/api/v1', apiKey: 'sk-gw' },
        {},
      );
      assert.equal(cfg.roots.compatible, '');
    });

    it('names the compatible root for native too (decision routes through it)', () => {
      const cfg = resolveConfig(
        {
          baseURL: 'https://gw.example.com/api/v1',
          protocolBaseURL: 'https://gw.example.com/compatible-mode/v1',
          apiKey: 'sk-gw',
        },
        {},
      );
      assert.equal(
        cfg.roots.compatible,
        'https://gw.example.com/compatible-mode/v1',
      );
      assert.equal(cfg.roots.anthropic, '');
    });

    it('names only the configured protocol root; the others stay empty', () => {
      const cfg = resolveConfig(
        {
          protocol: 'anthropic',
          baseURL: 'https://gw.example.com/api/v1',
          protocolBaseURL: 'https://other.example.com/apps/anthropic/',
          apiKey: 'sk-gw',
        },
        {},
      );
      assert.equal(cfg.roots.native, 'https://gw.example.com/api/v1');
      assert.equal(cfg.roots.anthropic, 'https://other.example.com/apps/anthropic');
      // The compatible root must not borrow the anthropic gateway:
      // decision routes through it and would hit the wrong service.
      assert.equal(cfg.roots.compatible, '');
    });

    it('validates protocolBaseURL with the same HTTPS rules', () => {
      for (const protocolBaseURL of [
        'http://gw.example.com/compatible-mode/v1',
        'https://user:pass@gw.example.com/compatible-mode/v1',
        'https://gw.example.com/compatible-mode/v1?token=x',
        'not a url',
      ]) {
        expectConfigurationError(() =>
          resolveConfig(
            {
              baseURL: 'https://gw.example.com/api/v1',
              protocolBaseURL,
              apiKey: 'sk-gw',
            },
            {},
          ),
        );
      }
    });
  });

  describe('custom gateway', () => {
    it('requires an explicit apiKey; env credentials are not inherited', () => {
      expectConfigurationError(
        () => resolveConfig({ baseURL: 'https://gw.example.com/api/v1' }, KEY_ENV),
        /explicit apiKey/,
      );
      const cfg = resolveConfig(
        { baseURL: 'https://gw.example.com/api/v1', apiKey: 'sk-gw' },
        { ...KEY_ENV, DASHSCOPE_WORKSPACE: 'ws-env' },
      );
      assert.equal(cfg.apiKey, 'sk-gw');
      assert.equal(cfg.workspace, undefined);
      assert.equal(cfg.customGateway, true);
      assert.equal(cfg.roots.native, 'https://gw.example.com/api/v1');
    });

    it('preserves the service prefix and strips trailing slashes', () => {
      const cfg = resolveConfig(
        { baseURL: 'https://gw.example.com/custom/prefix/', apiKey: 'sk-gw' },
        {},
      );
      assert.equal(cfg.roots.native, 'https://gw.example.com/custom/prefix');
    });

    it('honors DASHSCOPE_BASE_URL then DASHSCOPE_HTTP_BASE_URL', () => {
      const cfg = resolveConfig(
        { apiKey: 'sk-gw' },
        {
          DASHSCOPE_BASE_URL: 'https://new.example.com/api/v1',
          DASHSCOPE_HTTP_BASE_URL: 'https://old.example.com/api/v1',
        },
      );
      assert.equal(cfg.roots.native, 'https://new.example.com/api/v1');
      const legacy = resolveConfig(
        { apiKey: 'sk-gw' },
        { DASHSCOPE_HTTP_BASE_URL: 'https://old.example.com/api/v1' },
      );
      assert.equal(legacy.roots.native, 'https://old.example.com/api/v1');
    });

    it('rejects non-HTTPS, userinfo, query and fragment', () => {
      const bad = [
        'http://gw.example.com/api/v1',
        'https://user:pass@gw.example.com/api/v1',
        'https://gw.example.com/api/v1?token=x',
        'https://gw.example.com/api/v1#frag',
        'not a url',
      ];
      for (const baseURL of bad) {
        expectConfigurationError(() =>
          resolveConfig({ baseURL, apiKey: 'sk-gw' }, {}),
        );
      }
    });
  });
});

describe('config/endpoints validateBaseURL', () => {
  it('accepts a bare HTTPS origin', () => {
    assert.equal(
      validateBaseURL('https://gw.example.com'),
      'https://gw.example.com',
    );
  });
});