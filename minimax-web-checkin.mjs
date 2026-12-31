/**
 * MiniMax 网页签到（真实 UI 自动化版）：
 * 用专用 Edge 配置（state/minimax-web-profile）打开 code.minimax.cn，
 * 注入 state/minimax-web-sessions.json 里的 _token，
 * 走真实路径：账号菜单 → 每日签到 → 点「签到得 400」，
 * 最后用 credit/details 接口复核积分是否真的入账。
 *
 * 为什么不用直接打接口：部分账号用接口 claim 会「回执成功但不落账」，
 * 真实页面路径（含页面自己的签名头、op_ticket、uuid、device_id、cookie）才可靠。
 *
 * 用法：node minimax-web-checkin.mjs              （所有号）
 *      node minimax-web-checkin.mjs --only=<realUserId>
 *      node minimax-web-checkin.mjs --headed       （显示浏览器窗口）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const HERE = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'))
const STATE = path.join(HERE, 'state')
const PROFILE = path.join(STATE, 'minimax-web-profile')
const SESSIONS = path.join(STATE, 'minimax-web-sessions.json')
const OUT = path.join(STATE, 'minimax-web-checkin.json')
const WEB = 'https://code.minimax.cn'

const onlyArg = process.argv.find(a => a.startsWith('--only='))
const ONLY = onlyArg ? onlyArg.split('=')[1] : null
const HEADED = process.argv.includes('--headed')

const md5 = s => crypto.createHash('md5').update(String(s)).digest('hex')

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

function loadSessions() {
  try {
    const arr = JSON.parse(fs.readFileSync(SESSIONS, 'utf8'))
    return (Array.isArray(arr) ? arr : []).filter(x => x && x.token)
  } catch { return [] }
}

/* ---------------- CDP ---------------- */
async function readPort(profileDir, deadline) {
  const f = path.join(profileDir, 'DevToolsActivePort')
  while (Date.now() < deadline) {
    if (fs.existsSync(f)) {
      try {
        const l = fs.readFileSync(f, 'utf8').split(/\r?\n/)[0].trim()
        if (l && Number(l) > 0) return Number(l)
      } catch { }
    }
    await delay(200)
  }
  return null
}

async function pageTarget(port) {
  for (let i = 0; i < 100; i++) {
    try {
      const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()
      const page = list.find(t => t.type === 'page' && t.webSocketDebuggerUrl)
      if (page) return page
    } catch { }
    await delay(250)
  }
  throw new Error('未拿到页面调试目标')
}

function connect(wsUrl) {
  const ws = new WebSocket(wsUrl)
  let id = 0
  const pending = new Map()
  const ready = new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej })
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
    if (r.result?.exceptionDetails) return 'ERR:' + JSON.stringify(r.result.exceptionDetails).slice(0, 300)
    return r.result?.result?.value
  }
  const clickAt = async (x, y) => {
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 })
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 })
  }
  return { ready, send, evalJs, clickAt, close: () => { try { ws.close() } catch { } } }
}

/* ------------- 页面脚本 ------------- */
/** 面板里每天状态：data-testid=signin-day-N 的 data-status（1=未到 2=可签 3=已签） */
const READ_STATE = `(()=>{
  const days=[...document.querySelectorAll('[data-testid^="signin-day-"]')].map(e=>({
    t:e.getAttribute('data-testid'), s:e.getAttribute('data-status'), a:e.getAttribute('aria-label')||''
  }));
  const btn=document.querySelector('button.signin-claim-button');
  return JSON.stringify({days, hasBtn:!!btn, btnLabel:btn?(btn.getAttribute('aria-label')||btn.innerText||'').trim():null});
})()`

/* ------------- 接口复核 ------------- */
async function webCall(sess, method, path, body) {
  const time = Date.now()
  const unix = Math.floor(time / 1000)
  const params = {
    device_platform: 'web', biz_id: 3, app_id: '3001', version_code: '22201',
    unix: time, timezone_offset: 28800, sys_language: 'zh', lang: 'zh-CN',
    uuid: null, device_id: '156383792875999', os_name: 'Windows', browser_name: 'Chrome',
    device_memory: 8, cpu_core_num: 8, browser_language: 'zh-CN', browser_platform: 'Win32',
    user_id: sess.realUserId, screen_width: 1536, screen_height: 864,
    token: sess.token, client: 'web',
  }
  const qs = new URLSearchParams(params).toString()
  const full = path + '?' + qs
  const bstr = body !== undefined ? JSON.stringify(body) : ''
  const headers = {
    token: sess.token,
    yy: md5(`${encodeURIComponent(full)}_${body !== undefined ? JSON.stringify(body) : '{}'}${md5(time)}ooui`),
    'x-timestamp': String(unix),
    'x-signature': md5(`${unix}I*7Cf%WZ#S&%1RlZJ&C2${bstr}`),
    accept: 'application/json, text/plain, */*',
    'content-type': 'application/json',
    origin: WEB, referer: WEB + '/',
  }
  const r = await fetch(WEB + full, { method, headers, body: bstr || undefined })
  return [r.status, await r.text()]
}

async function verify(sess) {
  const [, st] = await webCall(sess, 'GET', '/minimax-cloud/api/v1/signin/status')
  const today = JSON.parse(st).data?.days?.find(d => d.is_today) || null
  const [, dt] = await webCall(sess, 'GET', '/minimax-cloud/api/v1/credit/details')
  const det = JSON.parse(dt).details || []
  const free = det.filter(d => String(d.credit_type) === '2')
    .reduce((a, d) => a + Number(d.remaining_amount || 0), 0)
  const latest = det[0] ? new Date(det[0].granted_at_ms).toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' }) : null
  return { today, totalCount: det.length, free, latest }
}

/** 结束占用 minimax-web-profile 的 Edge 进程（只匹配本 profile，不动用户日常浏览器） */
async function killProfileEdge() {
  try {
    const { execFile } = await import('node:child_process')
    const ps = "Get-CimInstance Win32_Process -Filter \"Name='msedge.exe'\" | Where-Object { $_.CommandLine -like '*minimax-web-profile*' } | ForEach-Object { $_.ProcessId }"
    const out = await new Promise((res) => {
      execFile('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true }, (e, stdout) => res(String(stdout || '')))
    })
    const pids = out.split(/\s+/).map(x => Number(x)).filter(n => n > 0)
    for (const pid of pids) { try { process.kill(pid) } catch { } }
    if (pids.length) {
      await delay(2000)
      console.log('  已关闭占用专用配置的 Edge 进程: ' + pids.join(', '))
    }
  } catch { /* 忽略 */ }
}

/* ---------------- 主流程 ---------------- */
async function main() {
  const sessions = loadSessions().filter(s => !ONLY || String(s.realUserId) === ONLY)
  if (!sessions.length) { console.log('没有可用会话（' + SESSIONS + '）'); return }

  const exe = findBrowser()
  if (!exe) { console.error('未找到 Edge / Chrome'); process.exit(1) }
  fs.mkdirSync(PROFILE, { recursive: true })
  // 关掉正在使用同一 profile 的 Edge（登录窗口可能还开着）：否则新实例会附着到已有进程，
  // 拿不到 --remote-debugging-port 写出的 DevToolsActivePort，直接超时失败。
  await killProfileEdge()
  try { fs.rmSync(path.join(PROFILE, 'DevToolsActivePort'), { force: true }) } catch { }

  const args = [
    `--user-data-dir=${PROFILE}`, '--no-first-run', '--no-default-browser-check',
    '--window-size=1400,900', '--remote-debugging-port=0',
  ]
  if (!HEADED) args.push('--headless=new')
  args.push(WEB + '/')
  const child = spawn(exe, args, { stdio: 'ignore', windowsHide: !HEADED })

  const port = await (async () => {
    const dl = Date.now() + 20000
    while (Date.now() < dl) {
      const p = await readPort(PROFILE, dl)
      if (p) return p
      await delay(200)
    }
    throw new Error('浏览器未打开调试端口')
  })()

  const target = await pageTarget(port)
  const cdp = connect(target.webSocketDebuggerUrl)
  await cdp.ready
  await cdp.send('Page.enable')
  await cdp.send('Runtime.enable')

  const results = []
  for (const sess of sessions) {
    const label = sess.name || sess.realUserId
    console.log(`\n===== ${label} (${sess.realUserId}) =====`)
    const before = await verify(sess)
    console.log('  签到前: status=' + (before.today?.status) + ' 积分条目=' + before.totalCount + ' 免费剩余=' + before.free)
    if (before.today?.status === 3) {
      console.log('  ℹ️ 今日已签，跳过')
      results.push({ name: label, realUserId: sess.realUserId, ok: true, skipped: '今日已签', before, after: before })
      continue
    }

    // 注入登录态 + 刷新
    const detail = { userID: 'web', realUserID: sess.realUserId, userName: sess.name || '', token: sess.token }
    await cdp.evalJs(`(()=>{try{
      localStorage.setItem('_token', ${JSON.stringify(sess.token)});
      localStorage.setItem('user_detail_agent', ${JSON.stringify(JSON.stringify(detail))});
      return 'ok';
    }catch(e){return 'err:'+e.message}})()`)
    await cdp.send('Page.reload', { ignoreCache: true })
    await delay(8000)

    // 关掉可能挡住视线的弹窗
    await cdp.evalJs(`(()=>{try{
      document.querySelectorAll('.ant-modal-close,[aria-label="close"],[aria-label="Close"]').forEach(e=>{try{e.click()}catch(_){}});
      return 'ok';
    }catch(e){return 'ok'}})()`)
    await delay(1200)

    // 1) 打开账号菜单（真实鼠标点击）；菜单项异步渲染，轮询等待它出现（最多 ~10s），
    //    失败时重新点一次触发器再等（上一次实测第 2/3 个号 reload 后菜单没渲染出来就报 no menu item）
    const findMenuTrigger = `(()=>{const e=document.querySelector('[data-testid="sidebar-user-menu-trigger"]');if(!e)return 'null';const r=e.getBoundingClientRect();return JSON.stringify({x:r.x+r.width/2,y:r.y+r.height/2})})()`
    const findMenuItem = `(()=>{
      const i=[...document.querySelectorAll('.matrix-menu-item, .ant-dropdown-menu-item')].filter(e=>(e.innerText||'').replace(/\\s+/g,'').trim()==='每日签到');
      if(!i.length) return 'null';
      const r=i[i.length-1].getBoundingClientRect();
      return JSON.stringify({x:r.x+r.width/2,y:r.y+r.height/2});
    })()`
    const waitMenuItem = async (tries, stepMs) => {
      for (let k = 0; k < tries; k++) {
        await delay(stepMs)
        const raw = await cdp.evalJs(findMenuItem)
        if (raw && raw !== 'null' && raw !== 'ERR') { try { return JSON.parse(raw) } catch {} }
      }
      return null
    }
    let item = null
    let menuAttempts = 0
    for (let attempt = 0; attempt < 2 && !item; attempt++) {
      menuAttempts = attempt + 1
      const trig = JSON.parse(await cdp.evalJs(findMenuTrigger))
      if (!trig) { await delay(1500); continue }
      await cdp.clickAt(trig.x, trig.y)
      item = await waitMenuItem(attempt === 0 ? 12 : 8, 500)  // 第一次 6s，重试 4s
    }
    if (!item) { console.log(`  ❌ 菜单里没有「每日签到」（尝试 ${menuAttempts} 次）`); results.push({ name: label, ok: false, msg: 'no menu item', menuAttempts }); continue }
    await cdp.clickAt(item.x, item.y)

    // 3) 等面板渲染
    let state = null
    for (let i = 0; i < 30; i++) {
      await delay(500)
      const raw = await cdp.evalJs(READ_STATE)
      if (raw && raw !== 'null' && raw !== 'ERR') {
        const o = JSON.parse(raw)
        if (o.days && o.days.length) { state = o; break }
      }
    }
    if (!state) { console.log('  ❌ 签到面板没渲染出来'); results.push({ name: label, ok: false, msg: 'panel not rendered' }); continue }
    console.log('  面板: ' + state.days.map(d => `day${d.t.replace('signin-day-', '')}=${d.s}`).join(' ') + ' 按钮=' + (state.btnLabel || '无'))

    // 今日状态：优先看 aria-label 含「今日」的那天；没有则看面板里有没有签到按钮
    const todayDay = state.days.find(d => d.a.includes('今日'))
    const claimable = state.days.filter(d => d.s === '2')
    if ((todayDay && todayDay.s === '3') || (!state.hasBtn && claimable.length === 0)) {
      console.log('  ℹ️ 今日已签')
      const after = await verify(sess)
      results.push({ name: label, realUserId: sess.realUserId, ok: true, skipped: '今日已签', before, after })
      continue
    }

    // 4) 点「签到得 400」
    const btn = JSON.parse(await cdp.evalJs(`(()=>{
      const b=document.querySelector('button.signin-claim-button');
      if(!b) return 'null';
      const r=b.getBoundingClientRect();
      return JSON.stringify({x:r.x+r.width/2,y:r.y+r.height/2,label:(b.getAttribute('aria-label')||'').trim()});
    })()`))
    if (!btn) { console.log('  ❌ 面板里没有签到按钮'); results.push({ name: label, ok: false, msg: 'no claim button' }); continue }
    console.log('  点击: ' + btn.label)
    await cdp.clickAt(btn.x, btn.y)
    await delay(5000)

    // 5) 复核
    const after = await verify(sess)
    const credited = after.totalCount > before.totalCount ||
      (after.today?.status === 3 && before.today?.status !== 3)
    console.log('  签到后: status=' + (after.today?.status) + ' 积分条目=' + before.totalCount + '→' + after.totalCount +
      ' 免费剩余=' + before.free + '→' + after.free + ' 最新入账=' + after.latest)
    console.log('  ' + (credited ? '✅ 已入账' : '❌ 未入账（服务端未落账）'))
    results.push({ name: label, realUserId: sess.realUserId, ok: credited, credited, before, after })
  }

  console.log('\n=========== 汇总 ===========')
  for (const r of results) {
    console.log(` ${r.ok ? '✅' : '❌'} ${r.name}: ${r.skipped || (r.credited ? '已签到，免费积分 ' + r.after?.free : '未入账')}`)
  }
  fs.writeFileSync(OUT, JSON.stringify({ at: new Date().toISOString(), results }, null, 2) + '\n', 'utf8')
  console.log('结果写入', OUT)

  try { child.kill() } catch { }
  process.exit(results.some(r => !r.ok) ? 1 : 0)
}

await main()
