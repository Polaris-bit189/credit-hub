# 账号添加 API 契约

管理页「添加账号」弹窗与后端之间的全部约定。后端实现见 `lib/account-add.mjs`，前端实现见 `web/`。

所有 `/admin/*` 端点沿用池级鉴权：请求头 `x-api-key: <poolApiKey>` 或 `Authorization: Bearer <poolApiKey>`，
key 取 `config.json` 的 `poolApiKey`。未授权返回 401。

## 端点总览

| 端点 | 方法 | 用途 |
|---|---|---|
| `/admin/account/list` | GET | 各源账号清单与运行态（供弹窗显示已有号、可删号） |
| `/admin/account/remove` | POST | 移除某个账号 |
| `/admin/account/ginka/key` | POST | 设置 GINKA free 的 API Key |
| `/admin/account/paid/save` | POST | 配置/新建付费兜底槽 |
| `/admin/account/minimax/start` | POST | 发起 MiniMax 设备码授权 |
| `/admin/account/minimax/poll` | POST | 轮询 MiniMax 授权结果 |
| `/admin/account/loomy/sms/send` | POST | Loomy 发短信验证码 |
| `/admin/account/loomy/sms/login` | POST | Loomy 短信码换 session 并入池 |
| `/admin/account/loomy/wechat/start` | POST | Loomy 微信扫码（取授权 URL） |
| `/admin/account/loomy/wechat/complete` | POST | Loomy 微信回调换票并入池 |
| `/admin/account/doubao/start` | POST | 豆包 slot 取扫码二维码 |
| `/admin/account/doubao/poll` | POST | 豆包扫码状态轮询 |
| `/admin/account/doubao/sms/send` | POST | 豆包风控二次验证：发送短信验证码 |
| `/admin/account/doubao/sms/verify` | POST | 豆包风控二次验证：提交验证码 |
| `/admin/account/workbuddy/start` | POST | WorkBuddy OAuth 授权起始 |
| `/admin/account/workbuddy/poll` | POST | WorkBuddy OAuth 授权轮询 |

统一响应外壳：成功 `{ ok: true, ... }`，失败 `{ ok: false, error: "<中文可读原因>" }`。
HTTP 状态码：业务失败一律 200 + `ok:false`（前端直接展示 `error`）；只有请求体非法用 400。

`GET /admin/account/list` 返回：

```json
{
  "ok": true,
  "minimax": [{ "key": "uid", "uid": "...", "name": "...", "email": "...", "expiresAt": null, "savedAt": "..." }],
  "loomy": [{ "key": "userId", "userId": "...", "phone": "138****8000", "savedAt": "..." }],
  "workbuddy": [{ "key": "userId", "index": 0, "userId": "...", "email": "...", "name": "...", "disabled": false }],
  "workbuddyError": "",
  "doubao": [{ "key": "1", "slot": 1, "loggedIn": true, "source": "直连登录", "models": 0 }],
  "doubaoError": "",
  "ginka": { "hasKey": true, "keyMask": "sk-j····Yfu" },
  "paid": [{ "name": "apikey_1", "baseUrl": "...", "model": "...", "hasKey": true, "keyMask": "sk-L····Cz", "note": "..." }]
}
```

手机号只回脱敏值；token/session/apiKey 明文永不出现在任何响应里。下游不可达时 `workbuddy` / `doubao` 为空数组、
对应的 `*Error` 字段带原因。

实现：`lib/account-add.mjs`（`createAccountAdd`），`pool.mjs` 里 `ACCOUNT_ACTIONS` 按路径分发。

## 各源流程细节

### GINKA free

GINKA 没有多账号机制，只有一个 `config.json` 里的 `providers.ginka_free.apiKey`。

`POST /admin/account/ginka/key` body `{ "apiKey": "sk-..." }`
→ 写 `providers.ginka_free.apiKey`，返回 `{ ok: true, keyMask }`（key 永不回显明文）。

### 付费兜底（apikey_1 / apikey_2 / 新建槽位）

`POST /admin/account/paid/save` body：

```json
{ "provider": "apikey_1", "baseUrl": "https://api.deepseek.com/anthropic", "apiKey": "sk-...", "model": "deepseek-chat" }
```

- `provider` 为空或新名字 → 在 `config.providers` 里新建该槽（`type:"anthropic"`、`placeholder:true`），
  并把 `{ "provider": "<name>" }` 追加到 `config.routes.pool-main.chain` 末尾。
- `provider` 已存在 → 覆盖 `baseUrl` / `apiKey` / `model`（`apiKey` 留空表示不改动原值）。
- `baseUrl` 写前缀、不含 `/v1/messages`。
- 返回 `{ ok: true, provider, keyMask, created: true|false }`。

### MiniMax（设备码 OAuth）

无邮箱、无验证码、无图片码：拿到一个授权链接，用户在浏览器里登录授权。

1. `POST /admin/account/minimax/start` → `{ ok: true, sessionId, url, userCode, expiresIn }`
   - `sessionId` 是服务端会话 id（设备码 + PKCE verifier 保存在服务端内存，TTL = `expiresIn` 秒，默认 300）。
   - `url` 为 MiniMax 授权页完整地址；`userCode` 为页面上显示的用户码。
2. `POST /admin/account/minimax/poll` body `{ "sessionId": "..." }`
   - 未授权 → `{ ok: true, status: "pending" }`
   - 授权成功 → `{ ok: true, status: "ok", account: { "uid", "name", "email" } }`，此时已写入 `state/minimax-accounts.json`
   - 会话过期 → `{ ok: false, error: "授权已超时，请重新发起" }`

写入规则：数组元素 `{ uid, name, email, accessToken, refreshToken, expiresAt, savedAt }`，
按 `uid` 合并（命中则替换，否则追加）。

### Loomy（讯飞）

两条路径，二选一。

**短信**：手机号 + 短信验证码。

1. `POST /admin/account/loomy/sms/send` body `{ "phone": "186xxxxxxxx" }` → `{ ok: true, msgid }`
2. `POST /admin/account/loomy/sms/login` body `{ "phone": "...", "code": "123456", "msgid": "..." }`
   → `{ ok: true, account: { "userId", "phone" } }`

**微信扫码**：

1. `POST /admin/account/loomy/wechat/start` → `{ ok: true, url, state, expiresIn }`
   - `url` 是微信授权页地址（`open.weixin.qq.com/connect/qrconnect`），用户用微信扫码打开。
2. `POST /admin/account/loomy/wechat/complete` body `{ "callbackUrl": "https://loomy.xunfei.cn/oauth/wechat/callback?code=...&state=..." }`
   → `{ ok: true, account: { "userId", "phone" } }`

微信凭证不含手机号，按 `userId` 合并。写入 `state/loomy-accounts.json`，
元素 `{ userId, session, baseUrl, phone, savedAt }`，按 `userId`（或 `phone`）合并。

### 豆包（doubao-proxy 扫码）

豆包账号由下游 `doubao-proxy` 持有，pool 只是代理它的登录端点。

1. `POST /admin/account/doubao/start` body `{ "slot": 1 }` → `{ ok: true, slot, loginId, qrDataUrl, expiresAt }`
   - `qrDataUrl` 是 `data:image/png;base64,...`，前端直接 `<img src>` 展示。
   - `slot` 取值范围 = `doubao-proxy/doubao-config.json` 的 `slots`。
2. `POST /admin/account/doubao/poll` body `{ "loginId": "..." }`
   - 未扫 → `{ ok: true, status: "pending", message }`
   - 需短信二次验证 → `{ ok: true, status: "verification_required", mobile }`
   - 成功 → `{ ok: true, status: "ok", loggedIn: true }`（此时 doubao-proxy 已落盘 `doubao-auth-<slot>.json`）
   - 过期 → `{ ok: true, status: "expired" }`
3. 若状态为 `verification_required`（账号触发风控 MFA）：
   - `POST /admin/account/doubao/sms/send` body `{ "loginId": "..." }` → `{ ok: true, mobile, message }`
   - `POST /admin/account/doubao/sms/verify` body `{ "loginId": "...", "code": "123456" }`
     → `{ ok: true, status: "ok" }` 或 `{ ok: true, status: "pending", message }`

移除：`POST /admin/account/remove` body `{ "provider": "doubao", "key": "1" }`（key 为 slot 号），
pool 会调 doubao-proxy 的 `POST /admin/logout?slot=N` 清掉该槽登录态。`doubao-proxy` 侧对应新增了
`/login/send-code`、`/login/verify-code`、`/admin/logout` 三个端点。

### WorkBuddy（CodeBuddy OAuth）

账号由下游 `workbuddy-api-proxy` 持有（凭证落 `workbuddy-api-proxy/.codebuddy/credentials/`）。
pool 侧用 admin session cookie 调它的 `/codebuddyFE/*`。

1. `POST /admin/account/workbuddy/start` → `{ ok: true, authState, authUrl, expiresIn }`
2. `POST /admin/account/workbuddy/poll` body `{ "authState": "..." }`
   - 未完成 → `{ ok: true, status: "pending", message }`
   - 成功 → `{ ok: true, status: "ok", account: { "userId", "name" } }`（凭证已由 workbuddy-api-proxy 落盘）

### 移除账号

`POST /admin/account/remove` body `{ "provider": "minimax|loomy|workbuddy|doubao", "key": "<账号标识>" }`
- `minimax` / `loomy`：从对应 accounts 文件里删掉该条。
- `workbuddy`：调 workbuddy-api-proxy 的凭证删除端点。
- `doubao`：用 `key` 当作 slot 号。

## 变更后的副作用

任何写入账号的动作完成后，服务端必须：
1. `accountPool.reset()`（清余额缓存）
2. `ui.clearCache()`（清 `/ui-data` 聚合缓存）
3. 返回体带上受影响源，便于前端提示「已生效，下一次请求即用新账号」。

## 前端页面结构

页面从 `web/` 目录提供，由 pool 静态托管（不再内嵌在 JS 模板字符串里）：

- `GET /ui` → `web/index.html`
- `GET /ui/styles.css` → `web/styles.css`
- `GET /ui/app.js` → `web/app.js`

`web/index.html` 是页面骨架（顶栏 / 侧栏 / 各页容器 / 添加账号弹窗骨架），
`web/styles.css` 承载全部样式，`web/app.js` 承载全部交互逻辑。

访问密钥仍走 `?key=` 查询参数 → 存 `localStorage.creditHubKey` → 请求头 `x-api-key`。

### 弹窗加号表单需要的字段

| 源 | 表单字段 | 后端动作序列 |
|---|---|---|
| GINKA free | apiKey | `ginka/key` |
| 付费兜底 | provider、baseUrl、apiKey、model | `paid/save` |
| MiniMax | （无输入）授权链接 + userCode + 轮询 | `minimax/start` → `minimax/poll` |
| Loomy 短信 | phone、code、msgid | `loomy/sms/send` → `loomy/sms/login` |
| Loomy 微信 | callbackUrl | `loomy/wechat/start` → `loomy/wechat/complete` |
| 豆包 | slot、二维码 + 轮询 | `doubao/start` → `doubao/poll` |
| WorkBuddy | （无输入）授权链接 + 轮询 | `workbuddy/start` → `workbuddy/poll` |
