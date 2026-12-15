/**
 * Public entry of the v2 DashScope Node SDK. Named exports only;
 * importing this module performs no network or credential side effects.
 */
export { Client } from './client.js';
export { ChatStream } from './resources/chat/stream.js';
export {
  DashScopeError,
  isDashScopeError,
  type DashScopeErrorKind,
  type DashScopeErrorInit,
} from './core/errors.js';
export { SDK_VERSION } from './core/version.js';
export type {
  ClientOptions,
  RequestOptions,
  Protocol,
} from './config/options.js';
export type {
  ChatRole,
  CacheControl,
  TextPart,
  ImagePart,
  AudioPart,
  VideoPart,
  ContentPart,
  ToolCall,
  ToolCallFunction,
  ChatMessage,
  Tool,
  ToolFunction,
  ToolChoice,
  ChatCompletionCreateInput,
  Usage,
  SearchResult,
  SearchInfo,
  ChatCompletionMessage,
  Choice,
  ChatCompletion,
  Delta,
  StreamChoice,
  ChatCompletionChunk,
} from './protocols/chatContract.js';