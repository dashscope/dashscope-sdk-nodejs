/**
 * The v2 Client: one instance owns one HTTP transport (keep-alive pool,
 * lifecycle signal). Importing this module has no network or credential
 * side effects; configuration resolves eagerly and fails fast.
 */
import type { ClientOptions } from './config/options.js';
import { resolveConfig } from './config/resolve.js';
import { HttpClient } from './transport/http/httpClient.js';
import { WsTransport } from './transport/ws/index.js';
import type { ChatProtocol } from './protocols/protocol.js';
import { nativeProtocol } from './protocols/native/codec.js';
import { openaiProtocol } from './protocols/openai/codec.js';
import { anthropicProtocol } from './protocols/anthropic/codec.js';
import { Chat } from './resources/chat/index.js';
import { Multimodal } from './resources/multimodal/index.js';
import { Embeddings } from './resources/embeddings/index.js';
import { Rerank } from './resources/rerank/index.js';
import { Tokenization } from './resources/tokenization/index.js';
import { Decision } from './resources/decision/index.js';
import { Models } from './resources/models/index.js';
import { Files } from './resources/files/index.js';
import { FineTunes } from './resources/fineTunes/index.js';
import { Deployments } from './resources/deployments/index.js';
import { Audio } from './resources/audio/index.js';
import { Apps } from './resources/apps/index.js';
import { TingWu } from './resources/tingwu/index.js';

export class Client {
  readonly chat: Chat;
  readonly multimodal: Multimodal;
  readonly embeddings: Embeddings;
  readonly rerank: Rerank;
  readonly tokenization: Tokenization;
  readonly decision: Decision;
  readonly models: Models;
  readonly files: Files;
  readonly fineTunes: FineTunes;
  readonly deployments: Deployments;
  readonly audio: Audio;
  readonly apps: Apps;
  readonly tingwu: TingWu;
  #http: HttpClient;
  #ws: WsTransport;

  constructor(options: ClientOptions = {}) {
    const config = resolveConfig(options);
    this.#http = new HttpClient(config);
    this.#ws = new WsTransport(config);
    const protocol: ChatProtocol =
      config.protocol === 'openai'
        ? openaiProtocol
        : config.protocol === 'anthropic'
          ? anthropicProtocol
          : nativeProtocol;
    this.chat = new Chat(this.#http, protocol);
    this.multimodal = new Multimodal(this.#http, protocol);
    this.embeddings = new Embeddings(this.#http);
    this.rerank = new Rerank(this.#http);
    this.tokenization = new Tokenization(this.#http);
    this.decision = new Decision(this.#http);
    this.models = new Models(this.#http);
    this.files = new Files(this.#http);
    this.fineTunes = new FineTunes(this.#http);
    this.deployments = new Deployments(this.#http);
    this.audio = new Audio(this.#http, this.#ws, this.#ws);
    this.apps = new Apps(this.#http);
    this.tingwu = new TingWu(this.#http, this.#ws);
  }

  /**
   * Abort in-flight work and release pooled connections. Idempotent;
   * calls afterwards are rejected locally with kind `closed`.
   */
  close(): void {
    this.#http.close();
    this.#ws.close();
  }
}