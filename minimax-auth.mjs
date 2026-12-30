/**
 * MiniMax Code 设备码 OAuth 登录（国内站 cn：account.minimax.cn）。
 * 协议同官方客户端（mcode-public / agent.default / agent-backend，PKCE S256）。
 *   1. POST https://account.minimax.cn/oauth2/device/code  → {device_code, user_code, verification_uri_complete, expires_in, interval}
 *   2. 浏览器打开 verification_uri_complete 登录授权
 *   3. POST https://account.minimax.cn/oauth2/token 轮询（grant_type=device_code）
 *      → access_token / refresh_token / expires_in
 */
import crypto from 'node:crypto';

export const MINIMAX_ACCOUNT_BASE = 'https://account.minimax.cn';
export const MINIMAX_AGENT_BASE = 'https://agent.minimax.cn';
export const MINIMAX_MESSAGES_URL = `${MINIMAX_AGENT_BASE}/mavis/api/v1/llm/v1/messages`;
export const MINIMAX_MODELS = ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'DeepSeek-Flash'];

const CLIENT_ID = 'mcode-public';
const SCOPE = 'agent.default';
const AUDIENCE = 'agent-backend';
const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';

function b64url(buf) {
  return buf.toString('base64').replace(/=/g, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function postForm(url, fields) {
  const form = new URLSearchParams();
  for (const [k, v] of Object.entries(fields)) form.set(k, v);
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: form.toString(),
  });
  const text = await res.text().catch(() => '');
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch {}
  return { res, body, text };
}

/** 发起设备码授权 */
export async function startMiniMaxLogin() {
  const verifier = b64url(crypto.randomBytes(32));
  const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
  const { res, body, text } = await postForm(MINIMAX_ACCOUNT_BASE + '/oauth2/device/code', {
    client_id: CLIENT_ID, scope: SCOPE, audience: AUDIENCE,
    code_challenge: challenge, code_challenge_method: 'S256',
  });
  if (!res.ok || !body?.device_code || !body?.verification_uri_complete) {
    throw new Error('MiniMax 设备码初始化失败：HTTP ' + res.status + (text ? ' ' + text.slice(0, 200) : ''));
  }
  const url = String(body.verification_uri_complete);
  if (!url.startsWith('https://')) throw new Error('MiniMax 授权返回了非 https 地址');
  return {
    url,
    userCode: body.user_code || null,
    deviceCode: body.device_code,
    verifier,
    expiresInMs: Math.max(60e3, (Number(body.expires_in) || 300) * 1000),
    intervalMs: Math.max(2000, (Number(body.interval) || 3) * 1000),
  };
}

/** 单次轮询：{status:'pending'} | {status:'ok', tokens} */
export async function pollMiniMaxLogin(data) {
  const { res, body, text } = await postForm(MINIMAX_ACCOUNT_BASE + '/oauth2/token', {
    grant_type: DEVICE_GRANT,
    device_code: data.deviceCode,
    client_id: CLIENT_ID,
    code_verifier: data.verifier,
  });
  const errCode = body?.error;
  if (res.status === 400 && (errCode === 'authorization_pending' || errCode === 'slow_down')) {
    return { status: 'pending' };
  }
  if (errCode === 'expired_token') throw new Error('MiniMax 授权已超时，请重新发起');
  if (errCode === 'access_denied') throw new Error('MiniMax 授权被拒绝');
  if (!res.ok || !body?.access_token) {
    throw new Error('MiniMax 授权失败：HTTP ' + res.status + (errCode ? ' ' + errCode : '') + (text ? ' ' + text.slice(0, 200) : ''));
  }
  const accessToken = String(body.access_token);
  const refreshToken = body.refresh_token ? String(body.refresh_token) : null;
  const expiresIn = Number(body.expires_in) || 3600;
  const expiresAt = new Date(Date.now() + expiresIn * 1000).toISOString();
  let profile = null;
  try { profile = await fetchMiniMaxProfile(accessToken); } catch {}
  return {
    status: 'ok',
    tokens: {
      accessToken,
      refreshToken,
      expiresAt,
      uid: profile?.userId || null,
      name: profile?.name || null,
      email: profile?.email || null,
    },
  };
}

/** 查询用户资料（校验 token / 取 uid、名称） */
export async function fetchMiniMaxProfile(accessToken) {
  const res = await fetch(MINIMAX_AGENT_BASE + '/matrix/api/v1/user/profile', {
    headers: { authorization: 'Bearer ' + accessToken, accept: 'application/json' },
  });
  if (res.status === 401) { const e = new Error('MiniMax token 失效 (401)'); e.auth = true; throw e; }
  if (!res.ok) throw new Error('MiniMax profile HTTP ' + res.status);
  const data = await res.json().catch(() => null);
  if (!data || data.base_resp?.status_code !== 0) throw new Error('MiniMax profile 错误: ' + (data?.base_resp?.status_msg || '未知'));
  return { userId: String(data.user_id || ''), name: data.user_name || null, email: data.email || null };
}

/** 用 refresh_token 刷新 access_token */
export async function refreshMiniMaxToken(refreshToken) {
  const { res, body, text } = await postForm(MINIMAX_ACCOUNT_BASE + '/oauth2/token', {
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: CLIENT_ID,
    scope: SCOPE,
    audience: AUDIENCE,
  });
  if (!res.ok || !body?.access_token) {
    const e = new Error('MiniMax 刷新失败: HTTP ' + res.status + (text ? ' ' + text.slice(0, 120) : ''));
    if (res.status === 400 || res.status === 401) e.auth = true;
    throw e;
  }
  return {
    accessToken: String(body.access_token),
    refreshToken: body.refresh_token ? String(body.refresh_token) : refreshToken,
    expiresIn: Number(body.expires_in) || 3600,
  };
}

/** 试一下 messages 端点（先用于接入前验证模型/协议） */
export async function testMiniMaxMessages(accessToken, model = 'MiniMax-M4', text = '只回复: ok') {
  const res = await fetch(MINIMAX_MESSAGES_URL, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      authorization: 'Bearer ' + accessToken,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({ model, max_tokens: 32, stream: false, messages: [{ role: 'user', content: text }] }),
  });
  const respText = await res.text();
  return { status: res.status, text: respText.slice(0, 600) };
}
