/**
 * G2 real-API smoke test against the built artifact (lib/index.mjs).
 * Requires DASHSCOPE_API_KEY in the environment, e.g.:
 *   node --env-file=../dashscope-sdk-nodejs/.env scripts/smoke.mjs
 * Never prints credentials; only request ids and model output.
 */
import assert from 'node:assert/strict';
import { Client, isDashScopeError } from '../lib/index.mjs';

const apiKey = process.env.DASHSCOPE_API_KEY;
if (!apiKey) {
  console.error('missing DASHSCOPE_API_KEY');
  process.exit(1);
}

const client = new Client({ apiKey });
const prompt = 'Reply with exactly: OK';

try {
  // Non-streaming.
  const completion = await client.chat.completions.create({
    model: 'qwen-plus',
    messages: [{ role: 'user', content: prompt }],
    maxTokens: 16,
  });
  assert.ok(completion.requestId, 'requestId present');
  assert.ok(completion.choices.length > 0, 'choices present');
  assert.ok(completion.usage, 'usage present');
  const text = completion.choices[0].message.content ?? '';
  console.log(`[non-stream] requestId=${completion.requestId} finish=${completion.choices[0].finishReason} content=${JSON.stringify(text)} tokens=${completion.usage.totalTokens}`);

  // Space the two calls out to stay inside per-window rate quotas.
  await new Promise((resolve) => setTimeout(resolve, 5000));

  // Streaming.
  const stream = await client.chat.completions.create({
    model: 'qwen-plus',
    messages: [{ role: 'user', content: prompt }],
    maxTokens: 16,
    stream: true,
  });
  let assembled = '';
  let chunks = 0;
  let finish;
  let streamRequestId;
  for await (const chunk of stream) {
    chunks += 1;
    streamRequestId ??= chunk.requestId;
    assembled += chunk.choices[0]?.delta.content ?? '';
    finish = chunk.choices[0]?.finishReason ?? finish;
  }
  assert.ok(chunks > 0, 'received chunks');
  assert.ok(finish && finish !== 'null', `terminal finish_reason: ${finish}`);
  console.log(`[stream] requestId=${streamRequestId} chunks=${chunks} finish=${finish} content=${JSON.stringify(assembled)}`);

  console.log('G2 smoke test passed');
} catch (err) {
  if (isDashScopeError(err)) {
    console.error(`smoke failed: kind=${err.kind} code=${err.code} status=${err.status} requestId=${err.requestId} message=${err.message}`);
    if (err.body !== undefined) {
      console.error('error body:', JSON.stringify(err.body).slice(0, 500));
    }
  } else {
    console.error('smoke failed:', err);
  }
  process.exitCode = 1;
} finally {
  client.close();
}