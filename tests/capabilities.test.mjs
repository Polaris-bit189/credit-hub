import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mergeCapabilities, capabilitiesForRoute, capabilitiesForGroup, listModelEntries, filterEntriesByCapability } from '../lib/model-routing.mjs';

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
