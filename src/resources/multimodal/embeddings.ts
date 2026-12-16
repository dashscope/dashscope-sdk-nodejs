/**
 * Multimodal embeddings: `client.multimodal.embeddings.create(input)`.
 * Embeds text, image, audio and video into one shared vector space.
 * Shares the embeddings response codec (anchor:
 * resources/multimodal/embeddings.py reuses parse_embedding_response).
 */
import { DashScopeError } from '../../core/errors.js';
import { isRecord, isString } from '../../core/json.js';
import type { RequestPort } from '../../core/request.js';
import type { RequestOptions } from '../../config/options.js';
import {
  MULTIMODAL_EMBEDDING_PATH,
  parseEmbeddingResponse,
  type EmbeddingResponse,
} from '../embeddings/codec.js';

/** One input element; at least one modality field must be set. */
export interface MultimodalEmbeddingItem {
  text?: string;
  image?: string;
  audio?: string;
  video?: string;
  /** Fusion weight for the item. */
  factor?: number;
  [extra: string]: unknown;
}

export interface MultimodalEmbeddingCreateInput {
  model: string;
  input: MultimodalEmbeddingItem | MultimodalEmbeddingItem[];
  dimension?: number;
  outputType?: string;
  /** Snapshot-model video sampling rate. */
  fps?: number;
  instruct?: string;
  enableFusion?: boolean;
  /** Snapshot-model resolution tier (0-3). */
  resLevel?: number;
  maxVideoFrames?: number;
  /** Escape hatch merged into `parameters` last; wire keys verbatim. */
  extraParameters?: Record<string, unknown>;
}

const MODALITY_KEYS = ['text', 'image', 'audio', 'video'];

// The service only fetches oss:// URLs when the request opts in.
const OSS_RESOLVE_HEADERS: Readonly<Record<string, string>> = {
  'X-DashScope-OssResourceResolve': 'enable',
};

function invalidRequest(message: string): DashScopeError {
  return new DashScopeError(message, { kind: 'invalid_request' });
}

function contentsOf(
  input: MultimodalEmbeddingItem | MultimodalEmbeddingItem[],
): MultimodalEmbeddingItem[] {
  const items = Array.isArray(input) ? input : [input];
  if (items.length === 0) {
    throw invalidRequest('input must not be empty');
  }
  for (const item of items) {
    if (
      !isRecord(item) ||
      !MODALITY_KEYS.some((key) => item[key] !== undefined && item[key] !== null)
    ) {
      throw invalidRequest('each input item needs one of text/image/audio/video');
    }
  }
  return items;
}

function usesOss(contents: MultimodalEmbeddingItem[]): boolean {
  return contents.some((item) =>
    Object.values(item).some(
      (value) => isString(value) && value.startsWith('oss://'),
    ),
  );
}

export class MultimodalEmbeddings {
  #port: RequestPort;

  constructor(port: RequestPort) {
    this.#port = port;
  }

  async create(
    input: MultimodalEmbeddingCreateInput,
    options?: RequestOptions,
  ): Promise<EmbeddingResponse> {
    if (!isRecord(input) || !isString(input.model) || input.model === '') {
      throw invalidRequest('model must be a non-empty string');
    }
    const contents = contentsOf(input.input);
    const parameters: Record<string, unknown> = {};
    if (input.dimension !== undefined) parameters['dimension'] = input.dimension;
    if (input.outputType !== undefined) parameters['output_type'] = input.outputType;
    if (input.fps !== undefined) parameters['fps'] = input.fps;
    if (input.instruct !== undefined) parameters['instruct'] = input.instruct;
    if (input.enableFusion !== undefined) parameters['enable_fusion'] = input.enableFusion;
    if (input.resLevel !== undefined) parameters['res_level'] = input.resLevel;
    if (input.maxVideoFrames !== undefined) {
      parameters['max_video_frames'] = input.maxVideoFrames;
    }
    if (input.extraParameters !== undefined) {
      Object.assign(parameters, input.extraParameters);
    }
    const response = await this.#port.json(
      {
        route: 'native',
        method: 'POST',
        path: MULTIMODAL_EMBEDDING_PATH,
        headers: usesOss(contents) ? { ...OSS_RESOLVE_HEADERS } : {},
        body: { model: input.model, input: { contents }, parameters },
        responseMode: 'json',
        retryable: true,
        module: 'embeddings',
      },
      options,
    );
    return parseEmbeddingResponse(response.body, response.requestId);
  }
}