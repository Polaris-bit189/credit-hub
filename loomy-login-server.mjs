/**
 * Loomy 微信扫码登录本地服务（仅本机，短时用）：
 *   node loomy-login-server.mjs
 *   浏览器打开 http://127.0.0.1:8798/loomy/login → 显示扫码链接
 *   微信扫码后浏览器跳到 loomy.xunfei.cn/oauth/wechat/callback?code=..&state=..
 *   把那条地址贴回页面输入框（GET /loomy/callback?url=...）
 *   成功后保存 state/loomy-account.json
 */
import http from 'node:http';
import { LOOMY_SMS_PAGE } from './loomy-sms-page.mjs';
import { startMiniMaxLogin, pollMiniMaxLogin } from './minimax-auth.mjs';
import fs from 'node:fs';
import path from 'node:path';
import { createLoomyWechatQr, exchangeLoomyWechat, parseLoomyCallback } from './loomy-wechat.mjs';
import { sendLoomySms, loginLoomyBySms } from './loomy-auth.mjs';

const PORT = Number(process.env.LOOMY_LOGIN_PORT || 8798);
const OUT = path.join(import.meta.dirname, 'state', 'loomy-account.json');
let lastMiniMax = null;

function esc(s) { return String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  console.log('[loomy-login]', new Date().toISOString(), req.method, url.pathname + (url.searchParams.get('url')?' ?url='+String(url.searchParams.get('url')).slice(0,120):''));
  try {
    if (url.pathname === '/loomy/login' && req.method === 'GET') {
      const qr = await createLoomyWechatQr();
      const html = `<!doctype html><html><head><meta charset="utf-8"><title>Loomy 登录</title>
<style>body{font-family:system-ui;padding:24px;max-width:820px;margin:auto}code{word-break:break-all}textarea{width:100%;height:70px}</style></head>
<body><h2>Loomy 微信扫码登录</h2>
<p>用微信扫码打开下面的链接（建议把 URL 生成二维码用微信扫）：</p>
<p><a href="${esc(qr.url)}" target="_blank">${esc(qr.url)}</a></p>
<p>state: <code>${esc(qr.state)}</code> · 有效期 <code>${qr.expiresIn}</code> 秒</p>
<p>扫码完成后浏览器会跳到 <code>https://loomy.xunfei.cn/oauth/wechat/callback?code=...&state=...</code>，把完整地址贴到下面：</p>
<form method="GET" action="/loomy/callback">
  <textarea name="url" placeholder="https://loomy.xunfei.cn/oauth/wechat/callback?code=...&state=..."></textarea>
  <button type="submit">提交回调地址并完成登录</button>
</form>
</body></html>`;
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (url.pathname === '/loomy/callback' && req.method === 'GET') {
      const raw = String(url.searchParams.get('url') || '').trim();
      try {
        parseLoomyCallback(raw);
        const { credential, webCookie } = await exchangeLoomyWechat(raw);
        fs.mkdirSync(path.dirname(OUT), { recursive: true });
        const acct = { ...credential, webCookie: webCookie || null, savedAt: new Date().toISOString() };
        fs.writeFileSync(OUT, JSON.stringify(acct, null, 2), 'utf8');
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<h2>登录成功</h2><p>userId: <code>${esc(acct.userId)}</code></p><p>session 已保存到 state/loomy-account.json（baseUrl: ${esc(acct.baseUrl || '')}）</p><p>可以关闭此页。</p>`);
      } catch (e) {
        res.writeHead(400, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<h2>登录失败</h2><p>${esc(e.message)}</p><p>请回到 <a href="/loomy/login">/loomy/login</a> 重新生成扫码链接。</p>`);
      }
      return;
    }
    if (url.pathname === '/loomy/status') {
      const exists = fs.existsSync(OUT);
      const r = exists ? JSON.parse(fs.readFileSync(OUT, 'utf8')) : null;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ exists, userId: r?.userId || null, savedAt: r?.savedAt || null }));
      return;
    }
    if (url.pathname === '/loomy/sms' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(LOOMY_SMS_PAGE); return;
    }
    if (url.pathname === '/loomy/sms/send' && req.method === 'GET') {
      try { const r = await sendLoomySms(url.searchParams.get('phone')); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, msgid: r.msgid })); }
      catch (e) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: String(e?.message || e) })); }
      return;
    }
    if (url.pathname === '/loomy/sms/login' && req.method === 'GET') {
      try {
        const r = await loginLoomyBySms({ phone: url.searchParams.get('phone'), code: url.searchParams.get('code'), msgid: url.searchParams.get('msgid') });
        const acct = { userId: r.userid || '', session: r.session, baseUrl: 'https://loomyad.xunfei.cn/api/v1', phone: r.phone, savedAt: new Date().toISOString() };
        fs.mkdirSync(path.dirname(OUT), { recursive: true });
        const accountsPath = path.join(path.dirname(OUT), 'loomy-accounts.json');
        let all = [];
        try { all = JSON.parse(fs.readFileSync(accountsPath, 'utf8')); if (!Array.isArray(all)) all = []; } catch {}
        const idx = all.findIndex((x) => x && (x.userId === acct.userId || (acct.phone && x.phone === acct.phone)));
        if (idx >= 0) all[idx] = acct; else all.push(acct);
        fs.writeFileSync(accountsPath, JSON.stringify(all, null, 2), 'utf8');
        fs.writeFileSync(OUT, JSON.stringify(acct, null, 2), 'utf8');
        res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: true, userId: acct.userId, saved: 'state/loomy-accounts.json', total: all.length }));
      } catch (e) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: String(e?.message || e) })); }
      return;
    }
    if (url.pathname === '/minimax/login' && req.method === 'GET') {
      try {
        const r = await startMiniMaxLogin();
        lastMiniMax = { deviceCode: r.deviceCode, verifier: r.verifier, userCode: r.userCode, at: Date.now(), expiresInMs: r.expiresInMs };
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        res.end(`<!doctype html><html><head><meta charset="utf-8"><title>MiniMax 登录</title><style>body{font-family:system-ui;padding:24px;max-width:760px;margin:auto}</style></head><body><h2>MiniMax Code 设备码登录</h2><p>打开下面链接登录授权：</p><p><a href="${r.url}" target="_blank">${r.url}</a></p><p>user_code: <code>${r.userCode}</code> · ${Math.round(r.expiresInMs/60000)} 分钟内有效</p><p>授权后回到本页点「我已完成授权」：</p><button id="pollBtn">我已完成授权</button><pre id="out"></pre><script>document.getElementById('pollBtn').onclick=async()=>{const r=await fetch('/minimax/poll');const j=await r.json();document.getElementById('out').textContent=JSON.stringify(j,null,2);};</script></body></html>`);
      } catch(e){ res.writeHead(400, { 'content-type': 'text/plain' }); res.end(String(e?.message||e)); }
      return;
    }
    if (url.pathname === '/minimax/poll' && req.method === 'GET') {
      try {
        if (!lastMiniMax) throw new Error('先打开 /minimax/login 发起设备码授权');
        const r = await pollMiniMaxLogin(lastMiniMax);
        if (r.status === 'pending') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, pending: true, message: '尚未授权，请再点一次' })); return; }
        const t = r.tokens;
        const acct = { uid: t.uid || '', name: t.name || '', email: t.email || '', accessToken: t.accessToken, refreshToken: t.refreshToken || null, expiresAt: t.expiresAt, savedAt: new Date().toISOString() };
        const mmPath = path.join(path.dirname(OUT), 'minimax-accounts.json');
        fs.mkdirSync(path.dirname(OUT), { recursive: true });
        let all = []; try { all = JSON.parse(fs.readFileSync(mmPath, 'utf8')); if (!Array.isArray(all)) all = []; } catch {}
        const idx = all.findIndex((x) => x && ((acct.uid && x.uid === acct.uid) || (!acct.uid && x.accessToken === acct.accessToken)));
        if (idx >= 0) all[idx] = acct; else all.push(acct);
        fs.writeFileSync(mmPath, JSON.stringify(all, null, 2), 'utf8');
        lastMiniMax = null;
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, uid: acct.uid, name: acct.name, saved: 'state/minimax-accounts.json', total: all.length }));
      } catch(e) { res.writeHead(400, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: String(e?.message||e) })); }
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  } catch (e) {
    res.writeHead(500, { 'content-type': 'text/plain' });
    res.end(String(e?.message || e));
  }
});
server.listen(PORT, '127.0.0.1', () => console.log(`Loomy 登录服务已启动: http://127.0.0.1:${PORT}/loomy/login`));
