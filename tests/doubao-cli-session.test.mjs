import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseCliAuthStatus, buildCliSessionEntropy, parseCliSession } from '../doubao-proxy/cli-session.js';

test('parseCliAuthStatus: 中文输出', () => {
  assert.deepEqual(
    parseCliAuthStatus('用户 ID：3609077808366119\n设备 ID：1439682693966540'),
    { userId: '3609077808366119', deviceId: '1439682693966540' },
  );
});

test('parseCliAuthStatus: 无 ID 返回 undefined', () => {
  assert.equal(parseCliAuthStatus('nothing'), undefined);
});

test('buildCliSessionEntropy: 键序与内容', () => {
  const s = buildCliSessionEntropy({ userId: 'u1', deviceId: 'd1' });
  assert.equal(s, '{"aid":"1072024","did":"d1","environment":"production","format":1,"iid":"","product":"doubao-cli","scope":"doubao-cli-pc-login","user_id":"u1"}');
});

function paddedStr(s) {
  const b = Buffer.from(s, 'utf8');
  const len = Buffer.alloc(4);
  len.writeUInt32LE(b.length);
  const pad = Buffer.alloc(Math.ceil(b.length / 4) * 4 - b.length);
  return Buffer.concat([len, b, pad]);
}

function buildSessionBuffer({ userId, generation, cookies }) {
  const header = Buffer.concat([paddedStr(userId), paddedStr(generation)]); // 必须 56 字节（8..64）
  const mid = Buffer.alloc(20); // 64..84
  const count = Buffer.alloc(4);
  count.writeUInt32LE(cookies.length);
  const body = cookies.map((c) => Buffer.concat([paddedStr(c.name), paddedStr(c.value), paddedStr(c.domain), paddedStr(c.path), Buffer.alloc(68)]));
  const total = 8 + header.length + 20 + 4 + body.reduce((a, b) => a + b.length, 0);
  const head = Buffer.alloc(8);
  head.writeUInt32LE(total - 4);
  return Buffer.concat([head, header, mid, count, ...body]);
}

test('parseCliSession: 解析二进制 cookie 存储', () => {
  const buf = buildSessionBuffer({
    userId: '1'.repeat(15),
    generation: 'a'.repeat(32),
    cookies: [
      { name: 'sessionid', value: 'v1', domain: 'doubao.com', path: '/' },
      { name: 'other', value: 'v2', domain: 'example.com', path: '/' },
    ],
  });
  const parsed = parseCliSession(buf, { now: 1700000000000 });
  assert.equal(parsed.userId, '1'.repeat(15));
  assert.equal(parsed.generation, 'a'.repeat(32));
  assert.equal(parsed.cookies, 'sessionid=v1');
  assert.equal(parsed.expiresAt, 0);
});
