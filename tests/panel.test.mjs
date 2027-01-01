import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPoolApp } from '../lib/app.mjs';
import { isPanelName, panelMembers, panelMergeModel, buildMergePrompt, formatPanelAnswer, extractTextFromAnthropicMessage, anonymizeAnswers, buildReviewPrompt } from '../lib/panel.mjs';

function startFakeUpstream(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => handler(req, res, body));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

let app, baseUrl, tmpDir, cfgPath, fakeA, fakeB, fakeMerge, seenPrompts, failB;

function promptOf(body) {
  try {
    const b = JSON.parse(body || '{}');
    const c = b?.messages?.[0]?.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.filter((x) => x && x.type === 'text' && typeof x.text === 'string').map((x) => x.text).join('');
    return '';
  } catch { return ''; }
}

before(async () => {
  seenPrompts = { a: [], b: [], merge: [] };
  failB = { answer: false, review: false };
  fakeA = await startFakeUpstream((req, res, body) => {
    const prompt = promptOf(body);
    seenPrompts.a.push(prompt);
    const text = /【回答 [A-Z]】/.test(prompt) ? 'review from A' : 'answer from A';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_a', type: 'message', role: 'assistant', model: 'model-a', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  fakeB = await startFakeUpstream((req, res, body) => {
    const prompt = promptOf(body);
    seenPrompts.b.push(prompt);
    const isReview = /【回答 [A-Z]】/.test(prompt);
    if ((isReview && failB.review) || (!isReview && failB.answer)) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'fake b down' } }));
      return;
    }
    const text = isReview ? 'review from B' : 'answer from B';
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_b', type: 'message', role: 'assistant', model: 'model-b', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  // merge 模型：把收到的 prompt 里的关键信息回显出来
  fakeMerge = await startFakeUpstream((req, res, body) => {
    const prompt = promptOf(body);
    seenPrompts.merge.push(prompt);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_merge', type: 'message', role: 'assistant', model: 'merge', content: [{ type: 'text', text: 'MERGED: ' + String(prompt).slice(0, 60) }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'credit-hub-panel-'));
  cfgPath = path.join(tmpDir, 'config.json');
  const cfg = {
    listen: '127.0.0.1:0',
    poolApiKey: 'pool-local-key',
    defaultRoute: 'route-a',
    providers: {
      a: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeA.port}`, apiKey: 'ka', model: 'model-a' },
      b: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeB.port}`, apiKey: 'kb', model: 'model-b' },
      merge: { type: 'anthropic', baseUrl: `http://127.0.0.1:${fakeMerge.port}`, apiKey: 'km', model: 'merge' },
    },
    routes: {
      'route-a': { description: 'a', chain: [{ provider: 'a', model: 'model-a' }] },
      'route-b': { description: 'b', chain: [{ provider: 'b', model: 'model-b' }] },
      'route-merge': { description: 'merge', chain: [{ provider: 'merge', model: 'merge' }] },
    },
    panels: {
      'panel:review': { members: ['route-a', 'route-b'], merge: 'route-merge' },
      'panel:plain': { members: ['route-a', 'route-b'] },
      'panel:council': { members: ['route-a', 'route-b'], merge: 'route-merge', review: true },
    },
  };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg), 'utf8');

  app = createPoolApp({ configPath: cfgPath, dataDir: tmpDir });
  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${app.server.address().port}`;
});

after(async () => {
  await new Promise((resolve) => app.server.close(resolve));
  for (const f of [fakeA, fakeB, fakeMerge]) { try { f?.server.close(); } catch {} }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
});

const post = (body) => fetch(`${baseUrl}/v1/messages`, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-api-key': 'pool-local-key' },
  body: JSON.stringify(body),
});

test('panel 纯函数: isPanelName / panelMembers / panelMergeModel', () => {
  const cfg = { panels: { 'panel:x': { members: ['r1', 'r2', 'r1'], merge: 'r1' } } };
  assert.equal(isPanelName(cfg, 'panel:x'), true);
  assert.equal(isPanelName(cfg, 'panel:unknown'), true); // 前缀也算
  assert.equal(isPanelName(cfg, 'route-a'), false);
  assert.deepEqual(panelMembers(cfg, 'panel:x'), ['r1', 'r2']); // 去重
  assert.equal(panelMergeModel(cfg, 'panel:x'), 'r1');
  assert.equal(panelMergeModel(cfg, 'panel:unknown'), '');
});

test('panel 纯函数: buildMergePrompt / formatPanelAnswer / extractText', () => {
  const p = buildMergePrompt('问题是什么', [{ member: 'r1', text: '答1' }, { member: 'r2', text: '答2' }]);
  assert.match(p, /问题是什么/);
  assert.match(p, /答1/);
  assert.match(p, /答2/);
  const f = formatPanelAnswer([{ member: 'r1', text: '答1' }]);
  assert.match(f, /成员 1/);
  assert.match(f, /答1/);
  const f2 = formatPanelAnswer([{ member: 'r1', text: '答1' }], { merged: '结论' });
  assert.match(f2, /汇总/);
  assert.match(f2, /结论/);
  assert.equal(extractTextFromAnthropicMessage({ content: [{ type: 'text', text: 'hi' }, { type: 'image' }] }), 'hi');
  assert.equal(extractTextFromAnthropicMessage(null), '');
});

test('panel: 请求 panel:review → 两个成员都答 + merge 融合', async () => {
  const r = await post({ model: 'panel:review', max_tokens: 16, messages: [{ role: 'user', content: '帮我 review 这段代码' }] });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.type, 'message');
  assert.equal(j.model, 'panel:review');
  const text = j.content[0].text;
  assert.match(text, /answer from A/);
  assert.match(text, /answer from B/);
  assert.match(text, /MERGED:/);
  assert.match(text, /汇总/);
});

test('panel: 没有 merge 的 panel 只返回各成员答案', async () => {
  const r = await post({ model: 'panel:plain', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 200);
  const j = await r.json();
  const text = j.content[0].text;
  assert.match(text, /answer from A/);
  assert.match(text, /answer from B/);
  assert.ok(!/汇总/.test(text));
});

test('panel: 未知 panel 名 → 404', async () => {
  const r = await post({ model: 'panel:nonexistent', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(r.status, 404);
});

test('panel: /v1/models 列出 panel 虚拟模型', async () => {
  const r = await fetch(`${baseUrl}/v1/models`, { headers: { 'x-api-key': 'pool-local-key' } });
  const j = await r.json();
  const ids = j.data.map((d) => d.id);
  assert.ok(ids.includes('panel:review'));
  const e = j.data.find((d) => d.id === 'panel:review');
  assert.equal(e.owned_by, 'credit-hub-panel');
});

test('panel 纯函数: anonymizeAnswers / buildReviewPrompt', () => {
  const anon = anonymizeAnswers([{ member: 'r1', text: '甲' }, { member: 'r2', text: '乙' }]);
  assert.deepEqual(anon, [{ label: 'A', text: '甲' }, { label: 'B', text: '乙' }]);
  assert.deepEqual(anonymizeAnswers(null), []);
  const rp = buildReviewPrompt('原问题', anon);
  assert.match(rp, /原问题/);
  assert.match(rp, /【回答 A】/);
  assert.match(rp, /【回答 B】/);
  assert.match(rp, /甲/);
  assert.match(rp, /乙/);
  assert.ok(!rp.includes('r1') && !rp.includes('r2')); // 匿名化：不泄露成员名
});

test('panel 纯函数: buildMergePrompt 带 reviews / formatPanelAnswer 带 reviews', () => {
  const p = buildMergePrompt('问题是什么', [{ member: 'r1', text: '答1' }, { member: 'r2', text: '答2' }], [{ member: 'r1', text: '互评1' }]);
  assert.match(p, /答1/);
  assert.match(p, /互评1/);
  assert.match(p, /互评/);
  const f = formatPanelAnswer([{ member: 'r1', text: '答1' }], { merged: '结论', reviews: [{ member: 'r1', text: '互评1' }] });
  assert.match(f, /### 互评/);
  assert.match(f, /互评1/);
  assert.ok(f.indexOf('### 互评') < f.indexOf('### 汇总'), '互评在汇总之前');
  assert.ok(f.indexOf('答1') < f.indexOf('### 互评'), '互评在各成员回答之后');
});

test('panel: review: true，某成员 Answer 阶段失败 → Review 只发给成功的成员', async () => {
  seenPrompts.a.length = 0; seenPrompts.b.length = 0; seenPrompts.merge.length = 0;
  failB.answer = true;
  let r;
  try { r = await post({ model: 'panel:council', max_tokens: 16, messages: [{ role: 'user', content: '这个方案可行吗' }] }); }
  finally { failB.answer = false; }
  assert.equal(r.status, 200);
  const j = await r.json();
  const text = j.content[0].text;
  // Answer 阶段：A 成功、B 失败（被 500 拒）；Review 阶段：只发给 A（不再调 B）
  assert.equal(seenPrompts.a.length, 2);
  assert.equal(seenPrompts.b.length, 1);
  assert.equal(seenPrompts.merge.length, 1);
  // 只有一份匿名答案（A）
  const reviewPrompt = seenPrompts.a[1];
  assert.match(reviewPrompt, /【回答 A】/);
  assert.ok(!/【回答 B】/.test(reviewPrompt), '失败成员的答案不应出现在评审 prompt 中');
  // 输出里「成员」编号不错位：只有一名回答成员（成员 1），没有「成员 2」
  assert.match(text, /### 成员 1：route-a/);
  assert.ok(!/成员 2：/.test(text), '不应出现错位的 成员 2');
  assert.match(text, /### 互评/);
  assert.match(text, /review from A/);
  assert.ok(!/review from B/.test(text));
});

test('panel: review 未启用 → 只有一轮（不调互评）', async () => {
  seenPrompts.a.length = 0; seenPrompts.b.length = 0; seenPrompts.merge.length = 0;
  const r = await post({ model: 'panel:review', max_tokens: 16, messages: [{ role: 'user', content: '帮我 review 这段代码' }] });
  assert.equal(r.status, 200);
  const j = await r.json();
  const text = j.content[0].text;
  assert.ok(!/互评/.test(text));
  assert.equal(seenPrompts.a.length, 1);
  assert.equal(seenPrompts.b.length, 1);
  assert.equal(seenPrompts.merge.length, 1);
});

test('panel: review: true → 三阶段 Answer → Review → Decide', async () => {
  seenPrompts.a.length = 0; seenPrompts.b.length = 0; seenPrompts.merge.length = 0;
  const r = await post({ model: 'panel:council', max_tokens: 16, messages: [{ role: 'user', content: '这个方案可行吗' }] });
  assert.equal(r.status, 200);
  const j = await r.json();
  assert.equal(j.type, 'message');
  const text = j.content[0].text;
  // Answer + Review 阶段：每个成员各 2 次调用
  assert.equal(seenPrompts.a.length, 2);
  assert.equal(seenPrompts.b.length, 2);
  assert.equal(seenPrompts.merge.length, 1);
  // 评审请求里是匿名答案，不含成员名
  const reviewPrompt = seenPrompts.a[1];
  assert.match(reviewPrompt, /【回答 A】/);
  assert.match(reviewPrompt, /【回答 B】/);
  assert.ok(!reviewPrompt.includes('route-a') && !reviewPrompt.includes('route-b'));
  // merge prompt 带上了互评
  assert.match(seenPrompts.merge[0], /review from A/);
  assert.match(seenPrompts.merge[0], /review from B/);
  // 输出含 互评 段（在 汇总 之前）
  assert.match(text, /### 互评/);
  assert.match(text, /review from A/);
  assert.match(text, /review from B/);
  assert.match(text, /汇总/);
  assert.ok(text.indexOf('### 互评') < text.indexOf('### 汇总'));
});
