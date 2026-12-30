/**
 * MiniMax 网页登录助手：用独立 Edge 配置打开 MiniMax Code 登录页（code.minimax.cn），
 * 用户扫码/输验证码登录后，从页面 localStorage 里取 `_token` + `user_detail_agent`，
 * 按 realUserID 合并写入 state/minimax-web-sessions.json。
 * 专用 Edge 配置（state/minimax-web-profile）同时保活网页登录态。
 *
 * 用法：node minimax-web-login.mjs            （弹出 Edge 窗口，登录后自动保存并退出）
 *      node minimax-web-login.mjs --timeout=600
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const STATE = path.join(HERE, 'state')
const PROFILE = path.join(STATE, 'minimax-web-profile')
const OUT = path.join(STATE, 'minimax-web-sessions.json')
const HOME = 'https://code.minimax.cn/'

const timeoutArg = process.argv.find(a => a.startsWith('--timeout='))
const TIMEOUT_S = timeoutArg ? Number(timeoutArg.split('=')[1]) : 300

function findBrowser() {
  const env = process.env
  const list = [
    env.DSH_MINIMAX_CHROME,
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean)
  return list.find(p => fs.existsSync(p))
}

async function readPort(profileDir, deadline) {
  const file = path.join(profileDir, 'DevToolsActivePort')
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) {
      try {
        const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
        const first = lines[0].trim()
        if (first && Number(first) > 0) return Number(first)
      } catch { /* 文件正在被重写，下一轮再读 */ }
    }
    await delay(200)
  }
  return null
}

async function getPageTarget(port) {
  for (let i = 0; i < 80; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page) return page
    } catch { /* retry */ }
    await delay(250)
  }
  throw new Error('未拿到浏览器的调试目标')
}

/** 按 realUserId 合并写入多账号会话文件 */
function saveSessions(rec) {
  let arr = []
  try {
    const raw = fs.readFileSync(OUT, 'utf8')
    const parsed = JSON.parse(raw)
    if (Array.isArray(parsed)) arr = parsed.filter(x => x && x.realUserId)
  } catch { /* 首次运行 / 文件损坏 */ }
  arr = arr.filter(x => x.realUserId !== rec.realUserId)
  arr.push(rec)
  fs.writeFileSync(OUT, JSON.stringify(arr, null, 2) + '\n', 'utf8')
}

async function main() {
  const exe = findBrowser()
  if (!exe) { console.error('未找到 Edge / Chrome'); process.exit(1) }
  fs.mkdirSync(PROFILE, { recursive: true })
  // 关键：上一次运行残留的 DevToolsActivePort 会让 readPort 立刻读到旧端口，
  // 连到一个已经不存在的调试口后 ~20 秒超时退出。必须先清掉，只认本次启动写出的端口。
  try { fs.rmSync(path.join(PROFILE, 'DevToolsActivePort'), { force: true }) } catch {}

  const child = spawn(exe, [
    `--user-data-dir=${PROFILE}`,
    '--no-first-run', '--no-default-browser-check',
    '--window-size=1280,900',
    '--remote-debugging-port=0',
    HOME,
  ], { stdio: 'ignore', windowsHide: false })

  const port = await (async () => {
    const deadline = Date.now() + 15000
    while (Date.now() < deadline) {
      const p = readPort(PROFILE, deadline)
      if (p) return p
      await delay(200)
    }
    throw new Error('Edge 未在 15 秒内打开调试端口')
  })()

  const target = await getPageTarget(port)
  const ws = new WebSocket(target.webSocketDebuggerUrl)
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
  let id = 0
  const pending = new Map()
  ws.onmessage = ev => {
    const m = JSON.parse(ev.data)
    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id) }
  }
  const send = (method, params = {}) => {
    const mid = ++id
    ws.send(JSON.stringify({ id: mid, method, params }))
    return new Promise(res => pending.set(mid, res))
  }
  const evalJs = async expr => {
    const r = await send('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    return r.result?.result?.value
  }

  console.log('已打开 MiniMax Code 登录窗口：请用微信扫码，或在右栏用手机号/账号密码登录。')
  console.log('等待登录完成（最多 ' + TIMEOUT_S + ' 秒）…')

  const deadline = Date.now() + TIMEOUT_S * 1000
  while (Date.now() < deadline) {
    await delay(1500)
    try {
      const res = await evalJs(`(()=>{try{return JSON.stringify({t:localStorage.getItem('_token')||'',u:localStorage.getItem('user_detail_agent')||'',h:location.href})}catch(e){return ''}})()`)
      if (res) {
        const { t, u, h } = JSON.parse(res)
        if (t && h.startsWith('https://code.minimax.cn') && !h.includes('/auth/callback')) {
          // _token 的 user.id 是 ys 用户 id，realUserID 来自 user_detail_agent（或回查 profile 接口）
          let detail = null
          try { detail = u ? JSON.parse(u) : null } catch { detail = null }
          const payload = JSON.parse(Buffer.from(t.split('.')[1], 'base64url').toString('utf8'))
          const webUser = { id: payload.user?.id ?? null, name: payload.user?.name ?? null }
          const realUserId = detail?.realUserID || null // _token 的 id 是 ys 用户 id，realUserID 只在 user_detail_agent 里有
          const rec = {
            savedAt: new Date().toISOString(),
            realUserId,
            name: detail?.userName || detail?.subUserName || webUser.name || null,
            token: t,
            expiresAt: new Date(payload.exp * 1000).toISOString(),
            webUser,
          }
          saveSessions(rec)
          console.log('登录成功，已保存网页登录态：', OUT)
          console.log('账号：', realUserId || '(未知)', rec.name || '')
          try { child.kill() } catch {}
          process.exit(0)
        }
      }
    } catch { /* 页面跳转中，继续等 */ }
  }
  console.log('等待超时，未检测到登录成功。请重新运行本脚本再试。')
  try { child.kill() } catch {}
  process.exit(2)
}

await main()
