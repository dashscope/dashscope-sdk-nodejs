/**
 * Parsing and wire helpers shared by every chat protocol adapter — the
 * Node counterpart of the anchor's types/completions.py helpers. Wire
 * keys stay snake_case; public DTOs are camelCase. Key-field violations
 * raise `protocol`; HTTP-200 business rejections raise `service`.
 */
import { DashScopeError } from '../core/errors.js';
import { isRecord, isString, optString, optNumber, optErrorCode } from '../core/json.js';
import type {
  ChatCompletionChunk,
  ChatCompletionMessage,
  ContentPart,
  SearchInfo,
  ToolCall,
  Usage,
} from './chatContract.js';

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

export function assertNoBusinessError(
  body: Record<string, unknown>,
  requestId?: string,
): void {
  // Gateways type the business code as string or number (anchor errors.py
  // truthy check); a numeric code must not pass as success.
  const code = optErrorCode(body, 'code');
  if (code !== undefined) {
    throw new DashScopeError(
      isString(body['message']) ? body['message'] : code,
      {
        kind: 'service',
        code,
        requestId: optString(body, 'request_id') ?? requestId,
        body,
      },
    );
  }
}

export function parseToolCalls(value: unknown): ToolCall[] | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!Array.isArray(value)) {
    throw protocolError('tool_calls must be an array');
  }
  return value.map((raw) => {
    if (!isRecord(raw)) {
      throw protocolError('each tool call must be an object');
    }
    const fn = raw['function'];
    if (fn !== undefined && !isRecord(fn)) {
      throw protocolError('tool call function must be an object');
    }
    const call: ToolCall = {
      type: 'function',
      function: {
        arguments: (fn && optString(fn, 'arguments')) ?? '',
      },
    };
    const name = fn && optString(fn, 'name');
    if (name !== undefined) call.function.name = name;
    const id = optString(raw, 'id');
    if (id !== undefined) call.id = id;
    const index = optNumber(raw, 'index');
    if (index !== undefined) call.index = index;
    return call;
  });
}

/** Flatten list-form text content; keep non-text parts separately. */
export function normalizeContent(raw: unknown): {
  content: string | null | undefined;
  contentParts?: Array<Record<string, unknown>>;
} {
  if (raw === undefined || raw === null || isString(raw)) {
    return { content: raw as string | null | undefined };
  }
  if (!Array.isArray(raw)) {
    throw protocolError('message content must be a string, list, or null');
  }
  const texts: string[] = [];
  const media: Array<Record<string, unknown>> = [];
  for (const part of raw) {
    if (isRecord(part) && isString(part['text'])) {
      texts.push(part['text']);
    } else if (isRecord(part)) {
      media.push(part);
    }
  }
  const result: { content: string | null; contentParts?: Array<Record<string, unknown>> } = {
    content: texts.length > 0 ? texts.join('') : null,
  };
  if (media.length > 0) {
    result.contentParts = media;
  }
  return result;
}

export function parseMessage(raw: unknown): ChatCompletionMessage {
  if (!isRecord(raw)) {
    throw protocolError('choice message must be an object');
  }
  const { content, contentParts } = normalizeContent(raw['content']);
  const message: ChatCompletionMessage = {
    role: optString(raw, 'role') ?? 'assistant',
  };
  if (content !== undefined) message.content = content;
  if (contentParts !== undefined) message.contentParts = contentParts;
  const reasoning = optString(raw, 'reasoning_content');
  if (reasoning !== undefined) message.reasoningContent = reasoning;
  const signature = optString(raw, 'reasoning_signature');
  if (signature !== undefined) message.reasoningSignature = signature;
  const blocks = raw['reasoning_blocks'];
  if (blocks !== undefined && blocks !== null) {
    if (!Array.isArray(blocks) || !blocks.every(isRecord)) {
      throw protocolError('reasoning_blocks must be an array of objects');
    }
    message.reasoningBlocks = blocks;
  }
  const toolCalls = parseToolCalls(raw['tool_calls']);
  if (toolCalls !== undefined) message.toolCalls = toolCalls;
  return message;
}

export function parseUsage(raw: unknown): Usage | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw protocolError('usage must be an object');
  }
  const usage: Usage = {
    inputTokens: optNumber(raw, 'input_tokens') ?? 0,
    outputTokens: optNumber(raw, 'output_tokens') ?? 0,
    totalTokens: optNumber(raw, 'total_tokens') ?? 0,
  };
  // Service-specific counters pass through under their wire keys.
  for (const [key, value] of Object.entries(raw)) {
    if (key !== 'input_tokens' && key !== 'output_tokens' && key !== 'total_tokens') {
      usage[key] = value;
    }
  }
  return usage;
}

/**
 * Compatible-protocol usage bag: rename the wire counters into the
 * canonical ones and derive the total when the wire omits it. Missing
 * counters default to 0 (anchor `.get(key, 0)`), so a partial bag still
 * gets a total; drifted counters raise TypeError via optNumber for the
 * caller to wrap as `protocol`. Every other field the gateway reports
 * (cache counters, details bags, service_tier) passes through under its
 * wire key so billing detail is never dropped.
 */
export function canonicalUsageFrom(
  raw: unknown,
  inputKey: string,
  outputKey: string,
): Usage | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw protocolError('usage must be an object');
  }
  const inputTokens = optNumber(raw, inputKey) ?? 0;
  const outputTokens = optNumber(raw, outputKey) ?? 0;
  const usage: Usage = {
    inputTokens,
    outputTokens,
    totalTokens: optNumber(raw, 'total_tokens') ?? inputTokens + outputTokens,
  };
  for (const [key, value] of Object.entries(raw)) {
    if (key !== inputKey && key !== outputKey && key !== 'total_tokens') {
      usage[key] = value;
    }
  }
  return usage;
}

/** Echo a part's cacheControl marker onto its wire shape. */
export function copyCacheControl(
  part: ContentPart,
  out: Record<string, unknown>,
): void {
  if (part.cacheControl !== undefined) {
    out['cache_control'] = { type: part.cacheControl.type };
  }
}

export function parseSearchInfo(raw: unknown): SearchInfo | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw protocolError('search_info must be an object');
  }
  const results = raw['search_results'];
  const searchResults = Array.isArray(results)
    ? results.filter(isRecord).map((r) => {
        const item: SearchInfo['searchResults'][number] = {};
        const title = optString(r, 'title');
        if (title !== undefined) item.title = title;
        const url = optString(r, 'url');
        if (url !== undefined) item.url = url;
        const siteName = optString(r, 'site_name');
        if (siteName !== undefined) item.siteName = siteName;
        const index = optNumber(r, 'index');
        if (index !== undefined) item.index = index;
        return item;
      })
    : [];
  return { searchResults };
}

/**
 * Protocol evidence that the stream finished: a non-empty finish_reason
 * (the literal string "null" is not evidence). EOF without evidence is a
 * protocol error, never an implicit success.
 */
export function isTerminalChunk(chunk: ChatCompletionChunk): boolean {
  return chunk.choices.some(
    (choice) =>
      choice.finishReason !== undefined &&
      choice.finishReason !== '' &&
      choice.finishReason !== 'null',
  );
}