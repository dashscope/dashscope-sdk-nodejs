/**
 * Tokenization resource: `client.tokenization.count(input, options?)`.
 * Native `/tokenizer` endpoint; counts tokens for a prompt or a message
 * list. Aligned with the anchor's resources/tokenization.py.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString, isNumber, optString } from '../../core/json.js';
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import {
  assertNoBusinessError,
  parseUsage,
} from '../../protocols/completionParsing.js';
import type { ChatMessage, Usage } from '../../protocols/chatContract.js';
import { translateMessage } from '../../protocols/native/codec.js';

export const TOKENIZER_PATH = '/tokenizer';

export interface TokenizationCountInput {
  model: string;
  /** Plain prompt; appended as a user turn when messages are given. */
  prompt?: string;
  messages?: ChatMessage[];
  /** Escape hatch merged into `parameters`; wire keys verbatim. */
  extraParameters?: Record<string, unknown>;
}

export interface TokenCount {
  requestId?: string;
  usage: Usage;
  /** Server tokenizer output, when the model reports it. */
  tokenIds?: number[];
  tokens?: string[];
}

function invalidRequest(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'invalid_request' });
}

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

function buildBody(input: TokenizationCountInput): Record<string, unknown> {
  if (!isRecord(input) || !isString(input.model) || input.model === '') {
    throw invalidRequest('model must be a non-empty string');
  }
  let inputBody: Record<string, unknown>;
  if (input.messages !== undefined) {
    if (!Array.isArray(input.messages)) {
      throw invalidRequest('messages must be an array');
    }
    const dumped = input.messages.map(translateMessage);
    if (input.prompt !== undefined && input.prompt !== '') {
      dumped.push({ role: 'user', content: input.prompt });
    }
    inputBody = { messages: dumped };
  } else if (input.prompt !== undefined && input.prompt !== '') {
    inputBody = { prompt: input.prompt };
  } else {
    throw invalidRequest('prompt or messages is required');
  }
  return {
    model: input.model,
    input: inputBody,
    parameters: { ...(input.extraParameters ?? {}) },
  };
}

function parseResponse(payload: unknown, requestId?: string): TokenCount {
  if (!isRecord(payload)) {
    throw protocolError('tokenizer body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  try {
    const output = isRecord(payload['output']) ? payload['output'] : {};
    const count: TokenCount = {
      usage: parseUsage(payload['usage']) ?? {
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
      },
    };
    const rid = optString(payload, 'request_id') ?? requestId;
    if (rid !== undefined) count.requestId = rid;
    const tokenIds = output['token_ids'];
    if (tokenIds !== undefined && tokenIds !== null) {
      if (!Array.isArray(tokenIds) || !tokenIds.every(isNumber)) {
        throw protocolError('output.token_ids must be a list of numbers');
      }
      count.tokenIds = tokenIds;
    }
    const tokens = output['tokens'];
    if (tokens !== undefined && tokens !== null) {
      if (!Array.isArray(tokens) || !tokens.every(isString)) {
        throw protocolError('output.tokens must be a list of strings');
      }
      count.tokens = tokens;
    }
    return count;
  } catch (cause) {
    if (cause instanceof TypeError) {
      throw protocolError(cause.message);
    }
    throw cause;
  }
}

export class Tokenization {
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
  }

  async count(
    input: TokenizationCountInput,
    options?: RequestOptions,
  ): Promise<TokenCount> {
    const body = buildBody(input);
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'POST',
        path: TOKENIZER_PATH,
        body,
        responseMode: 'json',
        retryable: true,
        module: 'tokenizers',
      },
      options,
    );
    return parseResponse(response.body, response.requestId);
  }
}