/**
 * OpenAI-compatible wire codec for chat: `POST /chat/completions` under
 * the compatible-mode service root. Translates the canonical camelCase
 * chat contract to the OpenAI wire shape and back.
 *
 * Aligned with the Python v2.1.6 anchor (protocols/openai.py). Unknown
 * parameters pass through to the body (strict mode is deferred); the
 * DashScope extensions Bailian compatible-mode understands (top_k,
 * thinking_budget, enable_search, search_options) are named parameters.
 * The compatible wire returns no search sources, so searchInfo stays
 * absent on this protocol.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString, optString, optNumber } from '../../core/json.js';
import {
  assertNoBusinessError,
  isTerminalChunk,
  parseMessage,
} from '../completionParsing.js';
import type {
  ChatBuildOptions,
  ChatProtocol,
  ChatWireRequest,
} from '../protocol.js';
import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionCreateInput,
  ChatMessage,
  Choice,
  ContentPart,
  Delta,
  StreamChoice,
  Usage,
} from '../chatContract.js';
import { translateToolCall } from '../native/codec.js';

export const OPENAI_CHAT_PATH = '/chat/completions';

function invalidRequest(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'invalid_request' });
}

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

function copyCacheControl(
  part: ContentPart,
  out: Record<string, unknown>,
): void {
  if (part.cacheControl !== undefined) {
    out['cache_control'] = { type: part.cacheControl.type };
  }
}

function translatePart(part: ContentPart): Record<string, unknown> {
  switch (part.type) {
    case 'text': {
      const out: Record<string, unknown> = { type: 'text', text: part.text };
      copyCacheControl(part, out);
      return out;
    }
    case 'image': {
      if (!isString(part.url) || part.url === '') {
        throw invalidRequest('image part requires a non-empty url');
      }
      // Qwen-VL/Omni resize hints ride as part-level siblings.
      const out: Record<string, unknown> = {
        type: 'image_url',
        image_url: { url: part.url },
      };
      if (part.minPixels !== undefined) out['min_pixels'] = part.minPixels;
      if (part.maxPixels !== undefined) out['max_pixels'] = part.maxPixels;
      copyCacheControl(part, out);
      return out;
    }
    case 'audio': {
      // Qwen-Omni input_audio: `data` carries a public URL or inline
      // base64; both live inside the input_audio object on this wire.
      const data = part.data ?? part.url;
      if (data === undefined) {
        throw invalidRequest("audio part requires either 'url' or 'data'");
      }
      const inputAudio: Record<string, unknown> = { data };
      if (part.format !== undefined) inputAudio['format'] = part.format;
      const out: Record<string, unknown> = {
        type: 'input_audio',
        input_audio: inputAudio,
      };
      copyCacheControl(part, out);
      return out;
    }
    case 'video': {
      // A frame list maps to video; a single file to video_url.
      let out: Record<string, unknown>;
      if (part.frames !== undefined && part.frames.length > 0) {
        out = { type: 'video', video: part.frames };
      } else if (part.url !== undefined) {
        out = { type: 'video_url', video_url: { url: part.url } };
      } else {
        throw invalidRequest("video part requires either 'url' or 'frames'");
      }
      if (part.fps !== undefined) out['fps'] = part.fps;
      if (part.minPixels !== undefined) out['min_pixels'] = part.minPixels;
      if (part.maxPixels !== undefined) out['max_pixels'] = part.maxPixels;
      if (part.totalPixels !== undefined) out['total_pixels'] = part.totalPixels;
      copyCacheControl(part, out);
      return out;
    }
    default:
      throw invalidRequest(
        `content part "${String((part as { type?: unknown }).type)}" has no OpenAI equivalent`,
      );
  }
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
  if (message.toolCalls !== undefined) {
    out['tool_calls'] = message.toolCalls.map(translateToolCall);
  }
  // Reasoning models require prior turns' reasoning_content echoed back;
  // only assistant turns carry it.
  if (message.role === 'assistant' && message.reasoningContent !== undefined) {
    out['reasoning_content'] = message.reasoningContent;
  }
  return out;
}

/** camelCase input → OpenAI wire body keys, skipping absent values. */
const BODY_KEYS: ReadonlyArray<[keyof ChatCompletionCreateInput, string]> = [
  ['temperature', 'temperature'],
  ['topP', 'top_p'],
  ['maxTokens', 'max_tokens'],
  ['stop', 'stop'],
  ['seed', 'seed'],
  ['presencePenalty', 'presence_penalty'],
  ['responseFormat', 'response_format'],
  ['toolChoice', 'tool_choice'],
  ['n', 'n'],
  ['logprobs', 'logprobs'],
  ['topLogprobs', 'top_logprobs'],
  ['parallelToolCalls', 'parallel_tool_calls'],
  // DashScope extensions Bailian compatible-mode understands.
  ['topK', 'top_k'],
  ['thinkingBudget', 'thinking_budget'],
  ['enableSearch', 'enable_search'],
  ['searchOptions', 'search_options'],
];

export function buildChatRequest(
  input: ChatCompletionCreateInput,
  stream: boolean,
  options?: ChatBuildOptions,
): ChatWireRequest {
  if (!isRecord(input)) {
    throw invalidRequest('chat input must be an object');
  }
  if (!isString(input.model) || input.model === '') {
    throw invalidRequest('model must be a non-empty string');
  }
  if (!Array.isArray(input.messages) || input.messages.length === 0) {
    throw invalidRequest('messages must be a non-empty array');
  }
  const body: Record<string, unknown> = {
    model: input.model,
    messages: input.messages.map(translateMessage),
  };
  if (stream) {
    body['stream'] = true;
    // Compatible servers omit usage from streams unless asked;
    // extraParameters can still override this.
    body['stream_options'] = { include_usage: true };
  }
  for (const [inputKey, wireKey] of BODY_KEYS) {
    const value = input[inputKey];
    if (value !== undefined) {
      body[wireKey] = value;
    }
  }
  if (input.tools !== undefined) {
    body['tools'] = input.tools.map((tool) => {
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
  // Parameters without an OpenAI equivalent pass through unless a future
  // strict mode rejects them; extraParameters are applied last.
  if (input.repetitionPenalty !== undefined) {
    body['repetition_penalty'] = input.repetitionPenalty;
  }
  if (input.enableThinking !== undefined) {
    body['enable_thinking'] = input.enableThinking;
  }
  if (input.extraParameters !== undefined) {
    Object.assign(body, input.extraParameters);
  }
  return { path: options?.path ?? OPENAI_CHAT_PATH, body, headers: {} };
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

/**
 * Rename the OpenAI counters into the canonical ones; every other field
 * the gateway reports (prompt_tokens_details.cached_tokens, ...) passes
 * through under its wire key so billing detail is never dropped.
 */
function canonicalUsage(raw: unknown): Usage | undefined {
  if (raw === undefined || raw === null) {
    return undefined;
  }
  if (!isRecord(raw)) {
    throw protocolError('usage must be an object');
  }
  const inputTokens = optNumber(raw, 'prompt_tokens') ?? 0;
  const outputTokens = optNumber(raw, 'completion_tokens') ?? 0;
  const usage: Usage = { inputTokens, outputTokens, totalTokens: 0 };
  const total = optNumber(raw, 'total_tokens');
  if (total !== undefined) {
    usage.totalTokens = total;
  } else if (
    Number.isInteger(raw['prompt_tokens']) &&
    Number.isInteger(raw['completion_tokens'])
  ) {
    usage.totalTokens = inputTokens + outputTokens;
  }
  for (const [key, value] of Object.entries(raw)) {
    if (key !== 'prompt_tokens' && key !== 'completion_tokens' && key !== 'total_tokens') {
      usage[key] = value;
    }
  }
  return usage;
}

function envelopeFields(
  body: Record<string, unknown>,
  requestId?: string,
): { requestId?: string; model?: string; usage?: Usage } {
  const fields: { requestId?: string; model?: string; usage?: Usage } = {};
  const rid = optString(body, 'request_id') ?? optString(body, 'id') ?? requestId;
  if (rid !== undefined) fields.requestId = rid;
  const model = optString(body, 'model');
  if (model !== undefined) fields.model = model;
  const usage = canonicalUsage(body['usage']);
  if (usage !== undefined) fields.usage = usage;
  return fields;
}

function rawChoices(body: Record<string, unknown>): unknown[] {
  const choices = body['choices'];
  if (choices === undefined || choices === null) {
    return [];
  }
  if (!Array.isArray(choices)) {
    throw protocolError('choices must be an array');
  }
  return choices;
}

export function parseCompletion(
  payload: unknown,
  requestId?: string,
): ChatCompletion {
  if (!isRecord(payload)) {
    throw protocolError('completion body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  try {
    const choices: Choice[] = rawChoices(payload).map((raw) => {
      if (!isRecord(raw)) {
        throw protocolError('each choice must be an object');
      }
      const choice: Choice = {
        index: optNumber(raw, 'index') ?? 0,
        message: parseMessage(raw['message']),
      };
      const finishReason = optString(raw, 'finish_reason');
      if (finishReason !== undefined) choice.finishReason = finishReason;
      return choice;
    });
    return { ...envelopeFields(payload, requestId), choices };
  } catch (cause) {
    if (cause instanceof TypeError) {
      throw protocolError(cause.message);
    }
    throw cause;
  }
}

export function parseChunk(
  payload: unknown,
  requestId?: string,
): ChatCompletionChunk {
  if (!isRecord(payload)) {
    throw protocolError('chunk body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  try {
    const choices: StreamChoice[] = rawChoices(payload).map((raw) => {
      if (!isRecord(raw)) {
        throw protocolError('each choice must be an object');
      }
      // The usage-only trailing frame carries an empty choices list; a
      // choice without delta defaults to an empty one.
      const delta: Delta = parseMessage(raw['delta'] ?? {});
      const choice: StreamChoice = { index: optNumber(raw, 'index') ?? 0, delta };
      const finishReason = optString(raw, 'finish_reason');
      if (finishReason !== undefined) choice.finishReason = finishReason;
      return choice;
    });
    return { ...envelopeFields(payload, requestId), choices };
  } catch (cause) {
    if (cause instanceof TypeError) {
      throw protocolError(cause.message);
    }
    throw cause;
  }
}

/** OpenAI-compatible adapter handed to the chat resource by the Client. */
export const openaiProtocol: ChatProtocol = {
  name: 'openai',
  route: 'compatible',
  multimodalPath: undefined,
  buildChatRequest,
  parseCompletion,
  parseChunk,
  isTerminalChunk,
};
