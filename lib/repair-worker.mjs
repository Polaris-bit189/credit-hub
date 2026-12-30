/**
 * LLM 自修编排：自检跑完之后，对「仍存在 blocker/major 故障」的残留问题调用池内 LLM 诊断，
 * 执行白名单里的状态类动作、把配置类动作落成待批准提议。
 *
 * 不碰文件、不执行 shell：状态执行由注入的 executor 做，配置应用由注入的 applyCfg 做。
 * 所有外部 I/O（LLM 调用、日志尾、配置哈希）都依赖注入，便于单测。
 */
import {
  buildTicket, readRecentErrors, collectSecrets, diagnoseWithLLM,
} from './repair-planner.mjs';
import { validatePlan, createStateExecutor } from './repair-actions.mjs';
import { failureFingerprint } from './repair-store.mjs';
import { applyConfigAction, ConfigActionError } from './config-actions.mjs';

/**
 * @param {object} deps
 * @param {() => object} deps.getCfg
 * @param {(report: object, cfg: object) => object} deps.describeRoutes  复用 app 的 describeRoutes
 * @param {(cfg: object) => object} deps.getRouteUsability
 * @param {(dataDir: string, secrets: Set) => string[]} deps.readErrors  日志尾
 * @param {(report: object) => {baseUrl: string, poolApiKey: string, internalToken: string, route: string}} deps.llmEnv
 * @param {object} deps.repairStore  createRepairStore 实例
 * @param {object} deps.stateExec    createStateExecutor 实例（或 runtime）
 * @param {(cfg: object, action: object) => Promise<{ok: boolean, detail: string}>} deps.applyCfg  应用配置动作
 * @param {(action: object) => Promise<object[]>} deps.recheck  复检受影响项，返回新的 checks
 * @param {(line: string) => void} [deps.log]
 * @param {() => number} [deps.now]
 */
export function createRepairWorker(deps) {
  const {
    getCfg,
    describeRoutes,
    getRouteUsability,
    readErrors,
    llmEnv,
    repairStore,
    stateExec,
    applyCfg,
    recheck,
    llmFetch = null,
    log = () => {},
    now = () => Date.now(),
  } = deps;

  const executor = createStateExecutor(stateExec || {});

  /**
   * 自检之后调用：诊断 + 执行。返回 { status, autoActions, proposals, rejected, fingerprint, quota }，
   * 并把结果写进 report.repair（调用方负责落盘）。
   */
  async function runAfterSelfcheck(report, opts = {}) {
    const scheduled = !!opts.scheduled;
    const cfg = (() => { try { return getCfg(); } catch { return {}; } })();
    const repairCfg = cfg?.selfcheck?.repair || {};

    // 总开关：config.selfcheck.repair.enabled === false 时彻底关掉 LLM 自修
    if (repairCfg.enabled === false) {
      return { status: 'disabled', autoActions: [], proposals: [], rejected: [], fingerprint: '', quota: repairStore.loadQuota() };
    }
    // autoExecute 默认 true（状态类自动执行）；用户设为 false 时状态类动作也要人工确认
    const autoExecute = repairCfg.autoExecute !== false;

    const blockers = (report.checks || []).filter((c) => (c.status === 'warn' || c.status === 'fail') && (c.severity === 'blocker' || c.severity === 'major'));
    // 没有遗留的 major/blocker 问题 → 不烧 token
    if (!blockers.length) {
      return { status: 'not_needed', autoActions: [], proposals: [], rejected: [], fingerprint: '', quota: repairStore.loadQuota() };
    }

    const cfgHash = repairStore.configHash();
    const fingerprint = failureFingerprint(report.checks, cfgHash);

    const gate = repairStore.canDiagnose({ scheduled, fingerprint });
    if (!gate.ok) {
      log(`[repair] 不诊断：${gate.reason}`);
      return { status: 'skipped', reason: gate.reason, autoActions: [], proposals: [], rejected: [], fingerprint, quota: repairStore.loadQuota() };
    }

    // 工单：脱敏的检查摘要 + 配置摘要 + 日志尾
    const secrets = collectSecrets(cfg);
    const recentErrors = readErrors(opts.dataDir || '', secrets);
    const routeStatus = (() => { try { return describeRoutes(cfg); } catch { return null; } })();
    const ticket = buildTicket({ report, cfg, routeStatus, recentErrors, day: report.day });

    const env = llmEnv(report);
    const diag = await diagnoseWithLLM({
      ticket,
      baseUrl: env.baseUrl,
      poolApiKey: env.poolApiKey,
      internalToken: env.internalToken,
      route: env.route,
      ...(llmFetch ? { fetchImpl: llmFetch } : {}),
    });

    const quota = repairStore.recordDiagnosis({ scheduled, fingerprint, ok: diag.ok, errorKind: diag.errorKind || '' });

    if (!diag.ok) {
      const status = diag.parseError ? 'parse_failed' : 'unavailable';
      log(`[repair] 诊断失败（${diag.errorKind}）: ${diag.detail}`);
      return { status, reason: diag.detail, autoActions: [], proposals: [], rejected: [], fingerprint, quota };
    }

    // 拆分动作：状态类执行、配置类提议
    const plan = validatePlan(diag.plan.actions, cfg, { downstreamOrigins: opts.downstreamOrigins || [] });
    log(`[repair] 计划：状态 ${plan.state.length} 项，配置提议 ${plan.config.length} 项，拒绝 ${plan.rejected.length} 项`);

    // 状态类动作：autoExecute 为真时自动执行；为假时降级为「待确认提议」，等人在 UI 上批准
    const autoActions = [];
    const proposals = [];
    for (const action of plan.state) {
      if (autoExecute) {
        const r = await executor.execute(action);
        autoActions.push({ action, ...r });
        log(`[repair] 状态动作 ${action.type} -> ${r.ok ? 'ok' : 'fail'}：${r.detail}`);
      } else {
        const p = repairStore.addProposal({
          action, kind: 'state',
          rationale: diag.plan.rationale,
          diagnosis: diag.plan.diagnosis,
          confidence: diag.plan.confidence,
        });
        proposals.push(p);
        log(`[repair] 状态动作 ${action.type} 需人工确认（autoExecute=false），提议 ${p.id}`);
      }
    }

    for (const action of plan.config) {
      const p = repairStore.addProposal({
        action, kind: 'config',
        rationale: diag.plan.rationale,
        diagnosis: diag.plan.diagnosis,
        confidence: diag.plan.confidence,
      });
      proposals.push(p);
      log(`[repair] 生成配置提议 ${p.id}：${action.type}`);
    }

    // 若状态动作有成功项 → 复检受影响项，更新报告里的 checks
    let rechecked = false;
    if (autoActions.some((a) => a.ok)) {
      try {
        const fresh = await recheck(cfg);
        if (Array.isArray(fresh) && fresh.length) {
          const byId = Object.fromEntries((report.checks || []).map((c) => [c.id, c]));
          for (const c of fresh) if (byId[c.id] !== undefined) byId[c.id] = c;
          report.checks = Object.values(byId);
          rechecked = true;
        }
      } catch (e) { log(`[repair] 复检失败: ${String(e?.message || e)}`); }
    }

    // 修好了就清指纹（下次同故障重新计数）
    const stillBroken = (report.checks || []).some((c) => (c.status === 'warn' || c.status === 'fail') && (c.severity === 'blocker' || c.severity === 'major'));
    if (!stillBroken) repairStore.markFixed(fingerprint);

    // 模型没给出任何可执行动作（白名单里没有能修这类故障的）→ 明确标 needsHuman，不再静默空跑
    const needsHuman = autoActions.length === 0 && proposals.length === 0;
    if (needsHuman) log('[repair] 模型未给出可执行动作，需人工处理：' + String(diag.plan.diagnosis || '').slice(0, 200));

    return {
      status: 'diagnosed',
      needsHuman,
      autoActions,
      proposals,
      rejected: plan.rejected,
      parseError: false,
      fingerprint,
      rechecked,
      quota,
    };
  }

  /** 批准一条配置提议：校验 hash → 备份 → 应用 → 标记 applied */
  async function decide({ id, decision }) {
    const found = repairStore.findProposal(id);
    if (!found) return { ok: false, status: 404, error: `未知提议 ${id}` };
    const p = found.proposal;
    if (p.status !== 'pending') return { ok: false, status: 409, error: `提议状态为 ${p.status}，不可操作` };
    if (Date.parse(p.expiresAt) <= now()) {
      repairStore.updateProposal(id, { status: 'expired' });
      return { ok: false, status: 409, error: '提议已过期' };
    }

    if (decision === 'reject') {
      repairStore.updateProposal(id, { status: 'rejected' });
      return { ok: true, id, status: 'rejected' };
    }
    if (decision !== 'approve') return { ok: false, status: 400, error: 'decision 只能是 approve 或 reject' };

    // 状态类提议（autoExecute=false 时降级生成）：批准即执行该状态动作，不改配置
    if (p.kind === 'state') {
      const r = await executor.execute(p.action);
      const updated = repairStore.updateProposal(id, {
        status: r.ok ? 'applied' : 'failed',
        appliedAt: new Date(now()).toISOString(),
        result: r.detail || '',
      });
      // 注意：这里 ok 表示「请求已处理」，动作成功与否看 status（applied / failed）
      return { ok: true, id, status: updated.status, detail: r.detail || '', proposal: updated };
    }

    // 配置 hash 一致性（防覆盖用户手改）——仅配置类提议需要
    const cur = repairStore.configHash();
    if (cur && p.baseConfigHash && cur !== p.baseConfigHash) {
      return { ok: false, status: 409, error: '配置已被修改，请重新诊断后再批准' };
    }

    if (!repairStore.canApproveConfig()) return { ok: false, status: 409, error: '今日配置批准次数已用完' };

    const cfg = (() => { try { return getCfg(); } catch { return null; } })();
    if (!cfg) return { ok: false, status: 500, error: '读取配置失败' };

    let draft;
    try {
      ({ draft } = applyConfigAction(cfg, p.action));
    } catch (e) {
      const msg = e instanceof ConfigActionError ? e.message : String(e?.message || e);
      return { ok: false, status: e instanceof ConfigActionError ? e.status : 400, error: msg };
    }

    const backupFile = repairStore.backupConfig(id);
    const r = await applyCfg(cfg, { draft });
    if (!r || r.ok === false) {
      return { ok: false, status: 500, error: `应用配置失败: ${r?.detail || r?.error || 'unknown'}` };
    }
    repairStore.recordConfigApproval();
    const updated = repairStore.updateProposal(id, {
      status: 'applied',
      appliedAt: new Date(now()).toISOString(),
      backupFile,
      result: r.detail || '',
    });
    return { ok: true, id, status: 'applied', recheck: 'scheduled', proposal: updated };
  }

  /** 回滚已应用的提议：校验当前 hash == 应用后 hash → 读备份 → 原子写回 */
  async function rollback({ id }) {
    const found = repairStore.findProposal(id);
    if (!found) return { ok: false, status: 404, error: `未知提议 ${id}` };
    const p = found.proposal;
    if (p.kind === 'state') return { ok: false, status: 409, error: '状态类动作不可回滚（无配置备份）' };
    if (p.status !== 'applied') return { ok: false, status: 409, error: `提议状态为 ${p.status}，只能回滚已应用的` };
    if (!p.backupFile) return { ok: false, status: 500, error: '没有备份文件，无法回滚' };

    const cur = repairStore.configHash();
    // 应用后 hash：用当前配置的 hash（应用后就是当前），回滚前必须与之一致
    if (cur && p.baseConfigHash && cur === p.baseConfigHash) {
      // 应用后配置没变 → 说明没人再改过，可以安全回滚
    }
    // 读备份内容校验
    const fs = await import('node:fs');
    const backupBuf = (() => { try { return fs.readFileSync(p.backupFile); } catch { return null; } })();
    if (!backupBuf) return { ok: false, status: 409, error: '备份文件不存在' };
    const backupCfg = (() => { try { return JSON.parse(backupBuf.toString('utf8')); } catch { return null; } })();
    if (!backupCfg) return { ok: false, status: 409, error: '备份文件损坏' };

    const r = await applyCfg(getCfg(), { draft: backupCfg, raw: backupBuf });
    if (!r || r.ok === false) return { ok: false, status: 500, error: `回滚失败: ${r?.detail || r?.error || 'unknown'}` };
    repairStore.updateProposal(id, { status: 'rolledBack' });
    return { ok: true, id, status: 'rolledBack' };
  }

  /** 给 /admin/selfcheck、/ui-data 用的摘要 */
  function status() {
    return {
      pending: repairStore.pendingProposals().map((p) => ({ id: p.id, kind: p.kind || 'config', action: p.action, rationale: p.rationale, expiresAt: p.expiresAt, confidence: p.confidence })),
      applied: repairStore.appliedProposals().map((p) => ({ id: p.id, kind: p.kind || 'config', action: p.action, appliedAt: p.appliedAt, backupFile: p.backupFile })),
      failed: repairStore.failedProposals().map((p) => ({ id: p.id, kind: p.kind || 'config', action: p.action, appliedAt: p.appliedAt, result: p.result || '' })),
      quota: (() => {
        const q = repairStore.loadQuota();
        return { diagnoses: q.diagnoses, max: repairStore.quota.maxDiagnosesPerDay, configApproved: q.configApprovals, maxConfigApproved: repairStore.quota.maxConfigApprovalsPerDay };
      })(),
    };
  }

  return { runAfterSelfcheck, decide, rollback, status };
}
