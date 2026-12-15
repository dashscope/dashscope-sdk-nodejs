# v2 首切契约映射登记

锚点：dashscope-sdk-python **v2.1.6**（commit `7ddabcbd38229e4a6f683f00addfa8187c4bf18b`）。
指引：`NODE_SDK_V2_IMPLEMENTATION.md`（仓库外，不随包发布）。

状态口径：
- **verified** — 已实现且有测试/fixture 对照锚点语义
- **intentional-difference** — 有意偏离锚点，按 Node 指引或 Node 生态收紧
- **deferred** — 延后到 GA 或后续切片
- **blocked** — 被外部条件阻塞
- **out-of-scope** — 首切明确不做

## verified

| 契约 | 锚点参照 | Node 实现 | 测试 |
| --- | --- | --- | --- |
| native Chat 路径与 body（input/parameters、result_format=message、流式 incremental_output=true、X-DashScope-SSE） | protocols/native.py | src/protocols/native/codec.ts | test/protocols/nativeCodec.test.ts |
| 媒体 parts 路由 multimodal 端点；纯文本 parts 留在文本端点 | resources/chat/completions.py | codec.ts hasMediaParts | nativeCodec / chat.test.ts |
| part 翻译（text/image/audio data URI/video frames、min/max_pixels、fps、cache_control） | protocols/native.py _translate_part | codec.ts translatePart | nativeCodec.test.ts |
| 响应解析（output.choices、message→delta、output.text 兜底、list content 文本拼接+媒体分离、usage 三计数+额外键透传、search_info） | types/completions.py | codec.ts parseCompletion/parseChunk | nativeCodec.test.ts + fixtures/native/*.json |
| HTTP 200 业务拒绝与流内错误帧 → service（保留 code/request_id） | errors.py response_error | codec.ts assertNoBusinessError | nativeCodec / chat.test.ts |
| SSE 分帧（增量 UTF-8、CRLF/CR、多行 data、注释、跨块、单事件 1MiB、只分帧不解释 JSON） | transport/sse.py | src/transport/sse/decoder.ts | test/transport/sse.test.ts |
| 重试退避（0.5s 初始 ×2、8s 上限、0..25% 上行抖动、retry-after-ms 优先、秒/HTTP-date、上限 8s、预算不足不补发）；重放仅限短暂连接故障（网络 code 白名单 + socket hang up）与 connect 阶段超时，持久性故障不重试 | transport/_retry.py | src/transport/http/retry.ts | test/transport/retry.test.ts |
| 识别头三件套（node-sdk/{ver}/{module}2、进程级 session、每逻辑请求 uuid 重试复用、DASHSCOPE_DISABLE_SDK_HEADERS 全关） | transport/_ident.py | src/transport/http/ident.ts | test/transport/ident.test.ts |
| 端点规则（workspace MaaS 网关、六 region、legacy 回退映射、一次性提示、海外不误发北京） | _config.py | src/config/endpoints.ts | test/config/resolve.test.ts |
| 配置优先级（显式→新 env→旧别名→默认；空 env 视为未设；非法值即报错） | _config.py _pick | src/config/resolve.ts | resolve.test.ts |
| 自定义网关（HTTPS、禁 userinfo/query/fragment、保留服务前缀、显式 apiKey、不继承 env key/workspace） | 指引 §4 | resolve.ts / endpoints.ts | resolve.test.ts |
| 统一错误 kind 体系 + brand 判别（跨 CJS/ESM 不用 instanceof） | errors.py | src/core/errors.ts | test/core/errors.test.ts |
| 传输（统一 deadline、connect 5s、非 2xx 传输报告、错误体 64KiB 只读一次、禁重定向、路径不越前缀、auth 头不可覆盖、close 幂等/在途取消） | transport/http.py + 指引 §4 | src/transport/http/httpClient.ts | test/transport/httpClient.test.ts |
| ChatStream 单消费者（拒绝并发 iterator/next、close 立即取消、首次终止原因生效、终止需 finish_reason 证据） | 指引 §4 | src/resources/chat/stream.ts | test/resources/chat.test.ts |
| create 重载（缺省/false→ChatCompletion、字面量 true→ChatStream、动态布尔→联合；流 Promise 在状态校验后交付） | 指引 §4 | src/resources/chat/index.ts | chat.test.ts + integration/client.test.ts 类型契约 |
| Chat POST 不自动重放 | 指引 §4 | RequestSpec.retryable=false | chat.test.ts |
| 双格式 tarball、干净消费者 require/import、版本一致、import 无副作用（G1） | 指引 G1 | scripts/verify-artifact.mjs | Node 22.0.0 与 24.16.0 实测通过 |
| G2 真实冒烟（qwen-plus 非流 + 流，legacy 共享网关，finish=stop，requestId 正常） | 指引 G2 | scripts/smoke.mjs | 2026-12-15 实测通过：非流 requestId=b9bc8977-170a-9be8-bfca-34bfd756f897，流 requestId=ad2827f9-6350-91f4-8d02-fbbd3f7c53a3 |

分层例外登记：`resources/chat/stream.ts` 直接消费 `transport/sse/decoder.ts`。decoder 是纯分帧函数（仅依赖 core，不触碰 axios/agent），不破坏「资源不导入传输实现」的意图；SSE 分帧纳入注入端口的改造留待后续切片。

## intentional-difference

| 项 | 锚点行为 | Node 行为 | 依据 |
| --- | --- | --- | --- |
| 重试状态集 | {408,409,429,500,502,503,504} + x-should-retry 覆盖 | {408,429,500,502,503,504}，无覆盖头 | 指引 §4 明确限定 |
| 错误体超限 | 抛 INVALID_RESPONSE | 截断至 64KiB 只读一次 | 指引 §4 |
| 流终止 | EOF 即结束 | EOF/[DONE] 无 finish_reason 证据 → protocol 错误；字符串 "null" 不算证据 | 指引 §4「不把任意 EOF 当成功」，Node 收紧 |
| 非 2xx 错误分类 | 按 status/code 映射具体错误子类 | 统一 kind:http，保留 code/status/requestId/body/headers | Node 统一 kind 契约；判别用 kind 不用子类 |
| workspace 校验 | 不校验 | DNS label 白名单（字母/数字/连字符） | 防 origin 注入，Node 收紧 |
| 超时单位 | 秒（DASHSCOPE_TIMEOUT） | 毫秒 timeoutMs，不读秒单位 env | 指引 §4 |
| 配置来源 | TOML + key 文件 + settings facade | 仅显式值与环境变量 | 指引 §4「不读 TOML、key 文件」 |
| 自定义网关 key | env key 可用 | 必须显式 apiKey（env 配置 baseURL 同样要求） | 指引 §4「不继承环境 key」 |

## deferred（GA / 后续切片）

- `getFinalMessage` 流聚合（按 choice.index 累积 content/reasoning/tool_calls）
- `incrementalOutput=false` 的客户端合并与服务端支持模型探测（_SERVER_SIDE_MODELS）
- openai / anthropic 兼容协议与 protocolBaseURL
- 其余资源（embeddings、audio、files、finetune、models、threads/assistants 等）
- WebSocket 传输（wss 网关、realtime/inference 路径）
- strictValidation 模式与 settings 全局 facade
- 错误码离线诊断（devkit.diagnosis）

## out-of-scope（首切明确不做）

- 通用 raw 请求逃生舱、第三方连接池注入
- 1.x 兼容表面（BaseApi/Configuration/GenerationResult 一律不引入）
- /v2 子路径导出（包根入口即 v2）