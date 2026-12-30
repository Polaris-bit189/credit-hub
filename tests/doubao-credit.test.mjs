import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCreditOverview } from '../doubao-proxy/credit.js';

test('parseCreditOverview: 正常数字', () => {
  assert.equal(parseCreditOverview({ code: 0, data: { quota_balance_overview: { total_remaining_amount: 1234 } } }), 1234);
});

test('parseCreditOverview: 字符串带逗号', () => {
  assert.equal(parseCreditOverview({ code: '0', data: { quota_balance_overview: { total_remaining_amount: '12,345' } } }), 12345);
});

test('parseCreditOverview: 错误 code 抛错', () => {
  assert.throws(() => parseCreditOverview({ code: 1001, msg: '未登录' }), /未登录/);
});

test('parseCreditOverview: 缺字段抛错', () => {
  assert.throws(() => parseCreditOverview({ code: 0, data: {} }), /没有返回剩余积分/);
});
