import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createMessageDispatcher } from '../lib/message-dispatch.mjs';

// 单测 message-dispatch：给定最小 deps 与一个假上游，验证「失败换下一个 / 成功透传 / 集成商错误分类」

function startFake(handler) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => handler(req, res, body));
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

/** 最小的 deps：health / accountPool / stickiness 都是可观察的假对象 */
function makeDeps() {
  const calls = { markFail: [], markAccountFail: [], markOk: [], observeLimit: [], markExhausted: 0, setSticky: [], logs: [], access: [] };
  const deps = {
    health: { accountCooldownUntil: () => null },
    accountPool: { candidates: async () => null, ensureFreshToken: async (p, a) => a.token },
    stickiness: { set: () => {} },
    accessLog: { write: (line) => calls.access.push(line) },
    logError: (line) => calls.logs.push(line),
    nowMs: () => 1000,
  };
  const fx = {
    markFail: (p, o) => { calls.markFail.push({ p, o }); return { cooldownSeconds: o?.seconds ?? 0 }; },
    markAccountFail: (p, a, o) => { calls.markAccountFail.push({ p, a, o }); return { cooldownSeconds: o?.seconds ?? 0 }; },
    markOk: (p, ms, a) => calls.markOk.push({ p, ms, a }),
    observeLimit: (p, l, e) => calls.observeLimit.push({ p, l, e }),
    markExhausted: () => { calls.markExhausted++; },
    setSticky: (k, p, a) => calls.setSticky.push({ k, p, a }),
  };
  return { deps, fx, calls };
}

/** 假响应对象：模拟 res（writeHead/end/destroyed） */
function makeRes() {
  const chunks = [];
  let head = null;
  const res = {
    destroyed: false,
    headersSent: false,
    writeHead(status, headers) { head = { status, headers }; res.headersSent = true; },
    write(chunk) { chunks.push(Buffer.from(chunk)); return true; },
    end(chunk) { if (chunk) chunks.push(Buffer.from(chunk)); res.writableEnded = true; },
    on() {},
    removeListener() {},
  };
  return { res, chunks, head: () => head };
}

test('message-dispatch: 第一个上游 500 → 罚 fail 并换下一个成功透传', async () => {
  const fake = await startFake((req, res) => {
    if (req.headers['x-api-key'] === 'bad') { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"error":"boom"}'); return; }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_ok', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'hi' }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  try {
    const { deps, fx, calls } = makeDeps();
    const dispatch = createMessageDispatcher(deps);
    const { res } = makeRes();
    const cfg = {
      providers: {
        a: { baseUrl: `http://127.0.0.1:${fake.port}`, apiKey: 'bad', model: 'm' },
        b: { baseUrl: `http://127.0.0.1:${fake.port}`, apiKey: 'ok', model: 'm' },
      },
    };
    const out = await dispatch({
      cfg, routeName: 'r', plan: { attempts: [{ provider: 'a' }, { provider: 'b' }] },
      payload: { model: 'r', messages: [{ role: 'user', content: 'hi' }] },
      req: { headers: {} }, res, clientAbort: new AbortController(), fx,
      timeouts: { headersMs: 2000, idleMs: 2000 }, sticky: {}, ck: '', estimate: 3,
    });
    assert.equal(out.responded, true);
    assert.equal(calls.markFail.length, 1, '第一个上游 500 应被罚一次');
    assert.equal(calls.markFail[0].p, 'a');
    assert.equal(calls.markOk.length, 1, '第二个上游成功后 markOk 一次');
    assert.equal(calls.markOk[0].p, 'b');
    assert.match(calls.access[0], /200 r <- b/);
    assert.equal(out.tried.length, 1);
    assert.equal(out.tried[0], 'a: HTTP 500 {"error":"boom"}');
  } finally { fake.server.close(); }
});

test('message-dispatch: 429 + 额度用尽文案 + exhaustible → markExhausted；无额度文案不标', async () => {
  const fake = await startFake((req, res) => {
    res.writeHead(429, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { message: 'quota exhausted for today' } }));
  });
  try {
    const { deps, fx, calls } = makeDeps();
    const dispatch = createMessageDispatcher(deps);
    const { res } = makeRes();
    const cfg = { providers: { ginka_free: { baseUrl: `http://127.0.0.1:${fake.port}`, apiKey: 'k', model: 'm' } } };
    const out = await dispatch({
      cfg, routeName: 'r', plan: { attempts: [{ provider: 'ginka_free' }] },
      payload: { model: 'r', messages: [{ role: 'user', content: 'hi' }] },
      req: { headers: {} }, res, clientAbort: new AbortController(), fx,
      timeouts: { headersMs: 2000, idleMs: 2000 }, sticky: {}, ck: '', estimate: 3,
    });
    assert.equal(out.responded, false);
    assert.equal(calls.markExhausted, 1, '429 且额度用尽文案 → 打当日耗尽标记');
    assert.equal(calls.markFail.length, 1);
  } finally { fake.server.close(); }
});

test('message-dispatch: too_long 不冷却、记录 tooLongDetail、换下一个', async () => {
  const fakeC = await startFake((req, res) => {
    res.writeHead(400, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ type: 'error', error: { type: 'invalid_request_error', message: 'prompt is too long: 112000 > 100000 maximum' } }));
  });
  const fakeB = await startFake((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_b', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  try {
    const { deps, fx, calls } = makeDeps();
    const dispatch = createMessageDispatcher(deps);
    const { res } = makeRes();
    const cfg = {
      providers: {
        c: { baseUrl: `http://127.0.0.1:${fakeC.port}`, apiKey: 'k', model: 'm' },
        b: { baseUrl: `http://127.0.0.1:${fakeB.port}`, apiKey: 'k', model: 'm' },
      },
    };
    const out = await dispatch({
      cfg, routeName: 'r', plan: { attempts: [{ provider: 'c' }, { provider: 'b' }] },
      payload: { model: 'r', messages: [{ role: 'user', content: 'hi' }] },
      req: { headers: {} }, res, clientAbort: new AbortController(), fx,
      timeouts: { headersMs: 2000, idleMs: 2000 }, sticky: {}, ck: '', estimate: 3,
    });
    assert.equal(out.responded, true);
    assert.equal(calls.markFail.length, 0, 'too_long 不冷却');
    assert.equal(calls.observeLimit.length, 1, '记下学到的上限');
    assert.ok(out.tooLongDetail != null, '应带着 tooLongDetail 返回（即使后面成功也不影响）');
    assert.equal(calls.markOk[0].p, 'b');
  } finally { fakeC.server.close(); fakeB.server.close(); }
});

test('message-dispatch: 账号池积分归零全跳过 → 不请求上游，直接进 tried 标签进下一个 provider', async () => {
  const fake = await startFake((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ id: 'msg_b', type: 'message', role: 'assistant', content: [{ type: 'text', text: 'ok' }], usage: { input_tokens: 1, output_tokens: 1 } }));
  });
  try {
    const { deps, fx } = makeDeps();
    deps.accountPool = {
      candidates: async (provider) => (provider === 'mm'
        ? { list: [], skipped: { zeroCredit: ['a', 'b'], cooled: [] } }
        : null),
      ensureFreshToken: async (p, a) => a.token,
    };
    const dispatch = createMessageDispatcher(deps);
    const { res } = makeRes();
    const cfg = {
      providers: {
        mm: { baseUrl: `http://127.0.0.1:${fake.port}`, apiKey: 'k', model: 'm', accountsKind: 'minimax' },
        other: { baseUrl: `http://127.0.0.1:${fake.port}`, apiKey: 'k', model: 'm' },
      },
    };
    const out = await dispatch({
      cfg, routeName: 'r', plan: { attempts: [{ provider: 'mm' }, { provider: 'other' }] },
      payload: { model: 'r', messages: [{ role: 'user', content: 'hi' }] },
      req: { headers: {} }, res, clientAbort: new AbortController(), fx,
      timeouts: { headersMs: 2000, idleMs: 1000 }, sticky: {}, ck: '', estimate: 3,
    });
    assert.equal(out.responded, true);
    assert.equal(out.tried[0], 'mm: zero_credit(a,b)');
  } finally { fake.server.close(); }
});
