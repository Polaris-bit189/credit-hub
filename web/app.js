
let KEY=(function(){
  try{
    const q=new URLSearchParams(location.search).get('key');
    if(q){ try{localStorage.setItem('creditHubKey',q);}catch(e){} return q; }
    return localStorage.getItem('creditHubKey')||'';
  }catch(e){ return ''; }
})();
function updateKeyHint(){
  try{var kh=document.getElementById('keyHint');if(kh)kh.textContent=KEY?(KEY.slice(0,4)+'····'+KEY.slice(-2)):'未设置';}catch(e){}
}
updateKeyHint();
function submitKey(){
  const inp=document.getElementById('keyInput');
  const v=(inp&&inp.value||'').trim();
  if(!v) return;
  KEY=v;
  try{localStorage.setItem('creditHubKey',v);}catch(e){}
  updateKeyHint();
  const r=document.getElementById('root'); if(r) r.innerHTML=''; // 清空后 load 重建骨架
  load();
}
function esc(s){return String(s==null?'':s).replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]));}
function fmt(n){ if(n===null||n===undefined) return '—'; return Number(n).toLocaleString('zh-CN'); }
const SVG=(body)=>'<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round">'+body+'</svg>';
const ICON={
  all:SVG('<rect x="3" y="3" width="7" height="7" rx="1"/><rect x="14" y="3" width="7" height="7" rx="1"/><rect x="3" y="14" width="7" height="7" rx="1"/><rect x="14" y="14" width="7" height="7" rx="1"/>'),
  ginka:SVG('<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>'),
  loomy:SVG('<path d="M12 3l1.8 5.2L19 10l-5.2 1.8L12 17l-1.8-5.2L5 10l5.2-1.8Z"/><path d="M19 16l.7 2.3L22 19l-2.3.7L19 22l-.7-2.3L16 19l2.3-.7Z"/>'),
  minimax:SVG('<path d="M4 18V6l8 12V6l8 12"/>'),
  workbuddy:SVG('<rect x="5" y="5" width="14" height="14" rx="2"/><rect x="9" y="9" width="6" height="6"/><path d="M9 2v3"/><path d="M15 2v3"/><path d="M9 19v3"/><path d="M15 19v3"/><path d="M2 9h3"/><path d="M2 15h3"/><path d="M19 9h3"/><path d="M19 15h3"/>'),
  doubao:SVG('<path d="M12 2a9 9 0 0 0-9 9c0 4.5 3 7 6 7 1.5 0 2.5-.8 3-2 .5 1.2 1.5 2 3 2 3 0 6-2.5 6-7a9 9 0 0 0-9-9Z"/><path d="M8.5 10.5h.01"/><path d="M15.5 10.5h.01"/>'),
  checkin:SVG('<path d="M9 11l3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>'),
  route:SVG('<circle cx="6" cy="19" r="2"/><circle cx="18" cy="5" r="2"/><path d="M8 19h7a3 3 0 0 0 3-3V7"/>')
};
// 侧栏与卡片头共用同一份图标定义，避免「nav 一个样、卡片另一个样」
const NAV_TABS=[
  {tab:'all',label:'全部',icon:'all',dot:true},
  {tab:'ginka',label:'GINKA free',icon:'ginka',group:'账号源'},
  {tab:'loomy',label:'Loomy',icon:'loomy'},
  {tab:'minimax',label:'MiniMax',icon:'minimax'},
  {tab:'workbuddy',label:'WorkBuddy',icon:'workbuddy'},
  {tab:'doubao',label:'豆包',icon:'doubao'},
  {tab:'apikey',label:'付费兜底',icon:'ginka'},
  {tab:'checkin',label:'签到',icon:'checkin',group:'运行'},
  {tab:'selfcheck',label:'自检',icon:'checkin'}
];
function renderNav(){
  const el=document.getElementById('navList'); if(!el) return;
  let html='';
  for (const t of NAV_TABS) {
    if (t.group) html+='<div class="nav-group">'+esc(t.group)+'</div>';
    html+='<button class="nav-item'+(t.tab===activeTab?' active':'')+'" data-tab="'+t.tab+'">'+ICON[t.icon]+esc(t.label)+(t.dot?'<span class="dot"></span>':'')+'</button>';
  }
  el.innerHTML=html;
  el.querySelectorAll('.nav-item').forEach(b=>{
    b.onclick=()=>{ activeTab=b.dataset.tab; el.querySelectorAll('.nav-item').forEach(x=>x.classList.toggle('active', x===b)); applyTab(); load(); };
  });
}
// 账本式指标的通用渲染：一排「大数字 + 口径词 + 一行小注」
function metric(v, label, hint, cls){
  return '<div class="metric'+(cls?' '+cls:'')+'"><div class="mv">'+v+'</div><div class="ml">'+label+'</div>'+(hint?'<div class="mh" title="'+esc(hint)+'">'+hint+'</div>':'')+'</div>';
}
function metrics(){ return '<div class="metrics">'+[].slice.call(arguments).join('')+'</div>'; }
function expiryDaysText(exp){
  if(!exp||exp.daysLeft===undefined||exp.daysLeft===null) return null;
  const d=Number(exp.daysLeft);
  if(d>=365) return '长期有效';
  if(d<0) return '已过期';
  return (d<1?d.toFixed(1):Math.floor(d))+' 天后';
}
let activeTab='all';
let wbSelDirty=false, dbSelDirty=false;
let lastModelState={};

async function post(path, body){
  const r=await fetch(path,{method:'POST',headers:{'content-type':'application/json','x-api-key':KEY},body:JSON.stringify(body)});
  return r.json();
}

// ---------- 骨架（只建一次，之后只改 textContent） ----------
function skeleton(){
  const root=document.getElementById('root');
  root.innerHTML =
  '<div class="page-head"><h1>额度池</h1><span class="live"><span class="pulse"></span>实时</span><span class="date" id="clock"></span></div>'
  + '<div class="overview" id="overview"></div>'
  + card('ginka') + card('loomy') + card('minimax') + card('workbuddy') + card('doubao')
  + card('apikey')
  + '<div class="card" id="c-chain"></div>'
  + '<div class="card" id="c-checkin"></div>'
  + '<div class="card" id="c-selfcheck"></div>';
}
function card(key){
  return '<div class="card" id="c-'+key+'"></div>';
}
function renderAll(d){
  const routes=d.routes||{};
  const main=routes['pool-main']||[];
  const gk=main.find(e=>e.provider==='ginka_free')||{};
  const lm=main.find(e=>e.provider==='loomy')||{};
  const mm=main.find(e=>e.provider==='minimax')||{};
  const wb=main.find(e=>e.provider==='workbuddy')||{};
  const db=main.find(e=>e.provider==='doubao')||{};
  renderGinka(gk, d);
  renderLoomy(lm, d);
  renderMinimax(mm, d);
  renderWorkbuddy(wb, d);
  renderDoubao(db, d);
  renderApikey(main, d);
  renderChain(main, d);
  renderCheckin(d);
  renderSelfcheck(d);
  renderOverview(d);
  document.getElementById('clock').textContent = new Date(d.at||Date.now()).toLocaleTimeString('zh-CN');
  // 切 tab 显隐
  for (const [k,id] of [['ginka','c-ginka'],['loomy','c-loomy'],['minimax','c-minimax'],['workbuddy','c-workbuddy'],['doubao','c-doubao'],['apikey','c-apikey'],['checkin','c-checkin'],['selfcheck','c-selfcheck']]) {
    const el=document.getElementById(id);
    if (el) el.style.display = (activeTab==='all'||activeTab===k) ? '' : 'none';
  }
  const cchain=document.getElementById('c-chain');
  if (cchain) cchain.style.display = (activeTab==='all'||activeTab==='checkin') ? '' : 'none';
}

function renderGinka(gk, d){
  const el=document.getElementById('c-ginka'); if(!el) return;
  const exhausted = !!d.ginkaExhaustedToday || gk.skip==='exhausted' || gk.skip==='cooldown';
  const outside = gk.skip==='outside_window';
  const badge = exhausted ? '<span class="badge bad">已用尽</span>'
    : (outside ? '<span class="badge warn">窗口外</span>' : '<span class="badge ok">可尝试</span>');
  const stateText = exhausted ? '今日已用完，北京时间明日 00:00 重置'
    : (outside ? '不在北京时间 08:30–23:00 免费窗口内' : '未用尽 / 待检测');
  const total = 50 * 100000000; // 50 亿
  const used = exhausted ? total : 0; // 没有真实用量接口，只区分 0 / 满
  const pct = Math.round((used/total)*100);
  const html='<div class="card-head">'+ICON.ginka+'<h2>GINKA free</h2>'+badge+'</div>'
    +'<div class="gkrow">'
      +'<span class="gkname">GINKA 自营-free 公共剩余额度</span>'
      +'<span class="gksub">全站共享，非个人钱包余额。每人同时最多 3 个请求</span>'
      +'<span class="gknums"><b>'+(exhausted?'0':'未用尽')+'</b> tokens / 50 亿 tokens</span>'
    +'</div>'
    +'<div class="gkbar'+(exhausted?' exhausted':'')+'"><i style="width:'+pct+'%"></i></div>'
    +'<div class="gkmeta">'
      +'<span class="gk-state">'+esc(stateText)+' · 每日开放 北京时间 08:30–23:00</span>'
      +'<span class="gk-reserved">每人并发上限 3</span>'
    +'</div>'
    +'<div id="gkMetrics">'+metrics(
        metric(exhausted?'0':'未用尽','当前可用','没有真实用量接口，只区分「未用尽 / 已用尽」', exhausted?'soon':'good'),
        metric('50 亿','总额度','tokens，全站公共池'),
        metric('08:30–23:00','免费窗口','北京时间，窗口外跳过该上游'),
        metric('3','并发上限','每人同时在跑的请求数')
      )+'</div>'
    +'<div class="muted" style="margin-top:6px">模型 <span class="mono">'+esc(gk.model||'')+'</span></div>'
    +(exhausted?'<div style="margin-top:10px"><button class="btn" id="gkReset">清除归零标记（重新探测）</button></div>':'');
  const key = (exhausted?stateText:'') + '|' + (gk.model||'');
  if (el.dataset.state !== key) {
    el.innerHTML=html;
    el.dataset.state = key;
    const b=document.getElementById('gkReset');
    if (b) b.onclick=async()=>{ b.disabled=true; b.textContent='重置中…'; await post('/admin/ginka-mark',{exhausted:false}); load(); };
  }
}

function delBtn(provider, key, label){
  return '<button class="row-del" data-rm="'+esc(provider)+'" data-key="'+esc(key)+'" data-label="'+esc(label||key)+'" title="移除该账号">移除</button>';
}
async function removeAccount(provider, key, label){
  if(!window.confirm('确定移除 '+(label||key)+' 这个账号？')) return false;
  if(window._rmBusy) return false;
  window._rmBusy=true;
  try{
    const r=await post('/admin/account/remove',{provider,key});
    if(!r.ok){ window.alert(r.error||'移除失败'); return false; }
    const st=document.getElementById('acctStatus');
    if(st){ st.className='acct-status ok'; st.textContent='已移除 '+(label||key); }
    if(acctData) acctRefresh();
    load();
    return true;
  }catch(e){ window.alert('移除失败：'+(e&&e.message||e)); return false; }
  finally{ window._rmBusy=false; }
}
document.addEventListener('click', (e)=>{
  const b=e.target.closest('[data-rm]'); if(!b) return;
  e.preventDefault();
  removeAccount(b.dataset.rm, b.dataset.key, b.dataset.label||'');
});

function renderWorkbuddy(wb, d){
  const el=document.getElementById('c-workbuddy'); if(!el) return;
  const acc=(d.workbuddy&&d.workbuddy.accounts)||[];
  const models=(d.workbuddy&&d.workbuddy.models)||[];
  const total=acc.reduce((a,x)=>a+(Number(x.available)||0),0);
  const usedTotal=acc.reduce((a,x)=>a+(Number(x.used)||0),0);
  const capTotal=acc.reduce((a,x)=>a+(Number(x.capacity)||0),0);
  // 最近作废：所有号里最早作废的那个包（剩余 + 到期语义）
  let soonest=null;
  acc.forEach(a=>{
    const e=a.soonestExpiry;
    if(e&&e.at&&(!soonest||e.at<soonest.at)) soonest={at:e.at,daysLeft:e.daysLeft,name:e.name,remain:e.remain,cycleBased:e.cycleBased,acct:a.email||a.userId||''};
  });
  let rows='';
  acc.forEach(a=>{
    const k=String(a.userId||a.email||'');
    rows+='<div class="row"><span class="grow mono">'+esc(a.email||a.userId||'')+'</span>'
      +'<span class="val">可用 <b>'+fmt(a.available)+'</b><span class="muted"> · 本月已花 '+fmt(a.used)+' · 领取 '+fmt(a.capacity)+'</span></span>'
      +'<span class="badge '+(a.checkedToday?'ok':'warn')+'">'+(a.checkedToday?'已签':'待签')+'</span>'
      +'<button class="row-del" data-rm="workbuddy" data-key="'+esc(k)+'" data-label="'+esc(a.email||a.userId||'')+'" title="移除该 WorkBuddy 账号">移除</button></div>';
  });
  if(!acc.length) rows+='<div class="muted">暂无账号</div>';
  const soonTxt = soonest ? (expiryDaysText(soonest)||'—') : '无';
  const soonHint = soonest
    ? fmt(soonest.remain)+' 分 · '+(soonest.cycleBased?'额度清零':'到期作废')+(soonest.name?(' · '+soonest.name):'')+' · '+soonest.acct
    : '没有即将到期的积分包';
  const soonCls = soonest && soonest.daysLeft!==null && soonest.daysLeft!==undefined && soonest.daysLeft<=7 ? 'soon' : '';
  const mHtml = metrics(
    metric(fmt(total),'当前可用','未过期、账上现在能花的部分', total>0?'good':''),
    metric(fmt(usedTotal),'本月已花','本月领取的积分里已经用掉的'),
    metric(fmt(capTotal),'本月领取','本月所有积分包的面额之和'),
    metric(soonTxt,'最近作废',soonHint,soonCls)
  );
  const badge = wb.skip?'<span class="badge warn">'+esc(wb.skip)+'</span>':'<span class="badge ok">在链路</span>';
  const curModel = wb.model||'';
  const cur = models.find(m=>m.id===curModel);
  const curRate = cur&&cur.creditsValue!==undefined ? ' · 倍率 ×'+Number(cur.creditsValue).toFixed(2) : '';
  // 只有当模型列表或当前模型真正变化时才重建 select（避免刷新重置下拉）
  if (lastModelState.wbModel !== curModel || lastModelState.wbModels !== models.length || lastModelState.wbModelsHash !== wbHash(models)) {
    lastModelState.wbModel = curModel; lastModelState.wbModels = models.length; lastModelState.wbModelsHash = wbHash(models);
    wbSelDirty = false;
    el.innerHTML=''
      +'<div class="card-head">'+ICON.workbuddy+'<h2>WorkBuddy</h2>'+badge+'</div>'
      +'<div class="bignum"><span class="n" id="wbTotal">'+fmt(total)+'</span><span class="u">积分 · 当前可用 · '+acc.length+' 个号</span></div>'
      +'<div id="wbMetrics">'+mHtml+'</div>'
      +'<div class="muted" style="margin:12px 0 2px">账号</div>'
      +'<div id="wbRows">'+rows+'</div>'
      +'<div class="field"><label>模型</label><select id="wbModel">'
      +models.map(m=>{
        const rate=m.creditsValue!==undefined?('倍率 ×'+Number(m.creditsValue).toFixed(2)):(m.credits?esc(m.credits):'');
        return '<option value="'+esc(m.id)+'" '+(m.id===curModel?'selected':'')+(m.blocked?' disabled':'')+'>'+esc(m.name)+' · '+rate+(m.blocked?'（不可用）':'')+'</option>';
      }).join('')
      +'</select><button class="btn primary" id="wbApply">切换</button></div>'
      +'<div class="muted" id="wbCur" style="margin-top:6px">当前使用 <span class="mono">'+esc(curModel)+'</span>'+curRate+'</div>';
    const sel=document.getElementById('wbModel');
    if (sel) sel.onchange=()=>{ wbSelDirty=true; };
    const b=document.getElementById('wbApply');
    if (b) b.onclick=async()=>{
      const model=document.getElementById('wbModel').value;
      b.disabled=true; b.textContent='切换中…';
      const r=await post('/admin/model',{provider:'workbuddy',model});
      if (r&&r.ok){
        // 就地更新：刷新当前模型文案与本地状态，不整卡重建、不等下一轮 ui-data
        wbSelDirty=false;
        lastModelState.wbModel=model;
        const m=models.find(x=>x.id===model);
        const rate=m&&m.creditsValue!==undefined?' · 倍率 ×'+Number(m.creditsValue).toFixed(2):'';
        const c=document.getElementById('wbCur'); if(c) c.innerHTML='当前使用 <span class="mono">'+esc(model)+'</span>'+rate;
        b.textContent='已切换'; b.disabled=false;
      } else { b.textContent='失败'; b.disabled=false; }
      load();
    };
  } else {
    // 只更新数值
    const t=document.getElementById('wbTotal'); if(t) t.textContent=fmt(total);
    const mEl=document.getElementById('wbMetrics'); if(mEl) mEl.innerHTML=mHtml;
    const r=document.getElementById('wbRows'); if(r) r.innerHTML=rows;
    const c=document.getElementById('wbCur'); if(c) c.innerHTML='当前使用 <span class="mono">'+esc(curModel)+'</span>'+curRate;
    // 刷新头 badge
    const head=el.querySelector('.card-head'); if(head){ const bd=head.querySelector('.badge'); if(bd) bd.outerHTML=badge; }
  }
}
function wbHash(models){ return models.map(m=>m.id+':'+(m.creditsValue??'')).join('|'); }

function renderDoubao(db, d){
  const el=document.getElementById('c-doubao'); if(!el) return;
  const slots=(d.doubao&&d.doubao.slots)||[];
  const models=(d.doubao&&d.doubao.models)||[];
  const total=slots.reduce((a,x)=>a+(x.remaining||0),0);
  const logged=slots.filter(s=>s.loggedIn).length;
  let rows='';
  slots.forEach(s=>{
    let t;
    if(!s.loggedIn) t='<span class="badge warn">未登录</span>';
    else if(s.remaining===null||s.remaining===undefined) t='<span class="badge bad">查询失败</span>';
    else t='<span class="val">可用 <b>'+fmt(s.remaining)+'</b> 积分</span>';
    rows+='<div class="row"><span class="grow">slot '+s.slot+'</span>'+t
      +(s.loggedIn?delBtn('doubao', String(s.slot), '豆包 slot '+s.slot):'')+'</div>';
  });
  if(!slots.length) rows+='<div class="muted">暂无账号槽</div>';
  const mHtml = metrics(
    metric(fmt(total),'当前可用','所有已登录槽的余额合计', total>0?'good':''),
    metric(logged+' / '+slots.length,'已登录槽','扫码登录成功的账号槽'),
    metric('+200','每日签到','每日签到发放的积分额度'),
    metric(models.length,'可用模型','豆包模型目录条目数')
  );
  const badge = db.skip?'<span class="badge warn">'+esc(db.skip)+'</span>':'<span class="badge ok">在链路</span>';
  const curModel = db.model||'';
  const dbName=(id)=>{const m=models.find(x=>String(x.id)===String(id));return m?(m.display_name||m.id):id;};
  if (lastModelState.dbModel !== curModel || lastModelState.dbModels !== models.length || lastModelState.dbModelsHash !== wbHash(models)) {
    lastModelState.dbModel = curModel; lastModelState.dbModels = models.length; lastModelState.dbModelsHash = wbHash(models);
    el.innerHTML=''
      +'<div class="card-head">'+ICON.doubao+'<h2>豆包</h2>'+badge+'</div>'
      +'<div class="bignum"><span class="n" id="dbTotal">'+fmt(total)+'</span><span class="u">积分 · 当前可用 · '+logged+' 个号</span></div>'
      +'<div id="dbMetrics">'+mHtml+'</div>'
      +'<div class="muted" style="margin:12px 0 2px">账号槽</div>'
      +'<div id="dbRows">'+rows+'</div>'
      +'<div class="field"><label>模型</label><select id="dbModel">'
      +models.map(m=>'<option value="'+esc(m.id)+'" '+(String(m.id)===String(curModel)?'selected':'')+'>'+esc(m.display_name||m.id)+' ('+esc(m.id)+')</option>').join('')
      +'</select><button class="btn primary" id="dbApply">切换</button></div>'
      +'<div class="muted" id="dbCur" style="margin-top:6px">当前使用 <span class="mono">'+esc(dbName(curModel))+'</span> <span class="mono">('+esc(curModel)+')</span> · 豆包按积分扣费，不公开各模型倍率</div>';
    const b=document.getElementById('dbApply');
    if (b) b.onclick=async()=>{
      const model=document.getElementById('dbModel').value;
      b.disabled=true; b.textContent='切换中…';
      const r=await post('/admin/model',{provider:'doubao',model});
      if (r&&r.ok){
        lastModelState.dbModel=model;
        const c=document.getElementById('dbCur');
        if(c) c.innerHTML='当前使用 <span class="mono">'+esc(dbName(model))+'</span> <span class="mono">('+esc(model)+')</span> · 豆包按积分扣费，不公开各模型倍率';
        b.textContent='已切换'; b.disabled=false;
      } else { b.textContent='失败'; b.disabled=false; }
      load();
    };
  } else {
    const t=document.getElementById('dbTotal'); if(t) t.textContent=fmt(total);
    const mEl=document.getElementById('dbMetrics'); if(mEl) mEl.innerHTML=mHtml;
    const r=document.getElementById('dbRows'); if(r) r.innerHTML=rows;
    const c=document.getElementById('dbCur'); if(c) c.innerHTML='当前使用 <span class="mono">'+esc(dbName(curModel))+'</span> <span class="mono">('+esc(curModel)+')</span> · 豆包按积分扣费，不公开各模型倍率';
    const bd=el.querySelector('.card-head .badge'); if(bd) bd.outerHTML=badge;
  }
}

function renderLoomy(lm, d){
  const el=document.getElementById('c-loomy'); if(!el) return;
  const acc=(d.loomy&&d.loomy.accounts)||[];
  const models=(d.loomy&&d.loomy.models)||[];
  const total=acc.reduce((a,x)=>a+(x.permanent||0)+(x.daily||0),0);
  const dailyTotal=acc.reduce((a,x)=>a+(x.daily||0),0);
  const permTotal=acc.reduce((a,x)=>a+(x.permanent||0),0);
  const signed=acc.filter(a=>((a.dailyCheckIn||{}).status==='claimed')).length;
  let rows='';
  acc.forEach(a=>{
    const ci=a.dailyCheckIn||{};
    const checked = ci.status==='claimed';
    const k=String(a.userId||a.phone||'');
    rows+='<div class="row"><span class="grow mono">'+esc(a.phone||a.userId||'')+'</span>'
      +'<span class="val">可用 <b>'+fmt((a.permanent||0)+(a.daily||0))+'</b><span class="muted"> · 今日 '+fmt(a.daily)+' · 永久 '+fmt(a.permanent)+'</span></span>'
      +'<span class="badge '+(checked?'ok':'warn')+'">'+(checked?'已签':'待签')+'</span>'
      +delBtn('loomy', k, a.phone||a.userId||'')+'</div>';
  });
  if(!acc.length) rows+='<div class="muted">暂无账号</div>';
  const mHtml = metrics(
    metric(fmt(total),'当前可用','永久积分 + 今日积分', total>0?'good':''),
    metric(fmt(dailyTotal),'今日积分','每日签到发放，次日清零'),
    metric(fmt(permTotal),'永久积分','不随每日签到清零'),
    metric(signed+' / '+acc.length,'今日签到','已领取每日积分的账号数', signed===acc.length&&acc.length?'good':'')
  );
  const badge = lm.skip?'<span class="badge warn">'+esc(lm.skip)+'</span>':'<span class="badge ok">在链路</span>';
  const curModel = lm.model||'';
  if (lastModelState.lmModel !== curModel || lastModelState.lmModels !== models.length || lastModelState.lmModelsHash !== wbHash(models)) {
    lastModelState.lmModel = curModel; lastModelState.lmModels = models.length; lastModelState.lmModelsHash = wbHash(models);
    el.innerHTML=''
      +'<div class="card-head">'+ICON.loomy+'<h2>Loomy</h2>'+badge+'</div>'
      +'<div class="bignum"><span class="n" id="lmTotal">'+fmt(total)+'</span><span class="u">积分 · 当前可用 · '+acc.length+' 个号</span></div>'
      +'<div id="lmMetrics">'+mHtml+'</div>'
      +'<div class="muted" style="margin:12px 0 2px">账号</div>'
      +'<div id="lmRows">'+rows+'</div>'
      +'<div class="field"><label>模型</label><select id="lmModel">'
      +models.map(m=>'<option value="'+esc(m.id)+'" '+(m.id===curModel?'selected':'')+'>'+esc(m.name||m.id)+' (×'+esc(m.multiplier??'-')+')</option>').join('')
      +'</select><button class="btn primary" id="lmApply">切换</button></div>'
      +'<div class="muted" id="lmCur" style="margin-top:6px">当前使用 <span class="mono">'+esc(curModel)+'</span> · 讯飞 Loomy（OpenAI 兼容 /api/v1/chat/completions，积分制）</div>';
    const b=document.getElementById('lmApply');
    if (b) b.onclick=async()=>{
      const model=document.getElementById('lmModel').value;
      b.disabled=true; b.textContent='切换中…';
      const r=await post('/admin/model',{provider:'loomy',model});
      if (r&&r.ok){
        lastModelState.lmModel=model;
        const c=document.getElementById('lmCur');
        if(c) c.innerHTML='当前使用 <span class="mono">'+esc(model)+'</span> · 讯飞 Loomy（OpenAI 兼容 /api/v1/chat/completions，积分制）';
        b.textContent='已切换'; b.disabled=false;
      } else { b.textContent='失败'; b.disabled=false; }
      load();
    };
  } else {
    const t=document.getElementById('lmTotal'); if(t) t.textContent=fmt(total);
    const mEl=document.getElementById('lmMetrics'); if(mEl) mEl.innerHTML=mHtml;
    const r=document.getElementById('lmRows'); if(r) r.innerHTML=rows;
    const c=document.getElementById('lmCur'); if(c) c.innerHTML='当前使用 <span class="mono">'+esc(curModel)+'</span> · 讯飞 Loomy（OpenAI 兼容 /api/v1/chat/completions，积分制）';
    const bd=el.querySelector('.card-head .badge'); if(bd) bd.outerHTML=badge;
  }
}

function renderMinimax(mm, d){
  const el=document.getElementById('c-minimax'); if(!el) return;
  const acc=(d.minimax&&d.minimax.accounts)||[];
  const total=acc.reduce((a,x)=>a+(x.credit||0),0);
  const alive=acc.filter(a=>!(a.expiresAt && new Date(a.expiresAt).getTime() < Date.now())).length;
  let rows='';
  acc.forEach(a=>{
    const closed = a.expiresAt && new Date(a.expiresAt).getTime() < Date.now();
    const k=String(a.uid||a.name||'');
    rows+='<div class="row"><span class="grow mono">'+esc(a.name||a.uid||'')+'</span>'
      +'<span class="val">可用 <b>'+fmt(a.credit===null||a.credit===undefined?'—':Math.round(a.credit*100)/100)+'</b> 积分</span>'
      +'<span class="badge '+(closed?'warn':'ok')+'">'+(closed?'token 过期':'可用')+'</span>'
      +delBtn('minimax', k, a.name||a.uid||'')+'</div>';
  });
  if(!acc.length) rows+='<div class="muted">暂无账号</div>';
  const mHtml = metrics(
    metric(fmt(Math.round(total*100)/100),'当前可用','所有号余额合计', total>0?'good':''),
    metric(acc.length,'账号数','state/minimax-accounts.json 中的号'),
    metric(alive,'token 有效','过期的号会被自动刷新或跳过', alive?'':'soon'),
    metric('+400','每日签到','每日签到发放，积分延迟入账')
  );
  const badge = mm.skip?'<span class="badge warn">'+esc(mm.skip)+'</span>':'<span class="badge ok">在链路</span>';
  const curModel = mm.model||'';
  const models=['MiniMax-M3.1-Flash','MiniMax-M3'];
  // 只在模型变化时重建整卡（否则每 3s 刷新会把用户选中的模型下拉重置）
  if (lastModelState.mmModel !== curModel) {
    lastModelState.mmModel = curModel;
    el.innerHTML=''
      +'<div class="card-head">'+ICON.minimax+'<h2>MiniMax</h2>'+badge+'</div>'
      +'<div class="bignum"><span class="n" id="mmTotal">'+fmt(Math.round(total*100)/100)+'</span><span class="u">积分 · 当前可用 · '+acc.length+' 个号</span></div>'
      +'<div id="mmMetrics">'+mHtml+'</div>'
      +'<div class="muted" style="margin:12px 0 2px">账号</div>'
      +'<div id="mmRows">'+rows+'</div>'
      +'<div class="field"><label>模型</label><select id="mmModel">'
      +models.map(id=>'<option value="'+esc(id)+'" '+(id===curModel?'selected':'')+'>'+esc(id)+'</option>').join('')
      +'</select><button class="btn primary" id="mmApply">切换</button></div>'
      +'<div class="muted" id="mmCur" style="margin-top:6px">当前使用 <span class="mono">'+esc(curModel)+'</span> · MiniMax Code（每日积分，Anthropic 协议）</div>';
    const b=document.getElementById('mmApply');
    if (b) b.onclick=async()=>{
      const model=document.getElementById('mmModel').value;
      b.disabled=true; b.textContent='切换中…';
      const r=await post('/admin/model',{provider:'minimax',model});
      if (r&&r.ok){
        lastModelState.mmModel=model;
        const c=document.getElementById('mmCur');
        if(c) c.innerHTML='当前使用 <span class="mono">'+esc(model)+'</span> · MiniMax Code';
        b.textContent='已切换'; b.disabled=false;
      } else { b.textContent='失败'; b.disabled=false; }
      load();
    };
  } else {
    const t=document.getElementById('mmTotal'); if(t) t.textContent=fmt(Math.round(total*100)/100);
    const mEl=document.getElementById('mmMetrics'); if(mEl) mEl.innerHTML=mHtml;
    const r=document.getElementById('mmRows'); if(r) r.innerHTML=rows;
    const bd=el.querySelector('.card-head .badge'); if(bd) bd.outerHTML=badge;
  }
}

function renderApikey(main, d){
  const el=document.getElementById('c-apikey'); if(!el) return;
  const list=(d.apikey&&d.apikey.length)?d.apikey:[];
  if (!window._akDirty) window._akDirty={};
  if (!window._akModels) window._akModels={};
  if (!window._akTest) window._akTest={};
  // 用户正在输入时不重建卡片（否则 3s 轮询会丢焦点）
  if (el.dataset.built==='1' && el.contains(document.activeElement)) return;
  let html='<div class="card-head">'+ICON.ginka+'<h2>付费兜底</h2><span class="badge">'+(list.filter(x=>x.hasKey).length?list.filter(x=>x.hasKey).length+' 已填':'未填')+'</span></div>'
    +'<div class="muted" style="margin-bottom:10px">pool-main 链尾的兜底槽。填 Anthropic 兼容端点（baseUrl 写前缀、不含 /v1/messages，如 https://api.deepseek.com/anthropic），保存后热加载生效；「拉模型」从上游 /v1/models 取目录，「测试」发一次 max_tokens=1 的真实请求。</div>';
  list.forEach(a=>{
    const dirty=window._akDirty[a.name]||{};
    const test=window._akTest[a.name];
    const models=window._akModels[a.name];
    const curModel=(dirty.model!==undefined?dirty.model:a.model)||'';
    const st=test ? '<span class="status '+(test.ok?'ok':'bad')+'" title="'+esc(test.detail||'')+'">'+esc((test.ok?(test.ms?('连通 '+test.ms+'ms'):'已保存'):(test.detail||'失败')).slice(0,28))+'</span>' : '';
    let modelCtl;
    if (models && models.length) {
      modelCtl='<select id="akModelSel-'+a.name+'">'+models.map(m=>'<option value="'+esc(m.id)+'" '+(String(m.id)===String(curModel)?'selected':'')+'>'+esc(m.display_name||m.id)+' ('+esc(m.id)+')</option>').join('')+'</select>';
    } else {
      modelCtl='<input class="inp" id="akModel-'+a.name+'" value="'+esc(curModel)+'" placeholder="模型 id，如 deepseek-flash">';
    }
    html+='<div class="card" style="margin-bottom:10px;padding:12px 14px" data-ak="'+esc(a.name)+'">'
      +'<div class="card-head" style="margin-bottom:8px"><h2 style="font-size:13px">'+esc(a.name)+'</h2>'+(a.hasKey?'<span class="badge ok">已保存 '+esc(a.keyMask)+'</span>':'<span class="badge warn">未填</span>')+st+'<button class="row-del" data-rm="paid" data-key="'+esc(a.name)+'" data-label="'+esc(a.name)+'" title="删除该付费槽位">删除槽位</button></div>'
      +'<div class="field"><label>baseUrl</label><input class="inp" id="akBase-'+a.name+'" value="'+esc(dirty.baseUrl!==undefined?dirty.baseUrl:a.baseUrl)+'" placeholder="https://api.deepseek.com/anthropic"></div>'
      +'<div class="field"><label>apiKey</label><input class="inp" id="akKey-'+a.name+'" type="password" value="'+esc(dirty.apiKey!==undefined?dirty.apiKey:'')+'" placeholder="'+(a.hasKey?'已保存，留空不修改：'+a.keyMask:'sk-…')+'"></div>'
      +'<div class="field"><label>model</label><span id="akModelWrap-'+a.name+'" style="flex:1;display:flex;min-width:0">'+modelCtl+'</span></div>'
      +'<div style="display:flex;gap:8px;margin-top:8px;flex-wrap:wrap">'
      +'<button class="btn" id="akModels-'+a.name+'">拉模型</button>'
      +'<button class="btn" id="akTest-'+a.name+'">测试</button>'
      +'<button class="btn primary" id="akSave-'+a.name+'">保存</button>'
      +'</div></div>';
  });
  if(!list.length) html+='<div class="muted">config.json 里没有 placeholder provider</div>';
  if (el.dataset.state !== html) { el.innerHTML=html; el.dataset.state=html; el.dataset.built='1'; bindApikey(); }
}
function akRead(name){
  const g=(id)=>document.getElementById(id);
  const base=(g('akBase-'+name)||{}).value||'';
  const key=(g('akKey-'+name)||{}).value||'';
  const sel=g('akModelSel-'+name);
  const inp=g('akModel-'+name);
  const model=sel?sel.value:(inp?inp.value:'');
  return { baseUrl:base.trim(), apiKey:key.trim(), model:model.trim() };
}
function akMarkDirty(name){
  const v=akRead(name);
  window._akDirty[name]={baseUrl:v.baseUrl, apiKey:v.apiKey, model:v.model};
}
function akSetStatus(name, test){
  window._akTest[name]=test;
  const wrap=document.getElementById('akTest-'+name);
  if (!wrap) return;
  const card=wrap.closest('[data-ak]');
  const head=card&&card.querySelector('.card-head');
  if (!head) return;
  let st=head.querySelector('.status');
  if (!st) { st=document.createElement('span'); st.className='status'; head.appendChild(st); }
  st.className='status '+(test.ok?'ok':'bad');
  st.title=test.detail||'';
  st.textContent=(test.ok?(test.ms?('连通 '+test.ms+'ms'):'已保存'):(test.detail||'失败')).slice(0,28);
}
function akSetModels(name, models){
  window._akModels[name]=models;
  const wrap=document.getElementById('akModelWrap-'+name);
  if (!wrap) return;
  if (models && models.length) {
    const cur=(window._akDirty[name]&&window._akDirty[name].model)||'';
    wrap.innerHTML='<select id="akModelSel-'+name+'">'+models.map(m=>'<option value="'+esc(m.id)+'" '+(String(m.id)===String(cur)?'selected':'')+'>'+esc(m.display_name||m.id)+' ('+esc(m.id)+')</option>').join('')+'</select>';
    const sel=document.getElementById('akModelSel-'+name);
    if (sel) sel.onchange=()=>akMarkDirty(name);
  }
}
function bindApikey(){
  document.querySelectorAll('#c-apikey [data-ak]').forEach(card=>{
    const name=card.dataset.ak;
    card.querySelectorAll('input').forEach(inp=>inp.oninput=()=>akMarkDirty(name));
    card.querySelectorAll('select').forEach(sel=>sel.onchange=()=>akMarkDirty(name));
    const btn=(id)=>document.getElementById(id);
    const on=(id,fn)=>{ const e=btn(id); if(e) e.onclick=fn; };
    on('akModels-'+name, async()=>{
      const b=btn('akModels-'+name); b.disabled=true; b.textContent='拉取中…';
      const v=akRead(name);
      try {
        const r=await post('/admin/apikey',{provider:name, action:'models', baseUrl:v.baseUrl, apiKey:v.apiKey});
        if (r&&r.ok){ akSetModels(name, r.models||[]); akSetStatus(name,{ok:true, ms:0, detail:'模型 '+(r.models||[]).length+' 个'}); }
        else akSetStatus(name,{ok:false, detail:(r&&r.detail)||'拉模型失败'});
      } catch(e){ akSetStatus(name,{ok:false, detail:String(e&&e.message||e)}); }
      b.disabled=false; b.textContent='拉模型';
    });
    on('akTest-'+name, async()=>{
      const b=btn('akTest-'+name); b.disabled=true; b.textContent='测试中…';
      const v=akRead(name);
      try {
        const r=await post('/admin/apikey',{provider:name, action:'test', baseUrl:v.baseUrl, apiKey:v.apiKey, model:v.model});
        akSetStatus(name,{ok:!!(r&&r.ok), ms:r&&r.ms, detail:(r&&r.detail)||''});
      } catch(e){ akSetStatus(name,{ok:false, detail:String(e&&e.message||e)}); }
      b.disabled=false; b.textContent='测试';
    });
    on('akSave-'+name, async()=>{
      const b=btn('akSave-'+name); b.disabled=true; b.textContent='保存中…';
      const v=akRead(name);
      try {
        const r=await post('/admin/apikey',{provider:name, action:'save', baseUrl:v.baseUrl, apiKey:v.apiKey, model:v.model});
        if (r&&r.ok){ delete window._akDirty[name]; akSetStatus(name,{ok:true, ms:0, detail:'已保存'}); b.textContent='已保存'; b.disabled=false; setTimeout(()=>load(),300); return; }
        akSetStatus(name,{ok:false, detail:(r&&r.error)||'保存失败'});
      } catch(e){ akSetStatus(name,{ok:false, detail:String(e&&e.message||e)}); }
      b.disabled=false; b.textContent='保存';
    });
  });
}
function renderChain(main, d){
  const el=document.getElementById('c-chain'); if(!el) return;
  const pname={ginka_free:'GINKA free',loomy:'Loomy',minimax:'MiniMax',workbuddy:'WorkBuddy',doubao:'豆包',apikey_1:'兜底1',apikey_2:'兜底2'};
  let chain='';
  main.forEach((e,i)=>{
    const st=e.skip?'<span class="badge warn">'+esc(e.skip)+'</span>':'<span class="badge ok">可用</span>';
    chain+='<div class="step'+(e.skip?'':' on')+'"><span class="idx">'+(i+1)+'</span>'
      +'<span class="grow">'+esc(pname[e.provider]||e.provider)+' <span class="mono muted">'+esc(e.model||'')+'</span></span>'
      +(e.window?'<span class="muted mono">'+e.window.join('–')+'</span>':'')+st+'</div>';
    if(i<main.length-1) chain+='<div class="arrow">↓</div>';
  });
  const html='<div class="card-head">'+ICON.route+'<h2>路由链路</h2><span class="badge">pool-main</span></div><div class="chain">'+chain+'</div>';
  if (el.dataset.state !== html) { el.innerHTML=html; el.dataset.state=html; }
}

function renderCheckin(d){
  const el=document.getElementById('c-checkin'); if(!el) return;
  const ck=d.checkin||{};
  // 用实时余额替换签到快照里的 rem_before
  const liveRem = (item)=>{
    if (item.kind==='workbuddy') {
      const a=((d.workbuddy&&d.workbuddy.accounts)||[]).find(x=>String(x.userId)===String(item.key||item.label.replace('WorkBuddy ','')));
      return a ? a.available : null;
    }
    if (item.kind==='doubao') {
      const m=String(item.key||item.label).match(/([0-9]+)/);
      const slot=(d.doubao&&d.doubao.slots||[]).find(x=>String(x.slot)===(m?m[1]:''));
      return slot ? slot.remaining : null;
    }
    if (item.kind==='newapi') {
      return item.balance_site_unit ?? null;
    }
    return null;
  };
  let q='';
  (ck.queue||[]).forEach(item=>{
    const ok=item.ok!==false;
    const rem=liveRem(item);
    q+='<div class="row"><span class="grow">'+esc(item.label)+'</span>'
      +'<span class="val muted">剩 '+fmt(rem!==null&&rem!==undefined?rem:item.rem_before)+'</span>'
      +'<span class="badge '+(ok?'ok':'warn')+'">'+esc(item.skipped||item.msg||(ok?'已签':'失败'))+'</span></div>';
  });
  if(!q) q='<div class="muted">还没有签到记录</div>';
  const badge='<span class="badge '+(ck.at?'ok':'warn')+'">'+(ck.at?'已运行':'未运行')+'</span>';
  const html='<div class="card-head">'+ICON.checkin+'<h2>签到</h2>'+badge+'</div>'
    +'<div class="muted" style="margin-bottom:8px">按剩余额度升序：谁的额度少先签谁（剩余为实时值）</div>'
    +'<div>'+q+'</div>'
    +'<div style="margin-top:12px"><button class="btn primary" id="ckBtn">立即签到</button>'
    +(ck.at?'<span class="muted" style="margin-left:10px">上次 '+esc(ck.at.replace('T',' ').slice(0,16))+'</span>':'')+'</div>';
  if (el.dataset.state !== html) {
    el.innerHTML=html;
    el.dataset.state=html;
    const b=document.getElementById('ckBtn');
    if (b) b.onclick=async()=>{ b.disabled=true; b.textContent='签到中…'; await post('/admin/checkin',{}); load(); };
  }
}

function renderSelfcheck(d){
  const el=document.getElementById('c-selfcheck'); if(!el) return;
  const sc=d.selfcheck||{}; const latest=sc.latest||null;
  const bj=new Date(Date.now()+8*3600*1000);
  const today=bj.getUTCFullYear()+'-'+String(bj.getUTCMonth()+1).padStart(2,'0')+'-'+String(bj.getUTCDate()).padStart(2,'0');
  const doneToday=!!(latest&&latest.day===today);
  const healthy=!!(latest&&latest.ok!==false);
  const badge=!latest ? '<span class="badge warn">未自检</span>'
    : (doneToday ? (healthy?'<span class="badge ok">今日正常</span>':'<span class="badge bad">今日有异常</span>')
                 : '<span class="badge warn">今日未跑'+(sc.due?' · 待补跑':'')+'</span>');
  // 结论 badge（verdict.headline）：ready/degraded/down/unknown
  const vd=latest&&latest.verdict||null;
  const vdCls=vd?({ready:'ok',degraded:'warn',down:'bad',unknown:'warn'}[vd.level]||'warn'):'warn';
  const vdHtml=vd?'<div class="row" style="border-top:0;padding-top:0"><span class="grow"><b>结论</b> '+(vd.usableNow?'可用':'不可用')+' <span class="muted">'+esc(vd.headline||'')+'</span></span><span class="badge '+vdCls+'">'+esc(String(vd.level||'').toUpperCase())+'</span></div>':'';
  let rows='';
  if (latest && Array.isArray(latest.checks)) {
    latest.checks.forEach(c=>{
      const st=c.status||'ok';
      const cls=st==='ok'?'ok':(st==='fail'?'bad':'warn');
      const txt=st==='ok'?'正常':st==='fail'?'失败':st==='warn'?'注意':'跳过';
      const sev=c.severity&&c.severity!=='info'?(' <span class="muted">['+esc(c.severity)+']</span>'):'';
      rows+='<div class="row"><span class="grow">'+esc(c.label||c.id||'')+sev+'</span><span class="val muted">'+esc(c.detail||'')+'</span><span class="badge '+cls+'">'+txt+'</span></div>';
    });
  } else if (latest) {
    rows='<div class="muted">旧版自检结果（无逐项明细），下次自检后显示完整项目</div>';
  } else {
    rows='<div class="muted">还没有自检记录</div>';
  }
  const s=latest&&latest.summary||null;
  const sum=s?(' · 正常 '+(s.ok||0)+' · 注意 '+(s.warn||0)+' · 失败 '+(s.fail||0)+' · 跳过 '+(s.skip||0)
    +((s.blocker||s.major||s.minor)?(' · blocker '+(s.blocker||0)+' · major '+(s.major||0)+' · minor '+(s.minor||0)):'')):'';
  const repNames={'reset-cooldown':'清除过期冷却','clear-exhausted':'清除误标耗尽','run-checkin':'重跑签到','refresh-tokens':'刷新临期 token','restart-downstream':'拉起本机下游'};
  const reps=latest&&Array.isArray(latest.repairs)?latest.repairs:[];
  let repHtml='';
  if (reps.length) {
    const okN=reps.filter(r=>r.ok).length;
    repHtml='<div style="margin-top:10px"><div class="muted">本次自修 '+okN+'/'+reps.length+' 成功</div>'
      +reps.map(r=>'<div class="row"><span class="grow">'+esc(repNames[r.action]||r.action||'自修')+' <span class="muted">'+esc(r.id||'')+'</span></span><span class="val muted">'+esc(r.detail||'')+'</span><span class="badge '+(r.ok?'ok':'warn')+'">'+(r.ok?'已修复':'未修复')+'</span></div>').join('')
      +'</div>';
  }
  // AI 自修区（独立盒子 + dataset.sig 幂等，避免 3s 轮询抹掉确认态）
  const repairHtml='<div id="repairBox" style="margin-top:12px"></div>';
  const html='<div class="card-head">'+ICON.checkin+'<h2>每日自检</h2>'+badge+'</div>'
    +'<div class="muted" style="margin-bottom:8px">每天北京时间 08:30 后自动全量体检一次（配置 / 路由 / 下游 / 主机 / 账号 / 上游探活 / 端到端），发现问题会自动尝试自修（清过期冷却 / 清误标耗尽 / 重跑签到 / 刷新临期 token / 拉起本机下游），残留 major/blocker 故障会交给池内 LLM 诊断（状态类自动、配置类需批准），错过时刻会补跑'
    +(latest&&latest.at?' · 上次 '+esc(String(latest.at).replace('T',' ').slice(0,16)):'')+sum+'</div>'
    +vdHtml
    +'<div>'+rows+'</div>'
    +repHtml
    +repairHtml
    +'<div style="margin-top:12px"><button class="btn primary" id="scBtn">立即自检</button></div>';
  if (el.dataset.state !== html) {
    el.innerHTML=html; el.dataset.state=html;
    const b=document.getElementById('scBtn');
    if (b) b.onclick=async()=>{ b.disabled=true; b.textContent='自检中…'; try{ await post('/admin/selfcheck',{}); }catch(e){} load(); };
  }
  renderRepairBox(sc);
}

// AI 自修区：待批准提议 / 已应用（回滚）/ 最近一次诊断状态
window._repairConfirming=window._repairConfirming||null;
window._repairBusy=window._repairBusy||{};
function renderRepairBox(sc){
  const box=document.getElementById('repairBox'); if(!box) return;
  const rp=sc&&sc.repair||null;
  const latest=sc&&sc.latest||null;
  const lastRepair=latest&&latest.repair||null;
  const pending=(rp&&rp.pending)||[];
  const applied=(rp&&rp.applied)||[];
  const failed=(rp&&rp.failed)||[];
  const quota=(rp&&rp.quota)||null;
  const confirming=window._repairConfirming;
  const sig=JSON.stringify({pending:pending.map(p=>p.id+p.status+p.kind),applied:applied.map(p=>p.id+p.kind),failed:failed.map(p=>p.id+p.result),q:quota,conf:confirming,busy:Object.keys(window._repairBusy),last:lastRepair&&(lastRepair.status+(lastRepair.fingerprint||''))});
  if (box.dataset.sig===sig) return; // 幂等：不变则不重建，按钮状态不会被轮询抹掉
  box.dataset.sig=sig;
  const stNames={diagnosed:'已诊断',not_needed:'无需诊断',skipped:'已跳过',parse_failed:'模型回复无法解析',unavailable:'AI 不可用',error:'出错',disabled:'已关闭（config.selfcheck.repair.enabled=false）'};
  let lastHtml='';
  if (lastRepair) {
    const auto=lastRepair.autoActions||[];
    const reasonTxt=lastRepair.reason?(' · '+esc(String(lastRepair.reason).slice(0,lastRepair.status==='parse_failed'?80:160))+(String(lastRepair.reason).length>160?'…':'')):'';
    lastHtml='<div class="muted" style="margin-bottom:6px">最近诊断：'+esc(stNames[lastRepair.status]||lastRepair.status||'')+reasonTxt
      +(auto.length?(' · 自动动作 '+auto.filter(a=>a.ok).length+'/'+auto.length+' 成功'):'')
      +(lastRepair.needsHuman?' · 需人工处理（白名单里没有能直接修这类故障的动作）':'')+'</div>';
  }
  let quotaHtml='';
  if (quota) quotaHtml='<span class="muted">今日诊断 '+fmt(quota.diagnoses)+'/'+fmt(quota.max)+' · 配置批准 '+fmt(quota.configApproved)+'/'+fmt(quota.maxConfigApproved)+'</span>';
  let pendHtml='';
  if (pending.length) {
    const isState = p => (p.kind || 'config') === 'state';
    const what = isState(p) ? '状态动作（点了就执行）' : '配置提议（写入 config.json）';
    pendHtml='<div style="margin-top:6px"><div class="muted">待确认 '+'('+pending.length+')'+'</div>'
      +pending.map(p=>{
        const act=esc(JSON.stringify(p.action));
        const conf=p.confidence!=null?(' · 置信度 '+Number(p.confidence).toFixed(2)):'';
        const isConf=confirming===p.id;
        const btn=isConf
          ? '<button class="btn danger" data-rp-act="confirm" data-rp-id="'+esc(p.id)+'">'+(isState(p)?'确认执行该动作':'确认写入 config.json')+'</button> <button class="btn" data-rp-act="cancel" data-rp-id="'+esc(p.id)+'">取消</button>'
          : '<button class="btn primary" data-rp-act="approve" data-rp-id="'+esc(p.id)+'">'+(isState(p)?'执行':'批准')+'</button> <button class="btn" data-rp-act="reject" data-rp-id="'+esc(p.id)+'">'+(isState(p)?'放弃':'拒绝')+'</button>';
        return '<div class="row"><span class="grow"><span class="mono">'+act+'</span> <span class="muted">'+esc(p.rationale||'')+conf+'</span></span><span class="val" style="display:flex;gap:6px">'+btn+'</span></div>';
      }).join('')
      +'</div>';
  }
  let appHtml='';
  if (applied.length) {
    appHtml='<div style="margin-top:6px"><div class="muted">已应用</div>'
      +applied.map(p=>'<div class="row"><span class="grow"><span class="mono">'+esc((p.kind==='state'?'[状态] ':'')+JSON.stringify(p.action))+'</span> <span class="muted">'+esc(String(p.appliedAt||'').replace('T',' ').slice(0,16))+'</span></span><span class="val">'+((p.kind||'config')==='state'?'':'<button class="btn" data-rp-act="rollback" data-rp-id="'+esc(p.id)+'">回滚</button>')+'</span></div>').join('')
      +'</div>';
  }
  if (failed.length) {
    appHtml+='<div style="margin-top:6px"><div class="muted">已确认但执行失败</div>'
      +failed.map(p=>'<div class="row"><span class="grow"><span class="mono">'+esc((p.kind==='state'?'[状态] ':'')+JSON.stringify(p.action))+'</span> <span class="muted">'+esc(String(p.result||'').slice(0,160))+'</span></span></div>').join('')
      +'</div>';
  }
  box.innerHTML=(lastHtml||quotaHtml)
    ? ('<div class="card-head" style="margin-bottom:6px"><h2 style="font-size:13px">AI 自修</h2>'+quotaHtml+'</div>'+lastHtml+pendHtml+appHtml)
    : '';
  if (!box.dataset.bound) {
    box.dataset.bound='1';
    box.addEventListener('click', async (e)=>{
      const t=e.target.closest('[data-rp-act]'); if(!t) return;
      const act=t.dataset.rpAct; const id=t.dataset.rpId;
      if (act==='approve') { window._repairConfirming=id; renderRepairBox(window._lastUiData&&window._lastUiData.selfcheck?window._lastUiData.selfcheck:{latest:null,repair:null}); return; }
      if (act==='cancel') { window._repairConfirming=null; renderRepairBox(window._lastUiData&&window._lastUiData.selfcheck?window._lastUiData.selfcheck:{latest:null,repair:null}); return; }
      if (window._repairBusy[id]) return;
      window._repairBusy[id]=1; t.disabled=true;
      try {
        if (act==='confirm' || act==='reject') await post('/admin/repair/decide',{id, decision: act==='confirm'?'approve':'reject'});
        else if (act==='rollback') await post('/admin/repair/rollback',{id});
      } catch(e){}
      window._repairConfirming=null; delete window._repairBusy[id];
      load();
    });
  }
}

let renderSeq=0;
async function load(){
  const seq=++renderSeq;
  if(!KEY){
    const root=document.getElementById('root');
    if(root && !document.getElementById('keyInput')){
      root.innerHTML='<div class="card"><div class="card-head"><h2>需要访问密钥</h2></div>'
        +'<div class="muted" style="margin-bottom:10px">输入 poolApiKey 解锁管理页（只保存在本机浏览器 localStorage）；也可在地址后追加 <span class="mono">?key=…</span>。</div>'
        +'<div class="field"><input id="keyInput" type="password" placeholder="poolApiKey" autocomplete="off" style="min-width:260px">'
        +'<button class="btn primary" id="keyGo">进入</button></div></div>';
      const go=document.getElementById('keyGo');
      const inp=document.getElementById('keyInput');
      if(go) go.onclick=submitKey;
      if(inp) inp.onkeydown=(e)=>{ if(e.key==='Enter') submitKey(); };
    }
    return;
  }
  try {
    const r=await fetch('/ui-data',{headers:{'x-api-key':KEY}});
    if(r.status===401){ // key 失效：清掉本地 key，显示输入表单
      KEY=''; try{localStorage.removeItem('creditHubKey');}catch(e){} updateKeyHint();
      const root=document.getElementById('root'); if(root) root.innerHTML='';
      return;
    }
    const d=await r.json();
    if (seq!==renderSeq) return; // 已有更新的轮询先返回，丢弃过期响应
    window._lastUiData=d;
    if (!document.getElementById('c-ginka')) skeleton();
    renderAll(d);
  } catch(e) { /* 静默；下个周期重试 */ }
}

/** 只切标签显示，不等待网络——标签页切换立即生效 */
function applyTab(){
  for (const [k,id] of [['ginka','c-ginka'],['loomy','c-loomy'],['minimax','c-minimax'],['workbuddy','c-workbuddy'],['doubao','c-doubao'],['apikey','c-apikey'],['checkin','c-checkin'],['selfcheck','c-selfcheck']]) {
    const el=document.getElementById(id);
    if (el) el.style.display = (activeTab==='all'||activeTab===k) ? '' : 'none';
  }
  const cchain=document.getElementById('c-chain');
  if (cchain) cchain.style.display = (activeTab==='all'||activeTab==='checkin') ? '' : 'none';
}

renderNav();
skeleton();
load();
setInterval(load, 3000);

/* ======================= 顶部全局概览条 ======================= */
function ovChip(tab, label, val, title){
  return '<button class="ov-item" data-ovtab="'+tab+'"'+(title?' title="'+esc(title)+'"':'')+'><span class="ov-label">'+esc(label)+'</span><span class="ov-val">'+esc(val)+'</span></button>';
}
function renderOverview(d){
  const el=document.getElementById('overview'); if(!el) return;
  const wb=(d.workbuddy&&d.workbuddy.accounts)||[];
  const lm=(d.loomy&&d.loomy.accounts)||[];
  const mm=(d.minimax&&d.minimax.accounts)||[];
  const db=(d.doubao&&d.doubao.slots)||[];
  const dbOn=db.filter(s=>s.loggedIn).length;
  const main=(d.routes&&d.routes['pool-main'])||[];
  const cur=main.find(e=>!e.skip)||null;
  const gk=main.find(e=>e.provider==='ginka_free')||{};
  const gkText=d.ginkaExhaustedToday?'今日耗尽':(gk.skip==='outside_window'?'时段外':(gk.skip?'待机':'可用'));
  let html='';
  html+=ovChip('loomy','Loomy', lm.length+' 号','Loomy 每日积分账号');
  html+=ovChip('minimax','MiniMax', mm.length+' 号','MiniMax 每日积分账号');
  html+=ovChip('workbuddy','WorkBuddy', wb.length+' 号','CodeBuddy OAuth 账号');
  html+=ovChip('doubao','豆包', dbOn+'/'+db.length+' 槽','已登录 / 账号槽总数');
  html+=ovChip('ginka','GINKA free', gkText, 'GINKA 免费池（08:30-23:00）');
  html+='<div class="ov-item ov-cur" title="链路里第一个当前可用的源"><span class="ov-label">当前主力</span><span class="ov-val">'+esc(cur?cur.provider:'无可用源')+'</span></div>';
  html+='<button class="btn primary ov-add" id="ovAdd">添加账号</button>';
  el.innerHTML=html;
  el.querySelectorAll('[data-ovtab]').forEach(b=>{ b.onclick=()=>{ activeTab=b.dataset.ovtab; renderNav(); applyTab(); load(); }; });
  const add=document.getElementById('ovAdd'); if(add) add.onclick=()=>openAcct();
}

/* ======================= 添加账号 / 账号管理（弹窗） ======================= */
const ACCT_SOURCES=[
  {id:'minimax',label:'MiniMax',desc:'设备码授权',links:[
    {t:'官网',url:'https://code.minimax.cn/'},
    {t:'账号页',url:'https://account.minimax.cn/'},
    {t:'控制台',url:'https://agent.minimax.cn/'}
  ]},
  {id:'loomy',label:'Loomy',desc:'短信 / 微信扫码',links:[
    {t:'Loomy 官网',url:'https://loomy.xunfei.cn/'},
    {t:'登录页',url:'https://loomy.xunfei.cn/login'},
    {t:'控制台',url:'https://loomy.xunfei.cn/workspace'}
  ]},
  {id:'doubao',label:'豆包',desc:'App 扫码',links:[
    {t:'豆包官网',url:'https://www.doubao.com/'},
    {t:'账号页',url:'https://accounts.doubao.com/'},
    {t:'订阅管理',url:'https://www.doubao.com/alice/commerce/sale/subscription/overview/'}
  ]},
  {id:'workbuddy',label:'WorkBuddy',desc:'OAuth 授权',links:[
    {t:'CodeBuddy 官网',url:'https://www.codebuddy.cn/'},
    {t:'国际站',url:'https://www.codebuddy.ai/'},
    {t:'额度管理',url:'https://www.codebuddy.cn/v2/billing/meter/'}
  ]},
  {id:'ginka',label:'GINKA free',desc:'API Key',links:[
    {t:'GINKA API',url:'https://api.ginka.cloud/'}
  ]},
  {id:'paid',label:'付费兜底',desc:'baseUrl + Key',links:[
    {t:'DeepSeek',url:'https://platform.deepseek.com/'},
    {t:'OpenRouter',url:'https://openrouter.ai/'},
    {t:'Anthropic',url:'https://console.anthropic.com/'}
  ]}
];
let acctSrc='minimax';
let acctData=null;
let acctTimer=null;
let acctSess={};

function acctStatus(msg, cls){
  const el=document.getElementById('acctStatus'); if(!el) return;
  el.className='acct-status'+(cls?' '+cls:''); el.textContent=msg||'';
}
function acctStopPoll(){ if(acctTimer){ clearInterval(acctTimer); acctTimer=null; } }
function openAcct(src){
  acctSrc=src||acctSrc; acctStopPoll();
  const mask=document.getElementById('acctMask'); if(!mask) return;
  mask.hidden=false; document.body.classList.add('modal-open');
  acctRender(); acctRefresh();
}
function closeAcct(){
  acctStopPoll(); acctSess={};
  const mask=document.getElementById('acctMask'); if(mask) mask.hidden=true;
  document.body.classList.remove('modal-open');
}
async function acctRefresh(){
  try{
    const r=await fetch('/admin/account/list',{headers:{'x-api-key':KEY}});
    if(r.status===401){ acctStatus('访问密钥无效','bad'); return; }
    acctData=await r.json();
  }catch(e){ /* 保留上次数据 */ }
  acctRenderExisting();
}
function acctRender(){
  const tabs=document.getElementById('acctSrcTabs');
  if(tabs){
    tabs.innerHTML=ACCT_SOURCES.map(s=>'<button class="src-tab'+(s.id===acctSrc?' active':'')+'" data-src="'+s.id+'"><span>'+esc(s.label)+'</span><small>'+esc(s.desc)+'</small></button>').join('');
    tabs.querySelectorAll('.src-tab').forEach(b=>{ b.onclick=()=>{ acctStopPoll(); acctSrc=b.dataset.src; acctRender(); }; });
  }
  const pane=document.getElementById('acctSrcPane');
  if(pane){ pane.innerHTML=acctPaneHtml()+acctLinksHtml(); acctBindPane(); }
  acctRenderExisting();
}
/** 当前源的官方入口链接（各家官网 / 登录页 / 控制台），新标签打开 */
function acctLinksHtml(){
  const s=ACCT_SOURCES.find(x=>x.id===acctSrc);
  if(!s||!s.links||!s.links.length) return '';
  return '<div class="acct-links"><span class="muted">相关链接</span>'
    +s.links.map(l=>'<a class="acct-link" href="'+esc(l.url)+'" target="_blank" rel="noopener noreferrer">'+esc(l.t)+' ↗</a>').join('')
    +'</div>';
}
function acctPaneHtml(){
  const st='<div class="acct-status" id="acctStatus"></div>';
  if(acctSrc==='minimax'){
    return '<div class="muted">MiniMax 用设备码授权：点下面拿授权链接，在浏览器里登录授权，完成后自动入池（按余额选号）。</div>'
      +'<div class="acct-actions"><button class="btn primary" id="mmStart">获取授权链接</button></div><div id="mmBox"></div>'+st;
  }
  if(acctSrc==='loomy'){
    return '<div class="acct-sub"><h3>短信验证码</h3>'
      +'<div class="acct-inline"><input class="inp" id="lyPhone" placeholder="手机号" maxlength="11" autocomplete="off"><button class="btn" id="lySend">发送验证码</button></div>'
      +'<div class="acct-inline"><input class="inp" id="lyCode" placeholder="短信验证码" maxlength="8" autocomplete="off"><button class="btn primary" id="lyLogin">登录并添加</button></div></div>'
      +'<div class="acct-sub"><h3>微信扫码</h3><div class="acct-actions"><button class="btn" id="lyWxStart">生成微信扫码链接</button></div><div id="lyWxBox"></div>'
      +'<div class="acct-inline"><input class="inp" id="lyCallback" placeholder="粘贴微信登录完成后的完整回调地址"><button class="btn primary" id="lyWxDone">完成添加</button></div></div>'+st;
  }
  if(acctSrc==='doubao'){
    const slots=(acctData&&Array.isArray(acctData.doubao)&&acctData.doubao.length)?acctData.doubao:[{slot:1,loggedIn:false},{slot:2,loggedIn:false},{slot:3,loggedIn:false}];
    const opts=slots.map(s=>'<option value="'+s.slot+'">slot '+s.slot+(s.loggedIn?'（已登录）':'')+'</option>').join('');
    return '<div class="muted">豆包账号由 doubao-proxy 的账号槽持有：选一个槽取二维码，用豆包 App（或飞书）扫码确认。</div>'
      +'<div class="field"><label>账号槽</label><select id="dbSlot">'+opts+'</select><button class="btn primary" id="dbStart">获取二维码</button></div>'
      +'<div id="dbBox"></div>'+st;
  }
  if(acctSrc==='workbuddy'){
    return '<div class="muted">WorkBuddy（CodeBuddy）用 OAuth 授权：拿授权链接，在浏览器里打开登录，凭证由 workbuddy-api-proxy 落盘。</div>'
      +'<div class="acct-actions"><button class="btn primary" id="wbStart">获取授权链接</button></div><div id="wbBox"></div>'+st;
  }
  if(acctSrc==='ginka'){
    const gk=(acctData&&acctData.ginka)||{};
    return '<div class="muted">GINKA free 只有一个 API Key（config.json 的 providers.ginka_free.apiKey），保存即生效。</div>'
      +'<div class="field"><label>当前</label><span class="mono muted">'+(gk.hasKey?esc(gk.keyMask):'未配置')+'</span></div>'
      +'<div class="field"><label>API Key</label><input class="inp" id="gkKey" type="password" placeholder="sk-..." autocomplete="off"></div>'
      +'<div class="acct-actions"><button class="btn primary" id="gkSave">保存</button>'
      +(gk.hasKey?'<button class="btn danger" id="gkClear">清除 Key</button>':'')+'</div>'+st;
  }
  // paid
  const paidList=(acctData&&acctData.paid)||[];
  const opts='<option value="__new">新建槽位</option>'+paidList.map(p=>'<option value="'+esc(p.name)+'">'+esc(p.name+(p.hasKey?'（已配置）':'（未填 key）'))+'</option>').join('');
  return '<div class="muted">Anthropic 兼容端点：baseUrl 写前缀（不含 /v1/messages），新建的槽会接到链路末尾。</div>'
    +'<div class="field"><label>槽位</label><select id="pdPick">'+opts+'</select></div>'
    +'<div class="field"><label>名字</label><input class="inp" id="pdName" placeholder="留空自动命名 apikey_N" autocomplete="off"></div>'
    +'<div class="field"><label>baseUrl</label><input class="inp" id="pdBase" placeholder="https://api.deepseek.com/anthropic" autocomplete="off"></div>'
    +'<div class="field"><label>apiKey</label><input class="inp" id="pdKey" type="password" placeholder="sk-...（编辑已有槽时留空表示不改）" autocomplete="off"></div>'
    +'<div class="field"><label>model</label><input class="inp" id="pdModel" placeholder="deepseek-chat" autocomplete="off"></div>'
    +'<div class="acct-actions"><button class="btn primary" id="pdSave">保存</button>'
    +'<button class="btn danger" id="pdDelete">删除该槽位</button></div>'+st;
}
function fillPaidInputs(name){
  const set=(id,v)=>{ const el=document.getElementById(id); if(el) el.value=v||''; };
  const slots=(acctData&&acctData.paid)||[];
  const hit=slots.find(p=>p.name===name);
  const nameEl=document.getElementById('pdName');
  const delBtn=document.getElementById('pdDelete');
  if(name==='__new'){
    set('pdName',''); set('pdBase',''); set('pdKey',''); set('pdModel','');
    if(nameEl){ nameEl.disabled=false; nameEl.placeholder='留空自动命名 apikey_N'; }
    if(delBtn) delBtn.disabled=true;
    return;
  }
  if(!hit) return;
  if(nameEl){ nameEl.value=hit.name; nameEl.disabled=true; }
  if(delBtn) delBtn.disabled=false;
  set('pdBase', hit.baseUrl); set('pdModel', hit.model); set('pdKey','');
  const keyEl=document.getElementById('pdKey'); if(keyEl) keyEl.placeholder=hit.hasKey?('已保存 '+hit.keyMask+'，留空表示不改'):'sk-...';
}
function acctBindPane(){
  const on=(id,fn)=>{ const el=document.getElementById(id); if(el) el.onclick=fn; };
  on('mmStart', mmStart);
  on('lySend', loomySend); on('lyLogin', loomyLogin); on('lyWxStart', lyWxStart); on('lyWxDone', lyWxComplete);
  on('dbStart', dbStart);
  on('wbStart', wbStart);
  on('gkSave', gkSave);
  on('gkClear', gkClear);
  on('pdSave', paidSave);
  on('pdDelete', pdDelete);
  const pick=document.getElementById('pdPick');
  if(pick) pick.onchange=()=>fillPaidInputs(pick.value);
  if(pick) fillPaidInputs(pick.value);
}
function acctRenderExisting(){
  const el=document.getElementById('acctExisting'); if(!el) return;
  if(!acctData){ el.innerHTML=''; return; }
  const rows=[];
  let errText='';
  const add=(provider,key,title,sub)=>rows.push('<div class="acct-row"><div class="grow"><b>'+esc(title)+'</b>'+(sub?'<span class="muted mono">'+esc(sub)+'</span>':'')+'</div><button class="btn ghost danger" data-rm="'+provider+'" data-key="'+esc(key)+'" data-label="'+esc(title)+'">移除</button></div>');
  if(acctSrc==='minimax') (acctData.minimax||[]).forEach(a=>add('minimax',a.key,a.name||a.uid,a.email||a.uid));
  else if(acctSrc==='loomy') (acctData.loomy||[]).forEach(a=>add('loomy',a.key,a.phone||a.userId,a.userId));
  else if(acctSrc==='workbuddy'){
    if(acctData.workbuddyError) errText='下游 WorkBuddy 不可达：'+acctData.workbuddyError;
    (acctData.workbuddy||[]).forEach(a=>add('workbuddy',a.key,a.name||a.userId,a.email||('#'+a.index)));
  }
  else if(acctSrc==='doubao'){
    if(acctData.doubaoError) errText='下游豆包反代不可达：'+acctData.doubaoError;
    (acctData.doubao||[]).forEach(s=>{ if(s.loggedIn) add('doubao',s.key,'slot '+s.slot,s.source||''); });
  }
  else if(acctSrc==='ginka'){
    el.innerHTML='';
    el.onclick=null;
    return;
  }
  else if(acctSrc==='paid'){
    el.innerHTML='';
    return;
  }
  el.innerHTML='<div class="acct-list"><h3>已有账号（'+rows.length+'）</h3>'+(errText?'<div class="muted">'+esc(errText)+'</div>':'')+(rows.length?rows.join(''):(errText?'':'<div class="muted">还没有账号</div>'))+'</div>';
}

/* ---------- MiniMax ---------- */
async function mmStart(){
  acctStatus('正在获取 MiniMax 授权链接…');
  let r; try { r=await post('/admin/account/minimax/start',{}); } catch(e){ acctStatus('请求失败：'+e.message,'bad'); return; }
  if(!r.ok){ acctStatus(r.error||'启动失败','bad'); return; }
  acctSess.minimax=r;
  const box=document.getElementById('mmBox');
  if(box){
    box.innerHTML='<div class="acct-kv"><span>授权链接</span><a class="mono" href="'+esc(r.url)+'" target="_blank" rel="noopener">'+esc(r.url)+'</a></div>'
      +(r.userCode?'<div class="acct-kv"><span>用户码</span><b class="mono">'+esc(r.userCode)+'</b></div>':'')
      +'<div class="muted">链接 '+Math.round((r.expiresIn||300)/60)+' 分钟内有效；在浏览器里完成登录授权后这里会自动入池。</div>';
  }
  acctStatus('等待授权…');
  acctStopPoll();
  acctTimer=setInterval(async()=>{
    const s=acctSess.minimax; if(!s){ acctStopPoll(); return; }
    let p; try { p=await post('/admin/account/minimax/poll',{sessionId:s.sessionId}); } catch(e){ return; }
    if(p.ok && p.status==='ok'){ acctStopPoll(); acctSess.minimax=null; acctStatus('已添加 MiniMax 账号 '+((p.account&&(p.account.name||p.account.uid))||''),'ok'); acctRefresh(); load(); }
    else if(!p.ok){ acctStopPoll(); acctStatus(p.error||'授权失败','bad'); }
  }, 3000);
}

/* ---------- Loomy ---------- */
async function loomySend(){
  const inp=document.getElementById('lyPhone');
  const phone=((inp&&inp.value)||'').trim();
  acctStatus('正在发送验证码…');
  const r=await post('/admin/account/loomy/sms/send',{phone});
  if(!r.ok){ acctStatus(r.error||'发送失败','bad'); return; }
  acctSess.loomy={phone, msgid:r.msgid};
  acctStatus('验证码已发送到 '+r.phone,'ok');
}
async function loomyLogin(){
  const s=acctSess.loomy||{};
  const code=((document.getElementById('lyCode')||{}).value||'').trim();
  if(!s.msgid){ acctStatus('先点「发送验证码」','bad'); return; }
  if(!/^\d{4,8}$/.test(code)){ acctStatus('请填写短信里的验证码','bad'); return; }
  acctStatus('正在登录…');
  const r=await post('/admin/account/loomy/sms/login',{phone:s.phone,code,msgid:s.msgid});
  if(!r.ok){ acctStatus(r.error||'登录失败','bad'); return; }
  acctSess.loomy=null;
  acctStatus('已添加 Loomy 账号 '+((r.account&&(r.account.phone||r.account.userId))||''),'ok');
  acctRefresh(); load();
}
async function lyWxStart(){
  acctStatus('正在生成微信扫码页…');
  const r=await post('/admin/account/loomy/wechat/start',{});
  if(!r.ok){ acctStatus(r.error||'启动失败','bad'); return; }
  const box=document.getElementById('lyWxBox');
  if(box){
    box.innerHTML='<div class="acct-kv"><span>扫码链接</span><a class="mono" href="'+esc(r.url)+'" target="_blank" rel="noopener">'+esc(r.url)+'</a></div>'
      +'<div class="muted">用微信扫码并确认后，把浏览器跳回来的完整地址粘贴到下面（'+(r.expiresIn||600)+' 秒内有效）。</div>';
  }
  acctStatus('等待微信扫码…');
}
async function lyWxComplete(){
  const inp=document.getElementById('lyCallback');
  const url=((inp&&inp.value)||'').trim();
  if(!url){ acctStatus('请粘贴回调地址','bad'); return; }
  acctStatus('正在换取会话…');
  const r=await post('/admin/account/loomy/wechat/complete',{callbackUrl:url});
  if(!r.ok){ acctStatus(r.error||'换票失败','bad'); return; }
  if(inp) inp.value='';
  acctStatus('已添加 Loomy 账号 '+((r.account&&r.account.userId)||''),'ok');
  acctRefresh(); load();
}

/* ---------- 豆包 ---------- */
async function dbStart(){
  const sel=document.getElementById('dbSlot');
  const slot=Number((sel&&sel.value)||1);
  acctStatus('正在获取豆包二维码…');
  const r=await post('/admin/account/doubao/start',{slot});
  if(!r.ok){ acctStatus(r.error||'获取二维码失败','bad'); return; }
  acctSess.doubao={slot, loginId:r.loginId};
  const box=document.getElementById('dbBox');
  if(box){
    box.innerHTML='<div class="qr-wrap"><img class="qr" src="'+esc(r.qrDataUrl)+'" alt="豆包登录二维码"></div>'
      +'<div class="muted">用豆包 App（或飞书）扫码并确认'+(r.expiresAt?('；二维码有效期至 '+esc(new Date(r.expiresAt).toLocaleTimeString('zh-CN'))):'')+'。</div>';
  }
  acctStatus(r.message||'等待扫码…');
  acctStopPoll();
  acctTimer=setInterval(dbPollOnce, 2000);
}
async function dbPollOnce(){
  const s=acctSess.doubao; if(!s){ acctStopPoll(); return; }
  let p; try { p=await post('/admin/account/doubao/poll',{slot:s.slot, loginId:s.loginId}); } catch(e){ return; }
  if(!p.ok){ acctStopPoll(); acctStatus(p.error||'登录失败','bad'); return; }
  if(p.status==='ok'){ acctStopPoll(); acctSess.doubao=null; acctStatus('豆包 slot '+s.slot+' 已登录','ok'); acctRefresh(); load(); return; }
  if(p.status==='expired'){ acctStopPoll(); acctStatus(p.message||'二维码已过期，请重新获取','bad'); return; }
  if(p.status==='verification_required'){ acctStopPoll(); dbShowMfa(s,p); return; }
  acctStatus(p.message||'等待扫码…');
}
function dbShowMfa(s, p){
  const box=document.getElementById('dbBox'); if(!box) return;
  box.insertAdjacentHTML('beforeend',
    '<div class="acct-mfa"><div class="muted">账号触发了短信二次验证'+(p.mobile?('（'+esc(p.mobile)+'）'):'')+'，请输入验证码。</div>'
    +'<div class="acct-inline"><button class="btn" id="dbSmsSend">发送验证码</button><input class="inp" id="dbSmsCode" placeholder="短信验证码" maxlength="8" autocomplete="off"><button class="btn primary" id="dbSmsVerify">提交</button></div></div>');
  const send=document.getElementById('dbSmsSend');
  if(send) send.onclick=async()=>{
    acctStatus('正在发送验证码…');
    const r=await post('/admin/account/doubao/sms/send',{loginId:s.loginId});
    acctStatus(r.ok?(r.message||'验证码已发送'):(r.error||'发送失败'), r.ok?'ok':'bad');
  };
  const verify=document.getElementById('dbSmsVerify');
  if(verify) verify.onclick=async()=>{
    const code=((document.getElementById('dbSmsCode')||{}).value||'').trim();
    if(!code){ acctStatus('请输入验证码','bad'); return; }
    acctStatus('正在校验…');
    const r=await post('/admin/account/doubao/sms/verify',{loginId:s.loginId,code});
    if(r.ok && r.status==='ok'){ acctSess.doubao=null; acctStatus('豆包 slot '+s.slot+' 已登录','ok'); acctRefresh(); load(); return; }
    acctStatus(r.ok?(r.message||'验证码已提交，等待确认'):(r.error||'校验失败'), r.ok?'ok':'bad');
  };
}

/* ---------- WorkBuddy ---------- */
async function wbStart(){
  acctStatus('正在获取 WorkBuddy 授权链接…');
  const r=await post('/admin/account/workbuddy/start',{});
  if(!r.ok){ acctStatus(r.error||'启动失败','bad'); return; }
  acctSess.workbuddy={authState:r.authState};
  const box=document.getElementById('wbBox');
  if(box){
    box.innerHTML='<div class="acct-kv"><span>授权链接</span><a class="mono" href="'+esc(r.authUrl)+'" target="_blank" rel="noopener">'+esc(r.authUrl)+'</a></div>'
      +'<div class="muted">在浏览器里打开链接登录授权，完成后这里会自动入池。</div>';
  }
  acctStatus('等待授权…');
  acctStopPoll();
  acctTimer=setInterval(async()=>{
    const s=acctSess.workbuddy; if(!s){ acctStopPoll(); return; }
    let p; try { p=await post('/admin/account/workbuddy/poll',{authState:s.authState}); } catch(e){ return; }
    if(p.ok && p.status==='ok'){ acctStopPoll(); acctSess.workbuddy=null; acctStatus('已添加 WorkBuddy 账号 '+((p.account&&(p.account.name||p.account.userId))||''),'ok'); acctRefresh(); load(); }
    else if(!p.ok){ acctStopPoll(); acctStatus(p.error||'授权失败','bad'); }
  }, 3000);
}

/* ---------- GINKA free / 付费兜底 ---------- */
async function gkSave(){
  const inp=document.getElementById('gkKey');
  const apiKey=((inp&&inp.value)||'').trim();
  if(!apiKey){ acctStatus('请填写 API Key','bad'); return; }
  const r=await post('/admin/account/ginka/key',{apiKey});
  if(!r.ok){ acctStatus(r.error||'保存失败','bad'); return; }
  if(inp) inp.value='';
  acctStatus('已保存 GINKA free Key（'+r.keyMask+'）','ok');
  acctRefresh(); load();
}
async function gkClear(){
  if(!window.confirm('确定清除 GINKA free 的 API Key？清除后该源会被跳过。')) return;
  acctStatus('正在清除…');
  const r=await post('/admin/account/ginka/clear',{});
  if(!r.ok){ acctStatus(r.error||'清除失败','bad'); return; }
  acctStatus('已清除 GINKA free Key','ok');
  acctRefresh(); load();
}
async function pdDelete(){
  const sel=document.getElementById('pdPick');
  const name=((sel&&sel.value)||'').trim();
  if(!name||name==='__new'){ acctStatus('先在「槽位」里选一个已有槽位','bad'); return; }
  if(!window.confirm('确定删除付费兜底槽 '+name+'？它会同时从路由链路里移除。')) return;
  acctStatus('正在删除…');
  const r=await post('/admin/account/remove',{provider:'paid',key:name});
  if(!r.ok){ acctStatus(r.error||'删除失败','bad'); return; }
  acctStatus('已删除槽位 '+name,'ok');
  acctRefresh(); acctRender(); load();
}
async function paidSave(){
  const name=((document.getElementById('pdName')||{}).value||'').trim();
  const baseUrl=((document.getElementById('pdBase')||{}).value||'').trim();
  const apiKey=((document.getElementById('pdKey')||{}).value||'').trim();
  const model=((document.getElementById('pdModel')||{}).value||'').trim();
  acctStatus('正在保存…');
  const r=await post('/admin/account/paid/save',{provider:name,baseUrl,apiKey,model});
  if(!r.ok){ acctStatus(r.error||'保存失败','bad'); return; }
  acctStatus((r.created?'已新建并接到链路末尾：':'已更新：')+r.provider+'（'+r.keyMask+'）','ok');
  acctRefresh(); load();
}

/* ---------- 弹窗开关 ---------- */
(function(){
  const mask=document.getElementById('acctMask');
  if(mask) mask.addEventListener('click', (e)=>{ if(e.target===mask) closeAcct(); });
  const close=document.getElementById('acctClose');
  if(close) close.onclick=closeAcct;
  const navAdd=document.getElementById('navAdd');
  if(navAdd) navAdd.onclick=()=>openAcct();
  document.addEventListener('keydown', (e)=>{ if(e.key==='Escape' && mask && !mask.hidden) closeAcct(); });
})();
