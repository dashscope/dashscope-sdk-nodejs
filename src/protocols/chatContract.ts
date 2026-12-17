/**
 * Canonical chat contract shared by every wire protocol. Public DTOs
 * are camelCase; codecs translate to/from the snake_case wire keys.
 * Optional fields stay absent when the server omits them; unknown wire
 * fields never fail parsing and are not promoted into stable types.
 */

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

/** Explicit context-cache marker; travels as a part-level sibling. */
export interface CacheControl {
  type: 'ephemeral';
}

export interface TextPart {
  type: 'text';
  text: string;
  cacheControl?: CacheControl;
}

export interface ImagePart {
  type: 'image';
  url: string;
  minPixels?: number;
  maxPixels?: number;
  cacheControl?: CacheControl;
}

export interface AudioPart {
  type: 'audio';
  /** Remote audio URL, or inline base64 via `data` + `format`. */
  url?: string;
  data?: string;
  format?: string;
  cacheControl?: CacheControl;
}

export interface VideoPart {
  type: 'video';
  /** Video URL, or a frame list via `frames`. */
  url?: string;
  frames?: string[];
  fps?: number;
  minPixels?: number;
  maxPixels?: number;
  totalPixels?: number;
  cacheControl?: CacheControl;
}

export type ContentPart = TextPart | ImagePart | AudioPart | VideoPart;

export interface ToolCallFunction {
  /** Absent on non-initial stream fragments. */
  name?: string;
  arguments: string;
}

export interface ToolCall {
  /** Absent on non-initial stream fragments. */
  id?: string;
  type: 'function';
  function: ToolCallFunction;
  /** Fragment slot in the tool_calls array, when the server sends one. */
  index?: number;
}

export interface ChatMessage {
  role: ChatRole | (string & {});
  content: string | ContentPart[] | null;
  name?: string;
  toolCalls?: ToolCall[];
  toolCallId?: string;
  reasoningContent?: string;
  /** Opaque vendor signature; echo back verbatim with the turn. */
  reasoningSignature?: string;
  /**
   * Wire-shaped reasoning blocks (e.g. Anthropic thinking /
   * redacted_thinking), echoed back verbatim on assistant turns so
   * strict endpoints accept the replayed thinking. Takes precedence
   * over reasoningContent + reasoningSignature when present.
   */
  reasoningBlocks?: Array<Record<string, unknown>>;
}

export interface ToolFunction {
  name: string;
  description?: string;
  /** JSON schema for the function arguments. */
  parameters?: Record<string, unknown>;
}

export interface Tool {
  type: 'function';
  function: ToolFunction;
}

/**
 * Anthropic-shaped tool_choice object, passed through to the wire
 * verbatim (wire keys, e.g. `disable_parallel_tool_use`).
 */
export interface AnthropicToolChoice {
  type: 'auto' | 'any' | 'none' | 'tool';
  name?: string;
  [wireKey: string]: unknown;
}

export type ToolChoice =
  | 'auto'
  | 'none'
  | 'required'
  | { type: 'function'; function: { name: string } }
  | AnthropicToolChoice;

/** Input for `client.chat.completions.create`. */
export interface ChatCompletionCreateInput {
  model: string;
  messages: ChatMessage[];
  /** Literal true selects the streaming overload. */
  stream?: boolean;
  tools?: Tool[];
  toolChoice?: ToolChoice;
  parallelToolCalls?: boolean;
  temperature?: number;
  topP?: number;
  topK?: number;
  maxTokens?: number;
  stop?: string | string[];
  seed?: number;
  n?: number;
  repetitionPenalty?: number;
  presencePenalty?: number;
  logprobs?: boolean;
  topLogprobs?: number;
  enableThinking?: boolean;
  thinkingBudget?: number;
  responseFormat?: { type: 'text' | 'json_object' };
  enableSearch?: boolean;
  /** Wire-format search options, passed through verbatim. */
  searchOptions?: Record<string, unknown>;
  /**
   * Stream frame shape. `false` asks for cumulative snapshots: models
   * that only stream incrementally get a client-side merge (each yielded
   * chunk carries the whole text so far); exempt models honor the flag
   * server-side. Compatible protocols always merge client-side.
   */
  incrementalOutput?: boolean;
  /** Escape hatch merged into `parameters` last; wire keys verbatim. */
  extraParameters?: Record<string, unknown>;
}

/**
 * Input for `client.multimodal.chat.create`: the explicit escape hatch
 * to the multimodal-generation endpoint. `messages` may be omitted or
 * empty only on the native protocol, where `extraInput` can carry the
 * whole input bag instead.
 */
export interface MultimodalChatCreateInput
  extends Omit<ChatCompletionCreateInput, 'messages'> {
  messages?: ChatMessage[];
  /** Native-protocol-only extra `input` fields, merged verbatim. */
  extraInput?: Record<string, unknown>;
}

/** Token usage; service-specific counters pass through under wire keys. */
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  [extra: string]: unknown;
}

export interface SearchResult {
  title?: string;
  url?: string;
  siteName?: string;
  index?: number;
}

export interface SearchInfo {
  searchResults: SearchResult[];
}

export interface ChatCompletionMessage {
  role: string;
  content?: string | null;
  /** Non-text parts of a list-form content (generated media, ...). */
  contentParts?: Array<Record<string, unknown>>;
  reasoningContent?: string;
  reasoningSignature?: string;
  /** Wire-shaped reasoning blocks, kept verbatim for turn replay. */
  reasoningBlocks?: Array<Record<string, unknown>>;
  toolCalls?: ToolCall[];
}

export interface Choice {
  index: number;
  finishReason?: string;
  message: ChatCompletionMessage;
}

export interface ChatCompletion {
  requestId?: string;
  model?: string;
  choices: Choice[];
  usage?: Usage;
  searchInfo?: SearchInfo;
}

export interface Delta {
  role?: string;
  content?: string | null;
  contentParts?: Array<Record<string, unknown>>;
  reasoningContent?: string;
  reasoningSignature?: string;
  /** Cumulative reasoning-block snapshot (Anthropic thinking). */
  reasoningBlocks?: Array<Record<string, unknown>>;
  toolCalls?: ToolCall[];
}

export interface StreamChoice {
  index: number;
  finishReason?: string;
  delta: Delta;
}

export interface ChatCompletionChunk {
  requestId?: string;
  model?: string;
  choices: StreamChoice[];
  usage?: Usage;
  searchInfo?: SearchInfo;
}