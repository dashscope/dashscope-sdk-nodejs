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
| HTTP 200 业务拒绝与流内错误帧 → service（保留 code/request_id；code 接受 string\|number，锚点 truthy 判断；数字 code 不得静默当成功） | errors.py response_error | completionParsing.ts assertNoBusinessError + core/json.ts optErrorCode | nativeCodec / chat / chatOpenai / embeddings / decision.test.ts |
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
| getFinalMessage 流聚合（按 choice.index 拼接 content/reasoning/signature、tool_calls 按 index 补位合并/无数 index 整体替换、usage/searchInfo 取最后、choices 按 index 排序；未迭代独占 drain、并发共享 Promise、活动中拒绝、失败/提前 close 拒绝） | resources/chat/completions.py _aggregate/_merge_tool_calls | src/resources/chat/aggregate.ts + stream.ts | test/resources/chatAggregate.test.ts |
| incrementalOutput 规则（false+非豁免模型→客户端合并且 wire 强制 incremental_output=true 防双重合并；tts/omni/qwen-deep-research 子串豁免走服务端；escape hatch false→serverCumulative 取最后快照；非 native 协议 false 总是客户端合并；cumulative getter） | resources/chat/completions.py + chat/_params.py _SERVER_SIDE_MODELS | src/resources/chat/completions.ts + stream.ts | chatAggregate.test.ts |
| openai 兼容协议（/chat/completions、camelCase→snake、stream_options.include_usage、image_url/input_audio/video(_url) parts、usage prompt/completion→canonical+total 兜底求和+明细透传、id→requestId、usage-only 尾帧空 choices） | protocols/openai.py | src/protocols/openai/codec.ts | test/protocols/openaiCodec.test.ts + chatOpenai.test.ts + fixtures/openai/*.json |
| anthropic 兼容协议（/v1/messages、anthropic-version 头、system 拆分/cache_control block-list、连续 tool 消息合并 user turn、thinking 回放（reasoningBlocks verbatim 优先）、tool_use/tool_result、max_tokens 缺省 4096、stop→stop_sequences、tool_choice 翻译矩阵、12 个 unsupported canonical 参数直传/extraParameters 均拒绝、image url source、stop_reason 映射、usage input/output→canonical+total 派生+明细透传） | protocols/anthropic.py + tests/protocols/test_anthropic_conformance.py | src/protocols/anthropic/codec.ts | test/protocols/anthropicCodec.test.ts + chatAnthropic.test.ts + fixtures/anthropic/*.json |
| anthropic 流式 per-stream 有状态 parser（message_start 重置、content_block_start/delta 累积 text/thinking/signature/input_json、message_delta stop_reason+usage 跨事件 merge、ping/block_stop/message_stop 跳过、tool_calls/reasoningBlocks 发累积快照、并发流隔离） | protocols/anthropic.py make_chunk_parser + protocols/base.py | codec.ts makeChunkParser + protocol.ts ChunkParser seam + chat/stream.ts | anthropicCodec.test.ts + chatAnthropic.test.ts + fixtures/anthropic/stream-*.json |
| protocolBaseURL（需 baseURL 共存、同 HTTPS 校验、非 native 协议+自定义网关必填、native/openai 命名 compatible 根、anthropic 命名 anthropic 根且 compatible 保持空、verbatim 不猜路径、native 缺省 compatible/anthropic 根为空） | _config.py + 指引 C2/C6 | src/config/resolve.ts + endpoints.ts | resolve.test.ts + integration/client.test.ts |
| 非 2xx 嵌套 error 信封提取（code=顶层??error.code??error.type，message 同理） | protocols/openai.py 错误形状 | src/transport/http/httpClient.ts | chatOpenai.test.ts |
| multimodal.chat（native 强制 multimodal 端点、messages 可省略/空、extraInput 合并 input bag；openai/anthropic 协议等同 chat.completions、extraInput 拒绝） | resources/multimodal/chat.py | src/resources/multimodal/chat.ts + chat/completions.ts | test/resources/multimodalChat.test.ts + chatAnthropic.test.ts |
| embeddings（texts 列表、text_type/dimension/output_type/instruct、text_index 别名、单数 output.embedding 兜底 item 0、空字符串合法单元素批） | resources/embeddings.py _build_body/parse_embedding_response | src/resources/embeddings/codec.ts + index.ts | test/resources/embeddings.test.ts |
| multimodal.embeddings（contents 模态校验、oss:// → X-DashScope-OssResourceResolve、fps/enable_fusion/res_level/max_video_frames、共享响应解析） | resources/multimodal/embeddings.py | src/resources/multimodal/embeddings.ts | test/resources/multimodalEmbeddings.test.ts |
| rerank（query/documents、top_n/return_documents/instruct、relevance_score→relevanceScore、缺 index/score→protocol） | resources/rerank.py | src/resources/rerank/index.ts | test/resources/rerank.test.ts |
| tokenization.count（/tokenizer、prompt 或 messages+prompt 追加 user turn、usage 缺省零、token_ids/tokens 透传） | resources/tokenization.py | src/resources/tokenization/index.ts | test/resources/tokenization.test.ts |
| decision.create（compatible 路由固定 /systemone 不受 protocol 影响、choice/noul/score 本地校验+未知 type 透传、HTTP-200 顶层/嵌套 error→service、answers 键镜像 question id） | resources/decision.py | src/resources/decision/index.ts | test/resources/decision.test.ts |
| models.list/get（native GET /models 共享端点、list query page_no/page_size 缺省 1/10、get query model+page_no=1+page_size=1、output or data or {} truthy 选包、bare-list 整页、total 缺省 len(models)、drifted models/标量页降级空页不污染 total、provider 客户端过滤大小写不敏感匹配 provider/source 且 totalCount 保持过滤前、open_source/opensource 别名、未知键透传、get 空结果→service Model.NotExist 保持 200 不虚构 404、envelope 覆盖 entry 自带键、GET retryable=true） | resources/models.py _parse_list/_parse_get_models/_match_provider | src/resources/models/codec.ts + index.ts | test/resources/models.test.ts |
| files.upload/list/get/delete（multipart POST /files 缓冲字节重试重发全 body、purpose 仅本地 fine-tune/fine_tune jsonl 门禁不上 wire（通用换行切行、fatal UTF-8 解码）、descriptions 可选文本字段、uploaded_files 首项解析、list data-only truthy 选包+页字段+drifted/标量/bare-list 降级、get/delete by-id 空/空白 id 本地拒绝、delete deleted 缺省 true、缺文件 400 InvalidParameter 事实保留不虚构 404、uploaded_at/upload_time 别名、envelope 覆盖 entry 自带键） | resources/files.py _parse_upload/_parse_list/_parse_file/_parse_delete/_require_file_id | src/resources/files/codec.ts + index.ts | test/resources/files.test.ts |
| multipart 传输端口（RequestSpec.multipart 缓冲字节、每 attempt 新 boundary 重建 body、content-disposition 引号/CRLF 与 part content-type CRLF 净化防部分头注入、二进制字节精确零拷贝视图、与 JSON body 互斥优先级） | files.upload files= 表单语义 | src/transport/http/multipart.ts + httpClient.ts | test/transport/multipart.test.ts + files.test.ts |
| C4/C5 JSON POST 保留重试预算（retryable=true，500/503 可重放；chat/流不可） | request_api 重试语义 | RequestSpec.retryable=true | embeddings/rerank/decision.test.ts |
| 分页遍历共性（bind_pagination 绑定请求偏移、has_next_page 纯偏移算术、next_page 末尾/无回调返回空、iter_pages 跨页、直接迭代只产本页 items、no-echo 网关从请求偏移推进不死循环、回调/偏移不入序列化、provider 过滤逐页生效保持过滤前 total、models/files/jobs 三页同构） | types/pagination.py BasePage | src/runtime/page.ts + models/files/jobs list 绑定 | test/runtime/page.test.ts |
| jobs runtime（create POST /services/{service}+X-DashScope-Async、parameters 缺省省略/{} 原样、fetch GET /tasks/{id} FAILED→service 保留 code/message/requestId/headers、cancel POST /tasks/{id}/cancel、list GET /tasks 过滤器 set 才上 wire+遍历保留过滤器+扁平/output 包裹双形状+非 dict entry 丢弃+total 缺省过滤后条目数+FAILED 列表项是数据、wait 指数退避×2 封顶+sleep min(interval,remaining)+deadline 覆盖首次 fetch+UNKNOWN 终态不再轮询+CANCELED 抛出+终态快照零请求直返（含 FAILED）+AbortSignal 取消、Job 别名 task_status/submit_time/scheduled_time/end_time、results/choices 图片兜底、imageUrls/videoUrl/resultUrl、jobId 别名） | resources/_jobs.py Jobs/AsyncJobs/Job/JobList/JobResult | src/runtime/jobs/ | test/runtime/jobs.test.ts |
| fineTunes（create POST /fine-tunes：training/validation_file_ids 字符串归一数组、validation 缺省恒发 null、hyper_parameters 缺省 {}、mode→training_type/finetunedModel→model_name 仅非 null 才发、finetuned_output 仅响应别名；get/list/cancel/delete/logs 路径矩阵+by-id encodeURIComponent；logs wire 单数 line 缺省 offset=1/line=1000、数组 join('\n') null→''、content 恒 string；终态集 SUCCEEDED/FAILED/CANCELED **排除 UNKNOWN**（与 Jobs 面相反）、wait FAILED→service（message||兜底/code/status 200/body=快照）/CANCELED→service、终态快照零请求（FAILED 快照也抛）、退避/超时/AbortSignal 同 Jobs；别名 finetuned_model/finetuned_output、create_time/created_at、end_time/finished_at、usage 裸数字→{total_tokens:int}、identity 四字段、未知键透传跳过原型冲突键；request_id 从扁平信封提升（output 内也认）） | resources/fine_tunes.py FineTune/FineTuneList/JobLogs | src/resources/fineTunes/ + core/jobStatus.ts | test/resources/fineTunes.test.ts |
| deployments（create POST /deployments 拼 model_name+capacity+plan/suffix/model_version/template_id/deploy_spec/billing_method、get/list、scale PUT /{id}/scale body={deployed_model,capacity}、delete→JobStatus、streamEvents、无 wait；别名 model/model_name、gmt_create/created_at、gmt_modified/updated_at、capacity 三数字；module 恒 finetune） | resources/deployments.py Deployment/DeploymentList | src/resources/deployments/ | test/resources/deployments.test.ts |
| embeddings.jobs（text-embedding 批量服务薄门面：create input={url:fileUrl} 单数+X-DashScope-Async、textType 合并 parameters 且优先、空 bag 省略 parameters、fetch/cancel/list/wait 全委托 Jobs runtime） | resources/embeddings.py EmbeddingJobs | src/resources/embeddings/jobs.ts | test/resources/embeddingJobs.test.ts |
| job-event SSE（line-based 逐 data: 行立即派发无需空行、event:error 翻标志且该帧后停读、status: 可选 int 非法→protocol、错误帧有 status→http/无→service 200、带 status 帧提取嵌套 error.code/type/message（顶层优先）、requestId 仅 body 顶层+headers={} 历史契约、HTTP 200 JSON body 零事件、CRLF/CR/UTF-8 跨块、EOF lone-CR 末帧派发、1MiB 行上限、退出必释放流） | resources/_sse.py StreamEventMixin | src/resources/jobEvents.ts | test/resources/jobEvents.test.ts + fineTunes/deployments.test.ts |
| audio httpTts（qwen-audio- 先判路由 SpeechSynthesizer/qwen→multimodal-generation/其余默认、共享 {model,input} 信封命名参数赢 extraInput、parameters 非 null 才发（{}也发）、流式 X-DashScope-SSE:enable、标准 SSE 分帧+EOF 末帧保留、chunk base64 严格解码为 bytes、wire status_code 保留为数据（drift→缺省）isError 非2xx 不抛、错误帧 event:error 或 code truthy（有 status→http 嵌套 error 提取/无→service 200）、200+JSON 业务检查后零 chunks 空成功、requestId body→output→header truthy 链（chunk 例外只认 body 顶层+header）、stream wrapper headers+close 首帧前可释放） | resources/audio/http_tts.py HttpTts/HttpSynthesis/HttpSynthesisChunk | src/resources/audio/httpTts/ + shared.ts + sse decoder options | test/resources/audioHttpTts.test.ts + sse.test.ts |
| audio customization（vocabularies/voices/voiceDesign 共享 POST 信封 {model,input:{...fields,action},parameters?}、action 末位追加 extraInput 不可改写、model 空串回退默认（speech-biasing/voice-enrollment）、voices create audio/url 恰好一个+audio trim 非空+对方键 pop+language_hints/max_prompt_audio_length 非 null 才发（[]/0 也发）、voiceDesign 无 update 共享注册表、list 别名 vocabularies\|vocabulary_list / voices\|voice_list、prefix 空省略+pageIndex 0 保留、preview_audio 原始 dict 不解码、update/delete→JobStatus、requestId audio truthy 链、camelCase wire 键不得覆盖类型化字段） | resources/audio/customization.py | src/resources/audio/customization/ | test/resources/audioCustomization.test.ts |
| audio phrases（create/update POST /fine-tunes compile_asr_phrase+空文件集+hyper_parameters.phrase_list、update 加 finetuned_output、get/list/delete /fine-tunes/outputs、phraseId 别名 phrase_id\|finetuned_output\|job_id 且后两者透传、PhraseList 绑定翻页 total_count\|total 缺省 0（非 len）、items 别名 phrases\|jobs\|outputs\|finetuned_outputs、phrases 非空 dict/phrase_id trim 非空本地拒绝、delete→JobStatus audio rid） | resources/audio/phrases.py | src/resources/audio/phrases/ | test/resources/audioPhrases.test.ts |
| SSE decoder 可选扩展（captureStatus 整数 status 行解析非法→protocol、flushAtEof 无尾空行末帧/未终止末行保留 httpx iter_lines parity；chat 默认行为不变） | resources/audio/http_tts.py _iter_audio_sse | src/transport/sse/decoder.ts SseDecodeOptions | test/transport/sse.test.ts |
| JobStatus 空串 request_id 跳过（锚点 response_body truthy 链注入后 parse，顶层 '' 不得压过已解析 fallback；惠及 fineTunes/deployments/audio 全部 update/delete） | types/common.py response_body | src/core/jobStatus.ts | audioCustomization.test.ts |
| apps.completions.create（POST /apps/{appId}/completion encodeURIComponent、module=app、流式 X-DashScope-SSE:enable；appId truthy+prompt/messages 至少一个 truthy（''/[] 拒绝）、docTagCodes 非 undefined 校验 string 列表（[]也发）；messages structuredClone 后 prompt truthy 追加 user turn；session_id/doc_reference_type/memory_id truthy 才发、biz_params/image_list/file_list truthy 才发；命名参数非 undefined 即发（false/0 也发）、parameters 逃生舱最后合并**赢**命名参数（spread 防 __proto__ setter）、body 恒含 input+parameters（{}也发）；非流 HTTP-200 业务码→service、flatten envelope-wins/null-drop、空 body rid 回退头；流 line-based 复用 jobEvents 解码、仅 event:error 抛（普通帧带 code 不抛）、非 JSON 帧降级空 AppCompletion、错误帧 message=payload.message||原始 data/rid 仅帧 body 不回头/headers={}、错误帧后停读；AppStream headers+textStream（text truthy）+幂等 close；Thought/DocReference（images/page_number 缺省 []）/WorkflowMessage（node_is_completed 是 string）/AppUsage.models 逐 DTO 解析+四重透传守卫） | resources/apps.py AppCompletions/AppStream/_build_*/_sse_frames | src/resources/apps/ | test/resources/apps.test.ts |
| tingwu.call 离线（POST /services/aigc/multimodal-generation/generation、module=multimodal、retryable=true 终态快照 POST；body={model,input 浅拷贝}、parameters truthy 才发（{}跳过）；**无本地校验保持锚点 parity**；output 非 dict 降级 {}、usage 非 None 才留、业务码→service、空 body rid 回退头、未知键透传+__proto__ 守卫；realtime WS 会话归 W1/W2） | resources/tingwu.py TingWu.call/_parse_result | src/resources/tingwu/index.ts | test/resources/tingwu.test.ts |
| WS duplex 会话（一 socket 一 task：run-task 等 task-started（resources/streaming 透传、input 缺省 {}、parameters/resources 非 undefined 才发）、continue-task/二进制输入、finish-task 幂等（cancel 至多一次、plain finish 后仍可 cancel、终态后 no-op）；事件 header 必须 dict/task_id 不匹配→protocol/request_id 非空串才采纳/task-failed→service（error_message||'task failed'、error_code string\|number、body=整帧）/task-finished→finished；提前 EOF/空文本帧→connection 永不成功、非 JSON/缺 header→protocol；握手头认证不可覆盖（大小写不敏感）/user-agent+SDK ident 默认可覆盖/DASHSCOPE_DISABLE_SDK_HEADERS 全关；握手超时→timeout、4xx 拒绝→http（body request_id 优先头、64KiB 上限、body 停滞仍受 deadline 监管、body 阶段可 abort）；读空闲超时→timeout+close；close 幂等发 1000+1s 宽限 terminate、挂起读 closed 结算、过期 socket 事件忽略；waiter FIFO 结算、定时器只删自己；有界队列 1024 溢出逐出最旧帧+connection 终结；AbortSignal 挂起读 aborted；握手 abort 监听器各结算路径移除不累积） | transport/ws.py WsSession/_EventProcessor/_assemble_headers/_connect + ws_connection.py WsTask 队列口径 | src/transport/ws/session.ts + index.ts + core/ws.ts 端口 | test/transport/ws.test.ts |
| WS 端点推导（wss://{workspace}.{region}.maas.aliyuncs.com + /api-ws/v1/inference\|realtime；无 workspace 回退 legacy wss 网关（与 HTTP 同主机仅 scheme 异，派生不双表）+一次性提示；workspace DNS label 校验；WsTransport 绑定 ResolvedConfig 默认 url/apiKey/workspace/timeoutMs，region/timeoutMs 覆盖本地校验） | _config.py workspace_ws_url/WS_*_PATH/LEGACY_WS_GATEWAY_HOSTS | src/config/endpoints.ts resolveWsBaseURL + transport/ws/index.ts | test/transport/ws.test.ts |
| 双格式 tarball、干净消费者 require/import、版本一致、import 无副作用（G1） | 指引 G1 | scripts/verify-artifact.mjs | Node 22.0.0 与 24.16.0 实测通过 |
| G2 真实冒烟（qwen-plus 非流 + 流，legacy 共享网关，finish=stop，requestId 正常） | 指引 G2 | scripts/smoke.mjs | 2026-12-15 实测通过：非流 requestId=b9bc8977-170a-9be8-bfca-34bfd756f897，流 requestId=ad2827f9-6350-91f4-8d02-fbbd3f7c53a3 |
| G3 真实主路径（六资源全部实测；decision 需 workspace 级 MaaS 网关，模型 decision-model，共享网关无 /systemone 路由） | 指引 G3 | 公开 beta 干净消费者验证脚本（仓库外 .beta-verify/consumer） | 2026-12-17 实测通过：decision requestId=bc37e6f0-0464-9136-b655-460c5e514b87（workspace llm-hclpnqcsbf6w0bkx，cn-beijing），同 workspace chat 对照 requestId=af7c956a-fb9a-98d1-81e7-cc1104ed2f27；chat 家族/embeddings/rerank/tokenization 双 Node（22.0.0/24.16.0）冒烟与行为契约 17 项通过 |

分层例外登记：
- `resources/chat/stream.ts` 直接消费 `transport/sse/decoder.ts`。decoder 是纯分帧函数（仅依赖 core，不触碰 axios/agent），不破坏「资源不导入传输实现」的意图；SSE 分帧纳入注入端口的改造留待后续切片。`resources/audio/httpTts/stream.ts` 沿用同一例外（decodeSse + captureStatus/flushAtEof）。
- `resources/tokenization/index.ts` 引用 `protocols/native/codec.ts` 的 `translateMessage`：tokenizer 的 messages 翻译与 native chat 完全同形，复用避免双份漂移。
- `resources/multimodal/chat.ts` 委托 `resources/chat/completions.ts` 共享引擎；`resources/multimodal/embeddings.ts` 复用 `resources/embeddings/codec.ts` 响应解析——与锚点 multimodal 资源委托 chat/embeddings 的结构一致。
- `protocols/openai/codec.ts` 引用 `protocols/native/codec.ts` 的 `translateToolCall`：tool_calls wire 形状两协议相同，协议层内部共享不跨层。
- `core/pageEnvelope.ts` 为 models/files/jobs/fineTunes/deployments 共享页信封 helper（truthy 选包/页字段/TypeError 包装/flattenEnvelope 扁平化），`core/validate.ts` 共享入参校验（invalidRequest/positiveInt），`core/businessError.ts` 共享 HTTP-200 业务拒绝检查（completionParsing 重导出保持存量导入），`core/jobStatus.ts` 共享 JobStatus 解析（fineTunes.cancel/delete 与 deployments.delete 同形）：只依赖 core，供 resources/ 与 runtime/ 共用（runtime 只依赖 core）。`runtime/page.ts` 分页遍历与 `runtime/jobs/` 作业 helper 为共享基础设施，不当公开资源；runtime/jobs 导出 systemClock/waitMs/WaitOptions 供 fineTunes.wait 复用（路径/终态集不同不复用 Jobs 类）。`resources/jobEvents.ts` 为 fineTunes/deployments/apps 共享 line-based SSE helper（锚点 _sse.py 同为 resources 层共享；tryJson/decodeJobLines 导出供 apps 流复用），不 import transport。`resources/audio/shared.ts` 为 httpTts/customization/phrases 共享 audio-local requestId 优先级（body→output→header truthy 链，transport header-first 错误重新提升）与业务错误检查 helper。`core/ws.ts` 定义 WebSocket 端口（WsPort/WsSessionPort，与 RequestPort 同构），resources 不 import ws 库；transport/ws 实现并复用 transport/http/ident 的 SDK 识别头（传输层内部共享不跨层）。images/videos 等领域资源后续挂载。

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
| anthropic 流内 error 事件 | 跳过 `{type:'error'}` 帧继续读流 | kind:service 终止流（code=error.type??error.code） | Node 统一「业务拒绝不得静默当成功」收紧 |
| anthropic usage 漂移形状 | 非 record 降级忽略 | kind:protocol 报错 | Node 收紧：畸形 wire 不静默吞掉 |
| models 入参校验 | page_no/page_size/provider 不本地校验 | pageNo/pageSize 正整数、provider 非空字符串，否则 invalid_request | Node 收紧：非法入参不出网 |
| models open_source 漂移 | strict=False 时修复忽略 | 非 boolean → kind:protocol | Node 收紧：畸形 wire 不静默吞掉 |
| models get 漂移 models | truthy 非 list 原样返回后硬失败（裸 TypeError） | kind:protocol，不误报 Model.NotExist | Node 统一错误 kind 体系；缺失/空数组仍读空→NotExist |
| files 缺文件重分类 | BadRequestError→NotFoundError 子类（保留 status/code/requestId） | 统一 kind:http，code/status/requestId/message 原样保留，无子类重分类 | Node 统一 kind 契约；判别用 kind/code 不用子类 |
| files 入参校验 | file_path/purpose 不校验类型，file_id 仅 truthy 检查 | filePath/purpose/description 类型校验、pageNo/pageSize 正整数、file_id trim 非空、by-id 路径 encodeURIComponent，否则 invalid_request | Node 收紧：非法入参不出网、防路径注入 |
| files 本地 IO/jsonl 失败 | SdkError code sdk.IoError / ValueError | kind:invalid_request code sdk.IoError（ENOENT→file not found，其余→Local I/O failed）/ jsonl 门禁 invalid_request | Node 统一 kind 契约，保留 sdk.IoError 码 |
| 分页同步/异步双遍历 | BasePage 同步/异步两套方法+误用守卫 TypeError | 单一异步遍历（nextPage/iterPages/asyncIterator），无误用守卫 | Node 单一异步客户端 |
| jobs 兼容模式 | raise_on_error=False 时 FAILED/CANCELED/错误信封原样返回 | 无兼容模式：FAILED fetch 一律 service，CANCELED wait 一律抛出；终态 FAILED 快照 wait 直返（锚点同） | Node 统一错误 kind 契约，无全局开关 |
| jobs wait 单位与上界 | 秒，无上界 | 毫秒（1000/8000/86400000 缺省），三参数限 [1, 2^31−1] 防 setTimeout 溢出紧轮询；超时消息 ms 措辞 | Node 毫秒约定；定时器范围收紧 |
| jobs 入参校验 | 不本地校验 | model/input/parameters/resources/task_id trim 非空/过滤器非空字符串/页参数与 wait 参数正整数，by-id 路径 encodeURIComponent，否则 invalid_request | Node 收紧：非法入参不出网、防路径注入 |
| jobs results 漂移 | 宽松模式 url 非 string 修复为 None | 非 string → kind:protocol（非 dict 条目仍丢弃、retyped 容器仍降级 choices 兜底） | Node 收紧：畸形 wire 不静默吞掉 |
| fineTunes/deployments 兼容模式 | raise_on_error=False 时错误帧/FAILED wait 原样返回 | 无兼容模式：error 帧一律抛、wait FAILED/CANCELED 一律抛（含终态快照） | Node 统一错误 kind 契约，无全局开关 |
| fineTunes/deployments wait 单位与上界 | 秒，无上界 | 毫秒（复用 Jobs 缺省 1000/8000/86400000），三参数限 [1, 2^31−1]；超时消息 ms 措辞 | Node 毫秒约定；定时器范围收紧 |
| fineTunes/deployments 入参校验 | 不本地校验 | model/file ids/capacity/页参数/logs 参数/wait 参数本地校验、by-id trim 非空+encodeURIComponent，否则 invalid_request | Node 收紧：非法入参不出网、防路径注入 |
| fineTunes/deployments 列表与 usage 漂移 | pydantic 宽松修复（非 dict entry 零模型、usage 裸数字 int()） | 非 dict entry 丢弃+total 缺省过滤后计数（J1 先例）、usage Math.trunc、未知键透传跳过原型冲突键（finished/__proto__ 等） | Node 收紧：畸形 wire 不静默吞掉、防原型污染 |
| audio by-id 方法覆盖 | get/update/delete 接受 model/parameters 等 envelope 覆盖 | by-id 方法不暴露 model/parameters 覆盖（固定资源默认模型） | Node 收紧：管理面 by-id 语义固定 |
| audio 请求头覆盖 | headers/extra_headers 可覆盖 X-DashScope-SSE | RequestOptions 无 headers，SSE 头固定 enable 不可覆盖 | Node RequestOptions 统一表面 |
| audio 兼容/日志 | raw=True/raise_on_error=False/_log_audio_error 系列 | 无 raw/兼容开关/日志；错误一律抛统一 kind | Node 统一错误 kind 契约，无全局开关 |
| audio 入参校验 | 部分参数不本地校验 | text/model/voice/页参数/audio-url 互斥/phrases 非空 dict/phrase_id trim 非空本地拒绝，by-id encodeURIComponent | Node 收紧：非法入参不出网、防路径注入 |
| audio 流返回形态 | 同步/异步 stream 返回可迭代对象 | stream() 返回 Promise<HttpSynthesisStream>（薄 wrapper：headers+close+asyncIterator） | Node 单一异步客户端 |
| apps/tingwu 兼容/raw | raw=True/raise_on_error=False（非抛模式错误帧转为终态 is_error 事件） | 无 raw/兼容开关：HTTP-200 业务码与 event:error 帧一律抛统一 kind | Node 统一错误 kind 契约，无全局开关 |
| apps 流返回形态与头覆盖 | 同步/异步 AppStream；extra_headers 可覆盖 SSE 头 | create(stream:true) 返回 Promise<AppStream>；RequestOptions 无 headers，SSE 头固定 enable | Node 单一异步客户端、统一 RequestOptions 表面 |
| apps 流 status: 行 | _sse_frames 忽略 status 行 | 复用 job 解码器：整数 status 解析（非法→protocol）；apps wire 不发该字段，错误帧恒按 service/200 | 复用共享 line-based 解码器，不另开分帧分支 |
| apps usage/thoughts 漂移 | pydantic salvage 降级忽略 | usage 非 record→protocol；thoughts/doc_references/models 非 record 条目丢弃 | Node 收紧：畸形 wire 不静默吞掉 |
| WS 错误分类 | WsStateError/WsEventError catalog 子类（sdk.ws.IllegalState/ProtocolError）、task-failed 按 code 映射子类、JSON 解析裸抛 JSONDecodeError | 统一 kind：状态违例→closed、畸形事件→protocol、task-failed→service（保留 code/requestId/body）、非 JSON→protocol | Node 统一 kind 契约，无 catalog/子类 |
| WS 事件处理时机与队列 | 同步 recv 时处理事件；独立 WsSession 无队列（WsTask 共享连接才有 1024 队列） | 入队时处理（finished/task-failed 立即置位，recv 先排空队列再查 finished 保证 task-failed 可浮出）；独立会话同样有界 1024，溢出逐出最旧帧+connection 终结 | Node 事件驱动必须缓冲；慢消费者不得无界保留音频 |
| WS 取消与依赖 | 无 AbortSignal；websocket-client 库 | AbortSignal（挂起读 aborted、握手/body 阶段可中止）；ws 库（Node 原生 WebSocket 无法携带握手认证头） | Node 现代异步表面；运行时能力约束 |

## deferred（GA / 后续切片）

- 其余资源（images/videos 等；models/files 已由 C7/C8 落地，jobs/分页共性已由 J1 落地，fineTunes/deployments/批量 embeddings 已由 H3 落地，audio HTTP 平面（httpTts/customization/phrases）已由 H2 落地，apps/tingwu 离线 call 已由 H4 落地）
- WebSocket：传输基础已由 W1 落地（duplex WsSession/WS 端点/WsPort 端口）；audio 的 asr/tts.websocket/realtime/live 会话面与 tingwu.realtime 随 W2 子切片；共享连接 WsConnection/WsTask 多任务复用明确延后（指引：独立会话稳定且确认服务支持多任务后才做）；websocketBaseURL 客户端选项延后（当前显式 url 覆盖）
- 错误码离线诊断（devkit.diagnosis）
- 四重透传守卫上提 core 共享（apps/tingwu/audio 各处内联形态微异，批量收敛留待后续切片；tryJson 已由 jobEvents 导出共享）

## out-of-scope（首切明确不做）

- 通用 raw 请求逃生舱、第三方连接池注入
- 1.x 兼容表面（BaseApi/Configuration/GenerationResult 一律不引入）
- /v2 子路径导出（包根入口即 v2）
- Assistants/Threads（指引 §3.2 排除，不迁入 v2）
- strictValidation 模式与 settings 全局 facade（指引 §4 不新增全局校验模式）