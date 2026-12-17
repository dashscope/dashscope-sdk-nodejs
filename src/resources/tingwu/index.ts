/**
 * Offline TingWu summarization: `client.tingwu.call` — one POST to the
 * multimodal-generation endpoint returning the parsed result (anchor
 * resources/tingwu.py TingWu.call / _parse_result). The realtime duplex
 * websocket session belongs to the WebSocket slice, not this resource.
 *
 * The anchor performs no local validation on model/input; Node keeps
 * that parity. `output` stays the service's result dict verbatim; a
 * non-dict output degrades to {} and usage is kept only when present.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, optString } from '../../core/json.js';
import { assertNoBusinessError } from '../../core/businessError.js';
import { pythonTruthy, wrapProtocolErrors } from '../../core/pageEnvelope.js';
import { parseUsage } from '../../protocols/completionParsing.js';
import type { Usage } from '../../protocols/chatContract.js';
import type { RequestPort, RequestSpec } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';

const TINGWU_PATH = '/services/aigc/multimodal-generation/generation';

/** Input for `client.tingwu.call`; wire-shaped bags pass through. */
export interface TingWuCallInput {
  model: string;
  /** Task payload (source_language / task / ...), copied shallowly. */
  input: Record<string, unknown>;
  /** Sent only when non-empty; copied shallowly. */
  parameters?: Record<string, unknown>;
}

/** Parsed offline result; unknown wire keys pass through verbatim. */
export interface TingWuResult {
  requestId?: string;
  /** The result dict (TaskId / Result / ...) as sent by the service. */
  output: Record<string, unknown>;
  usage?: Usage;
  [wireKey: string]: unknown;
}

const CONSUMED: ReadonlySet<string> = new Set(['output', 'usage', 'request_id']);
const TYPED: ReadonlySet<string> = new Set(['requestId', 'output', 'usage']);

export function parseTingWuResult(payload: unknown, requestId?: string): TingWuResult {
  if (!isRecord(payload)) {
    throw new DashScopeError('tingwu body must be an object', { kind: 'protocol' });
  }
  assertNoBusinessError(payload, requestId);
  return wrapProtocolErrors(() => {
    const output = payload['output'];
    const result: TingWuResult = { output: isRecord(output) ? output : {} };
    const usage = parseUsage(payload['usage']);
    if (usage !== undefined) result.usage = usage;
    for (const [key, value] of Object.entries(payload)) {
      if (!CONSUMED.has(key) && !TYPED.has(key) && key !== '__proto__' && !(key in result)) {
        result[key] = value;
      }
    }
    // with_headers parity: an empty body id yields to the transport header.
    const wireId = optString(payload, 'request_id');
    const rid = (wireId !== undefined && wireId !== '' ? wireId : undefined) ?? requestId;
    if (rid !== undefined) result.requestId = rid;
    return result;
  });
}

export class TingWu {
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
  }

  /** Run one offline TingWu request (1.x `TingWu.call`). */
  async call(input: TingWuCallInput, options?: RequestOptions): Promise<TingWuResult> {
    const body: Record<string, unknown> = {
      model: input.model,
      input: { ...input.input },
    };
    if (pythonTruthy(input.parameters)) {
      body['parameters'] = { ...input.parameters };
    }
    const spec: RequestSpec = {
      route: 'native',
      method: 'POST',
      path: TINGWU_PATH,
      body,
      responseMode: 'json',
      // Offline call returns a terminal result snapshot in one POST, so
      // the anchor request_api budget may replay it (embeddings/rerank
      // precedent); generative conversation POSTs stay unreplayed.
      retryable: true,
      // 1.x keeps TingWu under the multimodal module tag.
      module: 'multimodal',
    };
    const response = await this.#port.json(spec, options);
    return parseTingWuResult(response.body, response.requestId);
  }
}