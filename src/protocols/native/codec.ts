/**
 * Native DashScope wire codec for chat: builds the
 * `/services/aigc/.../generation` request and parses completions/chunks.
 * Wire keys stay snake_case here; public DTOs are camelCase.
 *
 * Aligned with the Python v2.1.6 anchor (protocols/native.py,
 * types/completions.py). Key-field violations raise `protocol`; local
 * input violations raise `invalid_request`; HTTP-200 business rejections
 * and in-stream error frames raise `service`.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString, optString, optNumber } from '../../core/json.js';
import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionCreateInput,
  ChatCompletionMessage,
  ChatMessage,
  Choice,
  ContentPart,
  Delta,
  SearchInfo,
  StreamChoice,
  ToolCall,
  Usage,
} from '../chatContract.js';

export const NATIVE_CHAT_PATH = '/services/aigc/text-generation/generation';
export const NATIVE_MULTIMODAL_PATH =
  '/services/aigc/multimodal-generation/generation';
export const SSE_HEADERS: Readonly<Record<string, string>> = {
  'X-DashScope-SSE': 'enable',
};

export interface NativeChatRequest {
  path: string;
  body: Record<string, unknown>;
  headers: Record<string, string>;
}

function invalidRequest(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'invalid_request' });
}

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

function translatePart(part: ContentPart): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  switch (part.type) {
    case 'text':
      out['text'] = part.text;
      break;
    case 'image':
      if (!isString(part.url) || part.url === '') {
        throw invalidRequest('image part requires a non-empty url');
      }
      out['image'] = part.url;
      if (part.minPixels !== undefined) out['min_pixels'] = part.minPixels;
      if (part.maxPixels !== undefined) out['max_pixels'] = part.maxPixels;
      break;
    case 'audio':
      if (part.url !== undefined) {
        out['audio'] = part.url;
      } else if (part.data !== undefined) {
        if (part.format === undefined || part.format === '') {
          throw invalidRequest(
            "audio part 'format' is required when 'data' carries inline base64 audio",
          );
        }
        out['audio'] = `data:audio/${part.format};base64,${part.data}`;
      } else {
        throw invalidRequest("audio part requires either 'url' or 'data'");
      }
      break;
    case 'video':
      if (part.frames !== undefined && part.frames.length > 0) {
        out['video'] = part.frames;
      } else if (part.url !== undefined) {
        out['video'] = part.url;
      } else {
        throw invalidRequest("video part requires either 'url' or 'frames'");
      }
      if (part.fps !== undefined) out['fps'] = part.fps;
      if (part.minPixels !== undefined) out['min_pixels'] = part.minPixels;
      if (part.maxPixels !== undefined) out['max_pixels'] = part.maxPixels;
      if (part.totalPixels !== undefined) out['total_pixels'] = part.totalPixels;
      break;
    default:
      throw invalidRequest(
        `unsupported content part type "${String((part as { type?: unknown }).type)}"`,
      );
  }
  if (part.cacheControl !== undefined) {
    out['cache_control'] = { type: part.cacheControl.type };
  }
  return out;
}

function translateToolCall(call: {
  id?: string;
  type: 'function';
  function: { name?: string; arguments: string };
  index?: number;
}): Record<string, unknown> {
  const fn: Record<string, unknown> = { arguments: call.function.arguments };
  if (call.function.name !== undefined) fn['name'] = call.function.name;
  const out: Record<string, unknown> = { type: call.type, function: fn };
  if (call.id !== undefined) out['id'] = call.id;
  if (call.index !== undefined) out['index'] = call.index;
  return out;
}

function translateMessage(message: ChatMessage): Record<string, unknown> {
  if (!isRecord(message) || !isString(message.role) || message.role === '') {
    throw invalidRequest('each message requires a non-empty role');
  }
  const out: Record<string, unknown> = { role: message.role };
  const content = message.content;
  if (Array.isArray(content)) {
    out['content'] = content.map((part) => {
      if (!isRecord(part) || !isString(part['type'])) {
        throw invalidRequest('each content part requires a type');
      }
      return translatePart(part as unknown as ContentPart);
    });
  } else if (isString(content) || content === null) {
    out['content'] = content;
  } else {
    throw invalidRequest('message content must be a string, parts list, or null');
  }
  if (message.name !== undefined) out['name'] = message.name;
  if (message.toolCallId !== undefined) out['tool_call_id'] = message.toolCallId;
  if (message.reasoningContent !== undefined) {
    out['reasoning_content'] = message.reasoningContent;
  }
  if (message.reasoningSignature !== undefined) {
    out['reasoning_signature'] = message.reasoningSignature;
  }
  if (message.toolCalls !== undefined) {
    out['tool_calls'] = message.toolCalls.map(translateToolCall);
  }
  return out;
}

function hasMediaParts(messages: ChatMessage[]): boolean {
  return messages.some(
    (m) =>
      Array.isArray(m.content) &&
      m.content.some((p) => isRecord(p) && p['type'] !== 'text'),
  );
}

/** camelCase input → snake_case `parameters`, skipping absent values. */
const PARAMETER_KEYS: ReadonlyArray<[keyof ChatCompletionCreateInput, string]> = [
  ['temperature', 'temperature'],
  ['topP', 'top_p'],
  ['maxTokens', 'max_tokens'],
  ['stop', 'stop'],
  ['seed', 'seed'],
  ['repetitionPenalty', 'repetition_penalty'],
  ['presencePenalty', 'presence_penalty'],
  ['enableThinking', 'enable_thinking'],
  ['responseFormat', 'response_format'],
  ['topK', 'top_k'],
  ['toolChoice', 'tool_choice'],
  ['n', 'n'],
  ['logprobs', 'logprobs'],
  ['topLogprobs', 'top_logprobs'],
  ['thinkingBudget', 'thinking_budget'],
  ['enableSearch', 'enable_search'],
  ['searchOptions', 'search_options'],
  ['parallelToolCalls', 'parallel_tool_calls'],
];

export function buildChatRequest(
  input: ChatCompletionCreateInput,
  stream: boolean,
): NativeChatRequest {
  if (!isRecord(input)) {
    throw invalidRequest('chat input must be an object');
  }
  if (!isString(input.model) || input.model === '') {
    throw invalidRequest('model must be a non-empty string');
  }
  if (!Array.isArray(input.messages) || input.messages.length === 0) {
    throw invalidRequest('messages must be a non-empty array');
  }
  const parameters: Record<string, unknown> = { result_format: 'message' };
  if (stream) {
    parameters['incremental_output'] = true;
  }
  for (const [inputKey, wireKey] of PARAMETER_KEYS) {
    const value = input[inputKey];
    if (value !== undefined) {
      parameters[wireKey] = value;
    }
  }
  if (input.tools !== undefined) {
    parameters['tools'] = input.tools.map((tool) => {
      if (!isRecord(tool) || !isRecord(tool.function) || !isString(tool.function.name)) {
        throw invalidRequest('each tool requires function.name');
      }
      const fn: Record<string, unknown> = { name: tool.function.name };
      if (tool.function.description !== undefined) {
        fn['description'] = tool.function.description;
      }
      if (tool.function.parameters !== undefined) {
        fn['parameters'] = tool.function.parameters;
      }
      return { type: 'function', function: fn };
    });
  }
  if (input.extraParameters !== undefined) {
    Object.assign(parameters, input.extraParameters);
  }
  const body = {
    model: input.model,
    input: { messages: input.messages.map(translateMessage) },
    parameters,
  };
  const path = hasMediaParts(input.messages)
    ? NATIVE_MULTIMODAL_PATH
    : NATIVE_CHAT_PATH;
  return {
    path,
    body,
    headers: stream ? { ...SSE_HEADERS } : {},
  };
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

function assertNoBusinessError(
  body: Record<string, unknown>,
  requestId?: string,
): void {
  const code = body['code'];
  if (isString(code) && code !== '') {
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

function parseToolCalls(value: unknown): ToolCall[] | undefined {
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
function normalizeContent(raw: unknown): {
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

function parseMessage(raw: unknown): ChatCompletionMessage {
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
  const toolCalls = parseToolCalls(raw['tool_calls']);
  if (toolCalls !== undefined) message.toolCalls = toolCalls;
  return message;
}

function parseUsage(raw: unknown): Usage | undefined {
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

function parseSearchInfo(raw: unknown): SearchInfo | undefined {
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

interface RawChoice {
  index: number;
  finishReason?: string;
  message: ChatCompletionMessage;
}

/** output.choices when present, else the output.text legacy fallback. */
function canonicalChoices(output: Record<string, unknown>): RawChoice[] {
  const choices = output['choices'];
  if (choices !== undefined && choices !== null) {
    if (!Array.isArray(choices)) {
      throw protocolError('output.choices must be an array');
    }
    return choices.map((raw) => {
      if (!isRecord(raw)) {
        throw protocolError('each choice must be an object');
      }
      const choice: RawChoice = {
        index: optNumber(raw, 'index') ?? 0,
        message: parseMessage(raw['message']),
      };
      const finishReason = optString(raw, 'finish_reason');
      if (finishReason !== undefined) choice.finishReason = finishReason;
      return choice;
    });
  }
  const text = output['text'];
  if (text !== undefined && text !== null) {
    if (!isString(text)) {
      throw protocolError('output.text must be a string');
    }
    const choice: RawChoice = {
      index: 0,
      message: { role: 'assistant', content: text },
    };
    const finishReason = optString(output, 'finish_reason');
    if (finishReason !== undefined) choice.finishReason = finishReason;
    return [choice];
  }
  return [];
}

function envelopeFields(
  body: Record<string, unknown>,
  output: Record<string, unknown>,
  requestId?: string,
): {
  requestId?: string;
  model?: string;
  usage?: Usage;
  searchInfo?: SearchInfo;
} {
  const fields: {
    requestId?: string;
    model?: string;
    usage?: Usage;
    searchInfo?: SearchInfo;
  } = {};
  const rid = optString(body, 'request_id') ?? requestId;
  if (rid !== undefined) fields.requestId = rid;
  const model = optString(body, 'model');
  if (model !== undefined) fields.model = model;
  const usage = parseUsage(body['usage']);
  if (usage !== undefined) fields.usage = usage;
  const searchInfo = parseSearchInfo(output['search_info']);
  if (searchInfo !== undefined) fields.searchInfo = searchInfo;
  return fields;
}

function outputOf(body: Record<string, unknown>): Record<string, unknown> {
  const output = body['output'];
  // A drifted output (string/number) carries no choices to read.
  return isRecord(output) ? output : {};
}

export function parseCompletion(
  payload: unknown,
  requestId?: string,
): ChatCompletion {
  if (!isRecord(payload)) {
    throw protocolError('completion body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  const output = outputOf(payload);
  const choices: Choice[] = canonicalChoices(output).map((raw) => {
    const choice: Choice = { index: raw.index, message: raw.message };
    if (raw.finishReason !== undefined) choice.finishReason = raw.finishReason;
    return choice;
  });
  return { ...envelopeFields(payload, output, requestId), choices };
}

export function parseChunk(
  payload: unknown,
  requestId?: string,
): ChatCompletionChunk {
  if (!isRecord(payload)) {
    throw protocolError('chunk body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  const output = outputOf(payload);
  const choices: StreamChoice[] = canonicalChoices(output).map((raw) => {
    // Stream frames carry `message` on the native wire; expose as delta.
    const delta: Delta = { ...raw.message };
    const choice: StreamChoice = { index: raw.index, delta };
    if (raw.finishReason !== undefined) choice.finishReason = raw.finishReason;
    return choice;
  });
  return { ...envelopeFields(payload, output, requestId), choices };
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