# Changelog

## 2.0.0-beta.0 (unreleased)

v2 首个内部验证候选，对齐 Python SDK v2.1.6（commit `7ddabcbd38229e4a6f683f00addfa8187c4bf18b`）的首切纵切：

- 新增资源化 `Client`：实例级配置快照、`client.chat.completions.create` 非流式（`Promise<ChatCompletion>`）与流式（`Promise<ChatStream>`，异步迭代、单消费者、`close()` 取消）。
- 配置解析：`apiKey` / `workspace` / `region` / `baseURL` / `timeoutMs` / `protocol`，显式值 → 新环境变量 → 旧别名 → 默认值；workspace 级 MaaS 网关与区域共享网关回退。
- 传输层：隔离 axios 适配器、keep-alive 连接池、统一截止时间（AbortSignal 合并）、只读请求限次重试与退避、SSE 增量分帧（UTF-8 跨块 / CRLF / 多行 data / 1 MiB 上限）。
- 原生协议适配：`input/parameters` 请求体、媒体消息路由、`output.choices` 规范化、流内业务错误与终止证据判定。
- 统一 `DashScopeError.kind` 错误契约（跨 CJS/ESM 判别），保留服务 `code` / `status` / `requestId` / `clientRequestId`。
- 不包含 1.x 运行时；1.x 能力面留在 `dashscope-sdk-official@1`。