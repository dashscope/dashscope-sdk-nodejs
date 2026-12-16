/**
 * Multimodal resource container: `client.multimodal.chat` /
 * `client.multimodal.embeddings` (anchor resources/multimodal/__init__).
 */
import type { RequestPort } from '../../core/request.js';
import type { ChatProtocol } from '../../protocols/protocol.js';
import { nativeProtocol } from '../../protocols/native/codec.js';
import { MultimodalChat } from './chat.js';
import { MultimodalEmbeddings } from './embeddings.js';

export class Multimodal {
  readonly chat: MultimodalChat;
  readonly embeddings: MultimodalEmbeddings;

  constructor(port: RequestPort, protocol: ChatProtocol = nativeProtocol) {
    this.chat = new MultimodalChat(port, protocol);
    this.embeddings = new MultimodalEmbeddings(port);
  }
}