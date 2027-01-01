# credit-hub 架构说明（2026-12 重构后）

## 1. 全局拓扑

```
                         ┌─► ginka_free        （外部 API，08:30–23:00 免费时段）
Claude Code ──► pool.mjs (127.0.0.1:8799) ─┼─► workbuddy  :3088  workbuddy-api-proxy（多账号 + 自动签到）
  Anthropic Messages     │                └─► doubao     :8791  doubao-proxy（ACP Task / Cookie 直连）
                         └─► /ui、/ui-data、/admin/*（管理页与运维接口）
```

三个进程都是独立故障域，watchdog（`Startup\credit-hub-watchdog.vbs`）每 30s 探活 `/health`，挂了就拉起。
pool 是唯一对外（本机）入口，负责**路由、故障转移、冷却、配置**；下游 proxy 只负责**协议适配 + 账号轮换**。

## 2. pool.mjs 分层（本次重构）

过去 `pool.mjs` 460 行把路由、请求处理、冷却状态、配置读写、UI 聚合、签到触发、HTML 路由全塞在一个文件里，
状态是散落的模块级变量（`cooldown`、`uiCache`、`ginkaMarkFile`），只能黑盒起子进程测。现在拆成：

| 模块 | 职责 | 可单测 |
|---|---|---|
| `pool.mjs` | 薄入口（56 行）：建 `createPoolApp` → 启动定时任务 / 监听端口 / 优雅退出 | 集成测 |
| `lib/app.mjs` | `createPoolApp({configPath, dataDir, rootDir})` 应用工厂：全部运行时状态 + HTTP 路由表 + 所有 handler（`/v1/messages` 编排、探活、管理面、自检自修、定时任务） | 进程内集成测 |
| `lib/dispatch.mjs` | 路由解析：`method + pathname → 路由名`（纯函数，含 `/admin/account/<action>` 前缀与 `isAdminPath` 鉴权范围） | ✅ |
| `lib/provider-call.mjs` | 上游请求构造：OpenAI / Anthropic 两种 provider 的 URL / 头 / 体；真实路由与自检探活共用，避免两处拼装漂移 | ✅ |
| `lib/config.mjs` | 配置加载（mtime+size 缓存，改文件即生效）、**原子写**（tmp+rename）、结构校验 | ✅ |
| `lib/health.mjs` | Provider 运行时状态：冷却截止时间、成功/失败计数、最近错误、最近延迟 | ✅ |
| `lib/failover.mjs` | **纯函数**：时间窗口、skipReason、planAttempts（含冷却兜底）、错误分类 | ✅ |
| `lib/upstream.mjs` | 上游调用：等响应头超时、客户端断开传播、流空闲超时、背压透传 | ✅ |
| `lib/daily-mark.mjs` | 当日耗尽标记（GINKA free 429），按北京日期，跨天自动失效 | ✅ |
| `lib/http-util.mjs` | JSON 响应、读请求体（64MB 上限）、鉴权（只认 `poolApiKey`） | ✅ |
| `lib/logger.mjs` | 异步批量文件日志 + 按大小轮转 | ✅ |
| `lib/ui-data.mjs` | `/ui-data` 聚合（WorkBuddy / 豆包 / 签到），每路独立 TTL 缓存 + inflight 去重 | 间接 |
| `lib/tokens.mjs` | 共享 token 估算：`estimateTokens` / `requestText` / `estimateRequestTokens`（pool、豆包共用） | ✅ |
| `lib/upstream-errors.mjs` | 共享错误文案识别：`TOO_LONG_RE` / `isTooLong` / `parseContextLimit` | ✅ |
| `lib/context-limits.mjs` | 运行时学到的 provider 上下文上限（too_long 后记 5 分钟 TTL，提前跳过装不下的上游） | ✅ |
| `lib/openai-adapter.mjs` | 通用 OpenAI Chat Completions 兼容适配器（Anthropic⇄OpenAI，流式/非流式）：provider.type=`openai` 时由 pool 调用，可接火山方舟/智谱/MiniMax 等任何 OpenAI 兼容免费额度 | ✅ |
| `ui.mjs` | 管理页 HTML（从 `?key=` 或页面表单读入 key 存 localStorage，不再由服务端注入） | — |

### 请求流程（`/v1/messages`）

1. 鉴权 → 读 body（上限 64MB）→ 解析 JSON。
2. `model` 命中 route 名则用它，否则用 `defaultRoute`。
3. `planAttempts`：跳过 `no_provider / no_apiKey / outside_window / exhausted / cooldown / context_limited`；
   若一个可用都没有，则把「仅冷却中」的条目当兜底再试一次（避免冷却叠加时全线 502）；
   若一个可试条目都没有且其中存在被 `context_limited` 跳过的（哪怕同时还夹着 exhausted/outside_window），直接回 400 让客户端压缩。
   上下文容量取「`entry.maxContextTokens ?? provider.maxContextTokens` 静态值」与「学到的上限」中更小者，与 `estimateRequestTokens(payload)` 比较。
4. 按顺序对每个条目 `sendUpstream`（带 `headersMs` 超时 + 客户端断开信号）。
5. 非 2xx：`classifyUpstreamError` → `{action:'too_long', limit}` 或 `{action:'retry_next', kind, cooldownSeconds}`
   - 上下文超长 → **不冷却**，记下该 provider 的上限（`contextLimits.observe`，有数字用数字，没有用当前估算值）并**继续试链上下一个 provider**（不同上游窗口不同）；
     整条链都装不下才回 400 `prompt is too long`（Claude Code 会自动压缩重试）；
   - 401/402/403 → 冷却 60s；429 → 30s（GINKA free 额外打「当日耗尽」标记）；5xx/其它 → 15s；网络错误/超时 → 30s；
   - 记录 `health.markFail` 与 `tried`，换下一个条目。
6. 2xx：`health.markOk` + 延迟，`writeHead` 后 `pipeUpstreamResponse` 原样透传（支持 SSE 与非流式），
   流空闲超过 `idleMs` 主动 abort 上游并收尾。
7. 全部失败 → 502，日志写入 `logs/pool-errors.log`（格式与旧版一致）。

### 行为变化（均为兼容性增量）

| 项 | 旧 | 新 |
|---|---|---|
| 上游不回响应头 | `fetch` 永久挂起 | `timeouts.headersMs`（默认 600s）超时 → 冷却并换下一个 |
| 上游开流后卡住 | 永久挂起 | `timeouts.idleMs`（默认 300s）空闲 → abort 上游并结束响应 |
| 客户端断开 | 上游继续跑（继续扣额度） | `res close` → `AbortController` 取消上游请求 |
| 响应写入 | 忽略背压 | `res.write` 返回 false 时等 `drain` |
| 配置写入 | 直接 `writeFileSync`（写一半崩就坏） | tmp + rename 原子写，写前校验 |
| 配置读取 | 每请求读盘 + JSON.parse | mtime+size 缓存，外部改文件仍然立即生效 |
| 观测 | 只有 `/admin/status` + 文本日志 | 新增 `GET /admin/metrics`（每 provider 成功/失败次数、最近错误、最近延迟） |
| 429/5xx 冷却 | 固定秒数 | 遵守上游 `Retry-After`（秒数或 HTTP 日期，夹到 1–3600s），缺失时回落默认值 |
| 管理面鉴权 | `/admin/*`、`/ui-data` 不校验 key；`authorized` 接受写死的 `pool-local-key` | pool 的 `/admin/*` + `/ui-data` 统一要求配置里的 `poolApiKey`；doubao-proxy 的 `/admin/*` 同样要求各自 `apiKey`；`/ui` 不内嵌 key，页面从 `?key=` 读取并存 localStorage |
| 上下文超长 | 第一个上游报 too_long 就 400，整条链路截断 | 学上限 + 继续试下一个 provider；整条链都装不下才 400（含 `prompt is too long`） |
| 日志 | `appendFileSync` 同步写、无限增长 | `lib/logger.mjs`：内存队列 + 异步批量落盘，2–4MB 自动轮转（`.1`/`.2`）；成功访问日志单独写 `logs/pool-access.log` |
| 豆包账号选择 | `resolveCookie()` 异步当同步用（Promise 恒真，未登录槽也会被选中） | `await resolveCookie()`，未登录槽直接跳过 |

`config.json` 可选新增：

```jsonc
"timeouts": { "headersMs": 600000, "idleMs": 300000 },          // 缺省即此值；0 表示不限制
"providers": { "workbuddy": { "maxContextTokens": 1048576 } }   // 可选：静态上下文上限，估算超限时预跳过该 provider
```

### 端点（与旧版完全兼容，仅新增一个）

| 方法 | 路径 | 说明 |
|---|---|---|
| POST | `/v1/messages` | Anthropic Messages |
| POST | `/v1/messages/count_tokens` | 本地估算 |
| GET | `/v1/models` | route 列表 |
| GET | `/admin/status` | 链路状态（skip / window / cooldown） |
| GET | `/admin/metrics` | **新增**：Provider 运行时计数 |
| POST | `/admin/model` | 改模型 / 改 key / 换链路 |
| POST | `/admin/reset-cooldown` | 清冷却 |
| POST | `/admin/ginka-mark` | 手动置/清 GINKA 当日耗尽 |
| GET | `/admin/config` | 脱敏配置 |
| POST | `/admin/checkin` | 触发 checkin.py |
| GET | `/ui-data` | 管理页数据 |
| GET | `/ui` `/` | 管理页 |
| GET | `/health` | 健康检查 |

## 3. doubao-proxy 数据目录隔离

`doubao-proxy/server.mjs` 的账号态（`doubao-auth-*.json`）与 CLI profiles 目录原先写死在源码目录，测试会读写真实登录态。
现在支持 `DOUBAO_PROXY_DATA`（默认仍是源码目录，生产行为不变），测试用临时目录启动，整套测试不再依赖网络/真实账号。
隔离模式下（`DOUBAO_PROXY_DATA` 已设）豆包直连通道不再扫描本机浏览器 Cookie、也不读本机豆包 CLI 登录态，
否则测试会借宿主真实 Cookie 打外网（单个用例 ~63s 且消耗真实额度）。
pool.mjs 同理支持 `CREDIT_HUB_DATA`（默认源码目录）隔离 `logs/` 与 `state/`，测试不再往生产 `pool-errors.log` 写 fake_* 记录。

## 4. doubao-proxy 拆文件与死代码清理（M2）

- `doubao-proxy/server.mjs` 从 739 行降到 ~490 行：Anthropic↔豆包提示词/回复纯函数搬到 `messages-format.mjs`
  （`anthropicToAcpPrompt` / `anthropicToDoubaoPrompt` / `extractJsonValues` / `doubaoTextToAnthropicBlocks` / `HARNESS_FRAMING` / `TOOL_FORCE_FIRST_TURN`），
  扫码登录页搬到 `cli-login-page.mjs`；`server.mjs` 顶部 import 回来，逻辑逐字不变。
- 删除 `doubao-proxy/adapter.js`（63KB）与 `doubao-proxy/cli.js`（28KB）：全仓 0 引用（adapter 只引用 cli，未接入 server）。
- 豆包的 `estimateTokens` 与 `ACP_TOO_LONG_RE` 改为引用 `lib/tokens.mjs` / `lib/upstream-errors.mjs`。

## 5. 测试

- `tests/pool-core.test.mjs`：config / failover / health / daily-mark / upstream / http-util / tokens 单测。
- `tests/shared-lib.test.mjs`：tokens、upstream-errors、classifyUpstreamError(limit)。
- `tests/pool-context.test.mjs`：too_long 续试下一个 provider、学到上限后跳过、全链 too_long / context_limited → 400。
- `tests/pool-timeouts.test.mjs`：进程内 createPoolApp + 假上游，验证 header 超时 502、流空闲超时收尾、`/admin/metrics`。
- `tests/doubao-messages-format.test.mjs`：豆包提示词/标签解析纯函数。
- 其余测试文件保持通过。`npm test` 共 87 个用例全绿。

## 6. 后续可做（按收益排序）

1. **doubao-proxy 仍是单文件**：m2 已把豆包的消息纯函数与登录页拆出；协议转换、账号轮换与 HTTP 路由仍在一起，
   可继续拆 `adapter` / `accounts` / `app`，先补纯函数单测再拆。
2. **计时指标落盘/滚动窗口**：现在 `health.snapshot()` 只有累计计数与最近一次错误，足够看“现在是否健康”，
   但看不了趋势；可加环形缓冲（最近 N 次延迟）或定时写 `state/metrics.json`。
3. **上游上下文上限是「学到了才记」**：目前只在撞到 too_long 后记 5 分钟；可结合 `/codebuddyFE/models` 的 `maxInputTokens` 等目录信息预热。
4. **下游协议适配统一**：三个 proxy 各自实现了一套 Anthropic SSE 拼装，可抽公共 `lib/anthropic-sse.mjs` 复用；token 估算已统一到 `lib/tokens.mjs`。

## 15. pool 入口瘦身：`createPoolApp` 工厂 + 路由表 + 请求构造统一（2026-12-30）

- **`lib/app.mjs`（新增）**：`createPoolApp({ configPath, dataDir, rootDir })` 把原来 `pool.mjs` 里的全部运行时状态
  （store / health / ginkaMark / contextLimits / stickiness / accountPool / ui / accountAdd / selfcheck / logger）
  和全部 handler（`/v1/messages` 编排、探活、管理面、自检自修、定时任务）收进一个工厂，**不再有模块级单例**。
  返回 `{ server, store, health, …, start, shutdown, listen }`；`start(cfg)` 启动定时任务并监听端口，`shutdown()` 清定时器 + 刷日志退出。
- **`pool.mjs`（56 行）**：只剩「建 app → 注册信号 → start」，角色退回真正的薄入口。
- **`lib/dispatch.mjs`（新增）**：`resolveRoute(method, pathname)` 把一长串 `if (url.pathname === …)` 改成 `EXACT_ROUTES` 表 + 前缀规则
  （`/admin/account/<action>` → `{name:'accountAction', params:{action}}`）；`isAdminPath()` 收敛 `/admin/*`、`/ui-data` 鉴权判定。
  `app.mjs` 用 `ROUTE_HANDLERS[route.name]` 分发，新增端点只改两张表。
- **`lib/provider-call.mjs`（新增）**：`buildProviderRequest({ pv, token, body, clientReq, accountHint })` 统一拼上游 URL/头/体
  （OpenAI 兼容 vs Anthropic 兼容），真实路由与 `probeProvider` 共用同一份构造，消除两处手拼造成的探活/路由漂移。
  导出 `isOpenAIProvider / openaiChatPath / upstreamUrl`。
- **测试**：新增 `tests/provider-call.test.mjs`（5 项）、`tests/dispatch.test.mjs`（4 项）；
  `tests/pool-failover.test.mjs` 改为**进程内**用 `createPoolApp` + `app.server.listen(0)`（不再 spawn 子进程），9 项全绿。
  `node --test tests/*.test.mjs` 共 171 项全绿。
- **其它并行改动**（同一天，另一条线）：`lib/selfcheck-host.mjs`（主机体检：磁盘/端口/watchdog）、`lib/selfcheck-report.mjs` 等，
  已并入 `lib/app.mjs`（import `runHostChecks`、`crypto`）。
## 8. 账号级调度 + 会话粘性（M3 / P2）

- **账号级冷却 + 指数退避**（`lib/health.mjs`）：`markAccountFail(provider, account, {seconds})` 只罚账号（`base*2^(n-1)`，封顶 300s），
  不动 provider 级冷却；`markFail(provider, {..., account})` 带 account 时同样走账号级（返回实际 `cooldownSeconds`）。
  `markOk(provider, ms, account)` 清账号退避；`snapshot()[provider].accountCooldowns` 暴露当前冷却中的账号。
- **会话粘性**（`lib/stickiness.mjs`）：`conversationKey(req, payload)` 取头（`x-conversation-id/x-session-id/x-chat-id/x-thread-id`）>
  `payload.metadata.user_id` > 首条 user 文本哈希；`createStickiness()` 记 `key → {provider, account}`（TTL 30min，最多 2000 条）。
- **pool 接线**（`pool.mjs`）：命中粘性的 provider 在 `plan.attempts` 里排到最前（只做排序偏好，不改变可用性）；
  发送上游时若粘性 provider 与当前条目一致且粘性账号非空，附加 `x-doubao-account: <account>`（provider 可用 `accountHeader` 覆盖头名）；
  成功 2xx 时按上游回显的 `x-doubao-account` 记录 (`provider, account`)；失败且上游带账号头时只做 `markAccountFail` 并解除该会话账号绑定（`stickiness.set(ck, provider, )`），
  不带账号头则维持 provider 级冷却；`/admin/metrics` 增 `stickiness: {size}`，`/admin/reset-cooldown` 一并清空粘性表；
  `pool-access.log` 行尾附 `acct=<acct|-> est=<tokens> ms=<duration>`。
- **doubao-proxy 部分**（`doubao-proxy/server.mjs`）：读取 `x-doubao-account` 偏好 key，把对应账号排到候选首位
  （ACP：`acpAccountCandidates(preferredKey)`；Chat：`chatOrder` 里 preferred 对应 slot 提前；`default` 映射 `slot-1`）；
  任一响应（成功/错误）在 `headersSent` 前设置 `x-doubao-account` 回显实际账号（ACP 首轮尝试前就按候选 key 设置，保证流式也生效）。
- 测试：`tests/pool-accounts.test.mjs`（6 项：health 账号级/退避/reset、hashCode、conversationKey、markAccountFail）、
  `tests/pool-accounts-e2e.test.mjs`（5 项：粘性记录+access 日志、同会话带账号头、不同会话不带、reset 清粘性、账号级失败不罚 provider）；
  `npm test` 共 98 项全绿。

### 8.1 minimax / loomy 多账号自动切号（2026-12-29）

- **`lib/accounts.mjs`** (`createAccountPool`): 给配了 `accountsKind` 的 provider 用的账号池。
  - `candidates(provider, pv, {preferredKey, isCooled})`：读账号文件（minimax: `state/minimax-accounts.json`，key=`uid`，token=`accessToken`；
    loomy: `state/loomy-accounts.json`，key=`userId`，token=`session`，文件缺失时回落单号 `loomy-account.json`），并发拉余额（60s 缓存，
    单号 2.5s 超时，失败沿用旧值/未知按垫底），返回按 `orderCandidates` 排好的候选：冷却中过滤 → 粘性号优先 → 余额降序 → 未知垫底 → 文件顺序。
    provider 没配 `accountsKind` 或账号文件缺失/没有效 token 时返回 `null`（pool 回落原来的单 key 路径）。
  - 余额接口：minimax `POST {balanceBase|agent.minimax.cn}/matrix/api/v1/commerce/get_membership_info`（`op_credit_summary.total_remaining_amount`）；
    loomy `GET {balanceBase|loomy.xunfei.cn}/api/workspace/auth/points-summary`（`data.permanent + data.daily`）。
  - `ensureFreshToken('minimax', acct)`：`expiresAt` 缺失或 <5 分钟到期时调用 `refreshMiniMaxToken` 并原子写回 `minimax-accounts.json`；
    `refreshExpiring('minimax', {marginMs:30min})` 供 pool 的 30 分钟定时任务刷新所有临期号。
  - `snapshot()` 给 `/admin/metrics` 的 `accounts` 字段（各号 key/label/balance/expiresAt，不含 token）；`reset()` 清余额缓存。
- **pool.mjs**：`handleMessages` 里每个链上条目若 `pv.accountsKind` 则先 `accountPool.candidates(...)`：
  - `null` → 原有单 key 路径（doubao/workbuddy/ginka 不变，含 `x-doubao-account` 头回显逻辑）。
  - `[]`（有账号但都在冷却）→ `tried: provider no_account`，换下一个 provider。
  - 否则**逐号尝试**：发请求前 minimax `ensureFreshToken`（失败只罚该号）；非 2xx 且 `too_long` → 记上限并跳到下一个 provider；
    minimax 401 且未重试过 → 强制刷新一次原地重试；其余 401/402/403/429/5xx → 只 `markAccountFail(provider, key)`、解除该会话对该号粘性、
    继续试下一个号（所有号都失败才继续下一个 provider）；网络错误仍是 provider 级 `markFail` 并跳到下一个 provider。
    成功 → `markOk(provider, ms, key)`、`stickiness.set(ck, provider, key)`、access log `acct=<key>`。
  - `refreshMinimaxTokens()`：每 30 分钟（+ 启动时）调 `accountPool.refreshExpiring('minimax')`，**不再**把某个号的 token 写回
    `config.providers.minimax.apiKey`（该字段只作账号文件不可用时的单 key 兜底）。
  - `/admin/metrics` 增 `accounts: accountPool.snapshot()`；`/admin/reset-cooldown` 一并 `accountPool.reset()`。
- **config.json**：`providers.minimax` / `providers.loomy` 增 `accountsKind` + `accountsFile`；可选 `balanceBase`、`balanceTtlMs`（测试/自建中转用）。
- 测试：`tests/pool-multi-account.test.mjs`（9 项：orderCandidates 纯函数 2 + e2e 按余额选号、账号级失败换号并落下一个 provider、
  全冷却 no_account、粘性优先于余额翻转、loomy openai 选号、loomy 402 冷却、metrics accounts 不泄 token）；`npm test` 共 110 项全绿。

## 7. 上下文窗口对齐（WorkBuddy 小上限后端 + 客户端窗口）

- **WorkBuddy 11115 小上限后端重放**（`workbuddy-api-proxy/src/services/codebuddy/api.js`）：
  同一个 `deepseek-v4.1-flash` 模型名后面有 100k 与 1M 两套上下文上限的后端在轮转；
  收到 `prompt is too long: N > 100000 maximum`（上限 < 1M）时**同请求原地重放**（默认 2 次，`CODEBUDDY_SMALL_CONTEXT_RETRIES` 可调，不换号），
  大概率落到 1M 后端；真正 `> 1048576 maximum` 不重放。测试：`tests/codebuddy-small-context-retry.test.js`。
- **客户端窗口对齐**（`~/.claude/settings.json`，非仓库文件）：
  Claude Code 对带 `[1m]` 后缀的模型固定按 1M 算窗口（会无视 `CLAUDE_CODE_MAX_CONTEXT_TOKENS`），
  所以走 8799 时应写 `ANTHROPIC_MODEL=pool-main`（不要 `[1m]`）并设 `CLAUDE_CODE_MAX_CONTEXT_TOKENS=200000`，让它按 20 万提前自动压缩。
  **现状（2026-12-29 14:58 后）**：settings.json 的 `ANTHROPIC_BASE_URL` 是 `http://127.0.0.1:8318`（cli-proxy-api），
  模型 `deepseek/deepseek-v4.1-flash`，`CLAUDE_CODE_MAX_CONTEXT_TOKENS=1000000`——当前没有经过 8799；
  要回到 8799 需改 `ANTHROPIC_BASE_URL=http://127.0.0.1:8799` 并改用 `pool-main`。**改动需重启 Claude Code 生效**。

## 10. 豆包通道调整（2026-12-29）

- pool config 的 `providers.doubao.maxContextTokens` 已去掉：小请求豆包不再被 `context_limited` 预跳过，前面全挂时能兜底。
- `doubao-proxy/server.mjs`：**带 tools 的请求先走直连 Chat 通道**（Cookie `/chat/completion` SSE，工具走 `<dsh_tool_call>` 文本标签协议，~4s/次），
  直连失败（超长/错误）才回落 ACP Task 通道（豆包 CLI，~13s，有 262144 字符截断兜底）。无 tools 仍走直连。
  `runChatChannel(req,res,payload,{fallback})` 抽成函数：`fallback:true` 时失败不写响应返回 false 交给 ACP；否则写 502。
- 实测：带 tools 请求 4.3s 返回 `tool_use`（Bash），多轮 tool_result 回传正常（4.0s）；8799 端到端在 loomy/minimax/workbuddy 冷却时兜底到 doubao 200（3.6s）。

## 9. Loomy 接入（2026-12-29）

- Loomy（讯飞）有 **OpenAI 兼容**的推理端点：`POST https://loomyad.xunfei.cn/api/v1/chat/completions`，
  鉴权 `Authorization: Bearer <session>` + `X-Loomy-Client: loomy-desktop/2.0.0`；模型目录的 `protocol` 是 `openai_chat`。
- `config.json` 新增 provider `loomy`：`{type:"openai", baseUrl:"https://loomyad.xunfei.cn/api/v1", apiKey:<session>, model:"Hy4-Flash", extraHeaders:{"x-loomy-client":"loomy-desktop/2.0.0"}}`；
  `pool-main` 顺序：`ginka_free → loomy → workbuddy → doubao`。
- 登录：`loomy-login-server.mjs`（127.0.0.1:8798）提供 `/loomy/sms`（短信验证码，HMAC 签名，替代微信扫码）、
  `/loomy/login`+`/loomy/callback`（微信扫码，官网回调要握手 cookie，通常不可用）、`/loomy/status`。
  登录成功存 `state/loomy-account.json` 并追加到 `state/loomy-accounts.json`（支持多账号），`ui-data` 读取多账号显示积分。
- 每日签到：`POST https://loomy.xunfei.cn/api/workspace/points/daily-check-in {businessDate}`（本地脚本 `loomy-checkin.mjs`）。
- UI 新增 Loomy 卡片（积分/模型切换/签到状态）与链路项。

## 11. 豆包 ACP 移除（2026-12-29 精简为纯直连）

- 删除 doubao-proxy 的 ACP 通道：acp-client.js / acp-runner.js / mcp-stdio-server.js / tool-bridge.js / cli-profiles.mjs / cli-login-page.mjs 及对应测试；
  server.mjs 只剩直连 Chat 通道（Cookie /chat/completion SSE + <dsh_tool_call> 文本标签），带不带 tools 同一通道。
  /login/cli/* 端点返回 410（/login/cli/status 保留兼容）；/admin/accounts 改为直连槽状态。
  anthropicToDoubaoPrompt 加 maxChars 字符预算（trimForCharBudget）自截断旧历史。
  备份：.superpowers/sdd/credit-hub-m3/before/doubao-acp-backup/。

## 12. 每日自检 + 自修（2026-12-30）

- **`lib/selfcheck.mjs`**：`createSelfcheck({ getCfg, describeRoutes, stateDir, collectUiData, probeProvider, repairers, fetchImpl, now })`
  → `{ run, latest, due, listFiles }`。`run({ probe, reason, repair })` 依次检查：配置可读 / 链路 provider 存在 / 凭据齐全 /
  每条路由的可用性（skip 原因）/ 本机下游 `127.0.0.1:*` `/health` / 下游账号摘要（workbuddy·doubao·loomy·minimax·签到）/
  各 provider 上游探活（直接打 `max_tokens:1`，不写 health 状态；当日 exhausted 或窗口外记 skip；
  多账号 provider 按余额序逐个账号试，任一成功即 ok，全失败时 detail 带各号错误）。
  结果写 `state/selfcheck-YYYY-MM-DD.json`（同日重跑覆盖），保留最近 14 份自动清理。
- **自修阶段（repair pass）**：检查之后（`opts.repair !== false` 且接了 `repairers`）按检查结果执行修复钩子，
  修复成功会复检受影响项（routes / accounts / downstream / 指定 provider 探活），动作与结果写进报告
  `repairs: [{id, action, ok, detail, at}]` 与 `repaired: boolean`：
  1. `resetCooldown(provider)` —— 路由里该 provider 在冷却（`skip==='cooldown'` 或 `cooldownUntil`）但探活已 OK → `health.clearCooldown`；
  2. `clearExhausted(provider)` —— `probe.<name>` skip 且 detail 含「耗尽」或 route detail 出现 `name(exhausted)` →
     绕过标记真探活（`probeProvider(name, {ignoreSkip:true})`）通了才 `ginkaMark.clear()`，真耗尽保留标记；
  3. `runCheckin()` —— `accounts.checkin` 非 OK → 重跑 `checkin.py` + `ui.clearCache()`；
  4. `refreshTokens()` —— `accounts.minimax` WARN 且 detail 含「过期」→ `refreshMinimaxTokens({marginMs: 1h})`；
  5. `restartDownstream(origin)` —— `downstreamhttp://127.0.0.1:*` FAIL → 按 `DOWNSTREAM_RESTART` 映射
     （3088→`workbuddy-api-proxy/src/index.js`，8791→`doubao-proxy/server.mjs`）`cmd /c cd /d … && node … >> selfcheck-restart.log 2>&1`
     detached 拉起后轮询 `/health` 最多 12s。
  每个钩子独立 try/catch：抛错记一条失败不影响其它修复；修不了的（缺凭据 / 上游持续 429 / workbuddy 需人工重登）留给报告。
- **调度（pool.mjs）**：30s 轮询 `selfcheck.due('08:30')`（北京时间；判定依据是 `state/` 下当天结果文件是否存在，
  所以进程 08:30 没开机、晚些起来也会补跑一次）。到点先清 ginka 当日标记 + 跑 `checkin.py`，再跑全量自检（含自修）。
- **端点 / UI**：`GET /admin/selfcheck`（`{latest, due}`）、`POST /admin/selfcheck`（立即跑一次，`{"probe":false}` 可跳过探活，
  `{"repair":false}` 只检不修）；`/ui`「自检」标签页显示最近一次报告、本次自修清单（已修复/未修复）与「立即自检」按钮。
- **429 标记修复**：只有 `isExhaustedError(detail)` 为真的 429（额度用尽文案）才给 GINKA 打当日耗尽标记；
  并发限流（`allows N concurrent request(s)`）不再误标整天跳过。
- 测试：`tests/pool-selfcheck.test.mjs`（16 项，含 6 项自修用例），`tests/pool-core.test.mjs` 增 `isExhaustedError` / `health.clearCooldown` 用例；`node --test tests/*.test.mjs` 共 115 项全绿。

## 13. 豆包 ACP 会话复用：跨轮次省掉 13s 冷启动（2026-12-30）

- 背景：2026-12-30 按用户「不要 chat，我做的都是长任务」恢复 ACP（Task）为带 tools 的默认通道（无 tools 仍走直连 Chat）。
  ACP 每次**新会话**（`doubao acp serve` 冷启动 + 连接器/沙箱/技能加载）实测 ~9-13s（~55k 字符 prompt），
  而同一条存活会话里再发一轮 `session/prompt` 只要 ~1.5-2s 首活动、~3.5-4s 完成。
- `doubao-proxy/acp-runner.js`：
  - 最终回答（`final`）后**不再立刻关会话**：标 `reusable` 空闲保活（10 分钟闲置回收，上限 `MAX_IDLE_SESSIONS=6`，LRU 淘汰）。
  - 下一轮同对话请求命中空闲会话时**只发增量**（`renderDeltaPrompt`：跳过 assistant 回声，只渲染新 user/tool_result 文本），
    经 `session/prompt` 直接续聊；失败（超长/会话失效）关掉它并用完整（截断后的）历史开新会话重发一次（保底 = 原行为）。
  - 命中判定 `idleDeltaFor`（纯函数）：账号 / tools 指纹 / system 指纹 / model / effort 全一致，
    且新请求 messages 是会话已消费消息（`seen` = 每条消息发送文本的 sha1 序列，不含 cache_control 等易变字段）的严格前缀延伸、结尾是 user 消息
    （末尾由 Claude Code 追加的 `role:"system"` 提醒先跳过再判结尾，提醒仍随增量渲染为 `[系统]` 发出）。
  - 2026-12-30 实测定位复用打不中的真因并修：① Claude Code 每次请求在 messages 末尾追加 `role:"system"` 的 `<total_tokens>N tokens left</total_tokens>` 提醒，
    原「最后一条必须是 user」判定直接拒绝；② system 末尾被追加纯文本 `gitStatus:` 快照（工作区 M/?? 状态与 Recent commits，文件一改就变）与 `<total_tokens>N` 计数。
    `stableSystemText` 现在从 `gitStatus:` 标记起截断快照、抹平 `<total_tokens>` 计数，再剥 `<env>`/日期/cwd 等动态片段后算指纹。
    探针连续三轮：冷启动 7.3s → 复用 4.1s → 4.5s；git 工作区变动与含工具回合后的下一轮 user 消息均命中复用。
  - 工具回合的续接（MCP `tool_result` 回填）路径不变，续接后同样更新 `seen`，回合以 final 收尾后进入空闲可复用态。
  - `doubao-proxy/server.mjs`：ACP task 增加 `system`（算 system 指纹用）。
- 实测（8791 `/v1/messages` 带 tools 同一对话连续三轮）：11.4s → 4.5s → 3.9s；
  runner 层工具回合：新会话 14.3s → tool_result 续接 3.1s → 下一轮 user 消息（增量复用）4.1s。
- 测试：`tests/doubao-acp-reuse.test.mjs`（10 项纯函数：hashMessages / toolsFingerprint / sysFingerprint（stableSystemText 剥掉 `<env>`、日期、cwd、git 状态快照、`<total_tokens>` 计数后的稳定部分）/ renderDeltaPrompt / idleDeltaFor）。
- 已知：会话复用仅命中同对话后续轮次；首轮仍是冷启动 ~10-14s（方差大）。新会话结束 10 分钟内会在 `doubao.err.log` 看到 `[acp] 复用空闲会话，只发增量 N 字符`。

## 14. 积分归零账号直接打标签跳过（2026-12-30）

- `lib/accounts.mjs`：`orderCandidates` 新增 `skipZero`（默认 true）——余额已知且 `<= 0` 的号直接过滤，粘性也救不回来；
  导出 `isZeroCredit(balances, key)`。余额接口字段缺失时 `fetchBalance` 返回 `null`（按未知排最后），不再兜底成 0 误判归零。
- `candidates()` 返回值改为 `{ list, skipped: { zeroCredit: [], cooled: [] } }`（原先只返回数组）；`pool.mjs` 两处调用点同步改。
- 选号阶段因积分归零无号可用：`tried` / 错误日志打 `minimax: zero_credit(mm-a,mm-b)` 标签并直接落到链上下一个 provider，不再白跑一次 402；
  探活（`probeProvider`）detail 写「账号积分归零，已跳过（zero_credit: …）」；`/admin/metrics` 的 `accounts[].zeroCredit` 布尔标签同步暴露。
- 余额缓存 TTL（默认 60s，测试 30ms）过期后会重新查余额，签到/重置后积分恢复即自动重新参与选号。
- 测试：`tests/pool-multi-account.test.mjs` 更新为 11 项（新增纯函数归零过滤 + e2e zero_credit 标签用例）。

## 16. P1：provider 能力标志化 / count_tokens 统一口径 / config.update 事务化（2026-12-30）

- **provider 能力标志**（`lib/failover.mjs`）：新增 `retries401OnRefresh(providerName, pv)`，把原来 `app.mjs` 里写死的
  `entry.provider === 'minimax' && upstream.status === 401` 改成读能力标志——默认 minimax（或 `accountsKind==='minimax'`）才在 401 时
  强制刷新重试，可用 `pv.refreshOn401` 显式开/关。与已有的 `isExhaustible`（`exhaustOn429`）对称，接新 provider 不用改核心分支。
- **count_tokens 统一口径**（`lib/app.mjs` `handleCountTokens`）：原来按原始 JSON 字符数另算一套（还会把 JSON 语法噪音算进去）；
  改为复用 `estimateRequestTokens(payload)`（system / tool_use / tool_result / tools 都计入），与路由预判口径一致；非法 JSON 回落 `estimateTokens(text)`。
- **config.update 事务化**（`lib/config.mjs`）：`createConfigStore` 新增 `update(fn)`（读-深拷贝-改-校验-原子写 + 通知）与
  `onChange(fn)` 订阅（`save`/`update` 后触发，返回取消函数）。`app.mjs` 在 `store.onChange` 里统一做 `ui.clearCache()` + `accountPool.reset()`；
  `handleAdminModel`（改 key / 改模型 / 换链）与 `handleAdminApikey` 的 save 分支改用 `store.update`——修掉了此前改 apiKey 漏掉缓存失效的隐患。
- **测试**：`tests/pool-core.test.mjs` 增 `retries401OnRefresh` 与 `config.update/onChange` 用例；`tests/pool-failover.test.mjs` 增 count_tokens 口径用例。
  `npm test` 共 174 项全绿。

## 17. 第二轮 P1：message-dispatch 抽取 + account-add 配置写入收口（2026-12-30）

- **lib/message-dispatch.mjs（新增，225 行）**：把 app.mjs 的 handleMessages（237 行、5 层嵌套）里的上游尝试循环整段搬出来，
  导出 createMessageDispatcher({health, accountPool, stickiness, logError, accessLog, nowMs}) →
  返回 async dispatchToUpstream({cfg, routeName, plan, payload, req, res, clientAbort, fx, timeouts, sticky, ck, estimate, internal, seedTried})
  → {responded, tried, logLine, tooLongDetail}。运行状态全由 deps 注入，可直接单测故障路径。
  handleMessages 只剩 66 行：鉴权 → 读体 → 选路由 → planAttempts → 调 dispatcher → 组织 400/502 回包。app.mjs 1061 → 888 行。
- **lib/account-add.mjs**：新增内部 updateConfig(fn)（structuredClone → fn → saveCfg → onChanged），
  把 remove 的付费兜底分支 / ginkaKey / ginkaClear / paidSave 四处各写一遍的 structuredClone + saveCfg + onChanged 收敛到一处。
- **测试**：新增 tests/message-dispatch.test.mjs 4 项（500 换下一个并 markOk、429+额度用尽标耗尽、too_long 不冷却且记录上限、账号池全归零打标签跳过）。
- 注：同一天另一条并行工作线在写 lib/repair-* 与 lib/config-actions.mjs（repair-store 有 1 个用例当前失败，非本轮改动）。

## 18. 测试全面进程内化 + 缓存失效核对（2026-12-30）

- **5 个 spawn 子进程集成测全部改为进程内**：`pool-timeouts`、`pool-context`、`openai-adapter`(e2e 段)、
  `pool-accounts-e2e`、`pool-multi-account` 改为 `createPoolApp` + `app.server.listen(0)` + 随机端口 `baseUrl`，
  超时用例不再等真实进程启动，整套集成测从秒级 spawn 开销降到毫秒级。
  至此只有 `tests/doubao-server.test.mjs` 仍 spawn（它起的是 doubao-proxy 服务器而非 pool app，不在范围内）。
- **缓存失效调用核对**：`store.onChange` 已统一覆盖「改 config → ui.clearCache + accountPool.reset」；
  `accountAdd.onChanged` 仍保留同两份调用，因为账号文件（state/*.json）变动不走 store.save（已加注释说明）。
  其余 4 处（签到 / 自检 / 修 token / reset-cooldown）是独立动作，保留。
- `npm test` 226 项全绿。

## 19. 自检优化 + LLM 自修（M4，2026-12-30）

- **自检报告模型**（`lib/selfcheck-report.mjs` 新增，纯函数）：每条检查补 `severity`（blocker/major/minor/info）+ `transient` + `code`；
  `status` 四值（ok/warn/fail/skip）保持不变（旧 UI/测试照旧读）。报告新增 `summary`（含 blocker/major/minor/info 计数）与
  `verdict { level: ready|degraded|down|unknown, usableNow, recoverableToday, headline, blockers, majors }`。
  结论判定顺序：配置读不出 → unknown；有 blocker → down；e2e 失败且不可恢复 → down，可恢复/临时 → degraded；
  默认路由可用 → ready；否则按 `getRouteUsability`（usableNow/recoverableToday）判 degraded/down/unknown。
- **下游探活误报修复**（`lib/selfcheck.mjs` `checkDownstream`）：原先一律打 `/health`、404 直接判 fail（18318 每天固定假故障）。
  改为两步：先 TCP 连通性（拒绝/超时才是 fail/major）→ 再 HTTP GET（404/405 = warn/minor「进程存活无 /health」，401/403 = warn/minor，
  5xx = warn/major，无响应 = warn/major）。provider 可选 `healthPath`（`/` 开头、≤100、无控制字符）；配置了还给 404 记 warn/major（配置写错）。
  占位槽没填 key 不检查；额度池自身监听 origin 不纳入下游检查（`selfOrigins`，延迟取值）。
- **并发探活 + 端到端真请求**：`checkProbes` 改 `mapLimit` 并发（`cfg.selfcheck.probe.concurrency` 默认 4，同一 provider 多账号仍在
  `probeProvider` 内串行）；`probeProvider` 支持 `opts.timeoutMs`（`selfcheck.probe.timeoutMs` 默认 15000）并返回
  `httpStatus/errorKind/transient`；`classifyProbeFailure`：429/5xx/超时 → warn（minor/major/transient），鉴权/不可达/模型不存在仍 fail。
  新增端到端检查 `e2eProbe`：loopback 打自己的 `/v1/messages`（`max_tokens: 8`），**走内部请求令牌**（`x-credit-hub-internal`），
  `handleMessages` 用 `fx`（`noopEffects`/`realEffects`）把 12 处运行态写入（health.markFail/markAccountFail/markOk、stickiness.set、
  contextLimits.observe、ginkaMark.mark）全部旁路，探针不污染冷却/粘性/耗尽标记。**启动顺序**：`start()` 改为 `listen(cfg, () => maybeSelfcheck())`，
  先监听成功再跑自检（否则启动补跑时 e2e 与端口检查必误报）。
- **主机侧检查**（`lib/selfcheck-host.mjs` 新增，全部依赖注入）：`host.disk`（<512MB fail/blocker，<2GB 或 <5% warn/major）、
  `host.writable`（state/config 目录可写）、`host.logs`（logs/*.log 总量 >50MB warn/minor、>200MB warn/major）、
  `host.state`（state 体积只报 info，>4GB 才 warn/minor，**永不自动清理**）、`host.port`（非 loopback 暴露 warn/major）、
  `host.watchdog`（心跳文件缺失 skip；>120s 或 PID 不存在 warn/major）。目录体积遍历限 1.5s 预算。
- **LLM 自修（受控）**：
  - `lib/config-actions.mjs`（新增）：`applyConfigAction(cfg, action)` 共享配置原语（`set_provider_api_key` 仅 admin 路由用 / `set_provider_model` /
    `set_route_chain`），原型污染键拒绝、链保留 window、试跑 `validateConfig`；`handleAdminModel` 改为复用 `actionFromLegacyBody` + `applyConfigAction`。
  - `lib/repair-actions.mjs`（新增）：动作白名单（状态类 `clear_cooldown/clear_account_cooldowns/clear_exhausted/run_checkin/refresh_tokens/restart_downstream`，
    配置类 `set_provider_model/set_route_chain/set_default_route` 只提议，**不暴露 apiKey 动作**）、schema 校验、单次条数上限（5 状态 / 3 配置）、
    `createStateExecutor` 前置校验（clear_cooldown 先探活通过才清、clear_account_cooldowns 清账号池 provider 的全部账号级冷却（无探活前置，否则账号全冷却时永远卡死）、run_checkin 6h 内不重复、restart 只认固定 origin）。`set_default_route` 在 `lib/config-actions.mjs` 里（`defaultRoute -> route`，必须已存在，试跑 validateConfig）。
  - `lib/repair-planner.mjs`（新增）：工单构造（脱敏 config 摘要 + 失败检查 + 已脱敏日志尾 + allowedActions）、两层脱敏（精确替换 cfg 密钥 +
    正则兜底 sk-/Bearer/JWT/?token=）、`parseJsonObject`（去围栏 + 括号深度扫描，解析失败返回 null 不 eval）、`diagnoseWithLLM`（loopback 带内部令牌，
    `x-credit-hub-mode: repair`，`max_tokens` 1500，timeout 45s）。
  - `lib/repair-store.mjs`（新增）：提议落盘 `state/repair-proposals-YYYY-MM-DD.json`（24h 过期，保留 7 天）、配额/指纹/熔断
    （`state/repair-quota-YYYY-MM-DD.json` 按天 + `state/repair-state.json` 跨天保存指纹/熔断 — 指纹 6h 冷却、48h 最多 2 次、needs_human；
    每日 2 次诊断、定时最多 1 次、配置批准每日 3 次；连续 2 次失败熔断 6h、429 退避 1h）、`state/config-backups/config-<id>.json` 备份。
  - `lib/repair-worker.mjs`（新增）：`runAfterSelfcheck(report)`（无 major/blocker → not_needed 不烧 token → 否则诊断 → 状态类执行 + 配置类提议 →
    状态动作成功则复检 → 修好清指纹）、`decide({id,decision})`（approve 校验 baseConfigHash 一致 → 备份 → 应用 → applied；reject），
    `rollback({id})`（读备份写回），`status()`（pending/applied/quota）。
- **端点**：`GET /admin/selfcheck` 增 `repair` 摘要；`POST /admin/selfcheck` 支持 `{diagnose:false}`，默认跑完自检后接 `repairWorker.runAfterSelfcheck`；
  新增 `POST /admin/repair/decide {id, decision}`、`POST /admin/repair/rollback {id}`（dispatch 表已注册）。定时自检后也跑一次（scheduled=true）。
  `CREDIT_HUB_SELFCHECK_SCHEDULE=off` 可关掉定时自检（测试/隔离）。
- **UI**（`web/app.js`）：`renderSelfcheck` 顶部加 verdict 结论 badge（ready/degraded/down/unknown）+ severity 标记 + 扩展 summary；
  独立 `#repairBox`（`renderRepairBox`，`dataset.sig` 幂等渲染，3s 轮询不抹掉确认态），显示最近诊断状态 / 待批准提议（两段式确认：批准 → 确认写入 config.json / 取消；
  拒绝）/ 已应用（回滚），`window._repairConfirming` + `window._repairBusy` 闭包。
- **测试**：`tests/selfcheck-report.test.mjs`(11)、`tests/selfcheck-host.test.mjs`(8)、`tests/config-actions.test.mjs`(8)、
  `tests/repair-actions.test.mjs`(17)、`tests/repair-plan.test.mjs`(11)、`tests/repair-store.test.mjs`(10)、`tests/repair-flow.test.mjs`(9)；
  `tests/pool-selfcheck.test.mjs` 注入 `tcpProbe` 并把 429/5xx 语义改 warn。全量 `npm test` 235 项全绿。

## 20. LLM 自修开关 / 人工确认 / 输出长度修复（2026-12-30）

- **两个开关（`config.json` 的 `selfcheck.repair`）**：
  - `enabled: false` —— 彻底关掉 LLM 自修（`runAfterSelfcheck` 直接返回 `status:'disabled'`，不诊断、不烧 token、不动手）；
    默认开启（缺省 / `true`）。
  - `autoExecute: false` —— 状态类动作（`clear_cooldown` / `clear_account_cooldowns` / `clear_exhausted` / `run_checkin` / `refresh_tokens` / `restart_downstream`）
    **不再自动执行**，全部降级成「待确认提议」（`kind:'state'`），在 `/ui` 的 AI 自修区点「执行」→ 二段确认后才真正跑；
    `kind:'config'`（`set_provider_model` / `set_route_chain` / `set_default_route`）照旧走「批准 → 确认写入 config.json」。默认 `true`（自动）。
  - 现网 config 已设为 `{"enabled": true, "autoExecute": false}`：AI 只提议，动手前必须经人确认。
- **决定/回滚对 state 提议的处理（`lib/repair-worker.mjs` `decide` / `rollback`）**：
  - `decide(approve)` 且 `kind:'state'` → `executor.execute(action)`（仍带前置校验）；成功记 `applied`，失败记 `failed`（含 `result` 原因）。
    接口层永远按「请求已处理」返回 200 + `{status:'applied'|'failed', detail}`。
  - `rollback` 对 `kind:'state'` 返回 409「状态类动作不可回滚（无配置备份）」（UI 也不给它回滚按钮）。
  - `repair-store` 提议新增 `kind` 字段（默认 `'config'`）与 `failedProposals()`；`worker.status()` 增 `failed` 列表；UI 增「已确认但执行失败」区。
- **无解时明确标注（不再静默空跑）**：模型 `actions` 为空 / 全部被白名单拒绝 → `runAfterSelfcheck` 返回 `needsHuman: true`，
  写进 `report.repair.needsHuman`，`/ui` 最近诊断行显示「需人工处理（白名单里没有能直接修这类故障的动作）」，日志打 `[repair] 模型未给出可执行动作，需人工处理`。
- **输出被截断导致 `parse_failed` 的修复（`lib/repair-planner.mjs`）**：`DEFAULT_MAX_TOKENS` 1500 → 3000，SYSTEM_PROMPT 第 7 条要求
  diagnosis/rationale 各 ≤120 字（实测模型 rationale 写长会被 1500 token 截断，括号不闭合 → parseJsonObject 返回 null）。
  UI 对 `parse_failed` 的 reason 只显示前 80 字符。
- **测试**：`tests/repair-flow.test.mjs` 增 3 项（`enabled=false` 不诊断不执行、`autoExecute=false` 状态动作转提议且批准后才执行、空 actions → `needsHuman`），
  该文件 12 项；全量 `node --test tests/*.test.mjs` 241 项全绿。
- **线上验证**：8799 重启后手动 `POST /admin/selfcheck {}` → `verdict=ready`、`repair.status=diagnosed`、`needsHuman=true`（max_tokens 3000 后不再 parse_failed）；
  `/ui` 自修区正常渲染「最近诊断：已诊断 · 需人工处理（…）」「今日诊断 1/2 · 配置批准 0/3」。

## 21. 豆包直连 Chat 会话复用 + 真流式 + Chat 模式 Expert（2026-12-30）

- 背景：§13 之后带 tools 走 ACP（无真实 thinking，仅占位进度）。探针发现 `/chat/completion` 按 `conversation_id` 在服务端维护历史：
  首轮 `need_create_conversation=true` 后从 `SSE_ACK`/`FULL_MSG_NOTIFY`/`STREAM_MSG_NOTIFY` 拿到 `conversation_id / section_id / index_in_conv`；
  续轮带这三项 + `need_create_conversation=false`、只发新增的非 assistant 文本即可，服务端记得之前内容（实测「记住 7391」→ 下轮答对）。
  **`unique_key` 必须每轮新生成**（沿用上一轮的会回放上一轮的缓存流，204ms 返回同一个 question_id/msgid）。且 `parseActionBarModels`
  此前只取 Work 模式（mode_id=3，21 个模型，无 10040 思考块）；Chat 模式（mode_id=1，agent_mode=2，Fast id=0 / Expert id=3）
  才带 `block_type=10040` 真思考块且照样吃 `<dsh_tool_call>` 标签协议。
- `direct-api.js`：
  - `buildCompletionPayload` 新增 `localConversationId` / `conversation` 参数：续轮填 `client_meta.conversation_id/last_section_id/last_message_index`、
    `need_create_conversation:false`、新 `unique_key`、去掉 `sub_conv_firstmet_type`/`conversation_init_ext`（收进 `messageExt`/`option`）。
  - `createStreamParser` 额外收集 `sectionId` / `messageIndex`（`finish()` 返回；`STREAM_MSG_NOTIFY.meta.index_in_conv` 与 `SSE_ACK.query_list[0].message_index` 取最大）。
  - `chatStream` / `runTask` 透传续轮参数并把 `conversation` 元数据带回归调用方；`runTask` 返回 `conversation: streamInfo`。
  - **ReplyFinish 早收尾**：`SSE_REPLY_END end_type=3` 后上游有时还要挂 ~60s 才 EOF（Work 模型实测 6s 出完正文、62s 才断）。
    `chatStream` 见到 end_type=3 就 `reader.cancel()` 并正常收尾；`followAsync:true` 可关掉（默认提前收尾）。
  - `parseActionBarModels` 把 Chat 模式（`agent_mode===2`）的模型并入目录（`isDefault=false`、冲突 id 跳过），带 `agentMode:2`。
- `chat-reuse.mjs`（新增）：`chatToolsFingerprint` / `chatSnapshot` / `chatReuseRejectReason`（账号、工具、system 指纹、模型 id、effort、
  `messages` 严格前缀延伸且以 user 结尾，尾部 `role:system` 提醒跳过但随增量发）/ `chatDeltaFor` / `newChatConversation` / `nextChatConversation`
  （`CHAT_IDLE_MS=10min`、`MAX_CHAT_CONVERSATIONS=16`）。
- `messages-format.mjs`：`anthropicToDoubaoPrompt` 的字符预算现在先扣 framing/system/工具段（`doubaoToolSections` 共用同一份文本）；
  新增 `renderChatDelta`（续轮只渲染新增的非 assistant 消息，格式与全量渲染逐字一致）；导出 `TOOL_PROTOCOL_TEXT`。
- `server.mjs`：
  - `runChatChannel` 重写：进程内 `chatConversations` Map（TTL/LRU），同对话续轮只发增量（命中失败删状态改开新会话）；
    冷开生成 `localConversationId`；真流式：`onThought`/`onText` 一到达就写 Anthropic SSE（thinking/text 块自适应切换），
    `<dsh_tool_call>` 标签用 `createToolTagFilter` 拦下不外流、收尾统一转 `tool_use` 块；`chatTimeoutMs`（默认 300s）；
    流式中途失败只能结束响应（跟 ACP 一致），未开流失败才能换号/回落 ACP。
  - `handleMessages`：带 tools 时 `cfg.chatTools`（或 `DOUBAO_CHAT_TOOLS`）= `expert`/`fast` → 先走 Chat 模式模型（`pickChatModeModel`
    按 `agentMode=2` 挑 Expert/Fast），失败且未写响应再回落 ACP；未配置仍走 ACP（旧行为）。
  - 本地 `doubao-config.json` 加 `chatTools: "expert"`、`chatTimeoutMs: 300000`（模板同步）。
- 测试：`tests/doubao-chat-reuse.test.mjs`(5)、`tests/doubao-messages-budget.test.mjs`(3)、`tests/doubao-direct-replyfinish.test.mjs`(2)、
  `tests/doubao-direct-api.test.mjs` 增 3 项（parser 元数据 / 续轮字段 / Chat 模型并入）；全量 262 项全绿。
- 实测（8791，2026-12-30）：带 tools 的 Chat Expert 首轮 4.5–7s 出 thinking+tool_use，续轮 tool_result 3.6–4.2s 命中服务端会话
  （日志 `200 chat(reuse 22字)`）；无 tools 的 Work 模型新会话仍可能 62s（上游 `end_type=3` 有时 1s 到、有时 62s 才到，客户端无法更早收尾）。
  风险：Chat Expert 的上下文上限/会话 TTL 未系统验证；ACP 保留为回退。

### 21.1 「Message not found」根因与修复（2026-12-30）

- Claude Code 报 `API Error: Message not found` 的根因：`runChatChannel` 的 `finishOk` 在模型直接吐
  `<dsh_tool_call>` 标签、此前没有任何 thought/text 增量（`sseStarted=false`）时，先 `emitToolUse` 发出
  `content_block_start/delta/stop`——Node 隐式写出 200（无 content-type），随后 `startSse()` 的
  `writeHead` 抛 `ERR_HTTP_HEADERS_SENT` 被顶层 catch 吞掉。客户端只收到「无 `message_start` 的
  `content_block_*`」，Claude Code 流式解析器在 `content_block_stop` 时因缺 message 对象直接抛
  `Message not found`（`isApiErrorMessage`）。修复：`finishOk` 的 streaming 分支第一行先 `startSse()`。
  实测（8791）：带 tools 只出 tool_use 的响应现在为 `message_start → content_block_start/delta/stop →
  message_delta → message_stop`，Content-Type 正确为 `text/event-stream`。
- 同时修 `handleAcpMessages` 的断开检测：`req.on('close')` 在请求体读完（readBody 之后）就会触发，
  把 `clientGone` 误判为 true（对 `connection: close` 等客户端尤其明显），导致占位 thinking / 心跳 /
  流式写入全被跳过、甚至不 `res.end()`。改为 `res.on('close', () => { if (!res.writableEnded) { clientGone = true; stopHeartbeat(); } })`。
- 全量 `node --test tests/*.test.mjs` 262 项全绿；8791 已重启加载修复（重启后复测 SSE 顺序正常）。

## 23. 用法用量监测（2026-12-31）

- **`lib/usage.mjs`（新增）**：
  - 账本：`<DATA_DIR>/usage/usage-YYYY-MM-DD.jsonl`（北京时间按天，`appendFileSync` 写入，失败静默不影响请求）；
    默认保留 90 天（`config.usage.retentionDays` 可调，`0` 永不清理）。记录字段：`at iso route requestedModel provider model account stream ok status outcome
    inputTokens outputTokens cacheReadTokens cacheWriteTokens totalTokens estimatedInputTokens usageMissing elapsedMs ttftMs errorKind error`。
  - 口径：Anthropic `input_tokens` 不含缓存（total = input+output+cacheRead+cacheWrite）；OpenAI `prompt_tokens` 含缓存（total = prompt+completion）。
  - `createResponseSniffer(contentType)`：透传时旁路嗅探（不改字节）。Anthropic SSE 取 `message_start.message.usage` 与 `message_delta.usage`；
    非流式 JSON 最多缓存 4MB 后解析 `usage`；OpenAI 流式由 `relayOpenAIStream` 返回 `usage/ttftMs/outcome`。
  - `createUsageStore({dataDir, now, retentionDays})`：`record` / `summary({days,since,until})` / `recent(过滤+limit/offset)` / `prune`。
    `summary` 输出 `totals`（请求/成功/失败/成功率/输入输出缓存 Token/均耗时/均值首字/生成速度）、`byDay`、单日 `byHour`（24 小时）、
    `byProvider / byModel / byAccount / byRoute`，并按文件 `day:size:mtime` 做缓存。
- **写账本接线**：
  - `lib/message-dispatch.mjs`：每次成功透传收尾写一行（Anthropic 透传经 `pipeUpstreamResponse` 的 `onChunk` 喂嗅探器 + `onFirstChunk` 算首字耗时；
    OpenAI 流式/非流式直接取 usage）；`internal: true` 的自检探针不记。失败尝试不单独记，由 `handleMessages` 按整次请求收尾记一行。
  - `lib/app.mjs` `handleMessages`：整次请求失败记一行——上下文超长 400（`outcome=too_long`）、全上游不可用 502（`outcome=failed`）、
    客户端断开 499（`outcome=client_closed`）；内部探针不记。新增 `GET /admin/usage`、`GET /admin/usage/recent`（`/admin/*` 鉴权）。
  - `lib/ui-data.mjs`：`/ui-data` 增 `usage.today`（今日 totals，供概览条显示「今日用量」）。
  - `lib/upstream.mjs`：`pipeUpstreamResponse` 新增可选 `onChunk/onFirstChunk` 回调与返回值 `idleTimedOut`（向后兼容）。
  - `lib/openai-adapter.mjs`：`relayOpenAIStream` 返回 `{usage, ttftMs, outcome, error}`（旧调用方忽略返回值即可）。
- **UI（`web/app.js` + `web/styles.css`）**：侧栏「运行 → 用量」新增面板：范围切换（今日/近 7 日/近 30 日/全部）+ 刷新；
  指标卡（请求数/成功率/Token 总量/缓存命中/平均耗时/首字耗时/生成速度）；Token 趋势柱状图（今日按小时，其余按天，输入/输出/缓存读堆叠）；
  明细表可切按上游/模型/账号/路由；最近请求列表可按结果与上游过滤，展示时间、状态、上游/模型/元信息、Token、耗时/首字、失败原因。
  打开用量页时即时拉取，停留期间每 15 秒刷新；不与 3 秒 `/ui-data` 轮询耦合。
- **测试**：`tests/pool-usage.test.mjs`（6 项：字段口径、SSE 跨 chunk 嗅探、JSON 嗅探、store 聚合/过滤/清理、真实链路 e2e 覆盖
  Anthropic 流式/非流式 + OpenAI 流式/非流式 + 502 失败 + 400 超长 + 401 不记账 + 重启后账本可读 + WorkBuddy 积分透传）。

### 23.1 积分消耗按上游分开记录（2026-12-31）

- **逐请求积分字段**：`lib/usage.mjs` 的 `anthropicUsageFields` / `openaiUsageFields` / SSE 嗅探器在 usage 块里识别
  `credit` / `credits` / `points` / `point`，有则写入行字段 `credit`；`lib/message-dispatch.mjs` 补 `creditSource:'upstream'` 与
  `creditUnit`（映射：workbuddy→`credits`，doubao/loomy/minimax→`积分`；provider 配 `creditUnit` 可覆盖）。
- **聚合口径**：`summary` 只把积分放进 `byProvider`（含 `credits` / `creditRequests` / `creditUnit`）并额外给 `creditsByProvider`
  `[{provider, unit, requests, creditRequests, credits}]`；`totals`、`byDay`、`byModel`、`byAccount`、`byRoute` **不输出积分合计**，
  避免不同上游单位混算；上游未回传积分的 provider 显示 `creditRequests: 0`（前端显示「上游未回传逐请求积分」）。
- **WorkBuddy 透传**：`workbuddy-api-proxy` 的 Anthropic 转换（`shared-translator.js` 非流式两处、`translator.js` `endMessage`、
  `codebuddy.js` 流式收尾）把上游 `usage.credit` 写入 Anthropic `usage.credit`，池嗅探后即得到每次请求的真实 credits 消耗；
  其它上游仅在响应本身回传积分字段时记录（豆包直连等不回传逐请求积分，UI 会如实标注）。
- **UI**：用量页新增「积分消耗（按上游分开）」卡片区（每上游一张卡：单位、积分合计、有积分记录的请求数/总请求数，无数据标注）；
  按上游明细表新增「积分消耗」列；最近请求行显示 `✧ 数量 单位`；顶部总览不汇总跨上游积分。
- **日志持久化**：`usage/usage-YYYY-MM-DD.jsonl` 落盘（`DATA_DIR` 下，重启/重启服务后历史仍在；默认保留 90 天）；
  `logs/pool-access.log` / `logs/pool-errors.log` 同样落盘但按大小轮转（不保全量历史），请求/响应正文不落盘。
- **注意**：本次同时改了 `workbuddy-api-proxy` 子模块源码，**需要同时重启 pool(8799) 和 workbuddy-api-proxy(3088)**；
  只重启 pool 时 WorkBuddy 积分仍显示「未回传」，但 Token 统计正常。

### 23.2 豆包 / Loomy / MiniMax 积分余额快照估算（2026-12-31）

- **背景**：这三家响应不保证回传逐请求积分字段；在不臆测 token→积分的前提下，用只读余额快照差值做估算，明确标注、独立展示。
- **模块**：`lib/credit-balances.mjs`
  - 采集：豆包 `GET {baseUrl}/admin/balances`（逐槽 `remaining`），Loomy `GET points-summary`（`permanent` / `daily`），MiniMax `POST get_membership_info`（`total_remaining_amount`）；全部可注入 `fetchImpl`，单家/单账号失败静默，只读不写上游。
  - 差分：余额下降记 `consumed`（消耗估算），上升记 `added`（补充/签到，不算消耗）；Loomy 的 `daily` 跨北京自然日不比较（重置不算消耗），`permanent` 照常比较。首见记 `baseline`，未变化不写账本。
  - 持久化：事件账本 `<DATA_DIR>/usage/credit-balance-YYYY-MM-DD.jsonl`（北京时间按天、默认随 `usage.retentionDays` 清理），上次快照存 `<DATA_DIR>/state/credit-balance-state.json`（重启续差）。
  - 调度：`app.start()` 启动后约 3 秒首采，之后按 `config.usage.balancePollMs`（默认 180000，`0` 关闭）定时采集；采集失败不影响请求链路。
  - 聚合与合并：`tracker.summary({sinceMs, untilMs})` 按上游分组输出 `{provider, unit, estimated:true, source:'balance_delta', credits, added, samples, observations, accounts, lastAt}`；`/admin/usage` 经 `applyCreditEstimates` 合入 `creditsByProvider` / `byProvider`：上游已有逐请求精确积分（如 WorkBuddy）时保留 `credits` / `source:'upstream'`，估算只挂在 `estimate` 字段；无上游积分有估算时 `credits` 用估算值并带 `estimated:true` / `estimatedSamples` / `estimatedObservations` / `estimatedAccounts`；`totals` 仍不输出跨上游积分合计。仅估算、无请求的上游也会单独出现在 `creditsByProvider`。
- **UI**：积分卡片对估算值显示 `≈ 数量 单位` 与「余额快照估算 · N 次余额下降 · M 个账号」（仅 baseline 采样时显示「已采样 N 次，未观测到余额下降」，无样本/未回传仍显示「—」不显示成 0）；按上游明细表同步显示 `≈ … 估算`。估算不归因到单条最近请求。
- **测试**：`tests/credit-balances.test.mjs`（6 项：差值口径与跨天重置、假 fetch 采集与失败静默、tracker 持久化/重启续差/单位分开、时间范围与清理、合并规则与 WorkBuddy 精确值不被覆盖、`/admin/usage` 端到端）。

## 22. 豆包通道 M1：凭证金库 / 用量 / 校验 / 限额 / 目录（2026-12-30）

- `doubao-proxy/vault.mjs`：AES-256-GCM 信封 + `.doubao-vault.key`（0600）；`direct-auth.js` 的 `readAuthState` / `persistDeviceStateSync` / `persistAuthState` 统一走 vault，旧明文自动迁移，`checkin.mjs` 等调用方零改动。
- `doubao-proxy/usage.mjs`：JSONL 账本（`<DATA_DIR>/usage/doubao-usage-YYYY-MM-DD.jsonl`，北京时间、保留 30 天），`record` / `summary`；`handleMessages` 收尾写一条（`channel/ok/status/model/account/durationMs/ttftMs/inputTokens/outputTokens/reuse/stream`）。
- `doubao-proxy/validate.mjs`：`/v1/messages` 严格校验（400 带 `error.param`）；未知 block 显式拒绝，`image` 在 M1 报「图片输入尚未支持」；`IGNORED_ANTHROPIC_PARAMS` 原样透传。
- `doubao-proxy/limits.mjs`：每槽并发（满员排队、`queueTimeoutMs` 超时跳过）+ 大请求滑窗（`largeRequestBytes` 阈值、`largeRequestBudget`/`largeRequestWindowMs`）；`runChatChannel` 按槽、`handleAcpMessages` 按账号 `acquire/release`，跳过的槽记录原因。
- `doubao-proxy/catalog.mjs`：多槽模型目录按 id 合并（`slots` / `default_for_slots` / `efforts` / `agentModes` / `available`）；`GET /admin/models?refresh=1`、`GET /admin/usage` 为新端点（均需 `x-api-key`）。
- 测试：`tests/doubao-vault.test.mjs`、`doubao-usage.test.mjs`、`doubao-validate.test.mjs`、`doubao-limits.test.mjs`、`doubao-catalog.test.mjs`，以及 `doubao-server.test.mjs` 追加 4 条端点/校验用例；全量 `node --test "tests/*.test.mjs"` 全绿。

## 23. 豆包通道 M2：三协议 codec 与 Responses 能力（2026-12-30）

- `doubao-proxy/core/request.mjs`：原 `messages-format.mjs` 提示词渲染整体迁入（`messages-format.mjs` 变薄 re-export，旧导出不变）；新增内部规范请求（`createCanonicalRequest`/`decodeAnthropicRequest`）、`RequestValidationError` 与 Anthropic sink（`createAnthropicSink`）。
- `doubao-proxy/core/openai-chat.mjs`：OpenAI Chat Completions 校验/解码（严格顶层白名单 + 忽略参数表）、`openaiErrorBody`、`createOpenAIChatSink`（`chat.completion.chunk` / `[DONE]` / `include_usage` / `reasoning_content` / `tool_calls`）。
- `doubao-proxy/core/responses.mjs`：Responses 校验/解码（input 项、工具、reasoning.effort、include、previous_response_id、compaction/reasoning 回放）、响应对象与 `createResponsesSink` 状态机（`response.created → output_item.* → response.completed`）；`store:false` 不缓存。
- `doubao-proxy/responses-store.mjs`：内存 LRU 缓存（1h / 128 条 / 64MiB）；`encode`/`decode`/`sealReasoning` 使用 `<DATA_DIR>/response-replay.key`（32B、0600，AES-256-GCM，绑定 owner/model/kind，24h）。
- `doubao-proxy/core/capture.mjs`：`createMemoryResponse` + `createCaptureSink`，供 `/v1/responses/compact` 在进程内调用共享通道生成摘要。
- `server.mjs`：`handleMessages`/`handleChatCompletions`/`handleResponses` 统一走 `dispatchMessages(req,res,canonical,metrics,sink)`；`runChatChannel`/`handleAcpMessages` 只向 sink 写事件；新增 `/v1/chat/completions`、`/v1/responses`、`/v1/responses/{id}`（GET/DELETE）、`/v1/responses/{id}/input_items`、`/v1/responses/compact`、`GET /v1/models/{id}`；`requireOpenAIAuth`/`sendValidationError`/`protocolErrorBody` 统一错误映射。
- 测试：`tests/core-request.test.mjs`、`doubao-openai-chat.test.mjs`、`doubao-responses-store.test.mjs`、`doubao-responses.test.mjs`、`doubao-responses-replay.test.mjs`、`doubao-protocols-validate.test.mjs` 及 `tests/doubao-server.test.mjs` 追加用例；M1 全部既有测试断言不变通过。

## 24. 豆包通道 M3：图片输入 / 额度与签到 / pool 数据透出（2026-12-31）

- `doubao-proxy/image-upload.mjs`：移植 `image_upload.py` 的 `/alice/resource/prepare_upload` + ImageX（ApplyImageUpload/transfer/CommitImageUpload，AWS4 签名）+ `/alice/resource/register`；类型/10MB 上限/魔数校验，超时 30s，错误分类 `ImageUploadError.code`；Cookie 仅发豆包 API，ImageX/存储域名只带短时 STS 签名；图片类型/大小/魔数常量与嗅探统一由 `core/request.mjs` 提供（单一所有者），`resolveImageSource` 对 URL 图片校验公网地址并逐跳校验重定向（拒绝回环/私网/链路本地），该端点仅面向本地可信调用方。
- 图片块入 canonical：`core/request.mjs` 新增 image 校验/嗅探/fingerprint/收集 helper；`validate.mjs` 接受 `image`（非法数据 400 带 param 且消息含「图片」「不支持」）；OpenAI Chat `image_url`、Responses `input_image` 解码为 `{type:'image',source}`。`direct-api.js` `buildCompletionPayload` 支持 `attachments`（`block_type:10052` attachment_block）；`server.mjs` 直连 Chat 按槽上传附件、图片请求跳过 Chat 会话复用；`handleAcpMessages` 遇图片返回 400 `images_not_supported`（不静默丢图，也不回落 ACP）。
- `doubao-proxy/quota.mjs`：`quotaWindows`/`overviewWindows` 解析官方额度窗口；`fetchQuotaView` 查 `quota/summary`（空窗口回退 `overview`），错误分类 `quota_auth_required/quota_timeout/quota_network_error/quota_invalid_response/quota_upstream_error`；`createCheckinService` 包装 `checkin.mjs`（并发复用、超时 504、失败/坏输出 502）。`server.mjs` 新增 `GET /admin/quota[?slot=N]`、`POST /admin/checkin`、`GET /admin/benefits`（`benefits.enabled` 开关，默认 404）；`checkin.mjs` 支持 `DOUBAO_PROXY_DATA`/`DOUBAO_PROXY_CONFIG` 隔离。
- pool 联动：`lib/ui-data.mjs` 的 `doubao` 新增 `usage`（`/admin/usage?days=7`）与 `catalog`（`/admin/models`），旧 `models`/`slots` 不变；`lib/selfcheck.mjs` `accounts.doubao` detail 追加槽位明细、extra 增加 `doubaoSlots`/`doubaoUsage`（不新增 check id）。
- 验收：`tests/acceptance/m3_gate_task_1..5.mjs`、`m3_gate_exit.mjs`（Oracle 盲写）；全量 `node --test "tests/*.test.mjs"` 全绿无 skipped；隔离真实进程 smoke 覆盖 `/admin/quota`、`/admin/checkin`、`/admin/benefits`、三协议合法/非法图片路径。
