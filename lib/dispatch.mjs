/**
 * HTTP 路由解析：method + pathname → 路由名（纯函数，不碰 req/res，可单测）。
 * 把原来 createServer 里一长串 if 改成表驱动；handler 本体仍在 app.mjs 里按路由名注册。
 */

/** 管理面鉴权范围：/admin/* 与 /ui-data 只认配置里的 poolApiKey（/v1/* 各自内部再鉴权） */
export function isAdminPath(pathname) {
  return pathname.startsWith('/admin/') || pathname === '/ui-data';
}

const EXACT_ROUTES = [
  ['POST', '/v1/messages', 'messages'],
  ['POST', '/v1/chat/completions', 'openaiChat'],
  ['POST', '/v1/messages/count_tokens', 'countTokens'],
  ['GET', '/v1/models', 'models'],
  ['GET', '/admin/status', 'adminStatus'],
  ['GET', '/admin/metrics', 'adminMetrics'],
  ['POST', '/admin/model', 'adminModel'],
  ['GET', '/admin/config', 'adminConfig'],
  ['POST', '/admin/apikey', 'adminApikey'],
  ['POST', '/admin/ginka-mark', 'adminGinkaMark'],
  ['POST', '/admin/reset-cooldown', 'adminResetCooldown'],
  ['GET', '/ui-data', 'uiData'],
  ['GET', '/admin/usage', 'adminUsage'],
  ['GET', '/admin/usage/recent', 'adminUsageRecent'],
  ['POST', '/admin/checkin', 'adminCheckin'],
  ['POST', '/admin/doubao/balance', 'adminDoubaoBalance'],
  ['GET', '/admin/selfcheck', 'selfcheckGet'],
  ['POST', '/admin/selfcheck', 'selfcheckPost'],
  ['POST', '/admin/repair/decide', 'repairDecide'],
  ['POST', '/admin/repair/rollback', 'repairRollback'],
  ['GET', '/admin/account/list', 'accountList'],
  ['GET', '/ui/styles.css', 'webStyles'],
  ['GET', '/ui/app.js', 'webApp'],
];

const ACCOUNT_PREFIX = '/admin/account/';

/**
 * 解析路由。
 * @returns {{name:string, params?:object}|null} 没匹配到返回 null（调用方回 404）
 */
export function resolveRoute(method, pathname) {
  for (const [m, p, name] of EXACT_ROUTES) {
    if (m === method && p === pathname) return { name };
  }
  // /admin/account/<action>：路径 → accountAdd 上的处理函数（未知 action 由 handler 回 404）
  if (method === 'POST' && pathname.startsWith(ACCOUNT_PREFIX)) {
    return { name: 'accountAction', params: { action: pathname.slice(ACCOUNT_PREFIX.length) } };
  }
  // 页面与健康检查不区分方法（与管理页原有行为一致）
  if (pathname === '/ui' || pathname === '/') return { name: 'webIndex' };
  if (pathname === '/health') return { name: 'health' };
  return null;
}