/**
 * Voice clone / enrollment service for CosyVoice v2
 * (Python `audio.tts_v2.VoiceEnrollmentService` parity).
 */
import BaseApi from '../../common/baseApi';
import Configuration from '../../configuration';
import { HTTP_STATUS_OK } from '../../common/consts';

export class VoiceEnrollmentException extends Error {
  requestId: string;
  statusCode: number;
  code: string;

  constructor(requestId: string, statusCode: number, code: string, errorMessage: string) {
    super(errorMessage);
    this.name = 'VoiceEnrollmentException';
    this.requestId = requestId;
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface CreateVoiceOptions {
  /** TTS model version for the cloned voice, e.g. `cosyvoice-v2`. */
  target_model: string;
  /** Custom voice prefix: digits and lowercase letters, less than 10 characters. */
  prefix: string;
  /** Audio file URL for voice cloning. */
  url: string;
  /** Target languages for the cloned voice. */
  language_hints?: string[];
  /** Max prompt audio length (seconds) after preprocessing. Default is 10s. */
  max_prompt_audio_length?: number;
  /** Additional input fields, passed through verbatim. */
  [key: string]: unknown;
}

export interface ListVoicesOptions {
  prefix?: string;
  page_index?: number;
  page_size?: number;
}

class VoiceEnrollment extends BaseApi {
  protected service = 'services/audio/tts/customization';
  protected sdkModule = 'audio';

  private model = 'voice-enrollment';
  private lastRequestId: string | null = null;

  constructor(configuration: Configuration, model?: string) {
    super(configuration);
    if (model) this.model = model;
  }

  private async callWithInput(input: Record<string, unknown>) {
    const result = await this.request({
      method: 'post',
      data: {
        model: this.model,
        input,
      },
    });
    const status = result.status ?? result.data?.status;
    const data = result.data || {};
    this.lastRequestId = data.request_id || null;
    if (status === HTTP_STATUS_OK) {
      return data;
    }
    throw new VoiceEnrollmentException(
      data.request_id || '',
      status || -1,
      data.code || '',
      data.message || 'Unknown error',
    );
  }

  /** Create a new cloned voice; resolves with the `voice_id`. */
  async createVoice(options: CreateVoiceOptions): Promise<string> {
    const { target_model, prefix, url, language_hints, max_prompt_audio_length, ...rest } = options;
    if (!target_model) throw new Error('target_model is required!');
    if (!prefix) throw new Error('prefix is required!');
    if (!url) throw new Error('url is required!');
    const input: Record<string, unknown> = {
      action: 'create_voice',
      target_model,
      prefix,
      url,
      ...rest,
    };
    if (language_hints !== undefined && language_hints !== null) input.language_hints = language_hints;
    if (max_prompt_audio_length !== undefined && max_prompt_audio_length !== null) {
      input.max_prompt_audio_length = max_prompt_audio_length;
    }
    const data = await this.callWithInput(input);
    return data.output?.voice_id;
  }

  /** List created voices (id, creation/modification time, status). */
  async listVoices(options: ListVoicesOptions = {}): Promise<Array<Record<string, unknown>>> {
    const { prefix, page_index = 0, page_size = 10 } = options;
    const input: Record<string, unknown> = {
      action: 'list_voice',
      page_index,
      page_size,
    };
    if (prefix) input.prefix = prefix;
    const data = await this.callWithInput(input);
    return data.output?.voice_list;
  }

  /** Query voice details by id. */
  async queryVoice(voiceId: string): Promise<Record<string, unknown>> {
    if (!voiceId) throw new Error('voice_id is required!');
    const data = await this.callWithInput({
      action: 'query_voice',
      voice_id: voiceId,
    });
    return data.output;
  }

  /** Update the cloning audio of a voice. */
  async updateVoice(voiceId: string, url: string): Promise<void> {
    if (!voiceId) throw new Error('voice_id is required!');
    if (!url) throw new Error('url is required!');
    await this.callWithInput({
      action: 'update_voice',
      voice_id: voiceId,
      url,
    });
  }

  /** Delete a voice by id. */
  async deleteVoice(voiceId: string): Promise<void> {
    if (!voiceId) throw new Error('voice_id is required!');
    await this.callWithInput({
      action: 'delete_voice',
      voice_id: voiceId,
    });
  }

  getLastRequestId(): string | null {
    return this.lastRequestId;
  }
}

export default VoiceEnrollment;