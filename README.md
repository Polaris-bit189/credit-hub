# credit-hub

把多个「免费 / 积分制 / 多账号」的大模型上游聚合成一个 **Anthropic 兼容接口**（`POST /v1/messages`）的本机额度池网关。
Claude Code 等客户端只认一个 `ANTHROPIC_BASE_URL`，credit-hub 负责按链路选上游、失败冷却换下一个、按余额挑账号，并提供一个暗色管理页做状态监控、账号管理与签到。

无第三方依赖：只用 Node 内置模块（Node ≥ 20）。

## 特性

- **链路故障转移**：`config.json` 的 `routes.<name>.chain` 是有序优先级链；上游失败 / 限流 / 超时自动冷却并换下一个，全部不可用回 Anthropic 风格 502。
- **时段窗口**：如 GINKA free 仅在 `08:30–23:00` 可用，Window 外跳过；429 且确认是额度用尽时打「当日耗尽」标记，次日自动重置。
- **多账号池**：Loomy、MiniMax 支持多账号（`state/*-accounts.json`），按余额降序选号、账号级失败只罚该号、会话粘性（同一对话沿用上次成功的账号）、MiniMax token 临期自动刷新。
- **上下文上限学习**：上游报 `prompt is too long` 时记录其上限，之后估算超限的请求直接跳过换下一家；全链装不下回 400 让客户端压缩。
- **流式透传**：SSE 原样透传，支持 OpenAI 兼容上游（自动做 Anthropic ⇄ OpenAI 协议转换，含流式）。
- **管理页 `/ui`**：全局概览条、每源卡片（余额 / 账号 / 模型选择）、链路视图、签到与自检报告；「添加账号」弹窗里可以真正完成各源的加号流程（扫码 / 短信 / 设备码 / OAuth / API Key）。
- **用量监测**：每次经过额度池的 `/v1/messages` 请求收尾都会写入 `<DATA_DIR>/usage/usage-YYYY-MM-DD.jsonl`（北京时间按天分文件，**落盘持久化、重启不丢**），记录路由 / 上游 / 模型 / 账号 / 成功失败 / 输入输出与缓存 Token / 耗时 / 首字耗时；上游响应 usage 里若回传 `credit` / `credits` / `points` 也会记录，并**按上游分别汇总积分消耗**（`creditsByProvider`，各家单位不同、不跨上游合计；`credits` 口径不混算），WorkBuddy 经 `workbuddy-api-proxy` 透传上游真实 `usage.credit`；provider 可用 `creditUnit` 覆盖单位名。豆包 / Loomy / MiniMax 没有逐请求积分回传时，由后台每 `usage.balancePollMs`（默认 3 分钟）只读采集余额快照，按「余额下降 = 消耗、上升 = 补充」做**余额快照估算**（账本 `<DATA_DIR>/usage/credit-balance-YYYY-MM-DD.jsonl`，事件标注 `estimated:true` / `source:'balance_delta'`，Loomy 的 daily 跨天重置不计消耗）；估算同样**按上游分开、不跨上游合计**，上游已回传逐请求精确积分（如 WorkBuddy）时保留精确值、估算不覆盖。`/ui` 的「用量」页提供今日 / 近 7 日 / 近 30 日 / 全部范围的总览指标、按上游分开的积分消耗卡片、Token 趋势图（今日按小时）、按上游 / 模型 / 账号 / 路由明细，以及可按结果与上游过滤的最近请求列表；`GET /admin/usage` 与 `GET /admin/usage/recent` 提供同源 JSON。
  调用日志同样落盘：`logs/pool-access.log`（成功请求元数据，4MB 轮转保留 2 份）与 `logs/pool-errors.log`（错误，2MB 轮转保留 2 份）；**不记录请求/响应正文**。完整调用记录（含失败、Token、耗时、积分）以 `usage/usage-*.jsonl` 为准，默认保留 90 天。
- **自动运维**：每日 08:30 自动跑签到 + 全量自检（`lib/selfcheck.mjs`），对可修复项自动动手（清过期冷却、清误标耗尽、重跑签到、刷新临期 token、拉起挂掉的本机下游）。

## 拓扑

```
                          ┌─► ginka_free      外部 API（08:30–23:00 免费时段）
Claude Code ──► pool.mjs ─┼─► workbuddy  :3088 workbuddy-api-proxy（多账号 + 签到，git submodule）
 (127.0.0.1:8799)         ├─► doubao     :8791 doubao-proxy（豆包账号槽 / 直连反代）
                          ├─► loomy / minimax  直连上游（多账号在 pool 内管理）
                          └─► apikey_1/2      付费兜底（gitignore 里的 key 自己填）
```

`pool.mjs` 是唯一对外入口；下游只做协议适配与账号轮换，挂了不影响其它源。

## 快速开始

```bash
# 1. 准备配置（config.json 含真实密钥，已在 .gitignore 里）
cp config.example.json config.json
#    编辑 poolApiKey / 各 provider 的 apiKey / baseUrl / model

# 2. 启动下游（可选：不用 WorkBuddy / 豆包 就跳过）
git submodule update --init workbuddy-api-proxy
node workbuddy-api-proxy/src/index.js          # :3088
node doubao-proxy/server.mjs                   # :8791，配置见 doubao-proxy/doubao-config.json

# 3. 启动网关
node pool.mjs                                  # :8799

# 4. 打开管理页（?key= 即 config.json 里的 poolApiKey）
#    http://127.0.0.1:8799/ui?key=pool-local-key
```

让 Claude Code 走额度池：

```bash
ANTHROPIC_BASE_URL=http://127.0.0.1:8799
ANTHROPIC_API_KEY=<config.json 里的 poolApiKey>
```

模型名填 `routes` 里的键（如 `pool-main`、`pool-fast`、`pool-minimax`）；也可以 `POST /admin/model` 随时改某 provider 的模型 / key 或整条链。

## 配置

| 字段 | 说明 |
|---|---|
| `listen` | 监听地址，默认 `127.0.0.1:8799` |
| `poolApiKey` | 池级密钥：`/v1/messages`、`/admin/*`、`/ui-data` 的 `x-api-key` / `Authorization: Bearer` 都认它。缺失时一律拒绝 |
| `defaultRoute` | 请求里的 model 不在 `routes` 时落到的 route |
| `providers.<name>` | `type`（`anthropic` / `openai`）、`baseUrl`、`apiKey`、`model`；`window` 写在 chain 条目上；`placeholder: true` 表示付费兜底槽（没 key 时静默跳过）；`accountsKind` + `accountsFile` 启用多账号池；可选 `creditUnit` 覆盖该上游积分单位名 |
| `routes.<name>.chain` | 有序 `{ provider, model?, window? }` 数组，越靠前优先级越高 |
| `usage.retentionDays` | 用量账本按天保留的天数（默认 90，`0` 表示永不清理）；账本位于 `<DATA_DIR>/usage/` |
| `usage.balancePollMs` | 豆包 / Loomy / MiniMax 余额快照采集间隔（毫秒，默认 `180000` = 3 分钟，`0` 关闭；小于 1 分钟按 1 分钟）；估算账本 `<DATA_DIR>/usage/credit-balance-*.jsonl` |

`<DATA_DIR>` 默认是源码根目录，可用环境变量 `CREDIT_HUB_DATA` 指到别处（测试或隔离部署）。

改 `config.json` 无需重启（读盘带 mtime 缓存）；写入（页面 / `POST /admin/model`）走 tmp+rename 原子写并校验结构。

### 豆包通道加固（M1）

- **凭证加密**：`doubao-proxy/doubao-auth-<slot>.json` 以 AES-256-GCM 加密落盘（信封 `{"format":"doubao-auth-vault/aes256gcm/v1",...}`），密钥为同目录 `.doubao-vault.key`（32 字节、0600，不入库）；旧明文账号文件首次读取自动迁移。密钥丢失后需删除对应账号文件重新扫码。
- **参数校验**：`/v1/messages` 对空 `messages`、非法 role/block、缺失 `tool_use_id`/`tool_use.name`、非法 `tools` 定义返回 400（Anthropic 错误形状，带 `error.param`）；`image` 块在 M1 明确报错（M3 接入图片输入）。
- **限额**：`doubao-config.json` 可选 `limits`（`perSlotConcurrency` / `queueTimeoutMs` / `largeRequestBytes` / `largeRequestBudget` / `largeRequestWindowMs`），每账号并发满员排队、超时跳过该槽，大请求按窗口预算跳过。
- **用量**：请求收尾写 `<DOUBAO_PROXY_DATA>/usage/doubao-usage-YYYY-MM-DD.jsonl`（北京时间，保留 30 天），`GET /admin/usage?days=7`（`x-api-key`）查看按天/渠道/模型/账号汇总。
- **模型目录**：`GET /admin/models?refresh=1`（`x-api-key`）返回跨账号合并目录（`slots` / `default_for_slots` / `efforts` / `agentModes`）；`GET /v1/models` 改为聚合已缓存目录。

### 豆包通道三协议（M2）

- **三协议共用通道**：`/v1/messages`（Anthropic）、`POST /v1/chat/completions`（OpenAI Chat Completions）、`POST /v1/responses`（OpenAI Responses）都经内部规范请求（`doubao-proxy/core/request.mjs`）→ 同一 Chat/ACP 通道、会话复用、262144 字符预算、限额与用量账本；协议层只做编解码（`core/openai-chat.mjs`、`core/responses.mjs`），不复制上游逻辑。
- **OpenAI Chat Completions**：支持 `messages`（system/developer/user/assistant/tool）、`tools`/`tool_choice`、`reasoning_effort`、`stream`（`chat.completion.chunk` 序列 + `stream_options.include_usage` + `data: [DONE]`）、`reasoning_content`、`tool_calls`、`usage`；未知/不支持字段返回 400（`error.code=unsupported_parameter`）与 OpenAI 错误形状 `{error:{message,type,param,code}}`。
- **OpenAI Responses**：`POST /v1/responses` 支持 `input`（字符串/消息项/`function_call`/`function_call_output`/`reasoning`/`compaction`）、`instructions`、`tools`、`reasoning.effort`、`stream`（`response.created → output_item.* → response.completed`）、`store`（默认 true，内存缓存 TTL 1h / 最多 128 条 / 64MiB；`store:false` 不写缓存）、`include:["reasoning.encrypted_content"]`。
- **Responses 跟进**：`GET/DELETE /v1/responses/{id}`、`GET /v1/responses/{id}/input_items`、`previous_response_id`、`POST /v1/responses/compact`（生成摘要并返回加密 `compaction` 项）；思考/压缩回放密钥为 `<DOUBAO_PROXY_DATA>/response-replay.key`（32 字节、0600，AES-256-GCM；令牌绑定 API Key 哈希/模型/类型，24h 过期；删除后旧令牌失效且需重新生成）。
- **鉴权与模型**：所有 `/v1/chat/completions`、`/v1/responses*`、`GET /v1/models/{id}` 走 `x-api-key` 或 `Authorization: Bearer`；`GET /v1/models` 兼容原形状不变，新增按 id 取单个模型（未知名 404 `model_not_found`）。

### 豆包通道能力补齐（M3）

- **图片输入**：Anthropic `image`（base64 / url）、OpenAI Chat `image_url`、Responses `input_image` 三协议均支持；仅 `image/png|jpeg|webp|gif` 且 ≤10MB，校验 base64 字节魔数与声明类型一致；非法图片返回 400（带 `error.param`）。三协议统一经 canonical `{type:'image',source}`，直连 Chat 按账号上传到豆包资源接口（`/alice/resource/prepare_upload` + ImageX + `/alice/resource/register`，图片数据仅在内存处理、不落盘）。ACP Task 通道不支持图片输入，带图片的 ACP 请求返回 400 `code=images_not_supported`；URL 图片由服务端代取，仅允许公网 http(s) 地址（拒绝回环/私网/链路本地及跳转到此类地址；仅面向本地可信调用方，请勿直接暴露公网）。图片请求不复用旧 Chat 会话。
- **额度与签到**：`GET /admin/quota`（`x-api-key`，可 `?slot=N`）逐槽查询官方额度窗口（`quota/summary`，空窗口回退 `overview`），返回 `{generatedAt, slots:[{slot,loggedIn,ok,windows,code?,error?}]}`；`POST /admin/checkin`（`x-api-key`，body 可 `{dryRun:true}`）包装 `checkin.mjs`，返回 `{ok,at,slots:[{slot,ok,state,credit,continuousDays,message}]}`，超时 504 `checkin_timeout`、失败 502；`GET /admin/benefits` 仅在 `doubao-config.json` 的 `benefits.enabled=true` 时返回最近一次 quota/checkin 快照。`checkin.mjs` 支持 `DOUBAO_PROXY_DATA`/`DOUBAO_PROXY_CONFIG` 隔离数据目录与配置（隔离下不探测宿主登录态）。
- **pool 数据透出**：`/ui-data` 的 `doubao` 保留旧字段 `models`/`slots`，新增 `usage`（`/admin/usage?days=7` 摘要）与 `catalog`（`/admin/models` 合并目录）；`lib/selfcheck.mjs` 的 `accounts.doubao` detail 追加每槽明细（`slot1:500，slot2:未登录`），extra 增加 `doubaoSlots`/`doubaoUsage`。

## 管理页与账号添加

管理页静态资源在 `web/`：`index.html` + `styles.css` + `app.js`，由 `pool.mjs` 托管在 `/ui`（`/ui/styles.css`、`/ui/app.js`）。
每 3 秒轮询 `/ui-data` 做增量更新，不重建 DOM。窄屏下侧栏折叠为顶部横排。

「添加账号」弹窗支持：

| 源 | 方式 | 落盘 |
|---|---|---|
| MiniMax | 设备码授权链接（浏览器里登录） | `state/minimax-accounts.json` |
| Loomy | 短信验证码 / 微信扫码回调 | `state/loomy-accounts.json` |
| 豆包 | 选账号槽取二维码，豆包 App / 飞书扫码，支持短信二次验证 | `doubao-proxy/doubao-auth-<slot>.json` |
| WorkBuddy | CodeBuddy OAuth 授权链接 | `workbuddy-api-proxy/.codebuddy/credentials/` |
| GINKA free | 单个 API Key | `config.json` |
| 付费兜底 | baseUrl + apiKey + model，可新建槽位并自动接到链路末尾 | `config.json` |

接口契约见 [`docs/account-add-api.md`](docs/account-add-api.md)，后端实现在 `lib/account-add.mjs`，单测 `tests/account-add.test.mjs`。

## HTTP 端点

| 端点 | 方法 | 鉴权 | 说明 |
|---|---|---|---|
| `/v1/messages` | POST | poolApiKey | Anthropic Messages（流式 / 非流式） |
| `/v1/messages/count_tokens` | POST | poolApiKey | 本地粗估 token 数 |
| `/v1/models` | GET | poolApiKey | routes 列表 |
| `/admin/status` | GET | poolApiKey | 各 route 链路、窗口、冷却、skip 原因 |
| `/admin/metrics` | GET | poolApiKey | 运行时计数、上下文上限、账号池快照 |
| `/admin/config` | GET | poolApiKey | 脱敏配置（不含 key 明文） |
| `/admin/model` | POST | poolApiKey | 改模型 / 改 key / 换链 |
| `/admin/apikey` | POST | poolApiKey | 付费兜底槽 save / test / models |
| `/admin/account/list` | GET | poolApiKey | 各源账号清单与状态 |
| `/admin/account/*` | POST | poolApiKey | 添加 / 移除账号（见契约文档） |
| `/admin/ginka-mark` | POST | poolApiKey | 手动置 / 清 GINKA 当日耗尽标记 |
| `/admin/checkin` | POST | poolApiKey | 手动跑 `checkin.py` |
| `/admin/selfcheck` | GET/POST | poolApiKey | 查看 / 手动触发自检与自修 |
| `/admin/reset-cooldown` | POST | poolApiKey | 清冷却、上下文上限、粘性、余额缓存 |
| `/admin/usage` | GET | poolApiKey | 用量聚合（`?days=1|7|30|0`，`0`=全部；可选 `since`/`until`） |
| `/admin/usage/recent` | GET | poolApiKey | 最近请求明细（`days/ok/provider/model/route/account/outcome/q/limit/offset`） |
| `/ui-data` | GET | poolApiKey | 管理页聚合数据（含 `usage.today` 今日用量摘要） |
| `/ui`、`/ui/styles.css`、`/ui/app.js` | GET | 无 | 管理页静态资源（页面不含密钥） |
| `/health` | GET | 无 | 健康检查 |

## 目录结构

```
pool.mjs                 入口：加载配置并启动 lib/app.mjs 创建的 HTTP 服务
lib/                     业务模块（见 docs/architecture.md）
  app.mjs                 createPoolApp 应用工厂：运行时状态 + 路由分发 + 各 handler
  dispatch.mjs            路由表（method + pathname → 路由名）
  message-dispatch.mjs    /v1/messages 上游尝试循环（故障转移 / 账号池 / 上下文上限）
  provider-call.mjs       上游请求构造（Anthropic / OpenAI 两种 provider）
  config.mjs config-actions.mjs health.mjs failover.mjs upstream.mjs upstream-errors.mjs
  daily-mark.mjs tokens.mjs context-limits.mjs stickiness.mjs accounts.mjs
  openai-adapter.mjs account-add.mjs http-util.mjs ui-data.mjs logger.mjs
  usage.mjs              用量账本 + SSE/JSON 嗅探 + 聚合查询
  credit-balances.mjs    豆包 / Loomy / MiniMax 余额快照采集 + 差分估算（与 usage 账本合并）
  selfcheck.mjs selfcheck-report.mjs selfcheck-host.mjs
  repair-planner.mjs repair-actions.mjs repair-store.mjs repair-worker.mjs
web/                     管理页（index.html / styles.css / app.js）
doubao-proxy/            豆包直连反代（server.mjs + direct-api / direct-auth / cli-profiles ...）
workbuddy-api-proxy/     WorkBuddy 网关（git submodule）
checkin.py               多源每日签到（GINKA / Loomy / MiniMax / WorkBuddy / 豆包）
minimax-auth.mjs minimax-checkin.mjs minimax-web-login.mjs minimax-web-checkin.mjs
loomy-auth.mjs loomy-client.mjs loomy-login.mjs loomy-login-server.mjs loomy-wechat.mjs loomy-checkin.mjs
tests/                   node:test 单测与集成测
docs/                    架构说明与接口契约
config.example.json      配置模板（复制为 config.json 后填 key）
usage/                   运行时生成的用量账本（按天 JSONL，不入库）
```

## 测试

```bash
node --test "tests/*.test.mjs"
```

覆盖：链路规划与错误分类、故障转移与冷却、多账号选号与刷新、上下文上限、超时、OpenAI 适配、自检自修、账号添加 / 移除（mock 下游）、豆包直连与 server 等。

## 安全说明

- `config.json`、`state/`、`logs/`、`.gateway/`、`.codebuddy/`、`doubao-proxy/doubao-auth-*.json`、`doubao-proxy/cli-profiles/` 均不入库（见 `.gitignore`）。**克隆后务必自己生成 `config.json`，不要提交真实 key。**
- 管理面（`/admin/*`、`/ui-data`）只认 `config.json` 的 `poolApiKey`，未配置时一律拒绝。
- `/ui` 页面及其 JS 不内嵌任何密钥，页面从地址栏 `?key=` 读入并只存本机 `localStorage`。
- 接口响应里的手机号一律脱敏，apiKey 只回前 4 + 后 4 的掩码。
- 默认只监听 `127.0.0.1`；如需暴露到局域网，请自行加反向代理与访问控制。

## License

[MIT](LICENSE)