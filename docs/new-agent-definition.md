# 下一代 agent 的定义者：讨论纪要（2026-12-31）

> 状态：讨论纪要，不是实现计划。**先想清楚，再动手。**
> 本文把 2026-12-31 这次讨论里「下一代 agent 的定义者」相关的所有想法收敛成一份可读的文档。

---

## 0. 一句话结论

**这堆想法不是「下一代 agent 的定义」，是一份功能清单。清单里有两条东西——如果收敛成一个原语——有机会成为定义者：**

1. **立场**：默认单 Agent，多 Agent 是准入后的例外（`orchestrate` skill 已经写死了）；
2. **原语**：模型能力元数据 + 意图路由（credit-hub 网关已经做了 80%）。

把这两条接起来 = **受控的异构多模型编排**（Controlled Heterogeneous Multi-Model Orchestration）。
其余三个概念（AgentOS / 治理 / Software as Content）当**外围**，别当核心。

---

## 1. 五个概念体检

| 概念 | 市面现状 | 判断 |
|---|---|---|
| **AgentOS** | OpenHarness 16k★、ironclaw 12.7k★、awesome-agentos 清单 124★ | ❌ 最挤的赛道，词已被占，进去是第 N 个 |
| **多智能体编排** | LangGraph / AutoGen / CrewAI / Temporal | ⚠️ 很挤，但主流是「让 agent 自由聊」；**`orchestrate` 是反的**（默认单 Agent / 多 Agent 要准入 / 四条硬终止）——唯一差异化 |
| **委托代理治理** | attestix 608★、agent-passport-system 162★、agent-governance-vocabulary 14★ | ⚠️ 有，但都在**身份/授权/凭证**层；「编排+证据+终止」的治理没人做 |
| **Software as Content** | GitHub 搜索 0 结果 | 🕳️ 真空。**真空 ≠ 机会**（可能没人想到，也可能试过没用） |
| **多模态意图中心** | 搜索 0 结果（intent-centric computing 也是 0） | 🕳️ 真空，同上 |

**真空的两个**最像「新东西」，也最危险（没人验证过能不能成）。**挤的三个**里，`orchestrate` 是唯一有「反主流立场」的。

---

## 2. 「定义者」靠什么

**不是靠功能多，是靠提出一个别人不得不接受的「原语 / 协议 / 立场」。** 历史先例：

- **tool use / function calling** — 一个原语
- **MCP** — 一个协议，被全行业 adopt
- **Skills** — 一个打包约定，被 Claude Code 和后来的玩家 adopt
- **agent loop (ReAct)** — 一个模式

**所以问题不是「五个概念能不能拼起来」，是「五个里有没有一个能被别人 adopt 的原语」。**

---

## 3. 你手里最像「定义」的东西

不是五个概念里任何一个，是 `orchestrate` 里那句话：

> **「默认单 Agent。多 Agent 是准入后的例外，不是默认路径。」**

这是一个**反主流的立场**——市面上做多 agent 的都在卖「加更多 agent 更聪明」；
`orchestrate` 引了一堆 2612.xxx 的预注册研究说「多数任务单 Agent 更便宜且不差，多 Agent 只在通过三问准入时才值得」。

**这个立场 + 证据纪律，才是唯一可能「定义」下一代 agent 的东西**——
它重新回答了「agent 该不该派更多 agent」这个基础问题，而且有证据、有反模式清单、有评测方法。

---

## 4. 候选形态：受控的异构多模型编排

如果非要从这堆里提炼一个「新式」的，唯一自洽的形态：

> **受控的异构多模型编排**
> Controlled Heterogeneous Multi-Model Orchestration

三个词各对应已有的东西：

| 词 | 对应 | 来源 |
|---|---|---|
| **受控** | 三问准入 / 契约 / 四条硬终止 | `orchestrate` skill（反主流） |
| **异构** | 主 agent 一个模型、子 agent 各自不同模型 | credit-hub 网关：`capabilities` + `aliases` + `modelGroups` |
| **多模型** | 多模型互评 | `panel:`（credit-hub 已做 MVP；`dsh-council` 是插件版） |

**意图中心** = 它的接口（用户给意图 → 编排层按能力元数据选模型/agent/skill）。
**Software as Content** = 它的产物（agent/skill 是可生成的、可版本化的内容）。

---

## 5. 风险：grab-bag 问题

**「把市面上所有厂商的 agent 实现方式取优点去缺点」——这句话本身就是「me-too」的配方。**
定义者不是靠「集大成」，是靠**敢删**：

- 敢说「多 Agent 默认不用」（`orchestrate` 敢）；
- 敢说「模型身份应该解耦」（credit-hub 在做）；
- 敢说「Software 应该是 Content」（还没人敢说）。

**五个概念都往里塞，就会变成「又一个什么都有、什么都不精」的平台。**

---

## 6. 诚实结论

**有机会，但不在「五个概念」上，在「一个立场 + 一个原语」上。**

- **立场**：默认单 Agent，多 Agent 要准入（`orchestrate` 已有）；
- **原语**：模型能力元数据 + 意图路由（网关已有 80%）；
- 接起来 = **受控的异构多模型编排** —— 市面上没有，且是自己长出来的，不是抄的。

其余三个（AgentOS / 治理 / Software as Content）**当外围，别当核心**。
尤其 Software as Content，**真空不代表机会**，先别押注。

**要真正「成为定义者」，下一步不是再想概念，是把「受控编排」从一份 skill 文档变成能跑的东西**——
因为定义权属于「先把它跑起来并证明有效」的人，不属于「想得最全」的人。

---

## 7. 已有资产盘点（截至 2026-12-31）

### 网关层（credit-hub，已实现并带测试，406 个测试全绿）

| 能力 | 位置 | 说明 |
|---|---|---|
| 模型名 → route 解析 | `lib/model-routing.mjs` | route 名 / `aliases` / 链上模型名 / 通配 `*` |
| 同模型改道 | `lib/model-groups.mjs` + `modelGroups` | 逻辑模型名 → 多 provider；客户端 model 名不变 |
| 路由策略 | `lib/route-policy.mjs` | `ordered/free-first/cheapest/smart/round-robin` |
| per-key 模型映射 | `keyModels` + `resolveModelRoute({apiKey})` | 同一 model 名按 key 落不同 route |
| 能力元数据 | `capabilities`（vision/tools/maxContext/tier） | `/v1/models` 带出 + `?capability=` 过滤 |
| 多模型面板 | `lib/panel.mjs` + `config.panels` | `panel:xxx` 并行问多模型 + 可选 merge 融合 |
| 双协议入口 | `/v1/messages` + `/v1/chat/completions` | Anthropic / OpenAI 客户端都能接 |
| 换号上限 / 指标 | `maxAccountSwitches` + `/admin/metrics` | `switches` / `rescued` |
| 多 key 鉴权 | `poolApiKeys` + `matchedApiKey` | 多用户 |
| 付费专用路由 | `routes[].paidOnly` | 跳过免费 provider |
| 离线体检 | `lib/doctor.mjs` + `node pool.mjs --doctor` | 读 config/账号，不打上游 |
| 签到可观测 | `checkin.py` summary + minimax web 菜单重试 | |
| 自检自修 | `lib/selfcheck*.mjs` + `lib/repair-*.mjs` | LLM 诊断、配置提议、备份回滚 |

### 编排层（orchestrate skill，A 版协议，文档级）

- 三问准入（复杂度/预算/可预测性）+ 硬门槛 + 四档模式（M0/M1/M2/M3）
- Event Log（append-only JSONL）+ 黑板（CAS + fencing）
- Contract（required_evidence / 权限 / 预算）+ 验证器分离
- 四条终止硬条件（证据饱和 / 进度停滞 / 预算耗尽 / 循环检测）+ 合法终态闭集
- 评测方法（配对同成本对照、反事实回放、预注册、≥3 任务集 ≥3 模型族）

### 缺口（要做「受控的异构多模型编排」还差什么）

1. **`strengths` + `price` 元数据** + `/v1/models?strength=` 过滤 —— 意图中心的「眼睛」（网关侧，约半天）；
2. **把 `orchestrate` 从 skill 文档变成可执行运行时**（Event Log/黑板/契约/四条终止落成代码）—— B 版；
3. **「意图 → agent 规格」的元 agent 原型**——把五个概念串起来的那个东西。

---

## 8. 相关外部项目（对标 / 参考）

| 项目 | ★ | 关系 |
|---|---|---|
| `revfactory/harness` | 9.5k | 「定义新式 agent 的 agent」：7 阶段生成 agent 团队 + skill；**同模型多 agent**，模型 tier 只在 Anthropic 内选 |
| `a1exsun/dsh-council` | 161 | 多模型 council：Answer→Review→Decide 三阶段（匿名互评 + 排名） |
| `DmitryBMsk/llm-council-plus` | 142 | LLM Council 3 阶段 |
| `cablate/model-relay` | 119 | Claude Code 插件：主对话一个模型、子 agent 路由到任意 provider（`tierModels` / `model-relay:<name>`） |
| `oesoll/gemini-gpt-hybrid` | 152 | 按任务范围委派给 Gemini/GPT，结果回 Claude review |
| `HKUDS/OpenHarness` | 16.3k | Open Agent Harness（AgentOS 赛道） |
| `nearai/ironclaw` | 12.7k | Agent OS（隐私/安全/可扩展） |
| `agent-passport-system` / `attestix` | 162 / 608 | 委托代理治理（身份/授权/凭证层） |

**结论**：这些都在做「同模型多 agent」或「插件式模型路由」或「身份治理」；
**没有一家做「受控的异构多模型编排」**——这是真空。

---

## 9. 下一步（三选一，未定）

- **A**：把 `orchestrate` 的 A 版协议做成可执行运行时（Event Log/黑板/契约/四条终止落成代码）—— 最实的「新式 agent 内核」；
- **B**：先做网关的 `strengths` + `price` 元数据（意图中心的地基）；
- **C**：先写一个「意图 → agent 规格」的元 agent 原型（把五个概念串起来的那个东西）。

> 未定。先想清楚再动手。
