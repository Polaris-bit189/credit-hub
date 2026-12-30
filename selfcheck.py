#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
credit-hub 供应商自检（每天 08:30 切 GINKA 前跑一次）
- 探活 pool 各路由条目的状态（/admin/status）
- 探活下游 /health（workbuddy 3088 / doubao 8791）
- 检查 config.json 里 providers 与 pool-main 链是否与预期一致
结果打印为 JSON，并写入 state/selfcheck-YYYY-MM-DD.json
"""
import json, os, urllib.request, urllib.error
from datetime import datetime

HERE = os.path.dirname(os.path.abspath(__file__))
STATE_DIR = os.path.join(HERE, 'state')


def http(url, headers=None, timeout=12):
    req = urllib.request.Request(url, method='GET')
    for k, v in (headers or {}).items():
        req.add_header(k, v)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.status, r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode('utf-8', 'replace')
    except Exception as e:
        return 0, str(e)


def j(s):
    try:
        return json.loads(s)
    except Exception:
        return {}


def main():
    out = {'at': datetime.now().isoformat(timespec='seconds')}
    cfg = {}
    try:
        cfg = json.load(open(os.path.join(HERE, 'config.json'), encoding='utf-8'))
    except Exception as e:
        out['config_error'] = str(e)[:150]

    key = cfg.get('poolApiKey', '')
    st, body = http('http://127.0.0.1:8799/admin/status', {'x-api-key': key})
    sd = j(body)
    out['pool_status_http'] = st
    out['routes'] = {n: [{'provider': e.get('provider'), 'model': e.get('model'), 'skip': e.get('skip')} for e in (chain or [])]
                     for n, chain in (sd.get('routes') or {}).items()}

    def probe(url, headers=None):
        s, b = http(url, headers)
        return {'status': s, 'ok': s == 200}

    out['downstream'] = {
        'workbuddy_3088': probe('http://127.0.0.1:3088/health'),
        'doubao_8791': probe('http://127.0.0.1:8791/health'),
    }
    out['providers_configured'] = sorted((cfg.get('providers') or {}).keys())
    out['pool_main_chain'] = [e.get('provider') for e in (cfg.get('routes', {}).get('pool-main', {}).get('chain') or [])]
    # 每个 provider 是否 hasKey
    out['providers_has_api_key'] = {k: bool((v or {}).get('apiKey')) for k, v in (cfg.get('providers') or {}).items()}

    # 与预期对比（预期：pool-main 顺序 ginka_free → loomy → workbuddy → doubao）
    expected = ['ginka_free', 'loomy', 'workbuddy', 'doubao']
    out['pool_main_expected'] = expected
    out['pool_main_match'] = out['pool_main_chain'] == expected

    os.makedirs(STATE_DIR, exist_ok=True)
    fn = os.path.join(STATE_DIR, f"selfcheck-{datetime.now().strftime('%Y-%m-%d')}.json")
    json.dump(out, open(fn, 'w', encoding='utf-8'), ensure_ascii=False, indent=2)
    print(json.dumps(out, ensure_ascii=False))


if __name__ == '__main__':
    main()
