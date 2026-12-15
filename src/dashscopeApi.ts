import Configuration from './configuration';
import Generation from './aigc/generation';
import ChatCompletion from './aigc/chatCompletion';
import ImageSynthesis from './aigc/imageSynthesis';
import VideoSynthesis from './aigc/videoSynthesis';
import MultiModalConversation from './aigc/multimodalConversation';
import CodeGeneration from './aigc/codeGeneration';
import ImageGeneration from './aigc/imageGeneration';
import File from './file';
import Models from './models';
import Deployments from './deployments';
import Assistants from './assistants';
import Threads from './threads';
import Messages from './threads/messages';
import Runs from './threads/runs';
import {
  ListOptions, MessageListOptions, FileUploadOptions, GenerateOptions, FineTuneOptions,
  TranscriptionOptions, TextEmbeddingOptions, ChatCompletionOptions, ModelsListOptions,
  ImageSynthesisOptions, VideoSynthesisOptions, MultiModalConversationOptions, CodeGenerationOptions,
  BatchTextEmbeddingOptions, MultiModalEmbeddingOptions, UnderstandingOptions, TextReRankOptions,
  ImageGenerationOptions, QwenTranscriptionOptions,
  DeploymentOptions, AssistantCreateOptions,
  ThreadCreateOptions, MessageCreateOptions, RunCreateOptions,
} from './types';
import FineTune from './finetune';
import Transcription from './audio/asr/transcription';
import QwenTranscription from './audio/qwenAsr';
import TextEmbedding from './embeddings/text-embedding';
import BatchTextEmbedding from './embeddings/batchTextEmbedding';
import MultiModalEmbedding from './embeddings/multimodalEmbedding';
import Understanding from './nlp/understanding';
import TextReRank from './rerank/textRerank';

class DashscopeApi {

  private configuration: Configuration;

  constructor(configuration: Configuration) {
    this.configuration = configuration;
  }

  createGeneration(options: GenerateOptions) {
    return new Generation(this.configuration).call(options);
  }

  createChatCompletion(options: ChatCompletionOptions) {
    return new ChatCompletion(this.configuration).create(options);
  }

  createImageSynthesis(options: ImageSynthesisOptions) {
    return new ImageSynthesis(this.configuration).call(options);
  }

  createVideoSynthesis(options: VideoSynthesisOptions) {
    return new VideoSynthesis(this.configuration).call(options);
  }

  createMultiModalConversation(options: MultiModalConversationOptions) {
    return new MultiModalConversation(this.configuration).call(options);
  }

  createCodeGeneration(options: CodeGenerationOptions) {
    return new CodeGeneration(this.configuration).call(options);
  }

  /** Create an image generation task (wan2.6-image / wan2.6-t2i, messages-based). */
  createImageGeneration(options: ImageGenerationOptions) {
    return new ImageGeneration(this.configuration).call(options);
  }

  /** Create an async image generation task. Returns task info with `output.task_id`. */
  createImageGenerationAsync(options: ImageGenerationOptions) {
    return new ImageGeneration(this.configuration).asyncCall(options);
  }

  /** Fetch image generation task status by task id. */
  fetchImageGenerationTask(taskId: string) {
    return new ImageGeneration(this.configuration).fetch(taskId);
  }

  /** Wait for an image generation task to complete, with optional `wait_timeout` (seconds). */
  waitImageGenerationTask(taskId: string, waitTimeout?: number) {
    return new ImageGeneration(this.configuration).wait(taskId, waitTimeout);
  }

  listModels(options?: ModelsListOptions) {
    return new Models(this.configuration).list(options || {});
  }

  getModel(name: string) {
    return new Models(this.configuration).get(name);
  }

  createDeployment(options: DeploymentOptions) {
    return new Deployments(this.configuration).call(options);
  }

  listDeployments(options?: ListOptions) {
    return new Deployments(this.configuration).list(options || {});
  }

  getDeployment(id: string) {
    return new Deployments(this.configuration).get(id);
  }

  deleteDeployment(id: string) {
    return new Deployments(this.configuration).delete(id);
  }

  scaleDeployment(deployedModel: string, capacity: number) {
    return new Deployments(this.configuration).scale(deployedModel, capacity);
  }

  /** @deprecated The Assistants API is deprecated (aligned with Python SDK v1.27.8). */
  createAssistant(options: AssistantCreateOptions) {
    return new Assistants(this.configuration).call(options);
  }

  /** @deprecated The Assistants API is deprecated (aligned with Python SDK v1.27.8). */
  listAssistants(options?: ListOptions) {
    return new Assistants(this.configuration).list(options || {});
  }

  /** @deprecated The Assistants API is deprecated (aligned with Python SDK v1.27.8). */
  getAssistant(id: string) {
    return new Assistants(this.configuration).get(id);
  }

  /** @deprecated The Assistants API is deprecated (aligned with Python SDK v1.27.8). */
  updateAssistant(id: string, data: Record<string, unknown>) {
    return new Assistants(this.configuration).update(id, data);
  }

  /** @deprecated The Assistants API is deprecated (aligned with Python SDK v1.27.8). */
  deleteAssistant(id: string) {
    return new Assistants(this.configuration).delete(id);
  }

  /** @deprecated The Assistants/Threads API is deprecated (aligned with Python SDK v1.27.8). */
  createThread(options?: ThreadCreateOptions) {
    return new Threads(this.configuration).create(options || {});
  }

  /** @deprecated The Assistants/Threads API is deprecated (aligned with Python SDK v1.27.8). */
  getThread(id: string) {
    return new Threads(this.configuration).get(id);
  }

  /** @deprecated The Assistants/Threads API is deprecated (aligned with Python SDK v1.27.8). */
  createMessage(threadId: string, options: MessageCreateOptions) {
    return new Messages(this.configuration).create(threadId, options);
  }

  /** @deprecated The Assistants/Threads API is deprecated (aligned with Python SDK v1.27.8). */
  listMessages(threadId: string, options?: MessageListOptions) {
    return new Messages(this.configuration).list(threadId, options || {});
  }

  /** @deprecated The Assistants/Threads API is deprecated (aligned with Python SDK v1.27.8). */
  createRun(threadId: string, options: RunCreateOptions) {
    return new Runs(this.configuration).create(threadId, options);
  }

  /** @deprecated The Assistants/Threads API is deprecated (aligned with Python SDK v1.27.8). */
  getRun(threadId: string, runId: string) {
    return new Runs(this.configuration).get(threadId, runId);
  }

  listFiles(options?: ListOptions) {
    return new File(this.configuration).list(options || {});
  }

  /** Fetch file metadata by id. */
  getFile(fileId: string) {
    return new File(this.configuration).fetch(fileId);
  }

  /** Upload a file for fine-tuning or assistants. */
  uploadFile(options: FileUploadOptions) {
    return new File(this.configuration).upload(options);
  }

  /** Delete a file by id. */
  deleteFile(fileId: string) {
    return new File(this.configuration).delete(fileId);
  }

  /** Create a fine-tuning job. */
  createFineTune(options: FineTuneOptions) {
    return new FineTune(this.configuration).call(options);
  }

  /** List fine-tuning jobs. */
  listFineTunes(options: ListOptions) {
    return new FineTune(this.configuration).list(options);
  }

  /** Get fine-tuning job details. */
  getFineTune(jobId: string) {
    return new FineTune(this.configuration).fetch(jobId);
  }

  /** Cancel a fine-tuning job. */
  cancelFineTune(jobId: string) {
    return new FineTune(this.configuration).cancel(jobId);
  }

  /** List events for a fine-tuning job. */
  listFineTuneEvents(jobId: string) {
    return new FineTune(this.configuration).events(jobId);
  }

  /** Delete a fine-tuning job. */
  deleteFineTune(jobId: string) {
    return new FineTune(this.configuration).delete(jobId);
  }

  /** Submit an async speech transcription job. */
  createTranscription(options: TranscriptionOptions) {
    return new Transcription(this.configuration).call(options);
  }

  /** Submit an async Qwen file transcription job (single `file_url`). */
  createQwenTranscription(options: QwenTranscriptionOptions) {
    return new QwenTranscription(this.configuration).call(options);
  }

  createEmbedding(options: TextEmbeddingOptions) {
    return new TextEmbedding(this.configuration).call(options);
  }

  createBatchEmbedding(options: BatchTextEmbeddingOptions) {
    return new BatchTextEmbedding(this.configuration).call(options);
  }

  createMultiModalEmbedding(options: MultiModalEmbeddingOptions) {
    return new MultiModalEmbedding(this.configuration).call(options);
  }

  createUnderstanding(options: UnderstandingOptions) {
    return new Understanding(this.configuration).call(options);
  }

  createTextReRank(options: TextReRankOptions) {
    return new TextReRank(this.configuration).call(options);
  }
}

export default DashscopeApi;
