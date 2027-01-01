# Handoff：补齐豆包 / Loomy / MiniMax 的积分消耗统计

> 写给下一个会话。目标：在现有「用法用量监测」里，把 **豆包 / Loomy / MiniMax** 的积分消耗也纳入记录，并且继续保持**按上游分开、不跨上游合计**。
> 路径：`D:\github\credit-hub`（未提交的工作区改动见下，不要回滚）。

## 一、这一轮已经做完的（不要重做）

已把 `workbuddy2api-hub` 风格的用量监测移植进 credit-hub，并补了按上游分开的积分字段：

- `lib/usage.mjs`
  - 账本：`<DATA_DIR>/usage/usage-YYYY-MM-DD.jsonl`（北京时间按天，默认保留 90 天，`config.usage.retentionDays` 可调）。
  - 行字段含：`route / requestedModel / provider / model / account / stream / ok / status / outcome / inputTokens / outputTokens / cacheReadTokens / cacheWriteTokens / totalTokens / estimatedInputTokens / usageMissing / elapsedMs / ttftMs / errorKind / error / credit / creditUnit / creditSource`。
  - 已有 `PROVIDER_CREDIT_UNITS`：`workbuddy: 'credits'`，`doubao / loomy / minimax: '积分'`；`creditUnitForProvider(provider, pv)` 支持 provider 配 `creditUnit` 覆盖。
  - `anthropicUsageFields` / `openaiUsageFields` / SSE 嗅探器已识别 usage 里的 `credit / credits / points / point`，有则写入 `credit`。
  - `createUsageStore().summary()` 已输出：
    - `byProvider[]` 带 `credits / creditRequests / creditUnit`
    - `creditsByProvider: [{ provider, unit, requests, creditRequests, credits }]`
    - `totals / byDay / byHour / byModel / byAccount / byRoute` **不带积分合计**（避免不同上游单位混算）。
- `lib/message-dispatch.mjs`
  - 成功透传写账本，`creditMeta()` 给上游回传的积分补 `creditSource:'upstream'` 与 `creditUnit`。
  - OpenAI 流式/非流式、Anthropic 流式/非流式都已接线。
  - `internal: true` 的自检探针不记账。
- `lib/app.mjs`
  - 失败请求按整次请求写一行：400 超长 `outcome:'too_long'`、502 全不可用 `outcome:'failed'`、499 客户端断开 `outcome:'client_closed'`。
  - `GET /admin/usage`、`GET /admin/usage/recent`（`/admin/*` 鉴权）。
- `lib/ui-data.mjs`
  - `/ui-data` 增 `usage.today`（今日 totals，概览条显示今日请求数/Token）。
- `web/app.js` + `web/styles.css`
  - 侧栏「运行 → 用量」面板：范围切换（今日/近 7 日/近 30 日/全部）、指标卡、**积分消耗（按上游分开）卡片区**（`renderUsageCredits`）、Token 趋势、按上游/模型/账号/路由明细（按上游表有积分列）、最近请求（成功后显示 `✧ 数量 单位`）。
  - 当前 UI 对无积分数据的 provider 显示「上游未回传逐请求积分」。
- `workbuddy-api-proxy` 子模块（已改，未提交）
  - `src/transformer/shared-translator.js`：非流式 Anthropic usage 透传 `credit: Number(usage.credit) || 0`（含空 choice 分支）。
  - `src/services/codebuddy/translator.js`：`endMessage` 的 usage 带 `credit`。
  - `src/routes/codebuddy.js`：流式 `state.endMessage(..., { ..., credit: streamCredit })`。
  - 效果：WorkBuddy 每次请求的真实上游 `usage.credit` 能流到 pool 账本，**精确逐请求 credits**。
- 测试
  - 新增/更新 `tests/pool-usage.test.mjs`（6 项：字段口径、SSE 嗅探、JSON 嗅探、store 聚合/过滤/清理、真实链路 e2e、WorkBuddy 透传）。
  - 主项目：`node --test "tests/*.test.mjs"` → **366 项全绿**。
  - 子模块：`cd workbuddy-api-proxy && npm test` → **589 项全绿**。
  - UI 用临时目录 + Playwright 冒烟过，无 console/page error。

### 当前工作区状态（未提交）

`git status --short` 中相关修改：

- 根项目：`.gitignore`、`README.md`、`config.example.json`、`docs/architecture.md`、`lib/app.mjs`、`lib/config.mjs`、`lib/dispatch.mjs`、`lib/message-dispatch.mjs`、`lib/openai-adapter.mjs`、`lib/ui-data.mjs`、`lib/upstream.mjs`、`pool.mjs`、`web/app.js`、`web/styles.css`
- 新文件：`lib/usage.mjs`、`tests/pool-usage.test.mjs`
- 子模块 `workbuddy-api-proxy` 修改：`src/routes/codebuddy.js`、`src/services/codebuddy/translator.js`、`src/transformer/shared-translator.js`
- 用户自己的 untracked 文件不要动：`start-all.bat/.ps1`、`stop-all.bat/.ps1`、`doubao-proxy/usage/`。

## 二、下一会话要做的：豆包 / Loomy / MiniMax 积分消耗

### 现状与限制

- 三个上游目前**都没有逐请求积分回传**（至少当前代码读取到的响应里没有），所以 UI 显示「未回传」。需要先验证实际响应，再决定「精确记录」还是「按余额快照估算」。
- 约束：**每家分开、单位分开、绝不跨上游合计**；不能把 token 臆测成积分，除非明确标 `estimated` 并在 UI 标注；不能把每日重置/签到/过期误算成消耗。
- 根项目无第三方依赖（只用 Node 内置模块）；测试必须可离线跑（假 fetch/假上游）。

### 建议步骤

1. **先确认上游到底回不回传积分**（优先精确方案）：
   - 豆包：`doubao-proxy/direct-api.js` 的 SSE 解析 (`createStreamParser`) 目前只读文本/conversation 元数据；可抓一次真实流或加 debug 看原始 SSE 事件里有没有 `credit / cost / quota / usage` 字段（`SSE_REPLY_END`、`STREAM_MSG_NOTIFY` 等）。若有，在 `doubao-proxy` 解析并写进响应 header 或 usage，再在 pool 侧记录。
   - Loomy：`loomy-client.mjs` / `lib/accounts.mjs` 走 OpenAI 兼容接口；当前通用解析已支持 `credit/credits/points`，确认实际 `usage` 是否含积分字段。另外 `loomy-client.mjs` 的 `normalizePointsBalance` 有 `dailyConsumedPoints`（legacy）线索；`points-summary` 返回 `permanent / daily / dailyCheckIn`。
   - MiniMax：`lib/accounts.mjs fetchBalance` / `minimax-checkin.mjs` 调 `get_membership_info` 的 `op_credit_summary.total_remaining_amount`；检查 raw 响应里有没有逐请求/当日已用字段（`used_amount`、`daily_consume` 等）。Anthropic 响应 usage 同样先确认。
   - 若发现任何上游有积分字段：补充到对应解析器/sniffer，写 `credit` + `creditSource:'upstream'` + `creditUnit`，然后更新 `tests/pool-usage.test.mjs` 断言即可，改动小。

2. **若确认没有逐请求积分：做「余额快照 + 差值估算」方案（明确标估算）**：
   - 先梳理现有余额来源：
     - 豆包：`doubao-proxy/server.mjs` 的 `GET /admin/balances`（`handleBalances` 实时 `fetchDoubaoCredit`，每个 slot 8s 超时）与 `refreshBalanceOrder()`（每 5 分钟），slot 返回 `{slot, loggedIn, remaining, unit:'积分'}`。
     - Loomy：`lib/ui-data.mjs` `loomySummary()` 调 `https://loomy.xunfei.cn/api/workspace/auth/points-summary`（30s cache），账号字段 `permanent / daily / dailyCheckIn`；可参考 `loomy-client.mjs fetchLoomyPoints`。
     - MiniMax：`lib/ui-data.mjs` `minimaxSummary()` / `lib/accounts.mjs fetchBalance` 调 `get_membership_info`（30–60s cache），`op_credit_summary.total_remaining_amount`。
   - 推荐设计：
     - 新增独立模块（例如 `lib/credit-balances.mjs`）和持久化快照/事件账本（如 `<DATA_DIR>/usage/credit-balance-YYYY-MM-DD.jsonl` 或 `state/credit-snapshots.json`），字段：`at, provider, account, balance, unit, raw?`。
     - 只记录**余额下降**为消耗（`consumed = max(0, prev - next)`）；余额上升记为补充/签到（不要算消耗）；避免把每日额度重置（尤其 Loomy `daily` 跨天清零）当成消耗——可只跟踪 `permanent` 或用 `dailyConsumedPoints`/`used_amount` 等已用字段。
     - 采集时机：不要在每个请求上同步打上游余额接口（8s 超时、会拖慢请求）。优先复用现有缓存/轮询；可起后台定时（如 2–5 分钟）或由 `/ui-data` 刷新时顺带回调 `onBalances` 写入（并做去重/节流，余额未变不写）。若页面没开也要有数据，建议 pool 启动一个轻量定时采集（先确认外部调用频率可接受，注意豆包/Loomy 账号风控与超时）。
     - API：仍按 `creditsByProvider` 独立输出，可加 `source:'balance_delta'`、`estimated:true`、`unit`；不要改 `totals` 混算。UI 卡片标注「余额快照估算」，没有数据时继续显示「未回传」。
     - 并发请求下快照差分无法精确归因到单次请求：明确它是**时间窗/按日消耗**，不要硬塞给某条 recent 请求；若想展示在最近请求里，只能标估算或不展示。
   - 实现时注意：不要用 `PUT`/写操作打上游；只有读余额；所有统计失败吞掉不影响主请求；沿用 temp 数据目录测试隔离。

3. **测试与验收**：
   - 离线假 fetch：余额快照 -> 下降算消耗、上升算补充、跨天重置不误算、不同 provider 单位不混、`totals` 仍无积分合计、WorkBuddy 精确来源不被覆盖。
   - 若改 `doubao-proxy`，补 `tests/doubao-*.test.mjs` 并确认 root 全测通过；若改子模块，跑 `workbuddy-api-proxy` 全测。
   - UI 冒烟：临时数据目录、假余额/用量文件，确认积分卡片按上游分开显示、估算标注清楚。
   - 不要把「豆包/Loomy/MiniMax 无数据」显示成 0 积分消耗（应显示未回传/无估算样本），避免误导。

## 三、运行与重启备忘

- 本地服务：pool `127.0.0.1:8799`、豆包 `8791`、WorkBuddy `3088`；脚本 `stop-all.bat` / `start-all.bat`（或按端口只停对应 node 进程）。**禁止 `taskkill //F //IM node.exe`**（会杀 hook 进程）。
- 本轮改了 WorkBuddy 子模块，需要重启 3088 才让 WorkBuddy credits 透传生效；pool 改动需重启 8799。
- 数据位置：`<DATA_DIR>/usage/usage-YYYY-MM-DD.jsonl`（默认源码根 `usage/`，`.gitignore` 只忽略根 `/usage/`）；`logs/` 是轮转日志（`pool-access.log` 成功元数据 4MB×3、`pool-errors.log` 错误 2MB×3）；请求/响应正文不落盘。
- 接口：`GET /admin/usage?days=1|7|30|0`、`GET /admin/usage/recent?...`；管理页 `/ui` → 左栏「运行 → 用量」。
- 关键文件地图：`lib/usage.mjs`（账本/嗅探/聚合）、`lib/message-dispatch.mjs`（成功记账）、`lib/app.mjs`（失败记账 + 端点 + `usageStore` 创建）、`lib/ui-data.mjs`（余额汇总来源）、`web/app.js`（`renderUsage*` / `USAGE_STATE`）、`tests/pool-usage.test.mjs`。
- 文档已同步：`README.md` 特性/配置/端点/目录；`docs/architecture.md` §23 / §23.1（注意 `docs/` 被 `.gitignore` 忽略，但既有跟踪文件可改）。
