import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  anthropicUsageFields, openaiUsageFields, createResponseSniffer,
  createUsageStore, usageDay, beijingHour, creditUnitForProvider,
} from '../lib/usage.mjs';
import { createPoolApp } from '../lib/app.mjs';

// ---------------- 纯函数：usage 字段提取 / SSE 嗅探 ----------------

test('usage: anthropicUsageFields / openaiUsageFields 口径', () => {
  assert.deepEqual(anthropicUsageFields({
    input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 5,
  }), { inputTokens: 100, outputTokens: 20, cacheReadTokens: 30, cacheWriteTokens: 5, totalTokens: 155 });
  assert.equal(anthropicUsageFields({}), null);
  assert.deepEqual(openaiUsageFields({
    prompt_tokens: 10, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 6 },
  }), { inputTokens: 10, outputTokens: 4, cacheReadTokens: 6, cacheWriteTokens: 0, totalTokens: 14 });
  assert.equal(openaiUsageFields({}), null);
  // 积分（credit）仅在上游回传时出现；各家单位映射分开
  assert.equal(anthropicUsageFields({ input_tokens: 1, output_tokens: 2, credit: 1.25 }).credit, 1.25);
  assert.equal(openaiUsageFields({ prompt_tokens: 5, completion_tokens: 2, credits: 0.5 }).credit, 0.5);
  assert.equal(openaiUsageFields({ prompt_tokens: 5, completion_tokens: 2 }).credit, undefined);
  assert.equal(creditUnitForProvider('workbuddy'), 'credits');
  assert.equal(creditUnitForProvider('doubao'), '积分');
  assert.equal(creditUnitForProvider('custom', { creditUnit: '点' }), '点');
});

test('usage: SSE 嗅探器跨 chunk 拼行，提取 message_start + message_delta，忽略正文超大行', () => {
  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"m","usage":{"input_tokens":12,"output_tokens":1,"cache_read_input_tokens":3,"cache_creation_input_tokens":2}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","delta":{"type":"text_delta","text":"' + '很长'.repeat(2000) + '"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7,"credit":1.5}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('');
  const buf = Buffer.from(sse, 'utf8');
  const sn = createResponseSniffer('text/event-stream; charset=utf-8');
  // 故意在 UTF-8 多字节字符中间与行中间切开
  for (let i = 0; i < buf.length; i += 37) sn.push(buf.subarray(i, Math.min(buf.length, i + 37)));
  const r = sn.result();
  assert.equal(r.inputTokens, 12);
  assert.equal(r.outputTokens, 7);
  assert.equal(r.cacheReadTokens, 3);
  assert.equal(r.cacheWriteTokens, 2);
  assert.equal(r.totalTokens, 24);
  assert.equal(r.credit, 1.5);
});

test('usage: 非流式 JSON 嗅探器解析 usage；无 usage 返回 null', () => {
  const sn = createResponseSniffer('application/json');
  const body = Buffer.from(JSON.stringify({ type: 'message', usage: { input_tokens: 9, output_tokens: 4 } }));
  sn.push(body.subarray(0, 10));
  sn.push(body.subarray(10));
  assert.deepEqual(sn.result(), { inputTokens: 9, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, totalTokens: 13 });
  const sn2 = createResponseSniffer('application/json');
  sn2.push(Buffer.from('{"type":"message","content":[]}'));
  assert.equal(sn2.result(), null);
});

// ---------------- store 聚合 / 过滤 / 清理 ----------------

test('usage store: 按天/小时/维度聚合、最近请求过滤与保留期清理', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-usage-store-'));
  try {
    const nowDay = '2026-12-31';
    const nowMs = Date.parse(`${nowDay}T12:00:00+08:00`); // 北京时间 12:00
    const store = createUsageStore({ dataDir: dir, now: () => nowMs, retentionDays: 2 });
    const record = (at, patch) => store.record({
      at, route: 'pool-main', requestedModel: 'pool-main', provider: 'workbuddy', model: 'm1',
      account: 'acct-1', stream: false, ok: true, status: 200, outcome: 'ok',
      inputTokens: 10, outputTokens: 5, cacheReadTokens: 2, cacheWriteTokens: 1, totalTokens: 18,
      elapsedMs: 1000, ttftMs: 200, ...patch,
    });
    record(nowMs - 3600 * 1000, { credit: 1.5, creditUnit: 'credits', creditSource: 'upstream' });
    record(nowMs - 1800 * 1000, { provider: 'loomy', model: 'm2', ok: false, status: 502, outcome: 'failed', errorKind: 'all_unavailable', totalTokens: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 });
    record(Date.parse('2026-12-30T15:00:00+08:00'), { provider: 'loomy', model: 'm2', stream: true, credit: 0.5, creditUnit: '积分', creditSource: 'upstream' });
    record(Date.parse('2026-12-29T10:00:00+08:00'), { provider: 'old', model: 'm0' });
    assert.deepEqual(store.prune(), ['2026-12-29']);

    const day = store.summary({ days: 1 });
    assert.equal(day.totals.requests, 2);
    assert.equal(day.totals.ok, 1);
    assert.equal(day.totals.errors, 1);
    assert.equal(day.totals.successRate, 50);
    assert.equal(day.totals.inputTokens, 10);
    assert.equal(day.totals.outputTokens, 5);
    assert.equal(day.totals.cacheReadTokens, 2);
    assert.equal(day.totals.cacheWriteTokens, 1);
    assert.equal(day.totals.totalTokens, 18);
    assert.equal(day.totals.avgElapsedMs, 1000);
    assert.equal(day.totals.avgTtftMs, 200);
    assert.equal(day.byDay.length, 1);
    assert.equal(day.byDay[0].day, nowDay);
    assert.equal(day.byHour.length, 24);
    assert.equal(day.byHour[11].requests, 2);
    assert.equal(day.byHour[11].totalTokens, 18);
    const wb = day.byProvider.find((x) => x.name === 'workbuddy');
    assert.equal(wb.requests, 1);
    assert.equal(wb.credits, 1.5);
    assert.equal(wb.creditRequests, 1);
    assert.equal(wb.creditUnit, 'credits');
    const ly = day.byProvider.find((x) => x.name === 'loomy');
    assert.equal(ly.errors, 1);
    assert.equal(ly.credits, 0);
    assert.equal(ly.creditRequests, 0);
    assert.equal(ly.creditUnit, '积分');
    assert.equal(day.totals.credits, undefined, '不提供跨上游混算的积分合计');
    const cp = Object.fromEntries(day.creditsByProvider.map((x) => [x.provider, x]));
    assert.deepEqual(cp.workbuddy, { provider: 'workbuddy', unit: 'credits', requests: 1, creditRequests: 1, credits: 1.5 });
    assert.deepEqual(cp.loomy, { provider: 'loomy', unit: '积分', requests: 1, creditRequests: 0, credits: 0 });
    assert.ok(day.byModel.some((x) => x.name === 'm2'));
    assert.ok(day.byAccount.some((x) => x.name === 'acct-1'));
    assert.ok(day.byRoute.some((x) => x.name === 'pool-main'));

    const week = store.summary({ days: 7 });
    const weekCp = Object.fromEntries(week.creditsByProvider.map((x) => [x.provider, x]));
    assert.equal(weekCp.loomy.credits, 0.5);
    assert.equal(weekCp.loomy.creditRequests, 1);
    assert.equal(week.totals.requests, 3, '近 7 天包含昨天但排除 2 天前（保留期 2 天）');
    assert.equal(week.byDay.length, 7);
    const all = store.summary({ days: 0 });
    assert.equal(all.totals.requests, 3, '旧文件已被 prune 清掉');

    const recent = store.recent({ days: 7, limit: 10 });
    assert.equal(recent.total, 3);
    assert.equal(recent.items[0].provider, 'loomy');
    assert.equal(recent.items[0].ok, false);
    assert.equal(store.recent({ days: 7, ok: '0' }).total, 1);
    assert.equal(store.recent({ days: 7, provider: 'workbuddy' }).total, 1);
    assert.equal(store.recent({ days: 7, q: 'loomy' }).total, 2);
    assert.equal(store.recent({ days: 7, limit: 1 }).items.length, 1);
    assert.equal(store.recent({ days: 7, limit: 1, offset: 1 }).items[0].provider, 'workbuddy');

    // 持久化：同一 dataDir 新 store 仍能读到同一天文件
    const store2 = createUsageStore({ dataDir: dir, now: () => nowMs, retentionDays: 2 });
    assert.equal(store2.summary({ days: 1 }).totals.requests, 2);
    assert.equal(usageDay(nowMs), nowDay);
    assert.equal(beijingHour(nowMs), 12);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

// ---------------- 集成：真实 /v1/messages 链路写账本 + /admin/usage 查询 ----------------

const KEY = 'pool-local-key';
let app, baseUrl, tmpDir, fake, fakePort;

const post = (route, opts = {}) => fetch(`${baseUrl}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': opts.key ?? KEY },
  body: JSON.stringify({ model: route, max_tokens: 32, stream: !!opts.stream, messages: [{ role: 'user', content: 'hi' }] }),
});
const adminGet = (p) => fetch(`${baseUrl}${p}`, { headers: { 'x-api-key': KEY } });

function readJsonBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => { try { resolve(JSON.parse(raw || '{}')); } catch { resolve({}); } });
  });
}

before(async () => {
  fake = http.createServer(async (req, res) => {
    const body = await readJsonBody(req);
    if (req.url.startsWith('/a/v1/messages')) {
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('event: message_start\ndata: {"type":"message_start","message":{"id":"msg_s","type":"message","role":"assistant","model":"m1","content":[],"usage":{"input_tokens":12,"output_tokens":0,"cache_read_input_tokens":3}}}\n\n');
        res.write('event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"流"}}\n\n');
        res.write('event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7,"credit":0.5}}\n\n');
        res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_1', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 5, credit: 1.25 } }));
      }
      return;
    }
    if (req.url.startsWith('/b/v1/messages')) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'boom' } }));
      return;
    }
    if (req.url.startsWith('/too/v1/messages')) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 112000 > 100000 maximum' } }));
      return;
    }
    if (req.url.startsWith('/oai/v1/chat/completions')) {
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: '好' } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2, credit: 0.25 } })}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'chatcmpl-1', choices: [{ message: { content: '来自方舟' }, finish_reason: 'stop' }], usage: { prompt_tokens: 8, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 2 }, credit: 0.75 } }));
      }
      return;
    }
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end('{}');
  });
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  fakePort = fake.address().port;

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-usage-e2e-'));
  const cfg = {
    listen: '127.0.0.1:0', poolApiKey: KEY, defaultRoute: 'main',
    providers: {
      anth: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakePort}/a`, apiKey: 'k', model: 'm1', creditUnit: 'credits' },
      bad: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakePort}/b`, apiKey: 'k', model: 'bad-model' },
      longp: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakePort}/too`, apiKey: 'k', model: 'long-model' },
      oai: { type: 'openai', baseUrl: `http://127.0.0.1:${fakePort}/oai/v1`, apiKey: 'k', model: 'oai-model', creditUnit: '积分' },
    },
    routes: {
      main: { description: 't', chain: [{ provider: 'anth', model: 'm1' }] },
      oai: { description: 't', chain: [{ provider: 'oai', model: 'oai-model' }] },
      fail: { description: 't', chain: [{ provider: 'bad', model: 'bad-model' }] },
      long: { description: 't', chain: [{ provider: 'longp', model: 'long-model' }] },
    },
  };
  const cfgPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');
  app = createPoolApp({ configPath: cfgPath, dataDir: tmpDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  try { await new Promise((resolve) => app?.server.close(resolve)); } catch {}
  try { fake?.closeAllConnections?.(); fake?.close(); } catch {}
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

test('集成：成功/失败请求写入账本，/admin/usage 汇总与过滤正确', async () => {
  // 1) Anthropic 非流式
  let r = await post('main');
  assert.equal(r.status, 200);
  assert.equal((await r.json()).usage.input_tokens, 100);
  // 2) Anthropic 流式
  r = await post('main', { stream: true });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /message_stop/);
  // 3) OpenAI 非流式
  r = await post('oai');
  assert.equal(r.status, 200);
  assert.equal((await r.json()).usage.input_tokens, 8);
  // 4) OpenAI 流式
  r = await post('oai', { stream: true });
  assert.equal(r.status, 200);
  assert.match(await r.text(), /message_stop/);
  // 5) 全上游失败 502
  r = await post('fail');
  assert.equal(r.status, 502);
  // 6) 上下文超长 400
  r = await post('long');
  assert.equal(r.status, 400);
  assert.match((await r.json()).error.message, /prompt is too long/);
  // 未鉴权请求不写账本
  r = await post('main', { key: 'wrong-key' });
  assert.equal(r.status, 401);

  // 等落盘（appendFileSync 是同步的；请求返回时已写完）
  const file = path.join(tmpDir, 'usage', `usage-${usageDay(Date.now())}.jsonl`);
  assert.ok(fs.existsSync(file), '按天账本文件应存在');
  const lines = fs.readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 6, '6 条请求各写一行（失败与超长也记）');

  const s = await (await adminGet('/admin/usage?days=1')).json();
  assert.equal(s.totals.requests, 6);
  assert.equal(s.totals.ok, 4);
  assert.equal(s.totals.errors, 2);
  assert.equal(s.totals.successRate, 66.67);
  assert.equal(s.totals.inputTokens, 125);
  assert.equal(s.totals.outputTokens, 32);
  assert.equal(s.totals.cacheReadTokens, 35);
  assert.equal(s.totals.cacheWriteTokens, 5);
  assert.equal(s.totals.totalTokens, 195, 'totalTokens 按每行口径求和（OpenAI 的缓存不二次相加）');
  assert.ok(s.totals.avgElapsedMs >= 0);
  assert.ok(s.totals.avgTtftMs >= 0);
  assert.equal(s.byDay.length, 1);
  assert.equal(s.byHour.length, 24);
  assert.equal(s.byHour.reduce((a, x) => a + x.requests, 0), 6);

  const prov = Object.fromEntries(s.byProvider.map((x) => [x.name, x]));
  assert.equal(prov.anth.requests, 2);
  assert.equal(prov.anth.totalTokens, 177);
  assert.equal(prov.oai.requests, 2);
  assert.equal(prov.oai.totalTokens, 18);
  assert.equal(prov.unknown.requests, 2);
  assert.equal(prov.unknown.errors, 2);
  assert.equal(prov.anth.credits, 1.75);
  assert.equal(prov.anth.creditRequests, 2);
  assert.equal(prov.anth.creditUnit, 'credits');
  assert.equal(prov.oai.credits, 1);
  assert.equal(prov.oai.creditRequests, 2);
  assert.equal(prov.oai.creditUnit, '积分');
  assert.equal(prov.unknown.creditRequests, 0);
  assert.equal(s.totals.credits, undefined, '积分按上游分开，不在 totals 混算');
  const cp = Object.fromEntries(s.creditsByProvider.map((x) => [x.provider, x]));
  assert.deepEqual(cp.anth, { provider: 'anth', unit: 'credits', requests: 2, creditRequests: 2, credits: 1.75 });
  assert.deepEqual(cp.oai, { provider: 'oai', unit: '积分', requests: 2, creditRequests: 2, credits: 1 });
  assert.deepEqual(cp.unknown, { provider: 'unknown', unit: null, requests: 2, creditRequests: 0, credits: 0 });
  const modelM1 = s.byModel.find((x) => x.name === 'm1');
  assert.equal(modelM1.requests, 2);
  assert.ok(s.byRoute.some((x) => x.name === 'fail' && x.errors === 1));

  // 最近请求：成功行带 usage/账号/耗时；失败行带 errorKind
  const recent = await (await adminGet('/admin/usage/recent?days=1&limit=10')).json();
  assert.equal(recent.total, 6);
  assert.equal(recent.items.length, 6);
  const okRow = recent.items.find((x) => x.provider === 'anth' && x.stream === false);
  assert.equal(okRow.ok, true);
  assert.equal(okRow.outcome, 'ok');
  assert.equal(okRow.inputTokens, 100);
  assert.equal(okRow.outputTokens, 20);
  assert.equal(okRow.cacheReadTokens, 30);
  assert.equal(okRow.cacheWriteTokens, 5);
  assert.equal(okRow.credit, 1.25);
  assert.equal(okRow.creditUnit, 'credits');
  assert.equal(okRow.creditSource, 'upstream');
  assert.equal(okRow.route, 'main');
  assert.equal(okRow.requestedModel, 'main');
  assert.equal(okRow.model, 'm1');
  assert.equal(typeof okRow.elapsedMs, 'number');
  assert.equal(typeof okRow.ttftMs, 'number');
  const streamRow = recent.items.find((x) => x.provider === 'anth' && x.stream === true);
  assert.equal(streamRow.inputTokens, 12);
  assert.equal(streamRow.outputTokens, 7);
  assert.equal(streamRow.totalTokens, 22);
  assert.equal(streamRow.credit, 0.5);
  const oaiStream = recent.items.find((x) => x.provider === 'oai' && x.stream === true);
  assert.equal(oaiStream.inputTokens, 5);
  assert.equal(oaiStream.outputTokens, 2);
  assert.equal(oaiStream.credit, 0.25);
  assert.equal(oaiStream.creditUnit, '积分');
  const failRow = recent.items.find((x) => x.outcome === 'failed');
  assert.equal(failRow.ok, false);
  assert.equal(failRow.status, 502);
  assert.equal(failRow.provider, null);
  assert.equal(failRow.errorKind, 'all_unavailable');
  const longRow = recent.items.find((x) => x.outcome === 'too_long');
  assert.equal(longRow.status, 400);
  assert.equal(longRow.errorKind, 'context_limited');

  // 过滤
  assert.equal((await (await adminGet('/admin/usage/recent?days=1&ok=0')).json()).total, 2);
  assert.equal((await (await adminGet('/admin/usage/recent?days=1&provider=oai')).json()).total, 2);
  assert.equal((await (await adminGet('/admin/usage/recent?days=1&outcome=too_long')).json()).total, 1);
  assert.equal((await (await adminGet('/admin/usage/recent?days=1&limit=2')).json()).items.length, 2);
  assert.equal((await adminGet('/admin/usage')).status, 200);
  assert.equal((await fetch(`${baseUrl}/admin/usage?days=1`)).status, 401);

  // 重启/新 store 仍能读到同一份账本
  const store = createUsageStore({ dataDir: tmpDir });
  const again = store.summary({ days: 1 });
  assert.equal(again.totals.requests, 6);
  assert.equal(again.totals.totalTokens, 195);
  assert.equal(again.creditsByProvider.find((x) => x.provider === 'anth').credits, 1.75);
});

test('workbuddy-api-proxy: Anthropic 响应透传上游 usage.credit', async () => {
  const shared = await import('../workbuddy-api-proxy/src/transformer/shared-translator.js');
  const msg = shared.openAIToAnthropic({
    id: 'c1', model: 'm', choices: [{ message: { content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 3, completion_tokens: 2, credit: 1.25 },
  });
  assert.equal(msg.usage.credit, 1.25);
  const { ClaudeStreamState } = await import('../workbuddy-api-proxy/src/services/codebuddy/translator.js');
  const events = [];
  const writer = { write: (event, data) => events.push({ event, data }) };
  const state = new ClaudeStreamState(writer);
  state.startMessage('m');
  state.endMessage('end_turn', { inputTokens: 3, outputTokens: 2, credit: 0.5 });
  const md = events.find((e) => e.event === 'message_delta');
  assert.equal(md.data.usage.credit, 0.5);
});
