/**
 * 自修提议 / 配额 / 指纹 / 熔断的持久化（全部落 state/，原子写）。
 *
 * 防烧 token 的三道闸：
 *   1. 每日次数上限（默认 2；定时 08:30 最多用 1 次，手动可用第 2 次）
 *   2. 指纹去重：同一组失败（configHash + 检查 id/status/code/provider）6 小时内不再诊断，
 *      48 小时内最多 2 次，2 次都没修好标 needs_human
 *   3. 熔断：连续 2 次调用失败停 6 小时，429 退避 1 小时
 *
 * 提议落盘：state/repair-proposals-YYYY-MM-DD.json
 * 配额/指纹/熔断：state/repair-quota-YYYY-MM-DD.json（跨天自然失效）
 * config 备份：state/config-backups/config-<id>.json
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const DEFAULT_QUOTA = {
  maxDiagnosesPerDay: 2,
  maxScheduledDiagnosesPerDay: 1,
  minIntervalMs: 6 * 3600 * 1000,
  fingerprintTtlMs: 48 * 3600 * 1000,
  maxAttemptsPerFingerprint: 2,
  maxConfigApprovalsPerDay: 3,
  proposalTtlMs: 24 * 3600 * 1000,
  keepProposalDays: 7,
  breakerFailureThreshold: 2,
  breakerMs: 6 * 3600 * 1000,
  rateLimitBackoffMs: 1 * 3600 * 1000,
};

/** 原子写 JSON（tmp + rename），失败不破坏原文件 */
export function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, file);
}

function readJson(file, fallback) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}

/** 北京日期 YYYY-MM-DD */
export function bjDay(ts = Date.now()) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}

/** config 文件内容的 sha256（用来检测「提议之后配置又被改过」） */
export function configHash(configPath) {
  try {
    const buf = fs.readFileSync(configPath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch { return ''; }
}

/**
 * 失败指纹：结构化字段（不含时间 / 耗时 / 端口），同样一组失败得到同一个指纹。
 * 顺序不影响结果（排序后参与哈希）。
 */
export function failureFingerprint(checks = [], cfgHash = '') {
  const items = (checks || [])
    .filter((c) => c.status === 'warn' || c.status === 'fail')
    .filter((c) => c.severity === 'blocker' || c.severity === 'major')
    .map((c) => [c.id || '', c.status || '', c.severity || '', c.code || '', c.provider || '', c.httpStatus || ''].join('|'));
  items.sort();
  return crypto.createHash('sha256').update(`${cfgHash}\n${items.join('\n')}`).digest('hex').slice(0, 32);
}

export function createRepairStore({ stateDir, configPath, now = () => Date.now(), quota = {} } = {}) {
  const Q = { ...DEFAULT_QUOTA, ...quota };
  const dir = stateDir || '.';
  const proposalsFile = (day) => path.join(dir, `repair-proposals-${day}.json`);
  const quotaFile = (day) => path.join(dir, `repair-quota-${day}.json`);
  const backupDir = path.join(dir, 'config-backups');

  // ---- 配额（按天一份，跨天失效） ----
  // 指纹（48h TTL）与熔断（6h）会跨天，必须放在独立持久文件里，不能塞进按天文件。
  const stateFile = path.join(dir, 'repair-state.json');
  function loadState() {
    const st = readJson(stateFile, null);
    if (!st || typeof st !== 'object') return { fingerprints: {}, breakerUntil: 0, consecutiveFailures: 0 };
    return { fingerprints: st.fingerprints || {}, breakerUntil: Number(st.breakerUntil) || 0, consecutiveFailures: Number(st.consecutiveFailures) || 0 };
  }
  function saveState(st) { writeJsonAtomic(stateFile, st); }

  function loadQuota(ts = now()) {
    const day = bjDay(ts);
    const q = readJson(quotaFile(day), null);
    const base = { day, diagnoses: 0, scheduledDiagnoses: 0, configApprovals: 0, lastDiagnosisAt: 0 };
    if (!q || typeof q !== 'object' || q.day !== day) return base;
    return { ...base, ...q };
  }
  function saveQuota(q) { writeJsonAtomic(quotaFile(q.day), q); }

  /** 今天还能不能诊断；返回 {ok, reason} */
  function canDiagnose({ scheduled = false, fingerprint = '' } = {}) {
    const ts = now();
    const q = loadQuota(ts);
    const st = loadState();
    if (st.breakerUntil > ts) {
      return { ok: false, reason: `熔断中，${Math.ceil((st.breakerUntil - ts) / 60000)} 分钟后再试` };
    }
    if (q.diagnoses >= Q.maxDiagnosesPerDay) return { ok: false, reason: `今日诊断次数已用完（${q.diagnoses}/${Q.maxDiagnosesPerDay}）` };
    if (scheduled && q.scheduledDiagnoses >= Q.maxScheduledDiagnosesPerDay) {
      return { ok: false, reason: `定时自检今日诊断次数已用完（${q.scheduledDiagnoses}/${Q.maxScheduledDiagnosesPerDay}）` };
    }
    if (fingerprint) {
      const fp = st.fingerprints[fingerprint];
      // 48 小时窗口过期 → 视为全新故障，不参与冷却/needs_human 判定
      const expired = !!fp && fp.firstAt && ts - fp.firstAt > Q.fingerprintTtlMs;
      if (fp && !expired) {
        if (fp.needsHuman) return { ok: false, reason: '该故障已诊断 2 次仍未修复，标记 needs_human，不再自动诊断' };
        if (fp.lastAt && ts - fp.lastAt < Q.minIntervalMs) {
          return { ok: false, reason: `同一故障 ${Math.round((Q.minIntervalMs - (ts - fp.lastAt)) / 60000)} 分钟内不重复诊断` };
        }
      }
    }
    return { ok: true, reason: '' };
  }

  /** 记一次诊断（调用前先 canDiagnose）；返回更新后的配额 + 持久状态 */
  function recordDiagnosis({ scheduled = false, fingerprint = '', ok = true, errorKind = '' } = {}) {
    const ts = now();
    const q = loadQuota(ts);
    const st = loadState();
    q.diagnoses += 1;
    if (scheduled) q.scheduledDiagnoses += 1;
    q.lastDiagnosisAt = ts;
    if (fingerprint) {
      const fp = st.fingerprints[fingerprint] || { attempts: 0, firstAt: ts, lastAt: 0, needsHuman: false };
      // 48 小时窗口过期后重新计数
      if (fp.firstAt && ts - fp.firstAt > Q.fingerprintTtlMs) { fp.attempts = 0; fp.firstAt = ts; fp.needsHuman = false; }
      fp.attempts += 1;
      fp.lastAt = ts;
      if (ok && fp.attempts >= Q.maxAttemptsPerFingerprint) fp.needsHuman = true;
      st.fingerprints[fingerprint] = fp;
    }
    // 熔断：连续失败 2 次停 6h；429 退避 1h
    if (!ok) {
      st.consecutiveFailures += 1;
      if (errorKind === 'rate_limited') st.breakerUntil = ts + Q.rateLimitBackoffMs;
      else if (st.consecutiveFailures >= Q.breakerFailureThreshold) st.breakerUntil = ts + Q.breakerMs;
    } else {
      st.consecutiveFailures = 0;
    }
    saveState(st);
    saveQuota(q);
    return { ...q, ...st };
  }

  /** 标记某指纹对应的故障已被修复（下次同指纹重新计数） */
  function markFixed(fingerprint) {
    if (!fingerprint) return;
    const st = loadState();
    if (st.fingerprints[fingerprint]) {
      delete st.fingerprints[fingerprint];
      saveState(st);
    }
  }

  // ---- 提议 ----
  function loadProposals(ts = now()) {
    const day = bjDay(ts);
    const f = loadProposalsFile(day);
    return f.proposals || [];
  }
  function loadProposalsFile(day) {
    const raw = readJson(proposalsFile(day), null);
    return raw && typeof raw === 'object' && Array.isArray(raw.proposals) ? raw : { day, proposals: [] };
  }
  function pruneOldProposalFiles(ts = now()) {
    try {
      const files = fs.readdirSync(dir).filter((f) => /^repair-proposals-\d{4}-\d{2}-\d{2}\.json$/.test(f)).sort();
      const keepDays = new Set();
      for (let i = 0; i < Q.keepProposalDays; i++) keepDays.add(bjDay(ts - i * 86400 * 1000));
      for (const f of files) {
        const day = f.slice('repair-proposals-'.length, -'.json'.length);
        if (!keepDays.has(day)) { try { fs.rmSync(path.join(dir, f), { force: true }); } catch {} }
      }
    } catch {}
  }

  /** 生成一条 pending 的配置提议（幂等：同一提议不重复加） */
  function addProposal({ action, rationale = '', diagnosis = '', confidence = null, kind = 'config' }) {
    const ts = now();
    const id = `rp-${bjDay(ts).replace(/-/g, '')}-${new Date(ts).toISOString().slice(11, 19).replace(/:/g, '')}-${crypto.randomBytes(2).toString('hex')}`;
    const file = loadProposalsFile(bjDay(ts));
    const proposal = {
      id,
      kind,
      createdAt: new Date(ts).toISOString(),
      expiresAt: new Date(ts + Q.proposalTtlMs).toISOString(),
      status: 'pending',
      action,
      rationale: String(rationale || '').slice(0, 500),
      diagnosis: String(diagnosis || '').slice(0, 500),
      confidence: Number.isFinite(Number(confidence)) ? Number(confidence) : null,
      baseConfigHash: configHash(configPath),
      backupFile: null,
      appliedAt: null,
      result: null,
    };
    file.proposals.push(proposal);
    writeJsonAtomic(proposalsFile(file.day), file);
    pruneOldProposalFiles();
    return proposal;
  }

  /** 找提议（跨今天与昨天，避免跨零点找不到）；读时惰性把过期项标 expired */
  function findProposal(id) {
    const ts = now();
    for (const day of [bjDay(ts), bjDay(ts - 86400 * 1000)]) {
      const file = loadProposalsFile(day);
      const proposals = file.proposals || [];
      let dirty = false;
      for (const p of proposals) {
        if (p.status === 'pending' && p.expiresAt && Date.parse(p.expiresAt) <= ts) { p.status = 'expired'; dirty = true; }
      }
      if (dirty) writeJsonAtomic(proposalsFile(day), file);
      const p = proposals.find((x) => x.id === id);
      if (p) return { file, day, proposal: p };
    }
    return null;
  }

  /** 惰性过期：读取时把过期的 pending 标成 expired */
  function expireStale(ts = now()) {
    const day = bjDay(ts);
    const file = loadProposalsFile(day);
    let dirty = false;
    for (const p of file.proposals || []) {
      if (p.status === 'pending' && p.expiresAt && Date.parse(p.expiresAt) <= ts) { p.status = 'expired'; dirty = true; }
    }
    if (dirty) writeJsonAtomic(proposalsFile(day), file);
    return file.proposals || [];
  }

  function updateProposal(id, patch) {
    const found = findProposal(id);
    if (!found) return null;
    Object.assign(found.proposal, patch);
    writeJsonAtomic(proposalsFile(found.day), found.file);
    return found.proposal;
  }

  /** 今日待批准提议（给 UI） */
  function pendingProposals() {
    expireStale();
    return loadProposals().filter((p) => p.status === 'pending');
  }

  /** 今日已应用的提议（给 UI 回滚按钮） */
  function appliedProposals() {
    return loadProposals().filter((p) => p.status === 'applied');
  }

  /** 今日已批准但执行失败的提议（给 UI 显示原因） */
  function failedProposals() {
    return loadProposals().filter((p) => p.status === 'failed');
  }

  /** 备份当前 config；返回备份文件绝对路径 */
  function backupConfig(id) {
    fs.mkdirSync(backupDir, { recursive: true });
    const dest = path.join(backupDir, `config-${id}.json`);
    try { fs.writeFileSync(dest, fs.readFileSync(configPath)); } catch (e) { return null; }
    return dest;
  }

  function recordConfigApproval() {
    const q = loadQuota();
    q.configApprovals = (q.configApprovals || 0) + 1;
    saveQuota(q);
    return q.configApprovals;
  }
  function canApproveConfig() {
    const q = loadQuota();
    return (q.configApprovals || 0) < Q.maxConfigApprovalsPerDay;
  }

  return {
    quota: Q,
    loadQuota, saveQuota, canDiagnose, recordDiagnosis, markFixed,
    loadProposals, addProposal, findProposal, expireStale, updateProposal,
    pendingProposals, appliedProposals, failedProposals,
    backupConfig, recordConfigApproval, canApproveConfig,
    configHash: () => configHash(configPath),
  };
}
