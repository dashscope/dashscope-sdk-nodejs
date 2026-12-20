/**
 * Decision resource: `client.decision.create(input, options?)` — the
 * TypeSafe System One decision model. Answers typed questions about a
 * business `state` in one forward pass (choice / noul / score) with
 * probability distributions; no generated text.
 *
 * Wire: `POST {gateway}/compatible-mode/v1/systemone`. The endpoint
 * lives under the compatible-mode path on every gateway regardless of
 * the chat `protocol` setting, so this resource always uses the
 * compatible route (anchor resources/decision.py). Failures may arrive
 * nested under `error`, including on HTTP 200.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString, isNumber, optString, optNumber, optErrorCode } from '../../core/json.js';
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import { parseUsage } from '../../protocols/completionParsing.js';
import type { Usage } from '../../protocols/chatContract.js';

export const DECISION_PATH = '/systemone';

/** Canonical model ID for the System One decision endpoint. */
export const DECISION_MODEL = 'decision-model';

/** Pick-one-of-N; criteria maps option names to descriptions (1-255). */
export interface ChoiceQuestion {
  type: 'choice';
  instructions?: string;
  criteria: Record<string, string>;
}

/** Yes/no judgement; the answer is P(yes). Criteria optional. */
export interface NoulQuestion {
  type: 'noul';
  instructions?: string;
  criteria?: Record<string, string>;
}

/** Ordinal scale, low to high (2-255 levels). */
export interface ScoreQuestion {
  type: 'score';
  instructions?: string;
  criteria: string[];
}

/** Typed questions are validated; raw wire dicts pass through untouched. */
export type QuestionInput =
  | ChoiceQuestion
  | NoulQuestion
  | ScoreQuestion
  | Record<string, unknown>;

export interface DecisionCreateInput {
  model: string;
  /** Business state under decision: text, dialogue or structured object. */
  state: string | Record<string, unknown> | unknown[];
  questions: Record<string, QuestionInput>;
}

export interface DecisionAnswer {
  type?: string;
  /** Selected option name (choice). */
  choice?: string;
  /** P(yes), 0=no 1=yes (noul). */
  noul?: number;
  /** Probability-weighted level index (score). */
  score?: number;
  probabilities?: Record<string, number>;
  confidence?: number;
  /** Score level index → description. */
  legend?: Record<string, string>;
  [extra: string]: unknown;
}

export interface DecisionResponse {
  requestId?: string;
  model?: string;
  /** Keys mirror the request's question ids. */
  answers: Record<string, DecisionAnswer>;
  usage?: Usage;
  latencyMs?: number;
}

function invalidRequest(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'invalid_request' });
}

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

function isStringMap(value: unknown): value is Record<string, string> {
  return (
    isRecord(value) && Object.values(value).every((v) => isString(v))
  );
}

function validateQuestion(question: QuestionInput): Record<string, unknown> {
  if (!isRecord(question)) {
    throw invalidRequest('each question must be an object');
  }
  // Known question types are validated locally; unknown types pass
  // through so future wire fields stay usable.
  if (question['type'] === 'choice') {
    const criteria = question['criteria'];
    if (!isStringMap(criteria)) {
      throw invalidRequest('choice question criteria must map names to descriptions');
    }
    const size = Object.keys(criteria).length;
    if (size < 1 || size > 255) {
      throw invalidRequest('choice question criteria needs 1-255 options');
    }
  } else if (question['type'] === 'score') {
    const criteria = question['criteria'];
    if (
      !Array.isArray(criteria) ||
      !criteria.every(isString) ||
      criteria.length < 2 ||
      criteria.length > 255
    ) {
      throw invalidRequest('score question criteria needs 2-255 level descriptions');
    }
  } else if (question['type'] === 'noul') {
    const criteria = question['criteria'];
    if (criteria !== undefined && criteria !== null && !isStringMap(criteria)) {
      throw invalidRequest('noul question criteria must map names to descriptions');
    }
  }
  return question;
}

function buildBody(input: DecisionCreateInput): Record<string, unknown> {
  if (!isRecord(input) || !isString(input.model) || input.model === '') {
    throw invalidRequest('model must be a non-empty string');
  }
  if (!isRecord(input.questions) || Object.keys(input.questions).length === 0) {
    throw invalidRequest('questions must not be empty');
  }
  const questions: Record<string, unknown> = {};
  for (const [key, question] of Object.entries(input.questions)) {
    questions[key] = validateQuestion(question);
  }
  return { model: input.model, state: input.state, questions };
}

/** Top-level or nested `error` envelope → service error (HTTP 200 too). */
function assertNoDecisionError(
  body: Record<string, unknown>,
  requestId?: string,
): void {
  const nested = isRecord(body['error']) ? body['error'] : undefined;
  const code =
    optErrorCode(body, 'code') ??
    (nested !== undefined
      ? optErrorCode(nested, 'code') ?? optErrorCode(nested, 'type')
      : undefined);
  if (code !== undefined) {
    const message =
      optString(body, 'message') ??
      (nested !== undefined ? optString(nested, 'message') : undefined) ??
      code;
    throw new DashScopeError(message, {
      kind: 'service',
      code,
      requestId: optString(body, 'request_id') ?? requestId,
      body,
    });
  }
}

function parseAnswer(raw: unknown): DecisionAnswer {
  if (!isRecord(raw)) {
    throw protocolError('each decision answer must be an object');
  }
  const answer: DecisionAnswer = {};
  const type = optString(raw, 'type');
  if (type !== undefined) answer.type = type;
  const choice = optString(raw, 'choice');
  if (choice !== undefined) answer.choice = choice;
  const noul = optNumber(raw, 'noul');
  if (noul !== undefined) answer.noul = noul;
  const score = optNumber(raw, 'score');
  if (score !== undefined) answer.score = score;
  const confidence = optNumber(raw, 'confidence');
  if (confidence !== undefined) answer.confidence = confidence;
  const probabilities = raw['probabilities'];
  if (probabilities !== undefined && probabilities !== null) {
    if (!isRecord(probabilities) || !Object.values(probabilities).every(isNumber)) {
      throw protocolError('answer probabilities must map names to numbers');
    }
    // Values verified above; the cast only names the checked shape.
    answer.probabilities = probabilities as Record<string, number>;
  }
  const legend = raw['legend'];
  if (legend !== undefined && legend !== null) {
    if (!isRecord(legend) || !Object.values(legend).every(isString)) {
      throw protocolError('answer legend must map levels to descriptions');
    }
    answer.legend = legend as Record<string, string>;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (
      key !== 'type' && key !== 'choice' && key !== 'noul' &&
      key !== 'score' && key !== 'probabilities' &&
      key !== 'confidence' && key !== 'legend'
    ) {
      answer[key] = value;
    }
  }
  return answer;
}

function parseResponse(payload: unknown, requestId?: string): DecisionResponse {
  if (!isRecord(payload)) {
    throw protocolError('decision body must be an object');
  }
  try {
    assertNoDecisionError(payload, requestId);
    const rawAnswers = payload['answers'];
    if (rawAnswers !== undefined && rawAnswers !== null && !isRecord(rawAnswers)) {
      throw protocolError('answers must be an object');
    }
    const answers: Record<string, DecisionAnswer> = {};
    for (const [key, value] of Object.entries(rawAnswers ?? {})) {
      answers[key] = parseAnswer(value);
    }
    const response: DecisionResponse = { answers };
    const rid = optString(payload, 'request_id') ?? requestId;
    if (rid !== undefined) response.requestId = rid;
    const model = optString(payload, 'model');
    if (model !== undefined) response.model = model;
    const usage = parseUsage(payload['usage']);
    if (usage !== undefined) response.usage = usage;
    const latency = optNumber(payload, 'latency_ms');
    if (latency !== undefined) response.latencyMs = latency;
    return response;
  } catch (cause) {
    if (cause instanceof TypeError) {
      throw protocolError(cause.message);
    }
    throw cause;
  }
}

export class Decision {
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
  }

  async create(
    input: DecisionCreateInput,
    options?: RequestOptions,
  ): Promise<DecisionResponse> {
    const body = buildBody(input);
    const response = await this.#port.json(
      {
        route: 'compatible',
        method: 'POST',
        path: DECISION_PATH,
        body,
        responseMode: 'json',
        retryable: true,
        module: 'decision',
      },
      options,
    );
    return parseResponse(response.body, response.requestId);
  }
}