# Handoff：排查 OpenCode 走 `doubao-proxy`（ACP CLI）被降级为免费豆包大模型且看不到 MCP 工具

> 写给下一个会话。路径：`D:\github\credit-hub`（工作区有未提交改动，**不要回滚**）。
> 目标：定位并解决「OpenCode 通过 `doubao-proxy` (`:8791`) 调用 `doubao.exe acp serve`（`person-deepseek-v4-1-flash-261017` + `high`）时，服务端落回『本轮免费，调用 豆包大模型』且模型看不到 `dsh-tools` MCP 工具」的问题。

---

## 一、本会话已修完的问题（不要重做）

1. **修复 ACP 默认 `cwd` 硬编码不存在导致 `spawn doubao.exe ENOENT`**：
   - `doubao-proxy/server.mjs`：`ACP_WORKSPACE` 默认值从 `'D:/project/edu'` 改为 `process.cwd()`。
   - `doubao-proxy/acp-runner.js`：新增 `resolveAcpWorkspace()`，启动前校验目录存在，不存在则打日志并回退 `process.cwd()`。
   - `doubao-proxy/acp-client.js`：`spawn` 报错日志补充打印 `(cwd=...)`。
2. **修复本地启动失败白扣大请求窗口配额（掩盖真因报「大请求配额已满」）**：
   - `doubao-proxy/limits.mjs`：`lease.release({ refundLarge: true })` 支持退回本次写入的大请求滑窗计数。
   - `doubao-proxy/acp-runner.js` & `doubao-proxy/server.mjs`：桥接失败或 `openAcpSession` 本地失败标记 `localError: true`，释放时退回配额。
3. **修复 OpenCode 小写工具名导致 MCP 注入 0 个工具（`tool_count=0`）**：
   - `doubao-proxy/acp-runner.js`：`toBridgeTools()` / `buildToolGuide()` 改为大小写不敏感匹配，补齐 OpenCode/Codex 工具名（`bash`、`read`、`write`、`edit`、`grep`、`glob`、`list`、`apply_patch` 等），全未命中时兜底注入前 16 个工具。
   - CLI 原生日志已确认生效：`completed bounded MCP tools/list connector_id="__mcp_scope__:..." tool_count=9`。
4. **单测与服务状态**：
   - `tests/doubao-limits.test.mjs`、`tests/doubao-acp-reuse.test.mjs` 已补测，`node --test tests/doubao-acp-reuse.test.mjs tests/doubao-limits.test.mjs tests/doubao-server.test.mjs` 全绿。
   - `:8791` 的 `doubao-proxy` 已重启并生效（`:3088`、`:8799` 正常在线）。

---

## 二、核心未解问题与实证对照矩阵

### 现象
- OpenCode（桌面端 `opencode/latest/2.7.0/desktop`，走 `/v1/chat/completions`，模型 `person-deepseek-v4-1-flash-261017`，`reasoning_effort: high`）发给 `doubao-proxy` (`:8791`) 后：
  - 请求**确实走了 `doubao.exe acp serve`**（`slot-1`，userId `411679171295276`，余额 `15209` 积分，CLI 命令行实测为 `doubao.exe acp serve --permission-mode bypass_permissions --model person-deepseek-v4-1-flash-261017 --effort high`）。
  - CLI 原生日志确认 `dsh-tools` MCP 已连接且 `tool_count=9`。
  - **但是**豆包 App 中该轮回复始终显示 **「本轮免费，调用 豆包大模型」（消耗 0）**，且模型回复称「当前会话可用的工具列表里没有 `dsh_bash` / `mcp__acp_*`」。
  - 会话右下角在豆包 App 里显示的模型确实是 **`DeepSeek V4.1 Flash 高`**；更诡异的是：**在同一个会话里，用户直接点「修改」把 OpenCode 发的那条完全相同的 24k 消息原样重发，或者随便发一句话，豆包立刻用 `DeepSeek V4.1 Flash` 回复！**

### 4 组对照实验（已排除的假说）

| 实验 | 入口 | `mcpServers` | Prompt 内容 | 结果 |
| --- | --- | --- | --- | --- |
| A（`17:41`/`17:49`） | OpenCode → `doubao-proxy` → `doubao.exe acp serve` | `dsh-tools`（OpenCode 9 个工具） | ~9 万字符（`24,304` tokens，`[系统]\nYou are an AI agent running in OpenCode...` + `[本机工具注入说明]`） | ❌ **免费豆包大模型**，0 工具调用，模型称看不到 `dsh_bash` |
| B（用户实测） | 豆包桌面端（同一会话点「修改」原样重发实验 A 的消息） | 无 `dsh-tools` | 与实验 A **完全相同**的 24k 文本 | ✅ **DeepSeek V4.1 Flash** |
| C（`17:55` 探针） | 直接 `doubao.exe acp serve` | `[]` | 18 字短消息（`你是哪个模型？请顺便列出当前目录的文件名。`） | ✅ **DeepSeek V4.1 Flash**（`本轮消耗已减免 0.16`），成功调内置读文件工具 |
| D（`17:59` 探针） | 直接 `doubao.exe acp serve` | `dsh-tools`（1 个极简 `dsh_bash`） | 28 字短消息（`请调用 MCP 工具 dsh_bash 执行 dir，并把结果告诉我。`） | ✅ **DeepSeek V4.1 Flash**，16 秒内通过 `tool_search` 找到并成功调用 `mcp__acp_4d201e1770c94605__dsh_bash`！ |

### 已确认完全一致的部分（已排除）
- 逐行核对确认，实验 D 与 `doubao-proxy` 的 ACP 协议层**请求形状 100% 一致**：
  - 相同的 `doubao.exe acp serve --permission-mode bypass_permissions --model person-deepseek-v4-1-flash-261017 --effort high`
  - 相同的 `cwd`、`env`（`slot-1`）、`initialize`、`session/new`、`session/prompt`
  - 直接复用了同一份 `doubao-proxy/tool-bridge.js`、`buildMcpServerEnv`、`mcp-stdio-server.js`
- `doubao_cli` 2.43.1 源码（`C:\Users\qwe13\AppData\Local\doubao_cli\app\current\resources\js_app\entry-cli-router\main.js` & `entry-cli-chat\main.js`）也已核对，确实会把 `model_item_key`、`agent_mode="1"`、`reasoning_effort` 写入 `/chat/completion`。

### 目前锁定的唯二变量
实验 D（成功）与实验 A（失败）的**唯一区别只剩输入内容**：
1. **OpenCode 的 9 个工具的完整 `input_schema`**（实验 D 只有 1 个极简 `dsh_bash`）；
2. **OpenCode 压平后的 ~9 万字符 prompt 文本**（`[系统]\nYou are an AI agent running in OpenCode...` + `[本机工具注入说明]`；注意：实验 A 每个会话的自动标题都被豆包起成了 `12306 车票信息查询`，说明 OpenCode 的 system prompt 里夹带了某些特殊内容/技能文本）。

---

## 三、下个会话建议排查步骤（直接动手）

1. **步骤 1（5 秒验证 `doubao-proxy` 本身无异常）**：
   - 直接向本地 `http://127.0.0.1:8791/v1/chat/completions` 发一条极简 OpenAI 请求（`model: "person-deepseek-v4-1-flash-261017"`, `reasoning_effort: "high"`, 1 个简化 `bash` 工具 + 短消息），验证 `doubao-proxy` 自身走出来也是 DeepSeek + 返回标准 `tool_calls`。
2. **步骤 2（抓取一次真实 OpenCode 请求的元信息）**：
   - 在 `doubao-proxy/server.mjs` 或 `acp-runner.js` 临时把 OpenCode 传来的：
     - 9 个工具的 `name`、`input_schema` 字节数及 JSON（存到 scratch 文件方便复现）；
     - `promptText` 的总字符数、前/后片段、以及 `buildToolGuide` 输出
     落盘到 scratch，便于脱离 OpenCode 独立离线/半自动复现。
3. **步骤 3（二分离析：工具 schema vs Prompt 文本）**：
   - **组合 1**：用 OpenCode 真实的 **9 个工具 schema** + **28 字短消息** 走 `doubao.exe acp serve` → 看是否掉免费豆包。
     - 若掉 → 锁定是 **9 个工具里的某个 schema**（如 `additionalProperties` / `$schema` / `anyOf` / `oneOf` / schema 总大小超限等），逐个二分剔除即可修复（在 `toBridgeTools` 里清洗 schema）。
   - **组合 2**：用 **1 个极简 `dsh_bash`** + OpenCode 真实的 **9 万字 prompt** 走 `doubao.exe acp serve` → 看是否掉免费豆包。
     - 若掉 → 锁定是 **prompt 长度 / `[系统]` 格式 / `buildToolGuide` 文案 / 特定片段**触发了豆包 ACP 降级（可对比 `buildAcpPrompt` 截断或精简 system prompt，特别注意 `buildToolGuide` 中「禁止调用豆包内置工具」以及 OpenCode system prompt 中触发 `12306 车票信息查询` 标题的段落）。
   - **组合 3（如果单看 1 和 2 都正常，合起来才掉）**：检查 `toolsJson + prompt` 总字符阈值（可能远低于当前 `DOUBAO_INPUT_CHAR_LIMIT=262144`，触发了豆包服务端某个未报错的静默降级阈值）。

---

## 四、环境与关键文件备忘

- **本地服务**：
  - `doubao-proxy`：`http://127.0.0.1:8791`（key: `doubao-local-key`，配置见 `doubao-proxy/doubao-config.json`）
  - `workbuddy-api-proxy`：`http://127.0.0.1:3088`
  - `pool`：`http://127.0.0.1:8799`
  - 重启 8791：按端口杀对应 `node` PID 后执行 `.\start-all.ps1`（**严禁 `taskkill /F /IM node.exe`**）。
- **关键日志**：
  - 代理日志：`logs/doubao-proxy.log`、`logs/doubao-proxy.err.log`
  - 用量账本：`doubao-proxy/usage/doubao-usage-2026-12-31.jsonl`
  - CLI 原生日志：`doubao-proxy/cli-profiles/slot-1/AppData/Local/doubao_cli/logs/native/doubao-20261231.log`
- **关键源码**：
  - `doubao-proxy/server.mjs`（`handleAcpMessages`、`dispatchMessages`）
  - `doubao-proxy/acp-runner.js`（`toBridgeTools`、`buildToolGuide`、`startSessionAndPrompt`）
  - `doubao-proxy/acp-client.js`、`doubao-proxy/tool-bridge.js`、`doubao-proxy/mcp-stdio-server.js`
  - `doubao-proxy/messages-format.mjs`（`buildAcpPrompt`、`DOUBAO_INPUT_CHAR_LIMIT`）
- **豆包 CLI 本体**：`C:\Users\qwe13\AppData\Local\doubao_cli\app\current\doubao.exe`（2.43.1），JS 源码在同级 `resources\js_app\entry-cli-router\main.js` 和 `entry-cli-chat\main.js`。
- **附注（`generic Expert`）**：`doubao-config.json` 里的 `chatTools: "expert"` 是路线 A（直连 Chat 模式 `agentMode=2` 的豆包深度思考 + `<dsh_tool_call>` 文本标签），当前为空关闭，走路线 B（ACP CLI）。
