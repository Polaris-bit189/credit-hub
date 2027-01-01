/**
 * 消息分发：按链路依次尝试上游，失败就冷却换下一个，成功就透传。
 *
 * 这是 `/v1/messages` 的核心编排逻辑，从 app.mjs 里独立出来：
 *   - 纯协议部分（发请求、判错误、透传响应）直接复用 upstream.mjs / failover.mjs / provider-call.mjs / openai-adapter.mjs
 *   - 运行时状态（健康、账号池、粘性、日志）由 deps 注入，便于单独构造做故障注入测试
 *
 * 调用方负责：鉴权、读体、解析 JSON、选路由、算 plan 与 estimate、组织最终错误回包。
 * 本模块只负责「拿到 plan 后怎么一个个试下去」，成功时直接把响应写进 res 并返回 responded=true。
 */
import { sendUpstream, readErrorDetail, pipeUpstreamResponse } from './upstream.mjs';
import { classifyUpstreamError, isExhaustible, isExhaustedError, retries401OnRefresh } from './failover.mjs';
import { buildProviderRequest, isOpenAIProvider } from './provider-call.mjs';
import { openAIToAnthropic, relayOpenAIStream, anthropicToOpenAIResponse, relayAnthropicToOpenAIStream, relayOpenAIToOpenAIStream } from './openai-adapter.mjs';
import { COOLDOWN_SECONDS } from './health.mjs';
import { createResponseSniffer, openaiUsageFields, anthropicUsageFields, creditUnitForProvider } from './usage.mjs';

/**
 * @param {object} deps 运行时状态依赖
 * @param {object} deps.health      健康状态（accountCooldownUntil）
 * @param {object} deps.accountPool 账号池（candidates / ensureFreshToken）
 * @param {object} deps.stickiness  会话粘性（set）
 * @param {(line: string) => void} deps.logError
 * @param {{write: (line: string) => void}} deps.accessLog
 * @param {{record: (row: object) => any}} [deps.usageStore]
 * @param {() => number} [deps.nowMs]
 */
export function createMessageDispatcher({ health, accountPool, stickiness, logError, accessLog, usageStore = null, nowMs = () => Date.now() }) {
  function recordUsage(row) {
    if (!usageStore) return;
    try { usageStore.record(row); } catch {}
  }
  function creditMeta(fields, provider, pv) {
    if (!fields || !Object.prototype.hasOwnProperty.call(fields, 'credit')) return {};
    const unit = creditUnitForProvider(provider, pv);
    return { creditSource: 'upstream', ...(unit ? { creditUnit: unit } : {}) };
  }
  /**
   * @param {object} o
   * @param {object} o.cfg        配置
   * @param {string} o.routeName   route 名（写日志用）
   * @param {object[]} o.plan      planAttempts 的结果（attempts / hardSkipped / usedFallback）
   * @param {object} o.payload     客户端请求体（Anthropic 格式）
   * @param {object} o.req         客户端原始请求（透传 anthropic-version 等头）
   * @param {object} o.res         客户端响应（成功时直接写入）
   * @param {AbortController} o.clientAbort 客户端断开信号
   * @param {object} o.fx          副作用集合（内部探针用 noop 版）
   * @param {{headersMs:number, idleMs:number}} o.timeouts
   * @param {{provider?:string, account?:string}} o.sticky 粘性 provider/账号
   * @param {string} o.ck          会话 key
   * @param {number} o.estimate    本次请求估算 token 数
   * @param {boolean} [o.internal] 是否内部探针请求（写进访问日志）
   * @param {string[]} [o.seedTried] 预置的 tried 条目
   * @returns {Promise<{responded:boolean, tried:string[], logLine:string[], tooLongDetail:string|null}>}
   */
  return async function dispatchToUpstream({
    cfg, routeName, plan, payload, req, res, clientAbort, fx, timeouts,
    sticky = {}, ck = '', estimate = 0, internal = false, seedTried = [], maxAccountSwitches = 8, outputFormat = 'anthropic',
  }) {
    const tried = [...seedTried];
    const logLine = [];
    let tooLongDetail = null;
    const stickyProvider = sticky.provider || '';
    const stickyAcct = sticky.account || '';
    // 换号计数（方向 D）：一次请求内最多换 maxAccountSwitches 次（对齐 xdpool 的 8 次语义），
    // 防止一条请求把整条链打穿；成功时 switches>0 即「换号救回」（rescued）。
    const maxSwitches = Number.isFinite(Number(maxAccountSwitches)) && Number(maxAccountSwitches) > 0 ? Math.trunc(Number(maxAccountSwitches)) : 8;
    let switches = 0;

    for (const entry of plan.attempts || []) {
      if (clientAbort.signal.aborted || res.destroyed) break;
      if (switches >= maxSwitches) {
        logLine.push(`switch_limit(${maxSwitches})`);
        break;
      }
      const pv = cfg.providers[entry.provider];
      if (!pv) continue;
      const body = { ...payload, model: entry.model || pv.model || payload.model };
      const isOpenAI = isOpenAIProvider(pv);
      const accountHeader = pv.accountHeader || 'x-doubao-account';
      switches += 1; // 进入一个新 provider 条目算一次换号（第一个条目也计 1，语义是「尝试次数上限」）

      // 多账号池（minimax / loomy 配了 accountsKind）：按余额挑号 + 账号级失败换下一个号。
      // candidates === null 表示没账号文件/没有效 token → 回落原有的单 key 路径。
      let candidates = null;
      let skippedInfo = null;
      if (pv.accountsKind) {
        const picked = await accountPool.candidates(entry.provider, pv, {
          preferredKey: stickyProvider && entry.provider === stickyProvider && stickyAcct ? stickyAcct : '',
          isCooled: (k) => health.accountCooldownUntil(entry.provider, k) != null,
        });
        candidates = picked ? picked.list : null;
        skippedInfo = picked ? picked.skipped : null;
      }
      if (candidates && candidates.length === 0) {
        // 积分归零的号在选号阶段就打了 zero_credit 标签直接跳过，不再白跑一次 402
        const z = skippedInfo?.zeroCredit || [];
        const tag = z.length ? `zero_credit(${z.join(',')})` : 'no_account';
        tried.push(`${entry.provider}: ${tag}`);
        logLine.push(`${entry.provider} ${tag}`);
        continue;
      }
      const multi = !!(candidates && candidates.length);
      const accountAttempts = multi ? candidates : [{ key: null, token: null }];

      // 外层「条目」的失败标记：所有候选号都失败后才让外层进入下一个 provider；
      // network 错误按原有语义罚整个 provider 并进入下一个 provider。
      let entryDone = false;
      for (const att of accountAttempts) {
        if (entryDone || clientAbort.signal.aborted || res.destroyed) break;
        const acct = multi ? att : null;
        let token = multi ? att.token : pv.apiKey;
        if (multi) {
          // token 临期/过期时先刷新；失败只罚该号并换下一个
          try { token = await accountPool.ensureFreshToken(entry.provider, acct); }
          catch (e) {
            fx.markAccountFail(entry.provider, acct.key, { seconds: COOLDOWN_SECONDS.auth });
            if (stickyProvider && stickyProvider === entry.provider && sticky.account === acct.key) fx.setSticky(ck, entry.provider, '');
            tried.push(`${entry.provider}#${acct.key}: token refresh failed ${String(e?.message || e).slice(0, 80)}`);
            logLine.push(`${entry.provider}#${acct.key} refresh_fail(${String(e?.message || e).slice(0, 80)})`);
            continue;
          }
        }

        let retried401 = false;
        for (;;) {
          if (clientAbort.signal.aborted || res.destroyed) break;
          const started = nowMs();
          let sent;
          try {
            const spec = buildProviderRequest({
              pv,
              token,
              body,
              clientReq: req,
              accountHint: multi ? null : (stickyProvider && entry.provider === stickyProvider && stickyAcct ? stickyAcct : null),
            });
            sent = await sendUpstream({
              url: spec.url,
              headers: spec.headers,
              payload: spec.payload,
              clientSignal: clientAbort.signal,
              headersTimeoutMs: timeouts.headersMs,
            });
          } catch (err) {
            if (clientAbort.signal.aborted) break;
            fx.markFail(entry.provider, { seconds: COOLDOWN_SECONDS.network, kind: 'network', message: err.message });
            tried.push(`${entry.provider}: net_err ${err.message}`);
            logLine.push(`${entry.provider} net_err(${err.message})`);
            entryDone = true;
            break;
          }

          const upstream = sent.response;

          // 上游报错 → 换下一个（流开始前判断）
          if (!upstream.ok) {
            const detail = await readErrorDetail(upstream, 2000);
            sent.detach();
            if (clientAbort.signal.aborted) break;

            const cls = classifyUpstreamError(upstream.status, detail, upstream.headers.get('retry-after'));
            // 上下文超长：先不冷却、继续试链上下一个 provider（不同上游窗口不同，换一家可能装得下）；
            // 链上都装不下时，调用方在循环结束后回 Anthropic 400（含 "prompt is too long"，客户端会压缩后重试）。
            if (cls.action === 'too_long') {
              fx.observeLimit(entry.provider, cls.limit, estimate);
              tooLongDetail = detail;
              const tag = multi ? `${entry.provider}#${acct.key}` : entry.provider;
              tried.push(`${tag}: too_long`);
              logLine.push(`${tag} too_long(est ${estimate})`);
              logError(`[pool] toollong ${tag} ${detail.slice(0, 200)} (est=${estimate} limit=${cls.limit ?? '-'})`);
              entryDone = true; // 账号池下同 provider 的其它号也不用再试，直接换下一个 provider
              break;
            }

            if (multi) {
              // 401 可能是 token 刚过期：强制刷新一次原地重试同一个号（provider 能力标志见 failover.mjs）
              if (retries401OnRefresh(entry.provider, pv) && upstream.status === 401 && !retried401 && acct.raw?.refreshToken) {
                try {
                  token = await accountPool.ensureFreshToken(entry.provider, acct, { force: true });
                  retried401 = true;
                  continue;
                } catch (e) {
                  logLine.push(`${entry.provider}#${acct.key} refresh_fail(${String(e?.message || e).slice(0, 80)})`);
                }
              }
              // 账号级失败：只罚该号（指数退避），不冷却整个 provider；解除该会话对它的绑定后换下一个号
              const r = fx.markAccountFail(entry.provider, acct.key, { seconds: cls.cooldownSeconds });
              if (stickyProvider && stickyProvider === entry.provider && sticky.account === acct.key) fx.setSticky(ck, entry.provider, '');
              logLine.push(`${entry.provider}#${acct.key} HTTP${upstream.status}(acct fail ${r.cooldownSeconds}s)`);
              tried.push(`${entry.provider}#${acct.key}: HTTP ${upstream.status} ${detail.slice(0, 120)}`);
              break;
            }

            const failAcct = upstream.headers.get(accountHeader) || '';
            if (failAcct) {
              // 账号级失败：只罚该账号（指数退避），不冷却整个 provider；并解除这条会话对该账号的绑定
              const r = fx.markAccountFail(entry.provider, failAcct, { seconds: cls.cooldownSeconds });
              if (stickyProvider && stickyProvider === entry.provider && sticky.account === failAcct) fx.setSticky(ck, entry.provider, '');
              logLine.push(`${entry.provider}#${failAcct} HTTP${upstream.status}(acct fail ${r.cooldownSeconds}s)`);
            } else {
              fx.markFail(entry.provider, { seconds: cls.cooldownSeconds, kind: cls.kind, status: upstream.status, message: detail });
              // 某些 provider 返回 429 = 全站公共池当日已用完，标记到明天 00:00，期间不再请求
              // 只有真正的「额度用尽」才打当日耗尽标记；并发限流 429（"allows N concurrent"）不是额度用完，
              // 误标会让该上游被整天跳过（实测 GINKA free 被并发限流误杀过一整天）。
              if (upstream.status === 429 && isExhaustible(entry.provider, pv) && isExhaustedError(detail)) fx.markExhausted();
            }
            tried.push(`${entry.provider}: HTTP ${upstream.status} ${detail.slice(0, 120)}`);
            logLine.push(`${entry.provider} HTTP${upstream.status}(${detail.slice(0, 80)})`);
            break;
          }

          // 成功：清掉冷却 + 透传（流式或非流式）
          const okAcct = multi ? acct.key : (upstream.headers.get(accountHeader) || '');
          const elapsed = nowMs() - started;
          fx.markOk(entry.provider, elapsed, okAcct || null);
          if (ck) fx.setSticky(ck, entry.provider, okAcct);
          accessLog.write(`${new Date().toISOString()} 200 ${routeName} <- ${entry.provider} (${body.model}) acct=${okAcct || '-'} est=${estimate} ms=${Math.round(elapsed)}${switches > 1 ? ' switches=' + switches : ''}${internal ? ' internal=' + (req.headers['x-credit-hub-mode'] || '1') : ''}`);
          if (clientAbort.signal.aborted || res.destroyed) { sent.detach(); try { await upstream.body?.cancel?.(); } catch {} break; }
          const seenModel = payload.model || body.model;
          const usageBase = {
            route: routeName,
            requestedModel: payload.model || '',
            provider: entry.provider,
            model: body.model,
            account: okAcct || null,
            stream: !!payload.stream,
            estimatedInputTokens: estimate,
          };
          if (outputFormat === 'openai') {
            // 客户端是 OpenAI Chat 协议：把上游（Anthropic 语义）的响应转成 OpenAI 格式
            if (isOpenAI) {
              if (payload.stream) {
                // 上游 OpenAI 流：先转成 Anthropic SSE 再转回 OpenAI？直接透传上游 OpenAI SSE 最省事，
                // 但需要换 model 名并确保 chunk 形状正确——用 relayOpenAIStream 产出 Anthropic 太绕。
                // 折中：把上游 OpenAI SSE 原样转发（model 用客户端请求名）。
                const relayed = await relayOpenAIToOpenAIStream(upstream, res, { requestedModel: seenModel, idleTimeoutMs: timeouts.idleMs, controller: sent.controller });
                sent.detach();
                if (!internal) {
                  const outcome = relayed?.outcome || 'ok';
                  recordUsage({
                    ...usageBase, ok: outcome === 'ok', status: upstream.status || 200, outcome,
                    ...(relayed?.usage || {}), ...creditMeta(relayed?.usage, entry.provider, pv),
                    usageMissing: !relayed?.usage || undefined,
                    ttftMs: relayed?.ttftMs ?? null, elapsedMs: nowMs() - started,
                    ...(relayed?.error ? { errorKind: outcome, error: String(relayed.error).slice(0, 200) } : {}),
                  });
                }
              } else {
                let data;
                try { data = await upstream.json(); } catch { data = null; }
                const msg = openAIToAnthropic(data || {}, seenModel);
                const oai = anthropicToOpenAIResponse(msg, seenModel);
                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify(oai));
                sent.detach();
                if (!internal) {
                  const fields = openaiUsageFields(data?.usage);
                  recordUsage({
                    ...usageBase, ok: true, status: upstream.status || 200, outcome: 'ok',
                    ...(fields || {}), ...creditMeta(fields, entry.provider, pv),
                    usageMissing: !fields || undefined,
                    ttftMs: null, elapsedMs: nowMs() - started,
                  });
                }
              }
            } else {
              // 上游 Anthropic：流式转 OpenAI chunk；非流式读 JSON 转 OpenAI
              if (payload.stream) {
                const relayed = await relayAnthropicToOpenAIStream(upstream, res, { requestedModel: seenModel, idleTimeoutMs: timeouts.idleMs, controller: sent.controller, nowMs, startedAt: started });
                sent.detach();
                if (!internal) {
                  const outcome = relayed?.outcome || 'ok';
                  recordUsage({
                    ...usageBase, ok: outcome === 'ok', status: upstream.status || 200, outcome,
                    ...(relayed?.usage || {}), ...creditMeta(relayed?.usage, entry.provider, pv),
                    usageMissing: !relayed?.usage || undefined,
                    ttftMs: relayed?.ttftMs ?? null, elapsedMs: nowMs() - started,
                    ...(relayed?.error ? { errorKind: outcome, error: String(relayed.error).slice(0, 200) } : {}),
                  });
                }
              } else {
                let msg;
                try { msg = await upstream.json(); } catch { msg = null; }
                const oai = anthropicToOpenAIResponse(msg || {}, seenModel);
                res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify(oai));
                sent.detach();
                if (!internal) {
                  const fields = anthropicUsageFields(msg?.usage);
                  recordUsage({
                    ...usageBase, ok: true, status: upstream.status || 200, outcome: 'ok',
                    ...(fields || {}), ...creditMeta(fields, entry.provider, pv),
                    usageMissing: !fields || undefined,
                    ttftMs: null, elapsedMs: nowMs() - started,
                  });
                }
              }
            }
            return { responded: true, tried, logLine, tooLongDetail, switches, rescued: switches > 1 };
          }
          if (isOpenAI) {
            // OpenAI 兼容上游：流式转 SSE 事件；非流式转 Anthropic Message JSON。
            // 客户端看到的 model 保持请求时的名字（同模型改道时上游换了 provider/model，客户端无感）。
            if (payload.stream) {
              const relayed = await relayOpenAIStream(upstream, res, {
                requestedModel: seenModel, inputEstimate: estimate, idleTimeoutMs: timeouts.idleMs,
                controller: sent.controller, nowMs, startedAt: started,
              });
              sent.detach();
              if (!internal) {
                const outcome = relayed?.outcome || 'ok';
                recordUsage({
                  ...usageBase, ok: outcome === 'ok', status: upstream.status || 200, outcome,
                  ...(relayed?.usage || {}), ...creditMeta(relayed?.usage, entry.provider, pv),
                  usageMissing: !relayed?.usage || undefined,
                  ttftMs: relayed?.ttftMs ?? null, elapsedMs: nowMs() - started,
                  ...(relayed?.error ? { errorKind: outcome, error: String(relayed.error).slice(0, 200) } : {}),
                });
              }
            } else {
              let data;
              try { data = await upstream.json(); } catch { data = null; }
              const msg = openAIToAnthropic(data || {}, seenModel);
              res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(msg));
              sent.detach();
              if (!internal) {
                const fields = openaiUsageFields(data?.usage);
                recordUsage({
                  ...usageBase, ok: true, status: upstream.status || 200, outcome: 'ok',
                  ...(fields || {}), ...creditMeta(fields, entry.provider, pv),
                  usageMissing: !fields || undefined,
                  ttftMs: null, elapsedMs: nowMs() - started,
                });
              }
            }
            return { responded: true, tried, logLine, tooLongDetail, switches, rescued: switches > 1 };
          }
          const ct = upstream.headers.get('content-type') || 'application/json';
          res.writeHead(upstream.status, { 'content-type': ct, 'cache-control': 'no-cache' });
          const sniffer = createResponseSniffer(ct);
          let ttftMs = null;
          const piped = await pipeUpstreamResponse(upstream, res, {
            controller: sent.controller,
            idleTimeoutMs: timeouts.idleMs,
            onFirstChunk: () => { if (ttftMs === null) ttftMs = nowMs() - started; },
            onChunk: (chunk) => sniffer.push(chunk),
            rewriteModel: payload.model && payload.model !== body.model ? payload.model : undefined,
          });
          sent.detach();
          if (!internal) {
            const outcome = clientAbort.signal.aborted ? 'client_aborted'
              : piped?.idleTimedOut ? 'upstream_aborted'
                : 'ok';
            const fields = sniffer.result();
            recordUsage({
              ...usageBase, ok: outcome === 'ok', status: upstream.status || 200, outcome,
              ...(fields || {}), ...creditMeta(fields, entry.provider, pv),
              usageMissing: !fields || undefined,
              ttftMs, elapsedMs: nowMs() - started,
              ...(outcome !== 'ok' ? { errorKind: outcome } : {}),
            });
          }
          return { responded: true, tried, logLine, tooLongDetail, switches, rescued: switches > 1 };
        }
      }
    }

    return { responded: false, tried, logLine, tooLongDetail, switches, rescued: false };
  };
}
