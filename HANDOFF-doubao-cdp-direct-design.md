# 豆包静默降级排查全记录 & 国内直连 CDP + 静态 MCP 方案设计

> 关联前序文档：[HANDOFF-doubao-acp-fallback.md](./HANDOFF-doubao-acp-fallback.md)
> 适用仓库：`D:\github\credit-hub`（工作区有未提交改动，**不要回滚**）
> 生成时间：2026-12-31

---

## 一、最终根因定论（已推翻前序「输入内容触发降级」假说）

前序排查曾怀疑是 OpenCode 的 9 个工具 schema 或 9 万字 prompt（含 `12306` 标题）触发了服务端降级。本轮通过全量日志关联、真机代理对照、桌面端 `mitmdump` 抓包与 JS 补丁负向实验，**100% 证实真正根因是「出口 IP 区域 × 客户端原生签名」**：

| 维度 | 国内直连 IP（`CHN-JSwuxi-CMCC5` / `inner_region: "CN"`） | 海外代理出口（`inner_region: "SG"`，经 `127.0.0.1:7892`） |
|---|---|---|
| `doubao.exe` CLI (`aid=1072024`, 2.43.1) | **100% 静默降级**为免费豆包大模型（无论 30 字短句还是 65k/95k OpenCode 负载，0 工具） | **100% 命中 DeepSeek V4.1 Flash 高** + 原生 `dsh_*` MCP 工具调用（已验证 2 轮 65k/95k E2E 回放） |
| Node 纯 HTTP（伪装桌面端 `aid=582478` 或网页端 `aid=497858`） | **100% 静默降级**（缺少真实浏览器/客户端 `bdms` 签名环境） | — |
| 真实豆包桌面端 `Doubao.exe` (2.43.6) / 真实浏览器网页端（工作模式） | **不降级**，正常调用 DeepSeek V4.1 Flash | **不降级** |

### 桌面端 `Doubao.exe` (2.43.6) vs `doubao_cli` (2.43.1) 抓包 Diff

通过 `mitmdump` 捕获真实桌面端工作模式 `/chat/completion`（177KB）并与 `doubao_cli` 的 `entry-cli-router/main.js` 逐字段对比：

- **桌面端 `Doubao.exe` (2.43.6)**：
  - `aid=582478`、`pkg_type=release_version`、`device_platform=web`、`pc_version=2.43.6`、`runtime_version=3.52.1`
  - `User-Agent: ... SamanthaDoubao/2.43.6`
  - 请求体携带 `option.conversation_mode=2`、`option.model_config.memory_profile_key="300k"`、`option.conversation_init_option`、`option.is_old_user=true`、`ext.commerce_credit_config_enable="0"`
  - 认证与签名：`user_token` + 原生 `bdms`（`app_id=582478`）
- **`doubao_cli` (2.43.1)**：
  - `aid=1072024`、`pkg_type=inhouse_version`、`DoubaoCli/2.43.1`
  - 缺少上述 `option` / `ext` 字段
  - 认证与签名：CLI `sessionid` + 原生 C++ `metasecml.dll`（`BDMS` 硬编码 `app_id=1072024`）

---

## 二、一路踩过的阴间坑（Dead Ends & Gotchas，后续严禁重踩）

1. **「时而 DeepSeek 时而豆包大模型」的幽灵现象**
   - 不是模型抽风，而是本机代理开关/分流变化导致出口在 `CN` 与 `SG` 之间切换。
   - **硬约束**：测试国内直连时**绝对禁止关闭全局代理/魔法**（会连带导致 Google/Antigravity 账号触发风控），必须且只能用代理客户端的单域名分流规则（如 `DOMAIN-SUFFIX,doubao.com,DIRECT`）。

2. **改错 `doubao_cli` JS 入口文件**
   - `C:\Users\qwe13\AppData\Local\doubao_cli\app\current\resources\js_app\entry-cli-chat\main.js` 只负责远程控制分发，**不发 ACP 的 `/chat/completion`**。
   - 真正发 ACP `/chat/completion` 的是 `entry-cli-router\main.js`。

3. **JS 层全量伪装桌面端请求仍 100% 降级（决定性负向证明）**
   - 已实测临时 patch `entry-cli-router\main.js`（原生日志确认 `urlLen` 从 `513→523`、`hdrLen` 从 `2682→2695` 确实生效），将所有 JS 可接触到的 query、header、`device_id`、`local_app_id`、body `option`/`ext` 全部伪装为 `Doubao.exe 2.43.6`，在国内直连下**依然降级**。
   - 结论：国内直连降级卡在原生 C++ `metasecml.dll`（`BDMS` 签发的 `a_bogus` / `app_id=1072024`）、`user_token` 形态或 TLS 指纹，**纯 JS patch 无解**。
   - 状态：`doubao_cli` 两个 JS 文件已 100% 还原为原始字节，`.bak` 备份已清理。

4. **Node 纯 HTTP 直连伪装（桌面端 `582478` / 网页端 `497858`）均降级**
   - 脱离真实 Chromium 里的 `bdms` 运行时后，即使 Cookie 有效、参数完全对齐，国内直连同样 100% 降级为免费豆包大模型。

5. **`mitmdump` 抓包陷阱**
   - `doubao.exe` CLI 内置 Cronet 网络栈，**不信任** Windows 用户证书库里的 `mitmproxy` CA，无法直接 MITM CLI 流量。
   - `Doubao.exe` 桌面端可以被 `mitmdump --mode upstream:http://127.0.0.1:7892 --allow-hosts ...` 抓到，但结束排查后务必确认 Windows 系统 `ProxyServer` 已恢复为 `127.0.0.1:7892`。

6. **OpenCode 工具名与 `12306 车票信息查询` 标题误导**
   - OpenCode 桌面端实际传入的 shell 工具名是 `shell`（注入后为 `dsh_shell`），**不是** `dsh_bash`；此前模型反复尝试调用 `dsh_bash` 或豆包内置 PowerShell/Bash。
   - 会话自动标题被豆包起成 `12306 车票信息查询`，仅仅是因为 OpenCode system prompt 的 `<mcp_instructions>` 第一个命名空间是 `- 12306`，与降级无关。

7. **`generic Expert` (`id: "3"`) 不是 DeepSeek**
   - `brief_list` 里的 `Expert`（`id: "3"`, `modeId: "1"`, `agentMode: 2`）是**对话模式**的豆包自研 **Seed 深度思考模型**（256k 上下文，吐 `10040` 思考块），在 `doubao-config.json` 中对应路线 A（`"chatTools": "expert"`，靠 `<dsh_tool_call>` 文本标签模拟工具调用，无原生 MCP）。
   - DeepSeek V4.1 Flash 仅存在于**工作模式**（`modeId: "3"`, `agentMode: 1`）。

8. **本地服务重启与进程管理坑**
   - 在非 daemon 的终端里执行 `.\start-all.ps1`，shell 退出时会连带杀掉子进程，导致 OpenCode 报 `ECONNREFUSED`。
   - **严禁执行 `taskkill /F /IM node.exe`**（会误杀其他工具/服务），必须按端口查 PID 精准结束。

---

## 三、本会话已落盘的有效代码修复（已通过 55/55 单测）

1. **[doubao-proxy/acp-runner.js](./doubao-proxy/acp-runner.js)**
   - 新增 `isTransientPermissionUnavailable()`，在 `startSessionAndPrompt()` 中对冷启动偶发的 `ACP -32602: 所选权限模式不可用` 增加 3 次、2s 退避重试；失败且未启动会话时标记 `localError: true` 退回大请求窗口配额，避免误触发 60s 账号冷却。
   - 将 `task.signal`（`AbortSignal`）贯通至 `openAcpSession()` 与 `startSessionAndPrompt()`，客户端断开时立即中止 ACP 会话并释放并发槽位。
   - 强化 `buildToolGuide()`：显式列出客户端工具名到 `dsh_*` 的映射（如 `shell→dsh_shell`、`read→dsh_read`），强制要求先调用 `tool_search("dsh_")`，严禁调用豆包内置 PowerShell/Bash/Read/Write。
2. **[doubao-proxy/server.mjs](./doubao-proxy/server.mjs)**
   - `handleAcpMessages()` 新增 `AbortController`，监听 `res.on('close')`（`!res.writableEnded` 时 `abort()`），客户端提前断开时退还大请求配额且不惩罚账号冷却。
3. **[tests/doubao-acp-reuse.test.mjs](./tests/doubao-acp-reuse.test.mjs)**
   - 补充 `isTransientPermissionUnavailable` 单元测试；`node --test tests/doubao-acp-reuse.test.mjs tests/doubao-limits.test.mjs tests/doubao-server.test.mjs` **55/55 全绿**。

---

## 四、重工程方案设计：国内直连跑 DeepSeek V4.1 Flash（CDP 接管网页端 + 静态 MCP 桥接）

### 4.1 核心设计思想

既然豆包服务端在国内直连 IP 下只认**真实客户端/真实浏览器生成的 `bdms` 签名与登录态**，那就放弃伪造协议包，直接让**真实 Chromium 浏览器**充当发包与签名引擎：

1. **防降级层**：通过 CDP（Chrome DevTools Protocol / Playwright）接管独立 profile 的真实 Chromium，打开豆包网页版 → 切到 **「工作」模式** → 选择 **「在 F15H 上执行」**（本地机器已绑定的豆包执行节点）→ 选择 **「DeepSeek V4.1 Flash 高」**。所有 `/chat/completion` 请求均由浏览器原生 JS + `bdms` 发出，国内直连不降级。
2. **工具调用层**：网页端没有 ACP 的 `session/new` 动态 `mcpServers` 注入接口，但「在 F15H 上执行」会加载**本机静态注册的 MCP Server**。因此将现有的 `tool-bridge.js` 改造成**持久化静态 MCP Server**（`dsh-static-mcp`），由豆包本地执行节点常驻拉起，再通过本地 HTTP/IPC 回调与 `doubao-proxy (:8791)` 实时交换 `tool_use` / `tool_result`。

### 4.2 端到端数据流架构

```mermaid
flowchart LR
    OC["OpenCode / Claude Code"] -->|"POST /v1/chat/completions or /v1/messages"| DP["doubao-proxy (:8791)"]
    DP -->|"1. 创建/复用任务 & 注入消息"| CDP["CDP Runner (Playwright / CDP WS)"]
    CDP -->|"2. 操作真实页面 + Hook fetch/SSE"| WEB["Chromium 豆包网页版 (工作模式 + DeepSeek V4.1 Flash 高 + 在 F15H 上执行)"]
    WEB -->|"3. 真实 bdms 签名 + 国内直连 /chat/completion"| API["豆包服务端 (不降级)"]
    API -->|"4. SSE 思考/正文流"| WEB
    WEB -->|"5. CDP Network/Hook 实时回传"| DP
    API -->|"6. 下发 MCP 工具调用 (如 dsh_shell)"| NODE["本机 F15H 豆包执行节点"]
    NODE -->|"7. stdio 调用静态 MCP"| MCP["dsh-static-mcp (常驻静态桥接进程)"]
    MCP -->|"8. POST /_internal/mcp-call (挂起等待结果)"| DP
    DP -->|"9. 输出 tool_calls 并结束本轮 HTTP 响应"| OC
    OC -->|"10. 携带 tool_result 发起下一轮请求"| DP
    DP -->|"11. 唤醒挂起的 /_internal/mcp-call 返回结果"| MCP
    MCP -->|"12. 返回工具执行结果给模型继续推理"| NODE
```

### 4.3 核心模块拆解

#### 模块 1：静态 MCP 桥接器（`doubao-proxy/static-mcp-server.js`）
- **为什么不能直接复用现成 `mcp-stdio-server.js`**：ACP 模式下每次 `session/new` 都会为该任务动态起一个独立的 `mcp-stdio-server.js` 并通过环境变量注入 `toolsJson` 与单次回调 token；网页端「在 F15H 上执行」只能挂**静态配置好的 MCP Server**。
- **固定工具集设计**：
  - 静态声明 Coding Agent 核心工具（覆盖 95% 场景）：`dsh_shell`、`dsh_read`、`dsh_write`、`dsh_edit`、`dsh_grep`、`dsh_glob`、`dsh_websearch`、`dsh_question`、`dsh_skill`。
  - 额外提供 1 个通用兜底工具 `dsh_invoke(name, arguments_json)`，供非标准 MCP 工具通过 `buildToolGuide()` 引导转发。
- **请求路由与会话绑定**：
  - 当 `doubao-proxy` 通过 CDP 发起一个任务时，在 `prompt` 顶部或系统上下文里附带唯一任务标识（或在单 tab 串行模式下直接绑定当前 `activeTaskId`）。
  - `dsh-static-mcp` 收到豆包下发的工具调用后，请求 `http://127.0.0.1:8791/_internal/cdp-mcp/call` 并**长轮询挂起**。
  - `doubao-proxy` 收到该回调后，将 tool call 翻译为 Anthropic `tool_use` / OpenAI `tool_calls` 发给 OpenCode 并结束当前 HTTP 响应；待 OpenCode 带着 `tool_result` 发起下一轮请求时，直接把结果回填给挂起的 `/_internal/cdp-mcp/call`，让豆包同一工作轮次无缝继续！

#### 模块 2：CDP 浏览器控制器（`doubao-proxy/cdp-runner.js`）
- **浏览器启动与登录持久化**：
  - 使用独立目录启动 Chromium/Edge：`--user-data-dir=<repo>/doubao-proxy/cdp-profiles/slot-1 --remote-debugging-port=9222`。
  - 首次运行人工扫码登录一次即可长期复用登录态（无需每次导 Cookie）。
  - 若需要并发（如 `perSlotConcurrency: 2`），在同一个浏览器实例内维护多 Tab 池（每个 Tab 绑定一个独立会话），但需注意静态 MCP 路由必须带 `task_id` 避免串台。
- **页面状态机与防呆校验**：
  - 发送前通过 DOM/状态检查确保：
    1. 当前处于 **「工作」** 标签页（而非「对话」）；
    2. 执行环境为 **「在 F15H 上执行」**（而非「在云端执行」）；
    3. 模型为 **「DeepSeek V4.1 Flash 高」**；
    4. 无登录过期弹窗或风控滑块（若出现则立即 fail-fast 报 `riskControl / loginRequired` 给用户人工处理）。
- **大文本输入策略（关键避坑）**：
  - OpenCode 首轮 prompt 通常 65k–95k 字符，**严禁用 `page.keyboard.type()`**（会超时且卡死主线程）。
  - 应通过 CDP `Input.insertText` 或写剪贴板 + `Ctrl+V` 注入；**同时需实测网页端是否会在超过某字数阈值时把粘贴文本自动转成 `.txt` 附件**——若会自动转附件，需确认模型能读取附件且不触发降级，或在 `buildAcpPrompt` 层做合理裁剪。
- **SSE 流采集（严禁靠 DOM 轮询刮字）**：
  - 在页面初始化时通过 `Page.addScriptToEvaluateOnNewDocument` 注入轻量 `fetch` / `ReadableStream` 旁路钩子（或使用 CDP `Network` 事件），直接把 `/chat/completion` 返回的原始 SSE chunk 通过 `Runtime.addBinding` 实时推送回 Node 侧。
  - 优势：零 DOM 抖动、零延迟、可直接拿到思考块、正文 delta、结束状态、以及响应元数据里的真实模型名（一旦发生静默降级，代理层可以**第一时间检测并报错**，而不是把垃圾回答塞回 OpenCode）。
- **中断与清理**：
  - OpenCode 断开连接触发 `AbortSignal` 时，CDP 立即点击页面的「停止生成」按钮，并释放挂起的静态 MCP 回调，防止槽位泄漏。

#### 模块 3：`doubao-proxy/server.mjs` 路由接入
- 在 `doubao-config.json` 增加可选通道开关（默认关闭，不破坏现有 ACP 路线 B）：
  ```json
  {
    "cdp": {
      "enabled": false,
      "debuggingUrl": "http://127.0.0.1:9222",
      "maxTabs": 2,
      "strictModelCheck": true
    }
  }
  ```
- `dispatchMessages()` 中：`hasTools && cfg.cdp?.enabled` 时优先走 `handleCdpMessages()`，保留与 `handleAcpMessages()` 相同的协议 `sink`（同时兼容 Anthropic `/v1/messages` 和 OpenAI `/v1/chat/completions`）。

---

## 五、动手写代码前必做的 3 项前置验证（Go / No-Go Gate）

在投入开发前，必须先手工验证这 3 个生死前提，任何一条不通都应立刻止损：

1. **验证 1（国内直连 + 网页端「在 F15H 上执行」+ 65k 真实 Prompt 不降级）**
   - 条件：保持 `DOMAIN-SUFFIX,doubao.com,DIRECT`，在真实浏览器打开豆包网页版「工作 → 在 F15H 上执行 → DeepSeek V4.1 Flash 高」，粘贴 `opencode-req-tools.json` 压平后的 65k prompt。
   - 预期：回复底部显示调用 `DeepSeek V4.1 Flash`（非免费豆包大模型），且确认大文本粘贴是否被自动转为附件。
2. **验证 2（静态 MCP 注册路径与调用超时上限）**
   - 确认豆包桌面端/本地节点读取静态 MCP 配置的文件路径、热重载机制，以及**单次 MCP 工具调用的服务端超时时间**（如果超时小于 60s，OpenCode 遇到用户确认弹窗或长耗时 `dsh_shell` 时会断链，此时必须改为「返回立即确认 + 下一轮续发」而非阻塞挂起）。
3. **验证 3（多轮并发下静态 MCP 是否支持无串台路由）**
   - 确认在单机并发跑 2 个网页 Tab 时，能否通过 tool 参数里的 `task_id`（或严格串行 `maxTabs: 1`）保证工具调用 100% 路由回正确的 OpenCode 请求。

---

## 六、方案对比与决策建议

| 维度 | 方案 1：海外低延迟香港/日本自动测速组 + 现有 ACP/MCP | 方案 2：国内直连 CDP 接管网页端 + 静态 MCP |
|---|---|---|
| **开发成本** | **0 行代码**（只改代理客户端 1 条分流规则） | 高（需新建 `cdp-runner.js` + `static-mcp-server.js` + 页面钩子 + 并发/超时状态机） |
| **首字延迟与稳定性** | 优质香港/日本节点约 40–80ms，配合 `url-test`/`fallback` 节点组可自动切故障节点 | 国内直连网络延迟最低（~20–40ms），但受限于浏览器渲染与页面操作开销 |
| **模型与工具能力** | 100% 真 DeepSeek V4.1 Flash + 官方原生动态 ACP/MCP | 100% 真 DeepSeek V4.1 Flash + 静态 MCP（工具列表半固定） |
| **长期维护脆弱点** | 仅依赖代理节点质量 | 网页端 DOM/选择器改版、登录过期、风控滑块、大文本转附件、静态 MCP 超时 |

> **工程建议**：日常生产优先用 **方案 1（香港/日本 `url-test` 代理组 + 现有已修好的 ACP 通道）** 零成本跑通；只有当确有「必须完全脱离代理出口直连」的硬需求，且通过第五节的 3 项前置验证后，再按第四节蓝图落地 **方案 2**。
