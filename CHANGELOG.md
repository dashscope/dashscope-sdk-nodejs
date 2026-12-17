# Changelog

## 2.0.0 - 2026-12-17

首个 v2 稳定版（GA），对齐 Python SDK v2.1.6（commit `7ddabcbd38229e4a6f683f00addfa8187c4bf18b`）。交付核心推理六资源：`chat.completions`（native/openai 双协议、非流/流/`getFinalMessage` 聚合）、`multimodal.chat`、`embeddings`、`multimodal.embeddings`、`rerank`、`tokenization.count`、`decision.create`。

### 验证

- 202 项契约/单元测试全通过；真实 tarball 在 Node 22.0.0 与 24.16.0 干净消费者验真（CJS/ESM 双入口、TS NodeNext 双声明、无 1.x 运行时、import 无网络/凭据副作用）。
- 六资源真实主路径冒烟全部通过（2026-12-17）：chat 家族含聚合/提前关闭/取消，openai 协议含 usage，多模态图+文，embeddings 批量，rerank 排序，tokenization 计数；decision 经 workspace 级 MaaS 网关验真（模型 `decision-model`）。行为契约（错误信封/取消/超时/流单消费者/close 生命周期）17 项实测通过。

### 迁移与兼容边界

- `@2` 是 breaking change：包根入口即 v2，无 `/v2` 子路径、无 1.x 兼容导出（`BaseApi`/`Configuration`/`GenerationResult` 一律不引入）。1.x 能力面保留在 `dashscope-sdk-official@1`，其 Node `>=18` 承诺不变；已锁定 1.x 的应用需显式换版升级。
- 运行时基线 Node.js `>=22`；超时单位为毫秒 `timeoutMs`（默认 300000），不读 TOML/key 文件与秒单位环境变量。
- `decision.create` 需配置 `workspace`（`/systemone` 路由仅在 workspace 级 MaaS 网关提供），模型 ID 为 `decision-model`。
- anthropic 协议、audio/files/models/fine-tunes 等其余资源、WebSocket 与批量 job 不在本版范围（见 `test/contracts/` 契约登记）。

## 2.0.0-beta.0 - 2026-12-16

v2 首个公开 beta 候选，对齐 Python SDK v2.1.6（commit `7ddabcbd38229e4a6f683f00addfa8187c4bf18b`）的首切纵切与 GA 扩展切片。

### Chat

- 资源化 `Client`：实例级配置快照、`client.chat.completions.create` 非流式（`Promise<ChatCompletion>`）与流式（`Promise<ChatStream>`，异步迭代、单消费者、`close()` 取消）。
- `getFinalMessage()` 流聚合：按候选拼接 content/reasoning/工具参数，覆盖多候选、usage 与分片 tool_calls；未迭代独占消费、并发共享、活动中拒绝、失败/提前关闭不产出伪完整结果。
- `incrementalOutput` 三态规则：`false` 时客户端合并且线协议强制增量（防双重合并）；tts/omni/qwen-deep-research 等服务端累积模型豁免；escape hatch 冲突显式覆盖。
- OpenAI 兼容协议：`protocol: 'openai'` 走 compatible-mode 根，delta 语义、`stream_options.include_usage`、usage 规范化；自定义网关经显式 `protocolBaseURL`，不猜路径。
- `client.multimodal.chat.create`：native 强制 multimodal 端点、媒体输入与 `extraInput`；openai 协议等同 chat.completions。

### 推理资源

- `client.embeddings.create`：文本批量 embedding，`text_type`/`dimension`/`output_type`/`instruct`。
- `client.multimodal.embeddings.create`：多模态 contents，`oss://` 资源解析头。
- `client.rerank.create`：query/documents 重排，`top_n`/`return_documents`/`instruct`。
- `client.tokenization.count`：服务端 token 计数（prompt 或 messages）。
- `client.decision.create`：compatible 路由专属 `/systemone`，choice/noul/score 题型本地校验。

### 配置与传输

- 配置解析：`apiKey` / `workspace` / `region` / `baseURL` / `protocol` / `protocolBaseURL` / `timeoutMs`，显式值 → 新环境变量 → 旧别名 → 默认值；workspace 级 MaaS 网关与区域共享网关回退（一次性提示）。
- 传输层：隔离 axios 适配器、keep-alive 连接池、统一截止时间（AbortSignal 合并）、只读请求限次重试与退避（尊重 Retry-After）、SSE 增量分帧（UTF-8 跨块 / CRLF / 多行 data / 1 MiB 上限）。
- 原生协议适配：`input/parameters` 请求体、媒体消息路由、`output.choices` 规范化、流内业务错误与终止证据判定。
- 统一 `DashScopeError.kind` 错误契约（跨 CJS/ESM 判别），保留服务 `code` / `status` / `requestId` / `clientRequestId`；业务 code 接受字符串与数字。

### 迁移与兼容边界

- 不包含 1.x 运行时；1.x 能力面留在 `dashscope-sdk-official@1`，`latest` 在 GA 审批前保持 1.x。
- `@2` 是 breaking change：包根入口即 v2，无 `/v2` 子路径、无 1.x 兼容导出（`BaseApi`/`Configuration`/`GenerationResult` 一律不引入）。
- 运行时基线 Node.js `>=22`（1.x 的 `>=18` 承诺不变）；超时单位为毫秒 `timeoutMs`，不读秒单位环境变量与 TOML/key 文件。
- beta 经 `@next` 分发；anthropic 协议、audio/files/models 等其余资源、WebSocket 与批量 job 不在本候选范围（见 `test/contracts/` 契约登记）。