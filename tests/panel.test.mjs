import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPoolApp } from '../lib/app.mjs';
import { isPanelName, panelMembers, panelMergeModel, buildMergePrompt, formatPanelAnswer, extractTextFromAnthropicMessage } from '../lib/panel.mjs';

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

let app, baseUrl, tmpDir, cfgPath, fakeA, fakeB, fakeMerge;

before(async () => {
  fakeA = await startFakeUpstream((req, res, body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_a', type: 'message', role: 'assistant', model: 'model-a', content: [{ type: 'text', text: 'answer from A' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  fakeB = await startFakeUpstream((req, res, body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_b', type: 'message', role: 'assistant', model: 'model-b', content: [{ type: 'text', text: 'answer from B' }], stop_reason: 'end_turn', usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  // merge 模型：把收到的 prompt 里的关键信息回显出来
  fakeMerge = await startFakeUpstream((req, res, body) => {
    const b = JSON.parse(body || '{}');
    const prompt = (b.messages && b.messages[0] && b.messages[0].content) || '';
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
