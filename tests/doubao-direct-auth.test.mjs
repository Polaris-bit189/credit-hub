import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cookieValue, randomDevice, computeAidSign } from '../doubao-proxy/direct-auth.js';

test('cookieValue: 提取指定 cookie', () => {
  assert.equal(cookieValue('a=1; sessionid=abc; b=2', 'sessionid'), 'abc');
  assert.equal(cookieValue('a=1', 'missing'), '');
  assert.equal(cookieValue('', 'a'), '');
});

test('randomDevice: 格式', () => {
  const d = randomDevice();
  assert.match(d.deviceId, /^7\d{15}$/);
  assert.match(d.webId, /^76\d{17}$/);
  assert.match(d.fp, /^verify_/);
});

test('computeAidSign: 确定性 64 位 hex，ts 变化则结果变化', () => {
  const a = computeAidSign({ aid: '1072024', path: '/passport/web/get_qrcode/', ts: '1700000000' });
  const b = computeAidSign({ aid: '1072024', path: '/passport/web/get_qrcode/', ts: '1700000000' });
  assert.equal(a, b);
  assert.match(a, /^[0-9a-f]{64}$/);
  assert.notEqual(a, computeAidSign({ aid: '1072024', path: '/passport/web/get_qrcode/', ts: '1700000001' }));
});
