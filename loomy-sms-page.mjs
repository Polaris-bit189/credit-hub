/**
 * Loomy 短信验证码登录页面（由 loomy-login-server 提供）
 * 用 loomy-auth.mjs 的 sendLoomySms / loginLoomyBySms（HMAC 签名，已逆向）
 */
export const LOOMY_SMS_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>Loomy 短信登录</title>
<style>body{font-family:system-ui;padding:24px;max-width:820px;margin:auto}input{padding:6px;margin:4px 0;width:220px}button{padding:6px 12px;margin:4px 0}</style></head>
<body><h2>Loomy 短信验证码登录</h2>
<div><label>手机号 <input id="phone" placeholder="1xxxxxxxxxx"></label></div>
<div><button id="send">发送验证码</button> <span id="smsg"></span></div>
<div><label>验证码 <input id="code"></label></div>
<div><button id="go">登录</button></div>
<pre id="out"></pre>
<script>
const $=(id)=>document.getElementById(id);
$('send').onclick=async()=>{
  const r=await fetch('/loomy/sms/send?phone='+encodeURIComponent($('phone').value.trim()));
  const j=await r.json();
  if(j.ok){ $('msgid').value=j.msgid; $('smsg').textContent='已发送, msgid='+j.msgid; }
  else $('smsg').textContent='发送失败: '+(j.error||'');
};
$('go').onclick=async()=>{
  const r=await fetch('/loomy/sms/login?phone='+encodeURIComponent($('phone').value.trim())+'&code='+encodeURIComponent($('code').value.trim())+'&msgid='+encodeURIComponent($('msgid').value.trim()));
  const j=await r.json();
  $('out').textContent=JSON.stringify(j,null,2);
};
</script>
<input id="msgid" type="hidden">
</body></html>`;
