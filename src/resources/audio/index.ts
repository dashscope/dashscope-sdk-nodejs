/**
 * Audio resource tree (anchor resources/audio/__init__.py Audio).
 * `asr` carries batch transcription (transcribe/jobs) and the realtime
 * recognition session; `tts` carries both planes: HTTP synthesis
 * (`tts.http`) and the duplex websocket session
 * (connect/stream/synthesize), the Omni/Qwen-Audio/Livetranslate
 * `realtime` sessions, the customization registries (vocabularies /
 * voices / voiceDesign) and hot phrases. The Qwen-Live surface arrives
 * with the last W2 sub-slice.
 */
import type { RequestPort } from '../../core/request.js';
import type { WsPort, WsRawPort } from '../../core/ws.js';
import { Asr } from './asr/index.js';
import { Tts } from './tts/index.js';
import { Realtime } from './realtime/index.js';
import { Vocabularies, Voices, VoiceDesign } from './customization/index.js';
import { Phrases } from './phrases/index.js';

export class Audio {
  readonly asr: Asr;
  readonly tts: Tts;
  readonly realtime: Realtime;
  readonly vocabularies: Vocabularies;
  readonly voices: Voices;
  readonly voiceDesign: VoiceDesign;
  readonly phrases: Phrases;

  constructor(port: RequestPort, ws: WsPort, raw: WsRawPort) {
    this.asr = new Asr(port, ws);
    this.tts = new Tts(port, ws);
    this.realtime = new Realtime(raw);
    this.vocabularies = new Vocabularies(port);
    this.voices = new Voices(port);
    this.voiceDesign = new VoiceDesign(port);
    this.phrases = new Phrases(port);
  }
}