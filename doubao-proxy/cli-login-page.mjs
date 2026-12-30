/** 扫码登录页（浏览器打开 http://127.0.0.1:8791/login/cli?slot=2） */
export function cliLoginPage(slot) {
  return `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>豆包 CLI 登录 - slot ${slot}</title>
<style>body{font-family:system-ui,'Microsoft YaHei',sans-serif;max-width:520px;margin:40px auto;padding:0 16px;color:#222}img{width:280px;height:280px;border:1px solid #ddd;border-radius:8px;background:#fff}.status{margin:16px 0;font-size:15px}.ok{color:#0a7a2f}.err{color:#b3261e}button{padding:8px 16px;font-size:14px;cursor:pointer}</style></head>
<body>
<h2>豆包 CLI 账号槽 slot ${slot} 扫码登录</h2>
<p>用豆包 App 扫码，把该账号登录到 cli-profiles/slot-${slot}。扫码成功后本页会提示已登录，ACP 通道就会把它加入自动轮换。</p>
<div class="status" id="st">正在启动登录…</div>
<img id="qr" alt="二维码" style="display:none">
<div><button id="btn" style="display:none">刷新二维码</button></div>
<script>
const slot = ${slot};
const st = document.getElementById('st'), qr = document.getElementById('qr'), btn = document.getElementById('btn');
let done = false;
async function start() {
  done = false;
  st.className = 'status'; st.textContent = '正在启动登录…'; qr.style.display = 'none'; btn.style.display = 'none';
  try {
    const r = await (await fetch('/login/cli/start?slot=' + slot)).json();
    if (r.loggedIn) { done = true; st.className = 'status ok'; st.textContent = '已登录（用户 ' + (r.userId || '') + '），无需再扫码'; return; }
    if (r.qrDataUrl) { qr.src = r.qrDataUrl; qr.style.display = ''; st.textContent = '请用豆包 App 扫码（等待中…）'; }
    else { st.className = 'status err'; st.textContent = r.message || r.error || '获取二维码失败'; }
  } catch (e) { st.className = 'status err'; st.textContent = '请求失败：' + e; }
  btn.style.display = '';
}
btn.onclick = () => start();
async function poll() {
  if (done) return;
  try {
    const s = await (await fetch('/login/cli/status?slot=' + slot)).json();
    if (s.loggedIn) { done = true; st.className = 'status ok'; st.textContent = '已登录（用户 ' + (s.userId || '') + '），该账号已加入 ACP 轮换'; qr.style.display = 'none'; return; }
  } catch {}
  setTimeout(poll, 2000);
}
start(); poll();
</script></body></html>`;
}