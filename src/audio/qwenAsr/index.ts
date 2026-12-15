/**
 * Qwen file transcription over async HTTP task (Python `audio.qwen_asr.QwenTranscription` parity).
 * Same service path as `Transcription`, but the input carries a single `file_url`.
 */
import BaseApi from '../../common/baseApi';
import { waitForTask } from '../../common/asyncTask';
import { QwenTranscriptionOptions } from '../../types';

class QwenTranscription extends BaseApi {

  protected service = 'services/audio/asr/transcription';
  protected sdkModule = 'audio';

  async fetch(taskId: string) {
    const result = await this.request({
      service: 'tasks',
      api: taskId,
      method: 'get',
      sdkModule: 'tasks',
      headers: {
        'X-DashScope-Async': 'enable',
      },
    });
    return result.data;
  }

  async asyncCall(options: QwenTranscriptionOptions) {
    const { model, file_url, ...rest } = options;
    if (!model) throw new Error('model is required!');
    if (!file_url) throw new Error('file_url is required!');
    const parameters: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(rest)) {
      if (v !== null && v !== undefined) parameters[k] = v;
    }
    const result = await this.request({
      method: 'post',
      headers: {
        'X-DashScope-Async': 'enable',
      },
      data: {
        model,
        parameters,
        input: { file_url },
      },
    });
    return result.data;
  }

  /** Poll the task until it reaches a terminal status. */
  async wait(taskId: string, waitTimeout?: number) {
    const taskOpts = typeof waitTimeout === 'number' ? { waitTimeout } : undefined;
    return waitForTask({ output: { task_id: taskId } }, (id) => this.fetch(id), taskOpts);
  }

  async call(options: QwenTranscriptionOptions) {
    const { wait_timeout, ...callOptions } = options;
    const createResult = await this.asyncCall(callOptions as QwenTranscriptionOptions);
    const taskOpts = typeof wait_timeout === 'number' ? { waitTimeout: wait_timeout } : undefined;
    return waitForTask(createResult, (taskId) => this.fetch(taskId), taskOpts);
  }
}

export default QwenTranscription;