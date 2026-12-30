import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSseBlock, createStreamParser, parseActionBarModels, buildCompletionPayload,
  effortToNumber, effortFromNumber, parseRetryAfterMs, isLoginRequiredCode, EFFORT_LEVELS, DirectApiError,
} from '../doubao-proxy/direct-api.js';

test('parseSseBlock: event + data', () => {
  assert.deepEqual(parseSseBlock('event: SSE_ACK\ndata: {"a":1}'), { event: 'SSE_ACK', data: '{"a":1}' });
  assert.equal(parseSseBlock(': comment'), undefined);
  assert.equal(parseSseBlock(''), undefined);
});

test('createStreamParser: 思考块 10040 切换 + 文本 10000', () => {
  const texts = [], thoughts = [];
  const p = createStreamParser({ onText: (d) => texts.push(d), onThought: (d) => thoughts.push(d) });
  p.handleData(JSON.stringify({ content_block: [{ block_type: 10040 }] }));
  p.handleData(JSON.stringify({ content_block: [{ block_type: 10000, content: { text_block: { text: '想' } } }] }));
  p.handleData(JSON.stringify({ content_block: [{ block_type: 10040 }] }));
  p.handleData(JSON.stringify({ content_block: [{ block_type: 10000, content: { text_block: { text: '答' } } }] }));
  assert.deepEqual(thoughts, ['想']);
  assert.deepEqual(texts, ['答']);
  assert.equal(p.finish().thinkingCount, 2);
});

test('createStreamParser: 顶层 text 与 patch_op 文本', () => {
  const texts = [];
  const p = createStreamParser({ onText: (d) => texts.push(d) });
  p.handleData(JSON.stringify({ text: 'a' }));
  p.handleData(JSON.stringify({ patch_op: [{ patch_value: { content: JSON.stringify({ text: 'b' }) } }] }));
  assert.deepEqual(texts, ['a', 'b']);
});

test('createStreamParser: gateway-error 限流码 → DirectApiError.rateLimited', () => {
  const p = createStreamParser();
  assert.throws(
    () => p.handleData(JSON.stringify({ code: 710022004, message: '限流' }), 'gateway-error'),
    (e) => e instanceof DirectApiError && e.rateLimited === true,
  );
});

test('createStreamParser: STREAM_ERROR 抛 DirectApiError', () => {
  const p = createStreamParser();
  assert.throws(() => p.handleData(JSON.stringify({ error_msg: 'boom' }), 'STREAM_ERROR'), DirectApiError);
});

test('createStreamParser: [DONE] 忽略', () => {
  const texts = [];
  const p = createStreamParser({ onText: (d) => texts.push(d) });
  p.handleData('[DONE]');
  assert.deepEqual(texts, []);
});

test('effortToNumber / effortFromNumber 往返', () => {
  for (const [i, name] of EFFORT_LEVELS.entries()) {
    assert.equal(effortToNumber(name), i + 1);
    assert.equal(effortFromNumber(i + 1), name);
  }
  assert.equal(effortToNumber('bogus'), undefined);
  assert.equal(effortFromNumber(99), undefined);
});

test('parseRetryAfterMs: 秒数、上限、HTTP 日期', () => {
  const h = (v) => ({ get: (k) => (k === 'retry-after' ? v : null) });
  assert.equal(parseRetryAfterMs(h('5')), 5000);
  assert.equal(parseRetryAfterMs(h('999')), 60000);
  assert.equal(parseRetryAfterMs(h(null)), 0);
  const now = Date.parse('2026-01-01T00:00:00Z');
  assert.equal(parseRetryAfterMs(h('Thu, 01 Jan 2026 00:00:10 GMT'), now), 10000);
});

test('isLoginRequiredCode', () => {
  assert.equal(isLoginRequiredCode(0x2a51ec61), true);
  assert.equal(isLoginRequiredCode('', '请重新登录'), true);
  assert.equal(isLoginRequiredCode(0, 'ok'), false);
});

test('buildCompletionPayload: agent_mode=2、model_item_key、reasoning_effort', () => {
  const p = buildCompletionPayload({
    text: 'hi',
    model: { id: 'm1', itemId: '9', modelExtraParams: { provider_id: 'x' }, modeId: '0' },
    effort: 'high',
    device: { deviceId: '123' },
    now: 1700000000000,
    uuid: () => '00000000-0000-0000-0000-000000000000',
    workspace: 'D:/w',
  });
  assert.equal(p.option.agent_mode, 2);
  assert.equal(p.option.model_config.model_item_key, 'm1');
  assert.equal(p.option.model_config.reasoning_effort, 5);
  assert.equal(p.option.aggregate_params.reasoning_effort, '5');
  assert.equal(p.messages[0].content_block[0].content.text_block.text, 'hi');
  assert.equal(p.ext.agent_mode, '2');
  assert.equal(p.ext.is_acp, 'false');
});

test('parseActionBarModels: menu_conf_v2 结构', () => {
  const payload = {
    data: {
      entry_list: [{
        action_type: 11,
        active_switch_conf: {
          use_menu_conf_v2: true,
          menu_conf_v2: {
            use_mode_model_list: false,
            mode_list: { item_list: [{ mode_id: '0', agent_mode: 1, support_models: [], default_model: 'm1' }] },
            model_list: {
              item_list: [
                { item_id: '9', model_item_key: 'm1', name: 'DeepSeek', reasoning_effort_config: { option_list: [{ level: 3 }, { level: 4 }, { level: 5 }], default_level: 4 } },
                { item_id: '10', model_item_key: 'm2', name: 'Kimi' },
              ],
            },
            default_select_model_by_mode_id: { '0': 'm1' },
          },
        },
      }],
    },
  };
  const models = parseActionBarModels(payload);
  assert.equal(models.length, 2);
  assert.equal(models[0].id, 'm1');
  assert.equal(models[0].name, 'Auto');
  assert.equal(models[0].isDefault, true);
  assert.deepEqual(models[0].efforts, ['low', 'medium', 'high']);
  assert.equal(models[0].defaultEffort, 'medium');
  assert.equal(models[1].id, 'm2');
  assert.equal(models[1].name, 'Kimi');
});
