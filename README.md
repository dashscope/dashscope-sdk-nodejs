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

## 状态

- 当前为 `2.0.0-beta` 验证线，经 `dashscope-sdk-official@next` 分发：原生 Chat 非流式/流式、`getFinalMessage()` 流聚合、OpenAI 兼容协议（`protocol: 'openai'`）、`multimodal.chat`、`embeddings` / `multimodal.embeddings` / `rerank` / `tokenization.count` / `decision.create`。
- 对齐锚点：[dashscope-sdk-python v2.1.6](https://github.com/dashscope/dashscope-sdk-python/tree/v2.1.6)；能力边界与跨语言映射见 `test/contracts/`。
- 1.x 用户请继续安装 `dashscope-sdk-official@1`；`@2` 是 breaking change，不保留 1.x 兼容导出。
- 运行时基线：Node.js `>=22`。

## 开发

```bash
npm install
npm run lint && npm run typecheck && npm run build && npm test
```

跨语言映射与契约登记见 `test/contracts/`。