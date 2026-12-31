#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
credit-hub 统一签到脚本
------------------------
目标：**哪个上游快用完就先签哪个，签满了再轮到下一个**（按剩余额度升序）。
每次运行：
  1. 读各上游剩余额度（WorkBuddy 每账号积分、豆包每账号积分、GINKA free 是否已用尽/是否在窗口）
  2. 按「剩余额度升序」排序待签队列
  3. 逐个签到 —— 「用完/快用完」的先签，签成功（积分已到账）就跳过，不再重复打上游
  4. 结果写入 credit-hub/state/checkin-YYYY-MM-DD.json（页面 /ui 会读它）

不依赖第三方库：只用 Python 标准库。
运行：python checkin.py            （手动）
调度：由 Windows 计划任务 / pool 的 /admin/checkin 触发
"""
import json, os, sys, ssl, socket, subprocess, time as _time, random as _random, urllib.request, urllib.error, urllib.parse
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
STATE_DIR = os.path.join(HERE, 'state')
ACCOUNTS = os.path.join(HERE, 'accounts.json')
WB = 'http://127.0.0.1:3088'
DB = 'http://127.0.0.1:8791'
DOUBAO_CHECKIN = os.path.join(HERE, 'doubao-proxy', 'checkin.mjs')
MINIMAX_WEB_CHECKIN = os.path.join(HERE, 'minimax-web-checkin.mjs')
MINIMAX_WEB_CHECKIN_RESULT = os.path.join(STATE_DIR, 'minimax-web-checkin.json')

SSL_CTX = ssl.create_default_context()
SSL_CTX.check_hostname = False
SSL_CTX.verify_mode = ssl.CERT_NONE


def http(method, url, headers=None, data=None, timeout=25):
    req = urllib.request.Request(url, data=data, method=method)
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=timeout, context=SSL_CTX) as r:
            return r.status, r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode('utf-8', 'replace')
    except Exception as e:
        return 0, str(e)


def j(d):
    try:
        return json.loads(d)
    except Exception:
        return {}


# ---------------- WorkBuddy ----------------
def wb_cookie():
    """免密模式：socket 拿 Set-Cookie（urllib 不透出 Set-Cookie）"""
    try:
        sock = socket.create_connection(('127.0.0.1', 3088), timeout=5)
        body = b'{"username":"admin","encrypted_password":""}'
        req = (b'POST /login HTTP/1.1\r\nHost: 127.0.0.1:3088\r\nContent-Type: application/json\r\n'
               b'Content-Length: ' + str(len(body)).encode() + b'\r\nConnection: close\r\n\r\n' + body)
        sock.sendall(req)
        resp = b''
        while True:
            c = sock.recv(4096)
            if not c:
                break
            resp += c
        sock.close()
        for line in resp.split(b'\r\n'):
            if line.lower().startswith(b'set-cookie:'):
                return line.split(b':', 1)[1].strip().split(b';')[0].decode('utf-8', 'replace')
    except Exception:
        pass
    return ''


def wb_status(cookie):
    st, body = http('GET', WB + '/codebuddyFE/billing/status', {'Cookie': cookie}, None, 30)
    d = j(body)
    return d.get('accounts') or []


def wb_checkin_one(cookie, user_id):
    st, body = http('POST', WB + '/codebuddyFE/billing/checkin', {'Cookie': cookie, 'Content-Type': 'application/json'}, json.dumps({'userId': user_id}).encode(), 40)
    return j(body) or {'raw': body[:200]}


# ---------------- 豆包 ----------------
def doubao_key():
    try:
        return json.load(open(os.path.join(HERE, 'doubao-proxy', 'doubao-config.json'), encoding='utf-8')).get('apiKey', '')
    except Exception:
        return ''


def doubao_balances():
    st, body = http('GET', DB + '/admin/balances', {'x-api-key': doubao_key()}, None, 40)
    d = j(body)
    return d.get('slots') or []


# ---------------- Loomy ----------------
def loomy_accounts():
    for fn in ('loomy-accounts.json', 'loomy-account.json'):
        fp = os.path.join(STATE_DIR, fn)
        if not os.path.exists(fp):
            continue
        try:
            d = json.loads(open(fp, encoding='utf-8').read())
            if isinstance(d, list):
                return [x for x in d if isinstance(x, dict) and x.get('session')]
            if isinstance(d, dict) and d.get('session'):
                return [d]
        except Exception:
            pass
    return []

def loomy_points(session):
    st, body = http('GET', 'https://loomy.xunfei.cn/api/workspace/auth/points-summary',
                    {'token': session, 'accept': 'application/json', 'x-loomy-client': 'loomy-desktop/2.0.0'}, None, 25)
    return j(body).get('data') or {}

def loomy_checkin(session):
    d = loomy_points(session)
    ci = d.get('dailyCheckIn') or {}
    if ci.get('status') == 'claimed':
        return {'ok': True, 'skipped': '今日已签', 'amount': ci.get('amount')}
    if ci.get('status') != 'available':
        return {'ok': True, 'skipped': '无可领活动', 'status': ci.get('status')}
    bd = ci.get('businessDate') or datetime.now().strftime('%Y-%m-%d')
    st, body = http('POST', 'https://loomy.xunfei.cn/api/workspace/points/daily-check-in',
                    {'token': session, 'accept': 'application/json', 'x-loomy-client': 'loomy-desktop/2.0.0',
                     'Content-Type': 'application/json', 'Origin': 'https://loomy.xunfei.cn'},
                    json.dumps({'businessDate': bd}).encode(), 25)
    jj = j(body)
    if jj.get('success'):
        return {'ok': True, 'amount': (jj.get('data') or {}).get('dailyCheckIn', {}).get('amount'), 'msg': '签到成功'}
    return {'ok': False, 'msg': (jj.get('error') or body[:80])}

# ---------------- MiniMax ----------------
# 网页签到（code.minimax.cn）：web 会话存 state/minimax-web-sessions.json，_token 约 40 天有效。
# 请求需带 MD5 动态签名：查询参数 + headers {token, yy, x-signature, x-timestamp}。
WEB_API = "https://code.minimax.cn"
WEB_SESSIONS = os.path.join(STATE_DIR, "minimax-web-sessions.json")

def minimax_accounts():
    p = os.path.join(STATE_DIR, "minimax-accounts.json")
    if not os.path.exists(p):
        return []
    try:
        arr = json.loads(open(p, encoding="utf-8").read())
        return [x for x in arr if isinstance(x, dict) and x.get("accessToken")] if isinstance(arr, list) else []
    except Exception:
        return []

def minimax_membership(token):
    r = urllib.request.Request("https://agent.minimax.cn/matrix/api/v1/commerce/get_membership_info", data=b"{}", method="POST")
    r.add_header("authorization", "Bearer " + token)
    r.add_header("content-type", "application/json")
    r.add_header("accept", "application/json")
    try:
        with urllib.request.urlopen(r, timeout=20, context=SSL_CTX) as resp:
            jj = json.loads(resp.read().decode("utf-8", "replace"))
            sm = jj.get("op_credit_summary") or {}
            return float(sm.get("total_remaining_amount") or jj.get("total_remains_credit") or 0)
    except Exception:
        return None

def _md5(s):
    import hashlib
    return hashlib.md5(s.encode("utf-8")).hexdigest()

def _web_call(sess, method, path, body_obj=None):
    """调 code.minimax.cn 网页接口：带 token/设备信息/yy/x-signature/x-timestamp 签名头。"""
    now_ms = int(_time.time() * 1000)
    unix = now_ms // 1000
    token = sess.get("token", "")
    params = {
        "device_platform": "web", "biz_id": 3, "app_id": "3001", "version_code": "22201",
        "unix": now_ms, "timezone_offset": 28800, "sys_language": "zh", "lang": "zh-CN",
        "uuid": "", "device_id": str(10000000 + _random.randrange(90000000)),
        "os_name": "Windows", "browser_name": "Chrome", "device_memory": 8, "cpu_core_num": 8,
        "browser_language": "zh-CN", "browser_platform": "Win32",
        "user_id": sess.get("realUserId", 0), "screen_width": 1536, "screen_height": 864,
        "token": token, "client": "web",
    }
    qs = urllib.parse.urlencode({k: str(v) for k, v in params.items()})
    full = path + "?" + qs
    body_str = json.dumps(body_obj) if body_obj is not None else ""
    yy = _md5(urllib.parse.quote(full, safe="") + "_" + (body_str or "{}") + _md5(str(now_ms)) + "ooui")
    sig = _md5(str(unix) + "I*7Cf%WZ#S&%1RlZJ&C2" + body_str)
    hdr = {
        "token": token, "yy": yy, "x-timestamp": str(unix), "x-signature": sig,
        "accept": "application/json, text/plain, */*", "content-type": "application/json",
        "origin": "https://code.minimax.cn", "referer": "https://code.minimax.cn/",
    }
    return http(method, WEB_API + full, hdr, body_str.encode("utf-8") if body_str else None, 20)

def _web_today(body):
    jj = j(body)
    days = (jj.get("data") or {}).get("days") or []
    return next((d for d in days if d.get("is_today")), None)

def minimax_web_sessions():
    """返回 {realUserId: session}；文件缺省或损坏时返回 {}。"""
    if not os.path.exists(WEB_SESSIONS):
        return {}
    try:
        arr = json.loads(open(WEB_SESSIONS, encoding="utf-8").read())
        return {str(x.get("realUserId")): x for x in arr if isinstance(x, dict) and x.get("token")}
    except Exception:
        return {}

def _save_web_sessions(by_id):
    """按 realUserId 写回 state/minimax-web-sessions.json。"""
    try:
        arr = list(by_id.values())
        json.dump(arr, open(WEB_SESSIONS, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
        with open(WEB_SESSIONS, 'a', encoding='utf-8') as f:
            f.write('\n')
        return True
    except Exception:
        return False

def _jwt_exp(token):
    """从 JWT payload 取 exp（秒）；解析失败返回 0。"""
    try:
        import base64
        seg = token.split('.')[1]
        seg += '=' * (-len(seg) % 4)
        return int(json.loads(base64.urlsafe_b64decode(seg)).get('exp', 0))
    except Exception:
        return 0

def minimax_renew_sessions(force=False, margin_days=7):
    """web 会话自动续期：_token 临期(<margin_days 天)或 force 时调 /v1/api/user/renewal 换新 token 并写回。
    返回 {realUserId: {'ok': bool, 'expiresAt': str|None, 'msg': str}}。"""
    out = {}
    by_id = minimax_web_sessions()
    if not by_id:
        return out
    now = int(_time.time())
    dirty = False
    for uid, sess in by_id.items():
        exp = _jwt_exp(sess.get('token', ''))
        out[uid] = {'expiresAt': _time.strftime('%Y-%m-%dT%H:%M:%SZ', _time.gmtime(exp)) if exp else None}
        if not force and exp and exp - now > margin_days * 86400:
            out[uid].update(ok=True, renewed=False, msg='未临期，跳过')
            continue
        try:
            st, body = _web_call(sess, 'POST', '/v1/api/user/renewal')
            jj = j(body)
            tok = ((jj.get('data') or {}).get('token') or '').strip()
            if st == 200 and tok and _jwt_exp(tok):
                sess['token'] = tok
                sess['expiresAt'] = _time.strftime('%Y-%m-%dT%H:%M:%SZ', _time.gmtime(_jwt_exp(tok)))
                sess['savedAt'] = datetime.now().isoformat(timespec='seconds')
                dirty = True
                out[uid].update(ok=True, renewed=True, expiresAt=sess['expiresAt'], msg='已续期')
            else:
                out[uid].update(ok=False, renewed=False, msg=f'续期失败 HTTP {st} {str(body)[:80]}（需重新登录 code.minimax.cn）')
        except Exception as e:
            out[uid].update(ok=False, renewed=False, msg=str(e)[:80])
    if dirty:
        _save_web_sessions(by_id)
    return out

def minimax_web_points(sess):
    """网页端查 credit/details，返回免费积分(credit_type=2)剩余合计；失败返回 None。"""
    st, body = _web_call(sess, "GET", "/minimax-cloud/api/v1/credit/details")
    if st != 200:
        return None
    try:
        det = j(body).get("details") or []
        return sum(float(d.get("remaining_amount") or 0) for d in det if str(d.get("credit_type")) == "2")
    except Exception:
        return None


def minimax_web_ui_checkin():
    """跑 minimax-web-checkin.mjs（真实 UI 点签到），返回 {realUserId: result}。
    浏览器不可用/脚本报错时返回 {}（调用方回退到接口路径）。"""
    if not os.path.exists(MINIMAX_WEB_CHECKIN):
        return {}
    try:
        if os.path.exists(MINIMAX_WEB_CHECKIN_RESULT):
            os.remove(MINIMAX_WEB_CHECKIN_RESULT)   # 避免读到上一次的旧结果
        pr = subprocess.run(['node', MINIMAX_WEB_CHECKIN], cwd=HERE,
                            capture_output=True, text=True, encoding='utf-8', timeout=600)
    except Exception as e:
        print(f"  [minimax-web-ui] 运行失败: {str(e)[:120]}")
        return {}
    out = {}
    try:
        with open(MINIMAX_WEB_CHECKIN_RESULT, encoding='utf-8') as f:
            data = json.load(f)
        for r in data.get('results', []):
            if r.get('realUserId'):
                out[str(r['realUserId'])] = r
    except Exception:
        pass
    if not out:
        tail = (pr.stdout or pr.stderr or '').strip().splitlines()
        for ln in tail[-6:]:
            print('  [minimax-web-ui]', ln[:160].encode('utf-8', 'replace').decode('utf-8'))
    return out

def minimax_checkin(acct, ui_results=None):
    """MiniMax 签到：
    1) 若本次已跑过浏览器 UI 签到（ui_results 有结果），直接采用它的结果；
    2) 否则先查 web 会话状态，已签则跳过；未签则调接口 claim 并复查是否真入账；
    3) 无 web 会话时回退 OAuth（agent.minimax.cn）接口。
    """
    uid = str(acct.get("uid"))
    ui_fallback = False  # UI 结果说未入账时置 True，继续走下面的接口路径复核
    if ui_results and uid in ui_results:
        r = ui_results[uid]
        if r.get("ok"):
            after = r.get("after") or {}
            free = after.get("free")
            if r.get("skipped"):
                return {"ok": True, "skipped": "今日已签", "via": "web-ui", "credit_remain": free}
            # UI 点了签到按钮 ≠ 服务端真入账：today.status 仍不是 3（可领）说明回执成功但未落账。
            # 这种情况不直接记成功，回退到接口路径再确认一次（或至少标 verified:false）。
            today_status = (after.get("today") or {}).get("status")
            if today_status is not None and today_status != 3:
                ui_fallback = True
            else:
                return {"ok": True, "points": 400, "day_no": (after.get("today") or {}).get("day_no"),
                        "msg": "签到成功", "via": "web-ui", "verified": True, "credit_remain": free}
        else:
            msg = r.get("msg") or "浏览器签到未入账"
            if r.get("menuAttempts"):
                msg = f"{msg}（菜单重试 {r.get('menuAttempts')} 次）"
            return {"ok": False, "msg": msg, "via": "web-ui", "verified": False}
    if ui_fallback:
        print(f"  [minimax] {uid} UI 签到未入账，回退接口路径复核")
    sess = minimax_web_sessions().get(str(acct.get("uid")))
    if sess:
        try:
            st, body = _web_call(sess, "GET", "/minimax-cloud/api/v1/signin/status")
            if st == 401:
                # token 失效：先试一次自动续期（/v1/api/user/renewal），续上了就原地重试
                rr = minimax_renew_sessions(force=True)
                fresh = minimax_web_sessions().get(str(acct.get("uid")))
                if fresh and rr.get(str(acct.get("uid")), {}).get("ok"):
                    sess = fresh
                    st, body = _web_call(sess, "GET", "/minimax-cloud/api/v1/signin/status")
                if st == 401:
                    return {"ok": False, "msg": "web token 失效且自动续期失败（需重新登录 code.minimax.cn）", "via": "web"}
            today = _web_today(body) or {}
            if today.get("status") == 3:
                return {"ok": True, "skipped": "今日已签", "points": today.get("points"), "via": "web"}
            st2, body2 = _web_call(sess, "POST", "/minimax-cloud/api/v1/signin/claim", {})
            cj = j(body2)
            cd = cj.get("data") or {}
            res = {"via": "web"}
            if cd.get("claim_result") == 2:
                res.update(ok=True, skipped="今日已签", points=cd.get("points"))
            elif not cd.get("claim_result"):
                res.update(ok=False, msg=(cj.get("error") or str(body2)[:80]))
            else:
                res.update(ok=True, points=cd.get("points"), day_no=cd.get("day_no"), msg="签到成功")
            # claim 后立刻再查一次状态，确认是否真的入账（服务端偶发 claim 成功但未入账）
            st3, body3 = _web_call(sess, "GET", "/minimax-cloud/api/v1/signin/status")
            today3 = _web_today(body3) or {}
            if res.get("ok") and today3.get("status") != 3:
                res["msg"] = (res.get("msg") or "") + "（服务端未入账：状态仍可领）"
                res["verified"] = False
            elif res.get("ok"):
                res["verified"] = True
            res["credit_remain"] = minimax_web_points(sess)
            return res
        except Exception as e:
            return {"ok": False, "msg": str(e)[:80] + " (web 签到异常)", "via": "web"}
    # 回退：OAuth accessToken + agent.minimax.cn 桌面端接口
    token = acct.get("accessToken", "")
    hdr = {"authorization": "Bearer " + token, "accept": "application/json", "content-type": "application/json"}
    st, body = http("GET", "https://agent.minimax.cn/minimax-cloud/api/v1/signin/status?timezone_offset=28800&is_desktop=1&client=desktop", hdr, None, 20)
    jj = j(body)
    days = (jj.get("data") or {}).get("days") or []
    today = next((d for d in days if d.get("is_today")), None) or {}
    if today.get("status") == 3:
        return {"ok": True, "skipped": "今日已签", "points": today.get("points"), "via": "oauth"}
    st2, body2 = http("POST", "https://agent.minimax.cn/minimax-cloud/api/v1/signin/claim?timezone_offset=28800&is_desktop=1&client=desktop", hdr, b"{}", 20)
    cj = j(body2)
    cd = cj.get("data") or {}
    if cd.get("claim_result") == 2:
        return {"ok": True, "skipped": "今日已签", "points": cd.get("points"), "via": "oauth"}
    if not cd.get("claim_result"):
        return {"ok": False, "msg": (cj.get("error") or str(body2)[:80]), "via": "oauth"}
    return {"ok": True, "points": cd.get("points"), "day_no": cd.get("day_no"), "msg": "签到成功", "via": "oauth"}

# ---------------- GINKA free ----------------
def ginka_state():
    now = datetime.now()
    mins = now.hour * 60 + now.minute
    in_win = (8 * 60 + 30) <= mins < (23 * 60)
    # 试一把：发一个极小的 messages 请求，看是不是 429 额度用尽
    spent = False
    msg = ''
    try:
        key = json.load(open(os.path.join(HERE, 'config.json'), encoding='utf-8'))['providers']['ginka_free'].get('apiKey', '')
    except Exception:
        key = ''
    if key:
        payload = json.dumps({'model': 'deepseek-v4.1-flash-1214', 'max_tokens': 1, 'messages': [{'role': 'user', 'content': '.'}]}).encode()
        st, body = http('POST', 'https://api.ginka.cloud/v1/messages',
                        {'x-api-key': key, 'anthropic-version': '2023-06-01', 'Content-Type': 'application/json', 'User-Agent': 'claude-cli/2.1.0'}, payload, 20)
        if st == 429:
            spent = True
            msg = '今日免费池已用尽'
        elif st == 200:
            msg = '可用'
        else:
            msg = f'HTTP {st} {body[:60]}'
    return {'window_0830_2300': in_win, 'now': now.strftime('%H:%M'), 'spent_today': spent, 'msg': msg}


# ---------------- 公益站 New-API ----------------
def load_accounts():
    for fn in ('accounts.local.json', 'accounts.json'):
        p = os.path.join(HERE, fn)
        if os.path.exists(p):
            try:
                return json.loads(open(p, encoding='utf-8').read())
            except Exception:
                pass
    return []


def newapi_checkin(acc):
    dom = str(acc.get('domain', '')).replace('https://', '').replace('http://', '').rstrip('/')
    if not dom or not acc.get('username') or not acc.get('password'):
        return {'domain': dom, 'ok': False, 'msg': 'skip: 缺少账号密码'}
    base = 'https://' + dom
    UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    st, body = http('POST', base + '/api/user/login', {'Content-Type': 'application/json', 'User-Agent': UA},
                    json.dumps({'username': acc['username'], 'password': acc['password']}).encode())
    lj = j(body)
    if not lj.get('success'):
        return {'domain': dom, 'ok': False, 'msg': f"login: {(lj.get('message') or body[:60])[:60]}"}
    d = lj.get('data') or {}
    headers = {'User-Agent': UA, 'Content-Type': 'application/json', 'New-Api-User': str(d.get('id') or '')}
    if d.get('access_token'):
        headers['Authorization'] = 'Bearer ' + d['access_token']
    ok, msg = False, ''
    for ep in ('/api/user/checkin', '/api/user/sign_in', '/api/user/check_in'):
        st, body = http('POST', base + ep, headers, b'{}')
        cj = j(body)
        if cj.get('success'):
            ok, msg = True, cj.get('message') or 'ok'
            break
        if cj.get('message'):
            msg = cj['message']
    bal = None
    st, body = http('GET', base + '/api/user/self', headers)
    sj = j(body)
    if sj.get('success'):
        qpu = float(acc.get('quota_per_unit') or 500000)
        bal = round(float((sj.get('data') or {}).get('quota') or 0) / qpu, 3)
    return {'domain': dom, 'ok': ok, 'msg': msg[:60], 'balance_site_unit': bal}


# ---------------- 主流程：按额度升序，快用完的先签 ----------------
def main():
    os.makedirs(STATE_DIR, exist_ok=True)
    out = {'at': datetime.now().isoformat(timespec='seconds')}

    # MiniMax web 会话（code.minimax.cn）：临近过期的先自动续期（_token 约 40 天有效）
    try:
        out['minimax_web_renew'] = minimax_renew_sessions()
        for uid, rr in out['minimax_web_renew'].items():
            print(f"  [minimax-web] {uid} {rr.get('msg')} exp={rr.get('expiresAt')}")
    except Exception as e:
        out['minimax_web_renew'] = {'error': str(e)[:200]}

    cookie = wb_cookie()
    wb_accts = wb_status(cookie) if cookie else []
    db_slots = doubao_balances()
    gk = ginka_state()

    # MiniMax 网页签到（真实 UI 点「签到得 400」；接口 claim 对部分账号只回执不落账）
    minimax_ui = minimax_web_ui_checkin()
    for uid, ur in minimax_ui.items():
        detail = ur.get('skipped') or ('已入账' if ur.get('ok') else (ur.get('msg') or '未入账'))
        if ur.get('menuAttempts'):
            detail += f"（菜单重试 {ur.get('menuAttempts')} 次）"
        print(f"  [minimax-web-ui] {uid} {detail}")

    # 组装待签队列：rem 越小越先签；None/未登录排后
    queue = []
    for a in wb_accts:
        if not a.get('supportsCheckin'):
            continue
        rem = a.get('available')
        queue.append({'kind': 'workbuddy', 'key': str(a.get('userId')), 'label': f"WorkBuddy {a.get('userId')}",
                      'rem': float(rem) if isinstance(rem, (int, float)) else None,
                      'checkedToday': bool(a.get('checkedToday')), 'capacity': a.get('capacity')})
    for s in db_slots:
        queue.append({'kind': 'doubao', 'key': f"slot{s.get('slot')}", 'label': f"豆包 slot{s.get('slot')}",
                      'rem': float(s['remaining']) if isinstance(s.get('remaining'), (int, float)) else None,
                      'loggedIn': s.get('loggedIn')})
    for ma in minimax_accounts():
        rem = minimax_membership(ma.get("accessToken", ""))
        queue.append({'kind': 'minimax', 'key': str(ma.get('uid') or 'minimax'),
                      'label': f"MiniMax {ma.get('name') or ma.get('uid') or ''}",
                      'rem': float(rem) if isinstance(rem, (int, float)) else None, '_acc': ma})
    for la in loomy_accounts():
        try:
            pts = loomy_points(la.get('session', ''))
        except Exception:
            pts = {}
        rem = (pts.get('permanent') or 0) + (pts.get('daily') or 0) if pts else None
        queue.append({'kind': 'loomy', 'key': str(la.get('userId') or la.get('phone') or 'loomy'),
                      'label': f"Loomy {la.get('phone') or la.get('userId') or ''}",
                      'rem': float(rem) if isinstance(rem, (int, float)) else None, '_acc': la})
    for acc in load_accounts():
        rem = acc.get('balance')
        queue.append({'kind': 'newapi', 'key': str(acc.get('domain')), 'label': f"公益站 {acc.get('domain')}",
                      'rem': float(rem) if isinstance(rem, (int, float)) else None, '_acc': acc})

    # 排序：rem 小的优先（快用完的先签），未知的排最后
    queue.sort(key=lambda x: (x['rem'] is None, x['rem'] if x['rem'] is not None else 0))

    results = []
    for item in queue:
        r = {'kind': item['kind'], 'key': item['key'], 'label': item['label'], 'rem_before': item['rem']}
        if item['kind'] == 'workbuddy':
            if item.get('checkedToday'):
                r.update(ok=True, skipped='今日已签')
            else:
                r.update(ok=True, result=wb_checkin_one(cookie, item['key']))
        elif item['kind'] == 'minimax':
            r.update(minimax_checkin(item['_acc'], ui_results=minimax_ui))
        elif item['kind'] == 'loomy':
            r.update(loomy_checkin(item['_acc'].get('session', '')))
        elif item['kind'] == 'doubao':
            r.update(ok=True, skipped='豆包签到由 doubao-proxy/checkin.mjs 统一执行')
        elif item['kind'] == 'newapi':
            r.update(newapi_checkin(item['_acc']))
        results.append(r)
        print(f"  [{r.get('rem_before')}] {r['label']} -> {r.get('ok')} {r.get('skipped') or r.get('msg') or ''}")

    # 豆包签到（headless Edge 打开官方活动页点击「立即签到」）
    try:
        pr = subprocess.run(['node', DOUBAO_CHECKIN], cwd=os.path.join(HERE, 'doubao-proxy'),
                            capture_output=True, text=True, encoding='utf-8', timeout=300)
        dj = json.loads((pr.stdout or '').strip().splitlines()[-1]) if pr.stdout.strip() else {}
        out['doubao_checkin'] = dj
        for s in dj.get('slots', []):
            for r in results:
                if r['kind'] == 'doubao' and r['label'] == f"豆包 slot{s['slot']}":
                    r['ok'] = s.get('ok', False)
                    r['skipped'] = None
                    r['msg'] = s.get('message', '')
                    r['credit'] = s.get('credit')
    except Exception as e:
        out['doubao_checkin'] = {'error': str(e)[:200]}

    out['queue'] = results
    # 签到汇总（可观测性）：成功 / 跳过 / 失败 / 未入账（verified=false）
    out['summary'] = {
        'total': len(results),
        'ok': sum(1 for r in results if r.get('ok') and not r.get('skipped')),
        'skipped': sum(1 for r in results if r.get('skipped')),
        'failed': sum(1 for r in results if not r.get('ok')),
        'unverified': sum(1 for r in results if r.get('ok') and r.get('verified') is False),
    }
    out['ginka'] = gk
    # 兼容旧字段 /ui 读
    out['workbuddy'] = {
        'accounts': [{'user': a.get('userId'), 'available': a.get('available'), 'capacity': a.get('capacity'), 'checkedToday': a.get('checkedToday')} for a in wb_accts],
        'message': f"{len(wb_accts)} 个号",
    }
    out['newapi'] = [{'domain': x.get('domain'), 'ok': x.get('ok'), 'msg': x.get('msg')} for x in results if x['kind'] == 'newapi'] or [{'note': 'accounts.json 未配置'}]

    fn = os.path.join(STATE_DIR, f"checkin-{datetime.now().strftime('%Y-%m-%d')}.json")
    json.dump(out, open(fn, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
    print(f"结果已写入 {fn}")
    print(f"GINKA: {'窗口内' if gk['window_0830_2300'] else '窗口外'} | {gk['msg']}")


if __name__ == '__main__':
    try:
        sys.stdout.reconfigure(encoding='utf-8', errors='replace')
    except Exception:
        pass
    main()
