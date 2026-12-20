import assert from 'node:assert/strict';
import type http from 'node:http';
import { Decision, DECISION_MODEL } from '../../src/resources/decision/index.js';
import { HttpClient } from '../../src/transport/http/httpClient.js';
import { isDashScopeError } from '../../src/core/errors.js';
import {
  startServer,
  testConfig,
  type TestServer,
} from '../helpers/httpServer.js';

// The endpoint lives under compatible-mode on every gateway, regardless
// of the chat protocol setting (testConfig resolves protocol: native).
const DECISION_URL = '/compatible-mode/v1/systemone';

const RESPONSE = JSON.stringify({
  answers: {
    intent: {
      type: 'choice',
      choice: 'refund',
      probabilities: { refund: 0.8, exchange: 0.2 },
      confidence: 0.8,
    },
    angry: { type: 'noul', noul: 0.1 },
    severity: {
      type: 'score',
      score: 1.6,
      legend: { '0': 'low', '1': 'mid', '2': 'high' },
    },
  },
  usage: { input_tokens: 20, output_tokens: 4, total_tokens: 24 },
  latency_ms: 35,
  request_id: 'req-d',
  model: 'tongyi-decision',
});

const QUESTIONS = {
  intent: {
    type: 'choice' as const,
    criteria: { refund: 'wants money back', exchange: 'wants a swap' },
  },
  angry: { type: 'noul' as const },
  severity: { type: 'score' as const, criteria: ['low', 'mid', 'high'] },
};

describe('resources/decision', () => {
  it('exports the canonical decision model id', () => {
    assert.equal(DECISION_MODEL, 'decision-model');
  });

  let server: TestServer;
  let client: HttpClient;
  let decision: Decision;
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
          res.end(RESPONSE);
        }
      });
    });
    client = new HttpClient(testConfig(server.url), {});
    decision = new Decision(client);
  }

  it('posts state/questions to the fixed compatible-mode endpoint', async () => {
    await setup();
    const response = await decision.create({
      model: 'tongyi-decision',
      state: 'customer dialogue',
      questions: QUESTIONS,
    });
    assert.equal(lastRequest!.url, DECISION_URL);
    const body = JSON.parse(lastRequest!.body);
    assert.equal(body.model, 'tongyi-decision');
    assert.equal(body.state, 'customer dialogue');
    assert.deepEqual(body.questions, QUESTIONS);

    assert.equal(response.requestId, 'req-d');
    assert.equal(response.model, 'tongyi-decision');
    assert.equal(response.latencyMs, 35);
    assert.equal(response.usage!.totalTokens, 24);
    assert.deepEqual(Object.keys(response.answers), ['intent', 'angry', 'severity']);
    assert.equal(response.answers['intent']!.choice, 'refund');
    assert.deepEqual(response.answers['intent']!.probabilities, {
      refund: 0.8,
      exchange: 0.2,
    });
    assert.equal(response.answers['angry']!.noul, 0.1);
    assert.equal(response.answers['severity']!.score, 1.6);
    assert.deepEqual(response.answers['severity']!.legend, {
      '0': 'low',
      '1': 'mid',
      '2': 'high',
    });
  });

  it('passes unknown question types through untouched', async () => {
    await setup();
    const future = { type: 'future_kind', payload: { x: 1 } };
    await decision.create({
      model: 'tongyi-decision',
      state: 's',
      questions: { q: future },
    });
    const body = JSON.parse(lastRequest!.body);
    assert.deepEqual(body.questions.q, future);
  });

  it('validates typed questions locally', async () => {
    await setup();
    const badQuestions = [
      { q: { type: 'choice', criteria: {} } },
      { q: { type: 'choice', criteria: { a: 1 } } },
      { q: { type: 'score', criteria: ['only-one'] } },
      { q: { type: 'score', criteria: 'not-a-list' } },
      { q: { type: 'noul', criteria: ['not-a-map'] } },
    ];
    for (const questions of badQuestions) {
      await assert.rejects(
        () =>
          decision.create({
            model: 'tongyi-decision',
            state: 's',
            questions: questions as never,
          }),
        (err: unknown) => {
          assert.ok(isDashScopeError(err));
          assert.equal(err.kind, 'invalid_request');
          return true;
        },
      );
    }
    await assert.rejects(
      () => decision.create({ model: 'tongyi-decision', state: 's', questions: {} }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'invalid_request');
        return true;
      },
    );
    assert.equal(lastRequest, undefined);
  });

  it('raises service for a nested error envelope on HTTP 200', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          error: { code: 'InvalidParameter', message: 'bad state' },
          request_id: 'req-err',
        }),
      );
    });
    await assert.rejects(
      () =>
        decision.create({
          model: 'tongyi-decision',
          state: 's',
          questions: QUESTIONS,
        }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'InvalidParameter');
        assert.equal(err.message, 'bad state');
        assert.equal(err.requestId, 'req-err');
        return true;
      },
    );
  });

  it('raises service for a top-level code on HTTP 200', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(JSON.stringify({ code: 'Throttling', message: 'slow down' }));
    });
    await assert.rejects(
      () =>
        decision.create({
          model: 'tongyi-decision',
          state: 's',
          questions: QUESTIONS,
        }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, 'Throttling');
        return true;
      },
    );
  });

  it('accepts a numeric code in the nested error envelope', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(JSON.stringify({ error: { code: 400, message: 'bad state' } }));
    });
    await assert.rejects(
      () =>
        decision.create({
          model: 'tongyi-decision',
          state: 's',
          questions: QUESTIONS,
        }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'service');
        assert.equal(err.code, '400');
        return true;
      },
    );
  });

  it('raises protocol when probabilities drift from numbers', async () => {
    await setup((_req, res) => {
      res.writeHead(200);
      res.end(
        JSON.stringify({
          answers: { q: { type: 'choice', choice: 'a', probabilities: { a: 'x' } } },
        }),
      );
    });
    await assert.rejects(
      () =>
        decision.create({
          model: 'tongyi-decision',
          state: 's',
          questions: QUESTIONS,
        }),
      (err: unknown) => {
        assert.ok(isDashScopeError(err));
        assert.equal(err.kind, 'protocol');
        assert.match(err.message, /probabilities/);
        return true;
      },
    );
  });

  it('replays a 500 within the retry budget', async () => {
    let calls = 0;
    await setup((_req, res) => {
      calls += 1;
      if (calls === 1) {
        res.writeHead(500, { 'retry-after': '0' });
        res.end(JSON.stringify({ code: 'InternalError', message: 'down' }));
      } else {
        res.writeHead(200);
        res.end(RESPONSE);
      }
    });
    const response = await decision.create({
      model: 'tongyi-decision',
      state: 's',
      questions: QUESTIONS,
    });
    assert.equal(calls, 2);
    assert.equal(response.answers['intent']!.choice, 'refund');
  });
});