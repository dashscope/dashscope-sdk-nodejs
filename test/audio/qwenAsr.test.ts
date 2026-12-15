import { ok, rejects, strictEqual } from 'assert';
import nock from 'nock';
import { Configuration, DashscopeApi, QwenTranscription } from '../../src/index';
import { MOCK_HTTP_ORIGIN, testDashscopeConfig, useLiveApi } from '../helpers/mockConfig';

describe('QwenTranscription (qwen_asr)', function() {

  const createPath = '/api/v1/services/audio/asr/transcription';
  let api: DashscopeApi;

  before(function() {
    api = new DashscopeApi(new Configuration(testDashscopeConfig()));
  });

  it('asyncCall sends single file_url with async header', async function() {
    if (useLiveApi()) this.skip();
    let body: Record<string, unknown> | undefined;
    nock(MOCK_HTTP_ORIGIN)
      .post(createPath, (b) => { body = b; return true; })
      .matchHeader('X-DashScope-Async', 'enable')
      .reply(200, {
        output: { task_id: 'qwen-asr-task-1', task_status: 'PENDING' },
        request_id: 'qwen-asr-create-1',
      });
    const svc = new QwenTranscription(new Configuration(testDashscopeConfig()));
    const result = await svc.asyncCall({
      model: 'qwen3-asr-flash-filetrans',
      file_url: 'https://example.com/test.wav',
      language: 'zh',
    });
    strictEqual(result.output.task_id, 'qwen-asr-task-1');
    strictEqual((body!.input as Record<string, unknown>).file_url, 'https://example.com/test.wav');
    strictEqual((body!.parameters as Record<string, unknown>).language, 'zh');
    strictEqual(body!.model, 'qwen3-asr-flash-filetrans');
    nock.cleanAll();
  });

  it('call submits and polls until SUCCEEDED', async function() {
    if (!useLiveApi()) {
      nock(MOCK_HTTP_ORIGIN)
        .post(createPath)
        .reply(200, {
          output: { task_id: 'qwen-asr-task-2' },
          request_id: 'qwen-asr-create-2',
        });
      nock(MOCK_HTTP_ORIGIN)
        .get('/api/v1/tasks/qwen-asr-task-2')
        .reply(200, {
          output: { task_status: 'SUCCEEDED', transcription: 'hello qwen' },
          request_id: 'qwen-asr-poll-2',
        });
    }
    const result = await api.createQwenTranscription({
      model: 'qwen3-asr-flash-filetrans',
      file_url: 'https://example.com/test.wav',
    });
    ok(result.output?.task_status === 'SUCCEEDED');
  });

  it('wait_timeout returns timeout response', async function() {
    if (useLiveApi()) this.skip();
    nock(MOCK_HTTP_ORIGIN)
      .post(createPath)
      .reply(200, {
        output: { task_id: 'qwen-asr-task-3' },
        request_id: 'qwen-asr-create-3',
      });
    nock(MOCK_HTTP_ORIGIN)
      .persist()
      .get('/api/v1/tasks/qwen-asr-task-3')
      .reply(200, {
        output: { task_status: 'RUNNING' },
        request_id: 'qwen-asr-poll-3',
      });
    const result = await api.createQwenTranscription({
      model: 'qwen3-asr-flash-filetrans',
      file_url: 'https://example.com/test.wav',
      wait_timeout: 1,
    });
    strictEqual(result.code, 'WaitTaskTimeout');
    nock.cleanAll();
  });

  it('requires model and file_url', async function() {
    const svc = new QwenTranscription(new Configuration(testDashscopeConfig()));
    await rejects(() => svc.asyncCall({ model: '', file_url: 'https://example.com/a.wav' }));
    await rejects(() => svc.asyncCall({ model: 'qwen3-asr-flash-filetrans', file_url: '' }));
  });
});