# Changelog

## 2.1.1 - 2026-12-20

对齐 Python SDK v2.1.7（tag `v2.1.7`）的同步版：job 事件流分帧修复、TTS 响应元数据表面、decision 模型常量。相对 2.1.0 无破坏性变更。

### 修复

- job 事件 SSE（`fineTunes/deployments.streamEvents` 与 apps 流共享解码器）：空行重置 error/status 标志，标志不再跨帧泄漏；`event` 值精确匹配 `error`（含 SSE 可选单空格 `event: error`），`event:errorish` 等前缀形态不再误判为错误帧，其他 event 值清除错误标志。

### 音频

- `audio.tts` 响应元数据：`SynthesisSession.taskId/requestId`（close 后仍可读）；`synthesize/stream` 支持 `withResponse: true`——synthesize 返回 `SynthesisResult`（audio + taskId/requestId/firstPackageDelay/usage/lastResponse），stream 返回 `SynthesisStream`（首次迭代才连接、close 后指标保留、close() 可中断阻塞中的读取、提前 break 自动释放）；缺省行为不变。包根导出 `SynthesisStream`/`SynthesisResult`/`TtsCallInput`。

### 决策

- 包根导出 `DECISION_MODEL` 常量（`'decision-model'`，System One 端点的规范模型 ID）。

### 验证

- 772 项契约/单元测试全通过；TTS withResponse 经真实 socket 验真（连接关闭后指标保留）。

## 2.1.0 - 2026-12-19

对齐 Python SDK v2.1.6（tag `v2.1.6`，commit `7ddabcbd38229e4a6f683f00addfa8187c4bf18b`）的能力扩展版：在 GA 六资源之上交付 anthropic 兼容协议、资源目录与管理面、音频全家族（HTTP + WebSocket）、apps/tingwu 与异步任务运行时。相对 2.0.0 无破坏性变更。

### 协议

- Anthropic 兼容协议（`protocol: 'anthropic'`，`/apps/anthropic/v1/messages`）：system 拆分与 cache_control、tool_use/tool_result 翻译、thinking 回放（reasoningBlocks verbatim 优先）、max_tokens 缺省 4096、stop_reason 映射；流式 per-stream 有状态解析（content_block 累积、usage 跨事件 merge、并发流隔离）。非 native 协议 + 自定义网关需显式 `protocolBaseURL`。

### 资源目录与管理面

- `models.list` / `models.get`：provider 客户端过滤（大小写不敏感）、Model.NotExist 保留服务器 200 事实、分页遍历。
- `files.upload` / `list` / `get` / `delete`：缓冲 multipart 上传（重试重发全量）、fine-tune jsonl 本地门禁。
- `fineTunes` / `deployments`：create/get/list/delete、logs、`streamEvents` 事件流、deployments.scale；wait 毫秒单位与指数退避。
- `embeddings.jobs`：text-embedding 批量服务（create/fetch/cancel/list/wait）。
- 异步任务运行时：统一 Job/JobList 快照、wait（AbortSignal 可取消、UNKNOWN 终态）、分页遍历（nextPage/iterPages/asyncIterator）。

### 音频（HTTP）

- `audio.httpTts.synthesize` / `stream`：qwen-audio-/qwen-tts 路由、SSE 分帧、base64 严格解码、错误帧分类。
- `audio.customization`：vocabularies / voices / voiceDesign 管理面；`audio.phrases` 热词编译与管理。

### 应用与听悟

- `apps.completions.create`：非流/流（line-based SSE）；`tingwu.call` 离线转写与 `tingwu.realtime` 实时会话。

### WebSocket

- WS 传输基础：duplex 会话（run/continue/finish/cancel 幂等）、有界 1024 帧队列、读空闲超时、AbortSignal 取消、workspace 级 WS 端点推导；新增运行时依赖 `ws`。
- `audio.tts` SynthesisSession：流式合成会话（events/audioChunks、usage/lastResponse/firstPackageDelay 指标）。
- `audio.asr`：批量转写（transcribe/wait）与实时识别 Recognition（sendAudioFrame/updateContext）。
- `audio.realtime`：Omni/Qwen-Audio/Livetranslate 五协议 raw 会话（builder 参数矩阵、recoverable/fatal 错误分层）。
- `audio.live`：Qwen-Live 会话（session 生命周期、delegation 三模式、音频/指令/思考/评论追加、函数回传、cancel 立即 abort）；28 个 EVENT_* 常量包根导出。

### 验证

- 749 项契约/单元测试全通过；每切片经独立代码评审闭环，锚点逐分支核验；制品验真（CJS/ESM 双入口、版本一致性）通过。
- 真实网关冒烟（2026-12-19）全部通过：chat 非流/流、embeddings 批量、多模态向量、rerank 排序、tokenization 计数、decision（workspace 网关）、models.list/get、files 上传/列表/查询/删除全生命周期、fineTunes/deployments 列表、embeddings.jobs 任务面、audio.tts.http 合成与 SSE 流式（qwen3-tts-flash）、anthropic 协议非流。WS 会话面（tts/asr/realtime/live）与 apps/tingwu 的真实证据随后续版本补。

### 能力边界

- images/videos 等其余资源、共享连接 WsConnection/WsTask 多任务复用、websocketBaseURL 选项延后（见 `test/contracts/` deferred 登记）；devkit/AgentStudio/1.x 兼容面不迁入。
- 运行时基线 Node.js `>=22` 不变；`decision.create` 仍需 workspace 级网关与 `decision-model`。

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