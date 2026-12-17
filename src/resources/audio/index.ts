/**
 * Audio resource tree (anchor resources/audio/__init__.py Audio).
 * This slice carries the HTTP plane: `tts.http` synthesis, the
 * customization registries (vocabularies / voices / voiceDesign) and
 * hot phrases. The WebSocket surfaces (asr, tts.websocket, realtime,
 * live) arrive with the W1/W2 transport slice.
 */
import type { RequestPort } from '../../core/request.js';
import { HttpTts } from './httpTts/index.js';
import { Vocabularies, Voices, VoiceDesign } from './customization/index.js';
import { Phrases } from './phrases/index.js';

export class Audio {
  /** `tts.http` mirrors the anchor namespace; websocket joins later. */
  readonly tts: { readonly http: HttpTts };
  readonly vocabularies: Vocabularies;
  readonly voices: Voices;
  readonly voiceDesign: VoiceDesign;
  readonly phrases: Phrases;

  constructor(port: RequestPort) {
    this.tts = { http: new HttpTts(port) };
    this.vocabularies = new Vocabularies(port);
    this.voices = new Voices(port);
    this.voiceDesign = new VoiceDesign(port);
    this.phrases = new Phrases(port);
  }
}