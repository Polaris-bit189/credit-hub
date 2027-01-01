#!/usr/bin/env node
/**
 * credit-hub 统一额度池网关（薄入口：建 app → 监听端口 → 优雅退出）
 *
 * 作用：把多个上游（GINKA 免费时段 / WorkBuddy 多账号 / 豆包直连反代）
 * 聚合成一个 Anthropic 兼容接口 http://127.0.0.1:8799 ，并支持：
 *   - 按时间窗口自动切换（如 GINKA free 仅 08:30-23:00 可用）
 *   - 按健康状态自动故障转移（上游失败/限流 → 冷却 → 换下一个）
 *   - 统一改模型：改 config.json，或 POST /admin/model
 *
 * 分层：
 *   lib/app.mjs           createPoolApp 应用工厂（全部运行时状态 + 请求处理都在里面）
 *   lib/dispatch.mjs      路由解析（method + path → 路由名，纯函数）
 *   lib/provider-call.mjs 上游请求构造（OpenAI / Anthropic 两种 provider 的 URL/头/体，探活与路由共用）
 *   lib/config.mjs        配置读写（mtime 缓存 + 原子写 + 校验）
 *   lib/health.mjs        Provider 冷却 / 计数 / 最近错误
 *   lib/failover.mjs      链路规划与错误分类（纯函数）
 *   lib/upstream.mjs      上游调用（超时 + 客户端断开传播 + 流透传）
 *   lib/daily-mark.mjs    当日耗尽标记（GINKA free 等）
 *   lib/http-util.mjs     JSON 响应 / 读请求体 / 鉴权
 *   lib/ui-data.mjs       管理页数据聚合（带 TTL 缓存）
 *
 * 端点：
 *   POST /v1/messages             Anthropic Messages（Claude Code 用）
 *   POST /v1/messages/count_tokens  本地估算
 *   GET  /v1/models              模型列表（各 route 名）
 *   GET  /admin/status           当前链路状态、窗口、冷却
 *   GET  /admin/metrics          Provider 运行时计数（成功/失败/最近错误/延迟）
 *   GET  /admin/usage            用量聚合（?days=7 / 0=全部）
 *   GET  /admin/usage/recent     最近请求明细
 *   POST /admin/model            统一改模型或链路，见文件末尾注释
 *
 * 环境变量：
 *   CREDIT_HUB_CONFIG  配置文件路径（默认 ./config.json）
 *   CREDIT_HUB_DATA    日志 / state 数据目录（默认源码目录）
 *
 * 无依赖：只用 Node 内置模块。
 */
import { createPoolApp } from './lib/app.mjs';

/* --doctor：离线体检（读 config + 各账号/状态文件，输出可读结论后退出；不监听端口、不打上游） */
if (process.argv.includes('--doctor')) {
  const { runDoctor } = await import('./lib/doctor.mjs');
  const code = runDoctor();
  process.exit(code);
}

const app = createPoolApp();

for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => app.shutdown());

try {
  app.start();
} catch (e) {
  console.error('[credit-hub] 启动失败:', e.message);
  process.exit(1);
}

/* 统一改模型的用法（curl）：
 *  更改某 provider 的模型（同时更新所有 route 里用到它的条目）：
 *    curl -X POST http://127.0.0.1:8799/admin/model -H "content-type: application/json" -d "{\"provider\":\"workbuddy\",\"model\":\"glm-5.3\"}"
 *  更换某 provider 的 API Key：
 *    curl -X POST http://127.0.0.1:8799/admin/model -H "content-type: application/json" -d "{\"provider\":\"ginka_free\",\"apiKey\":\"sk-xxx\"}"
 *  整条替换 route 的链路：
 *    curl -X POST http://127.0.0.1:8799/admin/model -H "content-type: application/json" -d "{\"route\":\"pool-main\",\"chain\":[{\"provider\":\"workbuddy\",\"model\":\"deepseek-v4.1-flash\"},{\"provider\":\"ginka_paid\",\"model\":\"deepseek-v4.1-flash-1214\"}]}"
 */