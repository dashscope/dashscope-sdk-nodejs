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
  AnthropicToolChoice,
  ChatCompletionCreateInput,
  MultimodalChatCreateInput,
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
export type {
  EmbeddingCreateInput,
  Embedding,
  EmbeddingResponse,
} from './resources/embeddings/codec.js';
export type {
  MultimodalEmbeddingItem,
  MultimodalEmbeddingCreateInput,
} from './resources/multimodal/embeddings.js';
export type {
  RerankCreateInput,
  RerankDocument,
  RerankResult,
  RerankResponse,
} from './resources/rerank/index.js';
export type {
  TokenizationCountInput,
  TokenCount,
} from './resources/tokenization/index.js';
export type {
  Model,
  ModelList,
} from './resources/models/codec.js';
export type { ModelsListInput } from './resources/models/index.js';
export type {
  File,
  FileList,
  DeletionStatus,
} from './resources/files/codec.js';
export type {
  FileUploadInput,
  FilesListInput,
} from './resources/files/index.js';
export type {
  ChoiceQuestion,
  NoulQuestion,
  ScoreQuestion,
  QuestionInput,
  DecisionCreateInput,
  DecisionAnswer,
  DecisionResponse,
} from './resources/decision/index.js';
export { DECISION_MODEL } from './resources/decision/index.js';
export type {
  FineTune,
  FineTuneList,
  FineTuneEvent,
  JobLogs,
} from './resources/fineTunes/codec.js';
export type {
  FineTuneCreateInput,
  FineTunesListInput,
  FineTuneLogsInput,
} from './resources/fineTunes/index.js';
export type {
  Deployment,
  DeploymentList,
  DeploymentEvent,
} from './resources/deployments/codec.js';
export type {
  DeploymentCreateInput,
  DeploymentsListInput,
} from './resources/deployments/index.js';
export type { JobStatus } from './core/jobStatus.js';
export { HttpSynthesisStream } from './resources/audio/httpTts/stream.js';
export type {
  HttpSynthesis,
  HttpSynthesisChunk,
} from './resources/audio/httpTts/codec.js';
export type { HttpTtsSynthesizeInput } from './resources/audio/httpTts/index.js';
export { SynthesisSession } from './resources/audio/tts/session.js';
export type { TtsConnectInput } from './resources/audio/tts/session.js';
export { SynthesisStream } from './resources/audio/tts/stream.js';
export type { SynthesisResult } from './resources/audio/tts/stream.js';
export type { TtsCallInput } from './resources/audio/tts/index.js';
export { Recognition, RecognitionResult } from './resources/audio/asr/session.js';
export type { RecognizeInput } from './resources/audio/asr/session.js';
export type {
  TranscribeInput,
  RecognizeFileInput,
} from './resources/audio/asr/index.js';
export type { TranscriptionJobCreateInput } from './resources/audio/asr/jobs.js';
export { Realtime } from './resources/audio/realtime/index.js';
export { RealtimeSession, realtimeProtocol } from './resources/audio/realtime/session.js';
export type {
  RealtimeProtocol,
  RealtimeConnectInput,
  UpdateSessionOptions,
  CreateResponseOptions,
} from './resources/audio/realtime/session.js';
export { Live } from './resources/audio/live/index.js';
export {
  LiveSession,
  EVENT_ERROR,
  EVENT_RESPONSE_CREATE,
  EVENT_RESPONSE_EVENT,
  EVENT_RESPONSE_ITEM_CREATE,
  EVENT_SESSION_CLOSE,
  EVENT_SESSION_CLOSED,
  EVENT_SESSION_COMMENTARY_APPEND,
  EVENT_SESSION_COMMENTARY_APPENDED,
  EVENT_SESSION_CREATED,
  EVENT_SESSION_DELEGATION_CREATED,
  EVENT_SESSION_EVENT,
  EVENT_SESSION_INPUT_AUDIO_APPEND,
  EVENT_SESSION_INPUT_AUDIO_MUTE,
  EVENT_SESSION_INPUT_AUDIO_MUTED,
  EVENT_SESSION_INPUT_AUDIO_UNMUTE,
  EVENT_SESSION_INPUT_AUDIO_UNMUTED,
  EVENT_SESSION_INPUT_TRANSCRIPT_DELTA,
  EVENT_SESSION_INSTRUCTION_APPEND,
  EVENT_SESSION_INSTRUCTIONS_APPENDED,
  EVENT_SESSION_ITEM_CREATE,
  EVENT_SESSION_OUTPUT_AUDIO_DELTA,
  EVENT_SESSION_OUTPUT_AUDIO_INTERRUPTED,
  EVENT_SESSION_OUTPUT_TRANSCRIPT_DELTA,
  EVENT_SESSION_THINKING_APPEND,
  EVENT_SESSION_THINKING_APPENDED,
  EVENT_SESSION_UPDATE,
  EVENT_SESSION_UPDATED,
  EVENT_SESSION_USAGE_UPDATED,
} from './resources/audio/live/session.js';
export type {
  LiveConnectInput,
  LiveUpdateSessionInput,
  LiveInstructionInput,
  LiveThinkingInput,
  LiveCommentaryInput,
} from './resources/audio/live/session.js';
export type {
  Vocabulary,
  VocabularyList,
  Voice,
  VoiceList,
  DesignedVoice,
  DesignedVoiceList,
} from './resources/audio/customization/codec.js';
export type {
  CustomizationCallInput,
  CustomizationListInput,
  VocabularyCreateInput,
  VoiceCreateInput,
  VoiceDesignCreateInput,
} from './resources/audio/customization/index.js';
export type { Phrase, PhraseList } from './resources/audio/phrases/codec.js';
export type {
  PhraseCreateInput,
  PhrasesListInput,
} from './resources/audio/phrases/index.js';
export type { EmbeddingJobCreateInput } from './resources/embeddings/jobs.js';
export type { Job, JobList, JobResult } from './runtime/jobs/codec.js';
export type { JobsListInput, WaitOptions } from './runtime/jobs/index.js';
export { AppStream } from './resources/apps/stream.js';
export type {
  AppCompletion,
  AppCompletionCreateInput,
  Thought,
  DocReference,
  WorkflowMessage,
  AppModelUsage,
  AppUsage,
} from './resources/apps/codec.js';
export type { TingWuCallInput, TingWuResult } from './resources/tingwu/index.js';
export { TingWuRealtime } from './resources/tingwu/realtime.js';
export type { TingWuRealtimeInput } from './resources/tingwu/realtime.js';