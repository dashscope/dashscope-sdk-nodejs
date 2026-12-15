/**
 * The v2 Client: one instance owns one HTTP transport (keep-alive pool,
 * lifecycle signal). Importing this module has no network or credential
 * side effects; configuration resolves eagerly and fails fast.
 */
import type { ClientOptions } from './config/options.js';
import { resolveConfig } from './config/resolve.js';
import { HttpClient } from './transport/http/httpClient.js';
import { Chat } from './resources/chat/index.js';

export class Client {
  readonly chat: Chat;
  #http: HttpClient;

  constructor(options: ClientOptions = {}) {
    const config = resolveConfig(options);
    this.#http = new HttpClient(config);
    this.chat = new Chat(this.#http);
  }

  /**
   * Abort in-flight work and release pooled connections. Idempotent;
   * calls afterwards are rejected locally with kind `closed`.
   */
  close(): void {
    this.#http.close();
  }
}