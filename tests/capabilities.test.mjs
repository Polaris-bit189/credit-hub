import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeCapabilities, capabilitiesForRoute, capabilitiesForGroup, listModelEntries, filterEntriesByCapability, filterEntriesByStrength, filterEntriesByMaxPrice } from '../lib/model-routing.mjs';

const cfg = {
  providers: {
    ginka_free: { apiKey: 'k', capabilities: { tools: true, maxContext: 128000, tier: 'free' } },
    vision: { apiKey: 'k', capabilities: { vision: true, tools: true, maxContext: 1000000, tier: 'free' } },
    paid: { apiKey: 'k', capabilities: { tier: 'paid' } },
  },
  routes: {
    'pool-main': { description: 'main', chain: [{ provider: 'ginka_free', model: 'm' }] },
    'pool-vision': { description: 'vision', capabilities: { vision: true }, chain: [{ provider: 'vision', model: 'm' }] },
    'pool-paid': { description: 'paid', chain: [{ provider: 'paid', model: 'm' }] },
  },
  modelGroups: {
    'deepseek-v4.1-flash': [
      { provider: 'ginka_free', model: 'm' },
      { provider: 'vision', model: 'm' },
    ],
  },
};

test('mergeCapabilities: 布尔取或、数字取最大、字符串保留先出现的非空', () => {
  const m = mergeCapabilities({ vision: false, tools: true, maxContext: 100, tier: 'free' }, { vision: true, tools: false, maxContext: 500 });
  assert.equal(m.vision, true);
  assert.equal(m.tools, true);
  assert.equal(m.maxContext, 500);
  assert.equal(m.tier, 'free');
});

test('capabilitiesForRoute: route 自声明 + 链上 provider 的并集', () => {
  const caps = capabilitiesForRoute(cfg, cfg.routes['pool-vision']);
  assert.equal(caps.vision, true);
  assert.equal(caps.tools, true);
  assert.equal(caps.maxContext, 1000000);
});

test('capabilitiesForGroup: 组内各 provider 的并集', () => {
  const caps = capabilitiesForGroup(cfg, 'deepseek-v4.1-flash');
  assert.equal(caps.tools, true);
  assert.equal(caps.vision, true); // vision provider 带 vision
  assert.equal(caps.maxContext, 1000000);
});

test('listModelEntries: route 条目带 capabilities，没配 capabilities 的不带该字段', () => {
  const entries = listModelEntries(cfg);
  const main = entries.find((e) => e.id === 'pool-main');
  assert.ok(main.capabilities);
  assert.equal(main.capabilities.tools, true);
  const paid = entries.find((e) => e.id === 'pool-paid');
  assert.equal(paid.capabilities.tier, 'paid');
  // 模型组条目也带 capabilities
  const group = entries.find((e) => e.id === 'deepseek-v4.1-flash');
  assert.ok(group.capabilities);
  assert.equal(group.capabilities.vision, true);
});

test('filterEntriesByCapability: 布尔能力过滤；字符串能力；空过滤返回原数组', () => {
  const entries = listModelEntries(cfg);
  const vision = filterEntriesByCapability(entries, 'vision');
  const ids = vision.map((e) => e.id);
  assert.ok(ids.includes('pool-vision'));
  assert.ok(ids.includes('deepseek-v4.1-flash'));
  assert.ok(!ids.includes('pool-main'));
  const tools = filterEntriesByCapability(entries, 'tools');
  assert.ok(tools.every((e) => e.capabilities.tools === true));
  assert.equal(filterEntriesByCapability(entries, '').length, entries.length);
});

// ---- strengths + price 元数据（Task 3） ----

const cfgRich = {
  providers: {
    cheap: { apiKey: 'k', capabilities: { strengths: ['code', 'fast'], price: 0.005, maxContext: 64000 } },
    strong: { apiKey: 'k', capabilities: { strengths: ['long-context', 'code'], price: 0.02, maxContext: 1000000 } },
    free: { apiKey: 'k', capabilities: { strengths: ['chat'], price: 0 } },
    nocaps: { apiKey: 'k' },
  },
  routes: {
    'pool-cheap': { description: 'cheap', chain: [{ provider: 'cheap', model: 'm' }] },
    'pool-strong': { description: 'strong', capabilities: { strengths: ['reasoning'] }, chain: [{ provider: 'strong', model: 'm' }] },
    'pool-dual': {
      description: 'dual',
      capabilities: { strengths: ['code'] },
      chain: [{ provider: 'strong', model: 'm' }, { provider: 'free', model: 'm' }],
    },
    'pool-none': { description: 'none', chain: [{ provider: 'nocaps', model: 'm' }] },
  },
};

test('mergeCapabilities: 数组取并集（保序去重）、price 取 min、其它数字仍取 max', () => {
  const m = mergeCapabilities(
    { strengths: ['code', 'fast'], price: 0.02, maxContext: 100 },
    { strengths: ['fast', 'reasoning'], price: 0.005, maxContext: 500 },
  );
  assert.deepEqual(m.strengths, ['code', 'fast', 'reasoning']);
  assert.equal(m.price, 0.005);
  assert.equal(m.maxContext, 500);
  // 只有一侧有 price 时取那一侧
  assert.equal(mergeCapabilities({}, { price: 0.01 }).price, 0.01);
  assert.equal(mergeCapabilities({ price: 0.01 }, {}).price, 0.01);
});

test('capabilitiesForRoute: strengths 并集、price 取链上最便宜', () => {
  const caps = capabilitiesForRoute(cfgRich, cfgRich.routes['pool-dual']);
  assert.deepEqual(caps.strengths, ['code', 'long-context', 'chat']);
  assert.equal(caps.price, 0);
  assert.equal(caps.maxContext, 1000000);
});

test('listModelEntries: strengths/price 原样带出', () => {
  const entries = listModelEntries(cfgRich);
  const cheap = entries.find((e) => e.id === 'pool-cheap');
  assert.deepEqual(cheap.capabilities.strengths, ['code', 'fast']);
  assert.equal(cheap.capabilities.price, 0.005);
  const strong = entries.find((e) => e.id === 'pool-strong');
  assert.deepEqual(strong.capabilities.strengths, ['reasoning', 'long-context', 'code']);
  assert.equal(strong.capabilities.price, 0.02);
});

test('filterEntriesByStrength: strengths 数组包含该值；空过滤返回原数组', () => {
  const entries = listModelEntries(cfgRich);
  const code = filterEntriesByStrength(entries, 'code').map((e) => e.id);
  assert.ok(code.includes('pool-cheap'));
  assert.ok(code.includes('pool-strong'));
  assert.ok(code.includes('pool-dual'));
  assert.ok(!code.includes('pool-none'));
  const reasoning = filterEntriesByStrength(entries, 'reasoning').map((e) => e.id);
  assert.ok(reasoning.includes('pool-strong'));
  assert.ok(!reasoning.includes('pool-cheap'));
  assert.equal(filterEntriesByStrength(entries, '').length, entries.length);
  // 没有 strengths 的条目不命中
  const none = filterEntriesByStrength(entries, 'code').find((e) => e.id === 'pool-none');
  assert.equal(none, undefined);
});

test('filterEntriesByMaxPrice: price <= 给定值；无 price 的条目不命中；空过滤返回原数组', () => {
  const entries = listModelEntries(cfgRich);
  const free = filterEntriesByMaxPrice(entries, 0).map((e) => e.id);
  assert.ok(free.includes('pool-dual')); // 链上 free 价格 0 → 取 min
  assert.ok(!free.includes('pool-cheap'));
  assert.ok(!free.includes('pool-strong'));
  assert.ok(!free.includes('pool-none')); // 无 price
  const under01 = filterEntriesByMaxPrice(entries, 0.01).map((e) => e.id);
  assert.ok(under01.includes('pool-cheap')); // 0.005
  assert.ok(under01.includes('pool-dual')); // 0
  assert.ok(!under01.includes('pool-strong')); // 0.02
  assert.equal(filterEntriesByMaxPrice(entries, NaN).length, entries.length);
});
