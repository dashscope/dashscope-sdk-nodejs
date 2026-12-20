# DashScope Node.js SDK v2

阿里云百炼（DashScope）官方 Node.js SDK 的 v2 开发线。v2 与 Python SDK v2 的产品语义和线协议对齐，采用资源化客户端：

```ts
import { Client } from 'dashscope-sdk-official';

const client = new Client({ apiKey: process.env.DASHSCOPE_API_KEY });

const completion = await client.chat.completions.create({
  model: 'qwen-plus',
  messages: [{ role: 'user', content: '你好' }],
});
console.log(completion.choices[0]?.message.content);

const stream = await client.chat.completions.create({
  model: 'qwen-plus',
  messages: [{ role: 'user', content: '讲个笑话' }],
  stream: true,
});
for await (const chunk of stream) {
  process.stdout.write(chunk.choices[0]?.delta.content ?? '');
}
client.close();
```

## 安装

```bash
npm install dashscope-sdk-official
```

## 状态

- 稳定版 `2.1.1`（`latest`）：原生 Chat 非流式/流式、`getFinalMessage()` 流聚合、OpenAI 兼容协议（`protocol: 'openai'`）、Anthropic 兼容协议（`protocol: 'anthropic'`，含 thinking 回放与有状态流式解析）、`multimodal.chat`、`embeddings` / `multimodal.embeddings` / `rerank` / `tokenization.count` / `decision.create`；模型目录 `models.list/get`、文件目录 `files.upload/list/get/delete`、`fineTunes` / `deployments` / `embeddings.jobs` 与异步任务运行时；音频 `audio.tts`（HTTP 合成 + WebSocket 会话 + `withResponse` 响应元数据）、`audio.asr`（批量转写 + 实时识别）、`audio.realtime`（Omni/Qwen-Audio/Livetranslate）、`audio.live`（Qwen-Live）、音色/热词管理面；`apps.completions` 与 `tingwu` 离线/实时。
- `decision.create` 需配置业务空间：`new Client({ apiKey, workspace, region })`（`/systemone` 路由仅在 workspace 级 MaaS 网关提供，模型 ID `decision-model`）。
- 对齐锚点：[dashscope-sdk-python v2.1.7](https://github.com/dashscope/dashscope-sdk-python/tree/v2.1.7)；能力边界与跨语言映射见 `test/contracts/`。
- 1.x 用户请继续安装 `dashscope-sdk-official@1`；`@2` 是 breaking change，不保留 1.x 兼容导出。
- 运行时基线：Node.js `>=22`。

## English

Official Node.js SDK v2 for Alibaba Cloud Model Studio (DashScope), aligned with the DashScope Python SDK v2 wire contract. Resource-oriented client: `client.chat.completions.create` (native / OpenAI-compatible / Anthropic-compatible protocols, streaming via async iteration, `getFinalMessage()` aggregation), `multimodal.chat`, `embeddings`, `multimodal.embeddings`, `rerank`, `tokenization.count`, `decision.create` (requires a workspace-scoped gateway); the model catalog (`models.list` / `models.get`), the file catalog (`files.upload` / `list` / `get` / `delete`), `fineTunes` / `deployments` / `embeddings.jobs` with the async-task runtime; the audio family (`audio.tts` HTTP synthesis and websocket sessions, `audio.asr` batch transcription and realtime recognition, `audio.realtime` Omni/Qwen-Audio/Livetranslate, `audio.live` Qwen-Live, voice and hot-phrase management); `apps.completions` and `tingwu` offline/realtime. Requires Node.js `>=22`. Upgrading from 1.x is a breaking change — stay on `dashscope-sdk-official@1` for the legacy API surface. See `test/contracts/` for the capability matrix and cross-language mapping.

## 开发

```bash
npm install
npm run lint && npm run typecheck && npm run build && npm test
```

跨语言映射与契约登记见 `test/contracts/`。