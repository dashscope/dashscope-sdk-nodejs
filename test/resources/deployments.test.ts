import assert from 'node:assert/strict';
import type http from 'node:http';
import { Deployments } from '../../src/resources/deployments/index.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

const DEPLOY_URL = '/api/v1/deployments';

function deploymentBody(extra: Record<string, unknown> = {}) {
  return {
    request_id: 'req-1',
    output: { deployed_model: 'dm-1', status: 'RUNNING', capacity: 2, ...extra },
  };
}

describe('resources/deployments', () => {
  let server: TestServer;
  let client: HttpClient;
  let seen: Array<{ method: string; url: string; headers: http.IncomingHttpHeaders; body: string }>;

  afterEach(async () => {
    client?.close();
    await server?.close();
  });

  async function setup(handler: http.RequestListener) {
    // A test may re-setup; release the previous server/client first so
    // no listening handle keeps the mocha process alive.
    client?.close();
    await server?.close();
    seen = [];
    server = await startServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        seen.push({
          method: req.method ?? '',
          url: req.url ?? '',
          headers: req.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        handler(req, res);
      });
    });
    client = new HttpClient(testConfig(server.url), {});
  }

  function json(res: http.ServerResponse, payload: unknown) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(payload));
  }

  function deployments() {
    return new Deployments(client);
  }

  it('create spells the model model_name and forwards the plan fields', async () => {
    await setup((_req, res) => json(res, deploymentBody()));
    const deployment = await deployments().create({
      model: 'ft-model',
      capacity: 2,
      modelVersion: 'v1',
      suffix: 'sfx',
      plan: 'mu',
      templateId: 'tpl-1',
    });
    assert.equal(seen[0]!.method, 'POST');
    assert.equal(seen[0]!.url, DEPLOY_URL);
    assert.deepEqual(JSON.parse(seen[0]!.body), {
      model_name: 'ft-model',
      capacity: 2,
      model_version: 'v1',
      suffix: 'sfx',
      plan: 'mu',
      template_id: 'tpl-1',
    });
    assert.equal(deployment.deployedModel, 'dm-1');
    assert.equal(deployment.status, 'RUNNING');
    assert.equal(deployment.capacity, 2);
    assert.equal(deployment.requestId, 'req-1');
  });

  it('create carries the MU deploy spec and billing method together', async () => {
    await setup((_req, res) => json(res, deploymentBody()));
    await deployments().create({
      model: 'ft-model',
      capacity: 1,
      deploySpec: { mu: 2 },
      billingMethod: 'POST_PAY',
    });
    assert.deepEqual(JSON.parse(seen[0]!.body), {
      model_name: 'ft-model',
      capacity: 1,
      billing_method: 'POST_PAY',
      deploy_spec: { mu: 2 },
    });
  });

  it('create rejects illegal input locally', async () => {
    await setup((_req, res) => json(res, deploymentBody()));
    await assert.rejects(() => deployments().create({ model: '', capacity: 1 }), /model/);
    await assert.rejects(() => deployments().create({ model: 'm', capacity: 0 }), /capacity/);
    await assert.rejects(() => deployments().create({ model: 'm', capacity: 1.5 }), /capacity/);
    await assert.rejects(
      () => deployments().create({ model: 'm', capacity: 1, plan: 5 as unknown as string }),
      /plan/,
    );
    await assert.rejects(
      () => deployments().create({ model: 'm', capacity: 1, deploySpec: 'x' as unknown as Record<string, unknown> }),
      /deploySpec/,
    );
    assert.equal(seen.length, 0);
  });

  it('get reads the gmt aliases, capacities and passthrough', async () => {
    await setup((_req, res) =>
      json(res, deploymentBody({
        model_name: 'ft-model',
        base_model: 'qwen2.5-7b',
        base_capacity: 1,
        ready_capacity: 2,
        workspace_id: 'ws-1',
        charge_type: 'POST_PAY',
        gmt_create: '2026-08-25 10:00:00',
        gmt_modified: '2026-08-25 11:00:00',
        modifier: 'mod',
        creator: 'cre',
        custom_key: 'kept',
      })),
    );
    const deployment = await deployments().get('dm-1');
    assert.equal(seen[0]!.method, 'GET');
    assert.equal(seen[0]!.url, `${DEPLOY_URL}/dm-1`);
    assert.equal(deployment.model, 'ft-model');
    assert.equal(deployment.baseModel, 'qwen2.5-7b');
    assert.equal(deployment.baseCapacity, 1);
    assert.equal(deployment.readyCapacity, 2);
    assert.equal(deployment.workspaceId, 'ws-1');
    assert.equal(deployment.chargeType, 'POST_PAY');
    assert.equal(deployment.createdAt, '2026-08-25 10:00:00');
    assert.equal(deployment.updatedAt, '2026-08-25 11:00:00');
    assert.equal(deployment.modifier, 'mod');
    assert.equal(deployment.creator, 'cre');
    assert.equal(deployment['custom_key'], 'kept');
  });

  it('get prefers the primary timestamp spellings', async () => {
    await setup((_req, res) =>
      json(res, deploymentBody({
        created_at: 'c-primary',
        gmt_create: 'c-fallback',
        updated_at: 'u-primary',
        gmt_modified: 'u-fallback',
      })),
    );
    const deployment = await deployments().get('dm-1');
    assert.equal(deployment.createdAt, 'c-primary');
    assert.equal(deployment.updatedAt, 'u-primary');
  });

  it('scale PUTs the id alongside the new capacity', async () => {
    await setup((_req, res) => json(res, deploymentBody({ capacity: 4 })));
    const deployment = await deployments().scale('dm-1', 4);
    assert.equal(seen[0]!.method, 'PUT');
    assert.equal(seen[0]!.url, `${DEPLOY_URL}/dm-1/scale`);
    assert.deepEqual(JSON.parse(seen[0]!.body), { deployed_model: 'dm-1', capacity: 4 });
    assert.equal(deployment.capacity, 4);
    await assert.rejects(() => deployments().scale('dm-1', 0), /capacity/);
  });

  it('delete reports the teardown as a job status', async () => {
    await setup((_req, res) => json(res, { request_id: 'req-1', output: { status: 'DELETED', extra: 1 } }));
    const status = await deployments().delete('dm-1');
    assert.equal(seen[0]!.method, 'DELETE');
    assert.equal(seen[0]!.url, `${DEPLOY_URL}/dm-1`);
    assert.equal(status.status, 'DELETED');
    assert.equal(status.requestId, 'req-1');
    assert.equal(status['extra'], 1);
  });

  it('rejects empty ids locally and encodes the path', async () => {
    await setup((_req, res) => json(res, deploymentBody()));
    for (const id of ['', '   ']) {
      await assert.rejects(() => deployments().get(id), /deployed_model/);
      await assert.rejects(() => deployments().scale(id, 1), /deployed_model/);
      await assert.rejects(() => deployments().delete(id), /deployed_model/);
      assert.throws(() => deployments().streamEvents(id), /deployed_model/);
    }
    assert.equal(seen.length, 0);
    await deployments().get('a b');
    assert.equal(seen[0]!.url, `${DEPLOY_URL}/a%20b`);
  });

  it('list paginates and traverses every page', async () => {
    const catalog = Array.from({ length: 5 }, (_, i) => ({ deployed_model: `dm${i}`, status: 'RUNNING' }));
    await setup((req, res) => {
      const params = new URL(req.url ?? '', 'http://local').searchParams;
      const pageNo = Number(params.get('page_no') ?? 1);
      const pageSize = Number(params.get('page_size') ?? 10);
      json(res, {
        deployments: catalog.slice((pageNo - 1) * pageSize, (pageNo - 1) * pageSize + pageSize),
        page_no: pageNo,
        page_size: pageSize,
        total: catalog.length,
      });
    });
    const page = await deployments().list({ pageNo: 1, pageSize: 2 });
    assert.equal(seen[0]!.url.split('?')[0], DEPLOY_URL);
    const collected: string[] = [];
    for await (const p of page.iterPages()) {
      for (const d of p.deployments) collected.push(d.deployedModel!);
    }
    assert.deepEqual(collected, ['dm0', 'dm1', 'dm2', 'dm3', 'dm4']);
    assert.equal(seen.length, 3);
  });

  it('list degrades drifted entries and accepts the wrapped variant', async () => {
    await setup((_req, res) =>
      json(res, { request_id: 'req-w', output: { deployments: [{ deployed_model: 'dm0' }, 5, null], total: 9 } }),
    );
    const page = await deployments().list();
    assert.deepEqual(page.deployments.map((d) => d.deployedModel), ['dm0']);
    assert.equal(page.totalCount, 9);
    assert.equal(page.requestId, 'req-w');
  });

  it('lifts a request_id that only lives inside the output envelope', async () => {
    await setup((_req, res) =>
      json(res, { output: { deployed_model: 'dm-1', request_id: 'req-inner' } }),
    );
    const deployment = await deployments().get('dm-1');
    assert.equal(deployment.requestId, 'req-inner');

    await setup((_req, res) => json(res, { output: { status: 'DELETED', request_id: 'req-inner' } }));
    const status = await deployments().delete('dm-1');
    assert.equal(status.requestId, 'req-inner');
  });

  it('passthrough keeps a hostile __proto__ key off the prototype', async () => {
    const payload = JSON.parse(
      '{"output":{"deployed_model":"dm-1","custom":"kept","__proto__":{"polluted":true}}}',
    ) as unknown;
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(payload));
    });
    const deployment = await deployments().get('dm-1');
    assert.equal(deployment['custom'], 'kept');
    assert.equal(Object.getPrototypeOf(deployment), Object.prototype);
    assert.equal(({} as Record<string, unknown>)['polluted'], undefined);
  });

  it('surfaces a business code on a 200 body as service', async () => {
    await setup((_req, res) => json(res, { code: 'InvalidApiKey', message: 'bad key', request_id: 'req-biz' }));
    await assert.rejects(
      () => deployments().get('dm-1'),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidApiKey');
        return true;
      },
    );
  });

  it('streamEvents opens the deployment stream and raises error frames', async () => {
    await setup((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data:{"status":"RUNNING"}\nevent:error\ndata:{"code":"InternalError","message":"boom"}\n');
    });
    const outputs: unknown[] = [];
    await assert.rejects(
      async () => {
        for await (const event of deployments().streamEvents('dm-1')) outputs.push(event.output);
      },
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.status, 200);
        assert.equal(err.code, 'InternalError');
        return true;
      },
    );
    assert.equal(seen[0]!.url, `${DEPLOY_URL}/dm-1/stream`);
    assert.deepEqual(outputs, [{ status: 'RUNNING' }]);
  });
});