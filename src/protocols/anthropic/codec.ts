/**
 * Anthropic wire codec for chat: `POST /v1/messages` under the Anthropic
 * service root. Translates the canonical camelCase chat contract to the
 * Anthropic Messages shape and back.
 *
 * Aligned with the Python v2.1.6 anchor (protocols/anthropic.py). System
 * messages move into `system`; tool calls map to tool_use/tool_result
 * blocks; thinking blocks surface as reasoningContent/reasoningBlocks
 * with the signature preserved for turn replay. Canonical parameters
 * without an Anthropic equivalent are rejected (also when smuggled via
 * extraParameters) instead of silently dropped. Streaming tool use,
 * thinking and usage accumulate per stream: makeChunkParser() hands out
 * a fresh parser so concurrent streams stay isolated.
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString, optString, optNumber, optErrorCode } from '../../core/json.js';
import {
  assertNoBusinessError,
  canonicalUsageFrom,
  copyCacheControl,
  isTerminalChunk,
} from '../completionParsing.js';
import type {
  ChatBuildOptions,
  ChatProtocol,
  ChatWireRequest,
  ChunkParser,
} from '../protocol.js';
import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionCreateInput,
  ChatCompletionMessage,
  ChatMessage,
  Choice,
  ContentPart,
  Delta,
  StreamChoice,
  ToolCall,
  ToolCallFunction,
  ToolChoice,
  Usage,
} from '../chatContract.js';

export const ANTHROPIC_CHAT_PATH = '/v1/messages';
export const ANTHROPIC_VERSION = '2023-06-01';
/** Anthropic requires max_tokens; used when the caller omits it. */
export const DEFAULT_MAX_TOKENS = 4096;

function invalidRequest(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'invalid_request' });
}

function protocolError(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'protocol' });
}

const STOP_REASON_MAP: Readonly<Record<string, string>> = {
  end_turn: 'stop',
  stop_sequence: 'stop',
  tool_use: 'tool_calls',
  max_tokens: 'length',
};

function mapStopReason(reason: string): string {
  return STOP_REASON_MAP[reason] ?? reason;
}

/**
 * Canonical parameters this adapter does not map onto the Messages wire.
 * Rejected whether passed directly or via extraParameters: silently
 * dropping them is invisible to the caller (the gateway ignores unknown
 * keys), so the request "works" but the parameter never takes effect.
 */
const UNSUPPORTED_CANONICAL: ReadonlyArray<
  [keyof ChatCompletionCreateInput, string]
> = [
  ['seed', 'seed'],
  ['repetitionPenalty', 'repetition_penalty'],
  ['presencePenalty', 'presence_penalty'],
  ['enableThinking', 'enable_thinking'],
  ['responseFormat', 'response_format'],
  ['n', 'n'],
  ['logprobs', 'logprobs'],
  ['topLogprobs', 'top_logprobs'],
  ['thinkingBudget', 'thinking_budget'],
  ['enableSearch', 'enable_search'],
  ['searchOptions', 'search_options'],
  ['parallelToolCalls', 'parallel_tool_calls'],
];

const UNSUPPORTED_WIRE: ReadonlySet<string> = new Set(
  UNSUPPORTED_CANONICAL.map(([, wireKey]) => wireKey),
);

function rejectUnsupported(entries: ReadonlyArray<[string, unknown]>): void {
  const names = entries
    // null is a placeholder, not a value (anchor `value is not None`):
    // full parameter bags with null entries must pass.
    .filter(([, value]) => value !== undefined && value !== null)
    .map(([name]) => name)
    .sort();
  if (names.length === 0) {
    return;
  }
  // The wire does have a thinking equivalent (thinking.type /
  // thinking.budget_tokens); the canonical pair stays unmapped as a
  // product-scoping decision, so point at the pass-through instead.
  const hint =
    names.includes('enable_thinking') || names.includes('thinking_budget')
      ? "; for thinking control pass the native 'thinking' object via extraParameters"
      : '';
  throw invalidRequest(
    `parameter(s) ${names.join(', ')} are not supported by protocol 'anthropic' ` +
      `(not mapped to an Anthropic Messages API field${hint}); drop them or ` +
      "switch to protocol 'native'/'openai'",
  );
}

/** Text of a string / parts-list content; null and media carry none. */
function textOf(content: unknown): string {
  if (content === undefined || content === null) {
    return '';
  }
  if (isString(content)) {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  return content
    .map((part) =>
      isRecord(part) && part['type'] === 'text' && isString(part['text'])
        ? part['text']
        : '',
    )
    .join('');
}

function translatePart(part: ContentPart): Record<string, unknown> {
  switch (part.type) {
    case 'text': {
      const out: Record<string, unknown> = {
        type: 'text',
        text: part.text ?? '',
      };
      copyCacheControl(part, out);
      return out;
    }
    case 'image': {
      if (!isString(part.url) || part.url === '') {
        throw invalidRequest('image part requires a non-empty url');
      }
      // Anthropic has no resolution-control equivalent; dropping the
      // hints would silently change token cost, so fail fast.
      if (part.minPixels !== undefined || part.maxPixels !== undefined) {
        throw invalidRequest(
          'image pixel hints (minPixels/maxPixels) are supported only with the native protocol',
        );
      }
      const out: Record<string, unknown> = {
        type: 'image',
        source: { type: 'url', url: part.url },
      };
      copyCacheControl(part, out);
      return out;
    }
    default:
      throw invalidRequest(
        `content part "${String((part as { type?: unknown }).type)}" has no Anthropic equivalent; ` +
          'use the native protocol for audio/video parts',
      );
  }
}

function translateParts(content: ContentPart[]): Array<Record<string, unknown>> {
  return content.map((part) => {
    if (!isRecord(part) || !isString(part['type'])) {
      throw invalidRequest('each content part requires a type');
    }
    return translatePart(part);
  });
}

function toolUseBlocks(toolCalls: ToolCall[]): Array<Record<string, unknown>> {
  return toolCalls.map((call) => {
    const fn = call.function;
    const args = fn?.arguments ?? '';
    let input: unknown;
    try {
      input = args ? JSON.parse(args) : {};
    } catch {
      // Unparseable arguments stay recoverable instead of failing the turn.
      input = { _raw: args };
    }
    return {
      type: 'tool_use',
      id: call.id ?? null,
      name: fn?.name ?? null,
      input,
    };
  });
}

function toolResultBlock(message: ChatMessage): Record<string, unknown> {
  return {
    type: 'tool_result',
    tool_use_id: message.toolCallId ?? null,
    content: textOf(message.content),
  };
}

interface ThinkingSlot {
  type: 'thinking';
  thinking: string;
  signature: string;
}

/** Signed thinking blocks exactly as received when available. */
function thinkingBlocks(
  message: ChatMessage,
): Array<Record<string, unknown>> {
  const preserved = message.reasoningBlocks;
  if (preserved !== undefined) {
    if (!Array.isArray(preserved) || !preserved.every(isRecord)) {
      throw invalidRequest('reasoningBlocks must be a list of objects');
    }
    return preserved.map((block) => ({ ...block }));
  }
  const thinking = message.reasoningContent;
  const signature = message.reasoningSignature;
  if (thinking && signature) {
    return [{ type: 'thinking', thinking, signature }];
  }
  return [];
}

function translateMessage(message: ChatMessage): Record<string, unknown> {
  const content = message.content;
  if (message.role === 'assistant') {
    const blocks = thinkingBlocks(message);
    const toolCalls = message.toolCalls ?? [];
    if (toolCalls.length > 0 || blocks.length > 0) {
      if (Array.isArray(content)) {
        // Parts lists keep their non-text parts; collapsing them to
        // text here would silently drop images.
        blocks.push(...translateParts(content));
      } else if (textOf(content)) {
        blocks.push({ type: 'text', text: textOf(content) });
      }
      blocks.push(...toolUseBlocks(toolCalls));
      return { role: message.role, content: blocks };
    }
  }
  if (Array.isArray(content)) {
    return { role: message.role, content: translateParts(content) };
  }
  if (isString(content)) {
    return { role: message.role, content };
  }
  if (content === null || content === undefined) {
    return { role: message.role, content: '' };
  }
  throw invalidRequest('message content must be a string, parts list, or null');
}

/**
 * System messages become the top-level `system` field; consecutive tool
 * messages merge into ONE user turn so user/assistant alternation holds.
 */
function splitMessages(messages: ChatMessage[]): {
  wireMessages: Array<Record<string, unknown>>;
  systemBlocks: Array<Record<string, unknown>>;
} {
  const systemBlocks: Array<Record<string, unknown>> = [];
  const wireMessages: Array<Record<string, unknown>> = [];
  let toolResults: Array<Record<string, unknown>> = [];

  const flushToolResults = (): void => {
    if (toolResults.length > 0) {
      wireMessages.push({ role: 'user', content: toolResults });
      toolResults = [];
    }
  };

  for (const message of messages) {
    if (!isRecord(message) || !isString(message.role) || message.role === '') {
      throw invalidRequest('each message requires a non-empty role');
    }
    const content = message.content;
    if (message.role === 'system') {
      if (Array.isArray(content)) {
        // Text parts become individual blocks so a cache_control marker
        // survives; non-text system content is rejected.
        for (const part of content) {
          if (isRecord(part) && part['type'] === 'text') {
            systemBlocks.push(translatePart(part as unknown as ContentPart));
          } else if (isString(part)) {
            systemBlocks.push({ type: 'text', text: part });
          } else {
            const partType = isRecord(part) ? part['type'] : undefined;
            throw invalidRequest(
              `Anthropic system messages support text parts only; got "${String(partType)}"`,
            );
          }
        }
      } else {
        systemBlocks.push({ type: 'text', text: textOf(content) });
      }
    } else if (message.role === 'tool') {
      toolResults.push(toolResultBlock(message));
    } else {
      const translated = translateMessage(message);
      const translatedContent = translated['content'];
      const hasContent =
        (isString(translatedContent) && translatedContent !== '') ||
        (Array.isArray(translatedContent) && translatedContent.length > 0);
      if (message.role === 'user' && toolResults.length > 0 && hasContent) {
        // tool_result blocks may share a user turn with text as long as
        // they come first; emitting a second user message would break
        // alternation.
        const blocks = Array.isArray(translatedContent)
          ? translatedContent
          : [{ type: 'text', text: translatedContent }];
        wireMessages.push({
          role: 'user',
          content: [...toolResults, ...blocks],
        });
        toolResults = [];
      } else {
        flushToolResults();
        wireMessages.push(translated);
      }
    }
  }
  flushToolResults();
  return { wireMessages, systemBlocks };
}

function translateTools(tools: unknown[]): Array<Record<string, unknown>> {
  return tools.map((tool) => {
    if (!isRecord(tool)) {
      throw invalidRequest('each tool must be an object');
    }
    // Both the canonical {type:'function', function:{...}} wrapper and
    // the flat Anthropic shape are accepted (anchor parity).
    const fn = isRecord(tool['function']) ? tool['function'] : tool;
    if (!isString(fn['name']) || fn['name'] === '') {
      throw invalidRequest('each tool requires a name');
    }
    const item: Record<string, unknown> = {
      name: fn['name'],
      // Anchor falsy default: an empty parameters bag is no schema and
      // would 400 on the wire (input_schema.type must be "object").
      input_schema:
        isRecord(fn['parameters']) && Object.keys(fn['parameters']).length > 0
          ? fn['parameters']
          : { type: 'object', properties: {} },
    };
    if (fn['description']) {
      item['description'] = fn['description'];
    }
    return item;
  });
}

function translateToolChoice(toolChoice: ToolChoice): Record<string, unknown> {
  if (toolChoice === 'auto' || toolChoice === 'none') {
    return { type: toolChoice };
  }
  if (toolChoice === 'required') {
    return { type: 'any' };
  }
  if (isRecord(toolChoice)) {
    const choiceType = toolChoice['type'];
    if (choiceType === 'function') {
      const fn = toolChoice['function'];
      const name = isRecord(fn) ? fn['name'] : undefined;
      if (!isString(name) || name === '') {
        throw invalidRequest('tool_choice function dict requires function.name');
      }
      return { type: 'tool', name };
    }
    if (
      choiceType === 'auto' ||
      choiceType === 'any' ||
      choiceType === 'none' ||
      choiceType === 'tool'
    ) {
      // Anthropic-shaped dicts (incl. disable_parallel_tool_use) pass
      // through verbatim; the gateway ignores unknown shapes, so anything
      // else is rejected instead of forwarded.
      return { ...toolChoice };
    }
  }
  throw invalidRequest(
    `tool_choice ${JSON.stringify(toolChoice)} has no Anthropic translation; use ` +
      "'auto'/'required'/'none', {type:'function', function:{name:...}}, " +
      'or an Anthropic-shaped dict',
  );
}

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
  rejectUnsupported(
    UNSUPPORTED_CANONICAL.map(
      ([key, wireKey]): [string, unknown] => [wireKey, input[key]],
    ),
  );
  const { wireMessages, systemBlocks } = splitMessages(input.messages);
  const body: Record<string, unknown> = {
    model: input.model,
    messages: wireMessages,
    // The anchor defaults falsy max_tokens too; 0 is not a valid budget.
    max_tokens: input.maxTokens || DEFAULT_MAX_TOKENS,
  };
  if (systemBlocks.length > 0) {
    if (systemBlocks.some((block) => 'cache_control' in block)) {
      // A cache_control marker needs the block-list form of `system`;
      // without one keep the joined string so the wire stays minimal.
      body['system'] = systemBlocks;
    } else {
      body['system'] = systemBlocks
        .map((block) => (isString(block['text']) ? block['text'] : ''))
        .join('\n\n');
    }
  }
  if (stream) {
    body['stream'] = true;
  }
  if (input.temperature !== undefined) body['temperature'] = input.temperature;
  if (input.topP !== undefined) body['top_p'] = input.topP;
  if (input.topK !== undefined) body['top_k'] = input.topK;
  if (input.stop !== undefined) {
    body['stop_sequences'] = isString(input.stop) ? [input.stop] : input.stop;
  }
  if (input.tools !== undefined && input.tools !== null) {
    if (!Array.isArray(input.tools)) {
      throw invalidRequest('tools must be an array');
    }
    // Anchor `if tools:` — an empty list never reaches the wire.
    if (input.tools.length > 0) {
      body['tools'] = translateTools(input.tools);
    }
  }
  // Emitted even without tools so the value is never silently dropped;
  // a tool_choice without tools gets a clear server-side 400 instead.
  if (input.toolChoice !== undefined) {
    body['tool_choice'] = translateToolChoice(input.toolChoice);
  }
  let extraParameters = input.extraParameters;
  if (
    extraParameters !== undefined &&
    extraParameters['tool_choice'] !== undefined &&
    extraParameters['tool_choice'] !== null
  ) {
    // The hatch is applied verbatim, so a canonical/OpenAI-shaped
    // tool_choice smuggled through it must go through the same
    // translator. Copy first: never mutate the caller's object.
    extraParameters = {
      ...extraParameters,
      tool_choice: translateToolChoice(
        extraParameters['tool_choice'] as ToolChoice,
      ),
    };
  }
  if (extraParameters !== undefined) {
    rejectUnsupported(
      Object.entries(extraParameters).filter(([key]) =>
        UNSUPPORTED_WIRE.has(key),
      ),
    );
    Object.assign(body, extraParameters);
  }
  return {
    path: options?.path ?? ANTHROPIC_CHAT_PATH,
    body,
    headers: { 'anthropic-version': ANTHROPIC_VERSION },
  };
}

// ---------------------------------------------------------------------------
// Response parsing
// ---------------------------------------------------------------------------

/** In-band `{type:'error'}` envelopes raise `service`, never pass as data. */
function assertAnthropicError(
  body: Record<string, unknown>,
  requestId?: string,
): void {
  if (body['type'] !== 'error') {
    return;
  }
  const nested = isRecord(body['error']) ? body['error'] : {};
  const code =
    optErrorCode(nested, 'type') ?? optErrorCode(nested, 'code');
  throw new DashScopeError(
    isString(nested['message']) ? nested['message'] : 'anthropic error',
    {
      kind: 'service',
      code,
      requestId: optString(body, 'request_id') ?? requestId,
      body,
    },
  );
}

export function parseCompletion(
  payload: unknown,
  requestId?: string,
): ChatCompletion {
  if (!isRecord(payload)) {
    throw protocolError('completion body must be an object');
  }
  assertNoBusinessError(payload, requestId);
  assertAnthropicError(payload, requestId);
  try {
    const rawContent = payload['content'] ?? [];
    if (!Array.isArray(rawContent)) {
      throw protocolError('content must be an array');
    }
    const textParts: string[] = [];
    const thinkingParts: string[] = [];
    const reasoningBlocks: Array<Record<string, unknown>> = [];
    const toolCalls: ToolCall[] = [];
    for (const block of rawContent) {
      // A drifted element (a bare string) carries nothing to translate.
      if (!isRecord(block)) {
        continue;
      }
      const type = block['type'];
      if (type === 'text') {
        textParts.push(optString(block, 'text') ?? '');
      } else if (type === 'thinking') {
        thinkingParts.push(optString(block, 'thinking') ?? '');
        reasoningBlocks.push({ ...block });
      } else if (type === 'redacted_thinking') {
        reasoningBlocks.push({ ...block });
      } else if (type === 'tool_use') {
        const fn: ToolCallFunction = {
          arguments: JSON.stringify(block['input'] || {}),
        };
        const name = optString(block, 'name');
        if (name !== undefined) fn.name = name;
        const call: ToolCall = { type: 'function', function: fn };
        const id = optString(block, 'id');
        if (id !== undefined) call.id = id;
        toolCalls.push(call);
      }
    }
    const message: ChatCompletionMessage = {
      role: optString(payload, 'role') ?? 'assistant',
      content: textParts.join('') || null,
    };
    const reasoning = thinkingParts.join('');
    if (reasoning) {
      message.reasoningContent = reasoning;
    }
    if (reasoningBlocks.length > 0) {
      message.reasoningBlocks = reasoningBlocks;
    }
    const signed = reasoningBlocks.filter(
      (block) =>
        block['type'] === 'thinking' &&
        isString(block['signature']) &&
        block['signature'] !== '',
    );
    if (signed.length === 1) {
      const signature = signed[0]!['signature'];
      if (isString(signature)) message.reasoningSignature = signature;
    }
    if (toolCalls.length > 0) {
      message.toolCalls = toolCalls;
    }
    const choice: Choice = { index: 0, message };
    const stopReason = optString(payload, 'stop_reason');
    if (stopReason !== undefined) {
      choice.finishReason = mapStopReason(stopReason);
    }
    const completion: ChatCompletion = { choices: [choice] };
    const rid = optString(payload, 'id') ?? requestId;
    if (rid !== undefined) completion.requestId = rid;
    const model = optString(payload, 'model');
    if (model !== undefined) completion.model = model;
    const rawUsage = payload['usage'];
    if (rawUsage !== undefined && rawUsage !== null) {
      if (!isRecord(rawUsage)) {
        throw protocolError('usage must be an object');
      }
      if (Object.keys(rawUsage).length > 0) {
        completion.usage = canonicalUsageFrom(rawUsage, 'input_tokens', 'output_tokens');
      }
    }
    return completion;
  } catch (cause) {
    if (cause instanceof TypeError) {
      throw protocolError(cause.message);
    }
    throw cause;
  }
}

// ---------------------------------------------------------------------------
// Streaming: per-stream stateful parser
// ---------------------------------------------------------------------------

interface ToolSlot {
  id?: string;
  name?: string;
  arguments: string;
}

/**
 * Per-stream parsing state for Anthropic SSE events. Tool-use blocks
 * stream as incremental JSON fragments, thinking accumulates text and
 * signature, and usage folds across events — every live stream gets its
 * own instance so concurrent streams never mix chunks.
 */
class AnthropicChunkParser {
  #tools = new Map<number, ToolSlot>();
  #thinking = new Map<number, ThinkingSlot | Record<string, unknown>>();
  #usage: Record<string, unknown> = {};

  parse(payload: unknown, requestId?: string): ChatCompletionChunk | undefined {
    if (!isRecord(payload)) {
      throw protocolError('chunk body must be an object');
    }
    const type = payload['type'];
    if (!isString(type)) {
      throw protocolError('chunk type must be a string');
    }
    if (type === 'error') {
      assertAnthropicError(payload, requestId);
    }
    try {
      switch (type) {
        case 'message_start':
          return this.#messageStart(payload, requestId);
        case 'content_block_start':
          return this.#blockStart(payload, requestId);
        case 'content_block_delta':
          return this.#blockDelta(payload, requestId);
        case 'message_delta':
          return this.#messageDelta(payload, requestId);
        case 'message_stop':
          // Control frame; still resets per-message accumulation state.
          this.#tools.clear();
          this.#thinking.clear();
          return undefined;
        default:
          // ping / content_block_stop / unknown events carry nothing
          // user-facing; skip them.
          return undefined;
      }
    } catch (cause) {
      if (cause instanceof TypeError) {
        throw protocolError(cause.message);
      }
      throw cause;
    }
  }

  #frame(
    payload: Record<string, unknown>,
    requestId: string | undefined,
    choices: StreamChoice[],
    usage?: Usage,
    message?: Record<string, unknown>,
  ): ChatCompletionChunk {
    const chunk: ChatCompletionChunk = { choices };
    const rid =
      (message !== undefined ? optString(message, 'id') : undefined) ??
      optString(payload, 'id') ??
      requestId;
    if (rid !== undefined) chunk.requestId = rid;
    const model =
      (message !== undefined ? optString(message, 'model') : undefined) ??
      optString(payload, 'model');
    if (model !== undefined) chunk.model = model;
    if (usage !== undefined) chunk.usage = usage;
    return chunk;
  }

  /** Fold one event's usage bag into the running total. */
  #mergeUsage(incoming: unknown): Usage | undefined {
    if (incoming === undefined || incoming === null) {
      return undefined;
    }
    if (!isRecord(incoming)) {
      throw protocolError('usage must be an object');
    }
    if (Object.keys(incoming).length === 0) {
      return undefined;
    }
    Object.assign(this.#usage, incoming);
    return canonicalUsageFrom({ ...this.#usage }, 'input_tokens', 'output_tokens');
  }

  #messageStart(
    payload: Record<string, unknown>,
    requestId?: string,
  ): ChatCompletionChunk {
    const message = isRecord(payload['message']) ? payload['message'] : {};
    this.#tools.clear();
    this.#thinking.clear();
    this.#usage = {};
    const usage = this.#mergeUsage(message['usage']);
    return this.#frame(payload, requestId, [], usage, message);
  }

  #blockStart(
    payload: Record<string, unknown>,
    requestId?: string,
  ): ChatCompletionChunk | undefined {
    const block = isRecord(payload['content_block'])
      ? payload['content_block']
      : {};
    const blockType = block['type'];
    const index = optNumber(payload, 'index') ?? 0;
    if (blockType === 'thinking') {
      // Signature and text arrive via deltas; start an empty block so
      // the cumulative snapshot keeps it in index order.
      this.#thinking.set(index, { type: 'thinking', thinking: '', signature: '' });
      return undefined;
    }
    if (blockType === 'redacted_thinking') {
      // Arrives complete in content_block_start (no deltas follow);
      // preserve it verbatim so the turn can be replayed faithfully.
      this.#thinking.set(index, { ...block });
      const delta: Delta = { reasoningBlocks: this.#cumulativeThinking() };
      return this.#frame(payload, requestId, [{ index: 0, delta }]);
    }
    if (blockType !== 'tool_use') {
      // Text block starts carry no content yet; skip.
      return undefined;
    }
    const slot: ToolSlot = { arguments: '' };
    const id = optString(block, 'id');
    if (id !== undefined) slot.id = id;
    const name = optString(block, 'name');
    if (name !== undefined) slot.name = name;
    this.#tools.set(index, slot);
    const delta: Delta = { toolCalls: this.#cumulativeToolCalls() };
    return this.#frame(payload, requestId, [{ index: 0, delta }]);
  }

  #blockDelta(
    payload: Record<string, unknown>,
    requestId?: string,
  ): ChatCompletionChunk | undefined {
    const deltaPayload = isRecord(payload['delta']) ? payload['delta'] : {};
    const deltaType = deltaPayload['type'];
    const index = optNumber(payload, 'index') ?? 0;
    const delta: Delta = {};
    if (deltaType === 'text_delta') {
      delta.content = optString(deltaPayload, 'text') ?? '';
    } else if (deltaType === 'thinking_delta') {
      const text = optString(deltaPayload, 'thinking') ?? '';
      const slot = this.#thinking.get(index);
      if (slot !== undefined && slot['type'] === 'thinking' && 'thinking' in slot) {
        (slot as ThinkingSlot).thinking += text;
      }
      delta.reasoningContent = text;
      if (this.#thinking.size > 0) {
        delta.reasoningBlocks = this.#cumulativeThinking();
      }
    } else if (deltaType === 'signature_delta') {
      const signature = optString(deltaPayload, 'signature') ?? '';
      const slot = this.#thinking.get(index);
      if (slot !== undefined && slot['type'] === 'thinking' && 'signature' in slot) {
        (slot as ThinkingSlot).signature = signature;
      }
      delta.reasoningSignature = signature;
      if (this.#thinking.size > 0) {
        delta.reasoningBlocks = this.#cumulativeThinking();
      }
    } else if (deltaType === 'input_json_delta') {
      const tool = this.#tools.get(index);
      if (tool !== undefined) {
        tool.arguments += optString(deltaPayload, 'partial_json') ?? '';
        delta.toolCalls = this.#cumulativeToolCalls();
      }
    }
    if (Object.keys(delta).length === 0) {
      // Unknown delta types (e.g. citations_delta) carry nothing.
      return undefined;
    }
    return this.#frame(payload, requestId, [{ index: 0, delta }]);
  }

  #messageDelta(
    payload: Record<string, unknown>,
    requestId?: string,
  ): ChatCompletionChunk | undefined {
    const deltaPayload = isRecord(payload['delta']) ? payload['delta'] : {};
    const stopReason = optString(deltaPayload, 'stop_reason');
    const usage = this.#mergeUsage(payload['usage']);
    const choices: StreamChoice[] = [];
    if (stopReason !== undefined) {
      choices.push({
        index: 0,
        finishReason: mapStopReason(stopReason),
        delta: {},
      });
    }
    if (choices.length === 0 && usage === undefined) {
      return undefined;
    }
    return this.#frame(payload, requestId, choices, usage);
  }

  /** Thinking/redacted_thinking blocks accumulated so far, in order. */
  #cumulativeThinking(): Array<Record<string, unknown>> {
    const blocks: Array<Record<string, unknown>> = [];
    for (const index of [...this.#thinking.keys()].sort((a, b) => a - b)) {
      const slot = this.#thinking.get(index)!;
      if (slot['type'] === 'thinking' && 'thinking' in slot) {
        const thinking = slot as ThinkingSlot;
        blocks.push({
          type: 'thinking',
          thinking: thinking.thinking,
          signature: thinking.signature,
        });
      } else {
        blocks.push({ ...slot });
      }
    }
    return blocks;
  }

  #cumulativeToolCalls(): ToolCall[] {
    return [...this.#tools.keys()]
      .sort((a, b) => a - b)
      .map((index) => {
        const slot = this.#tools.get(index)!;
        const fn: ToolCallFunction = { arguments: slot.arguments };
        if (slot.name !== undefined) fn.name = slot.name;
        const call: ToolCall = { type: 'function', function: fn };
        if (slot.id !== undefined) call.id = slot.id;
        return call;
      });
  }
}

/** Fresh parser per stream; concurrent streams stay isolated. */
export function makeChunkParser(): ChunkParser {
  const parser = new AnthropicChunkParser();
  return (payload, requestId) => parser.parse(payload, requestId);
}

/** Anthropic adapter handed to the chat resource by the Client. */
export const anthropicProtocol: ChatProtocol = {
  name: 'anthropic',
  route: 'anthropic',
  multimodalPath: undefined,
  buildChatRequest,
  parseCompletion,
  makeChunkParser,
  isTerminalChunk,
};