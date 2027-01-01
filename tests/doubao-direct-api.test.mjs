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
  assert.equal(p.messages[0].ext.model_item_key, 'm1');
  assert.equal(p.messages[0].ext.reasoning_effort, '5');
  assert.equal(p.messages[0].ext.mode_id, '0');
  assert.equal(p.messages[0].ext.agent_mode, '2');
  assert.equal(p.messages[0].ext.sub_conv_firstmet_type, '1');
  assert.ok(p.messages[0].ext.conversation_init_ext);
  assert.equal(p.ext.agent_mode, '2');
  assert.equal(p.ext.is_acp, 'false');
  assert.equal(p.ext.model_item_key, undefined);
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

test('createStreamParser: 收集 conversation_id / section_id / messageIndex', () => {
  const p = createStreamParser();
  p.handleData(JSON.stringify({ ack_client_meta: { conversation_id: 'c1', section_id: 's1' }, query_list: [{ message_index: 1 }] }), 'SSE_ACK');
  p.handleData(JSON.stringify({ message: { index_in_conv: 2 } }), 'FULL_MSG_NOTIFY');
  p.handleData(JSON.stringify({ meta: { index_in_conv: 5, conversation_id: 'c1' } }), 'STREAM_MSG_NOTIFY');
  const info = p.finish();
  assert.equal(info.conversationId, 'c1');
  assert.equal(info.sectionId, 's1');
  assert.equal(info.messageIndex, 5);
});

test('buildCompletionPayload: 续轮字段（conversation）', () => {
  const model = { id: '3', itemId: '3', modelItemKey: '3', modeId: '1' };
  const gen = (pre) => { let n = 0; return () => `${pre}0000-0000-0000-00000000000${n++}`; };
  const first = buildCompletionPayload({ text: 'hi', model, effort: 'high', device: { deviceId: '1' }, now: 1, uuid: gen('00000000-'), workspace: 'D:/w', localConversationId: 'cli-aaaaaaaaaaaaaaaa' });
  assert.equal(first.client_meta.local_conversation_id, 'cli-aaaaaaaaaaaaaaaa');
  assert.equal(first.option.unique_key, 'cli-aaaaaaaaaaaaaaaa');
  assert.equal(first.option.need_create_conversation, true);
  assert.ok(first.ext.sub_conv_firstmet_type);
  assert.ok(first.option.conversation_init_ext);

  const cont = buildCompletionPayload({
    text: 'delta', model, effort: 'high', device: { deviceId: '1' }, now: 1, uuid: gen('11111111-'), workspace: 'D:/w',
    localConversationId: 'cli-aaaaaaaaaaaaaaaa',
    conversation: { conversationId: '999', sectionId: '888', lastMessageIndex: 7 },
  });
  assert.equal(cont.client_meta.conversation_id, '999');
  assert.equal(cont.client_meta.last_section_id, '888');
  assert.equal(cont.client_meta.last_message_index, 7);
  assert.equal(cont.client_meta.local_conversation_id, 'cli-aaaaaaaaaaaaaaaa');
  assert.equal(cont.option.need_create_conversation, false);
  assert.notEqual(cont.option.unique_key, first.option.unique_key);
  assert.ok(String(cont.option.unique_key).startsWith('cli-'));
  assert.equal(cont.ext.sub_conv_firstmet_type, undefined);
  assert.equal(cont.ext.conversation_init_ext, undefined);
  assert.equal(cont.option.conversation_init_ext, undefined);
});

test('parseActionBarModels: 并入 Chat 模式（agent_mode=2）Fast/Expert 模型', () => {
  const payload = {
    data: {
      entry_list: [{
        action_type: 11,
        active_switch_conf: {
          use_menu_conf_v2: true,
          menu_conf_v2: {
            use_mode_model_list: true,
            mode_list: {
              item_list: [
                {
                  mode_id: '1', agent_mode: 2, default_model: { item_id: '0', model_item_key: '0' },
                  model_list: {
                    item_list: [
                      { item_id: '0', model_item_key: '0', name: 'Fast', reasoning_effort_config: { option_list: [{ level: 3 }, { level: 4 }, { level: 5 }], default_level: 3 } },
                      { item_id: '3', model_item_key: '3', name: 'Expert', reasoning_effort_config: { option_list: [{ level: 3 }, { level: 4 }, { level: 5 }], default_level: 4 } },
                    ],
                  },
                },
                {
                  mode_id: '3', agent_mode: 1, default_model: { item_id: '9', model_item_key: '9' },
                  model_list: {
                    item_list: [
                      { item_id: '9', model_item_key: '9', name: 'Auto' },
                      { item_id: '10001', model_item_key: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash' },
                    ],
                  },
                },
              ],
            },
            default_select_model_by_mode_id: { '3': { item_id: '9', model_item_key: '9' } },
          },
        },
      }],
    },
  };
  const models = parseActionBarModels(payload);
  const work = models.filter((m) => Number(m.agentMode) !== 2);
  const chat = models.filter((m) => Number(m.agentMode) === 2);
  assert.equal(work.length, 2);
  assert.equal(work[0].isDefault, true);
  assert.equal(chat.length, 2);
  assert.deepEqual(chat.map((m) => m.name), ['Fast', 'Expert']);
  assert.ok(chat.every((m) => m.isDefault === false));
  assert.equal(chat[1].modeId, '1');
  assert.equal(chat[1].id, '3');
  assert.deepEqual(chat[1].efforts, ['low', 'medium', 'high']);
  assert.equal(chat[1].defaultEffort, 'medium');
});

test('buildCompletionPayload: Work 模型按 agentMode=1 + conversation_mode=2(office) 发送', () => {
  const workModel = {
    id: 'person-deepseek-v4-1-flash-261017',
    itemId: '10001',
    modelItemKey: 'person-deepseek-v4-1-flash-261017',
    modelExtraParams: { memory_profile: '300k_230', total_window_size: '300000' },
    modeId: '3',
    agentMode: 1,
  };
  const p = buildCompletionPayload({
    text: 'hello',
    model: workModel,
    effort: 'high',
    device: { deviceId: '123' },
    now: 1700000000000,
    uuid: () => '00000000-0000-0000-0000-000000000000',
    workspace: 'D:/w',
  });
  assert.equal(p.option.agent_mode, 1);
  assert.equal(p.option.conversation_mode, 2);
  assert.equal(p.option.model_config.memory_profile_key, '300k_230');
  assert.equal(p.option.conversation_init_ext.selection_mode, 'model');
  assert.equal(p.option.aggregate_params.agent_mode, '1');
  assert.equal(p.option.aggregate_params.conversation_mode, '2');
  assert.equal(p.messages[0].ext.agent_mode, '1');
  assert.equal(p.messages[0].ext.conversation_mode, 'office');
  assert.equal(p.messages[0].ext.selection_mode, 'model');
  assert.equal(p.messages[0].ext.memory_profile_key, '300k_230');
  assert.equal(p.ext.agent_mode, '1');
  assert.equal(p.ext.conversation_mode, undefined);
  assert.equal(p.ext.selection_mode, undefined);
  assert.equal(p.ext.memory_profile_key, undefined);

  // 续轮不再带 option.conversation_mode
  const cont = buildCompletionPayload({
    text: 'next',
    model: workModel,
    effort: 'high',
    device: { deviceId: '123' },
    now: 1700000001000,
    uuid: () => '11111111-1111-1111-1111-111111111111',
    workspace: 'D:/w',
    localConversationId: 'cli-aaaaaaaaaaaaaaaa',
    conversation: { conversationId: '999', sectionId: '888', lastMessageIndex: 2 },
  });
  assert.equal(cont.option.agent_mode, 1);
  assert.equal(cont.option.conversation_mode, undefined);
  assert.equal(cont.option.aggregate_params.conversation_mode, '');
});

test('createStreamParser: Work 模式多次 10040 is_finish=false 更新后以 is_finish=true 退出思考', () => {
  const texts = [], thoughts = [];
  const p = createStreamParser({ onText: (d) => texts.push(d), onThought: (d) => thoughts.push(d) });
  p.handleData(JSON.stringify({ content_block: [{ block_type: 10040, is_finish: false }] }));
  p.handleData(JSON.stringify({ content_block: [{ block_type: 10000, content: { text_block: { text: '想1' } } }] }));
  p.handleData(JSON.stringify({ content_block: [{ block_type: 10040, is_finish: false }] }));
  p.handleData(JSON.stringify({ content_block: [{ block_type: 10000, content: { text_block: { text: '想2' } } }] }));
  p.handleData(JSON.stringify({ content_block: [{ block_type: 10040, is_finish: true }] }));
  p.handleData(JSON.stringify({ content_block: [{ block_type: 10000, content: { text_block: { text: '正文' } } }] }));
  assert.deepEqual(thoughts, ['想1', '想2']);
  assert.deepEqual(texts, ['正文']);
});

test('buildCompletionPayload: 传入 runtimeDevice 时 agent_task_param 绑定真实桌面设备', () => {
  const p = buildCompletionPayload({
    text: 'hi',
    model: { id: 'person-deepseek-v4-1-flash-261017', itemId: '10001', modeId: '3', agentMode: 1 },
    effort: 'high',
    device: { deviceId: '7250818463785516' },
    runtimeDevice: { deviceId: '4456749670361435', appId: '582478', deviceName: 'F15H' },
    now: 1700000000000,
    uuid: () => '00000000-0000-0000-0000-000000000000',
    workspace: 'D:/w',
  });
  assert.equal(p.option.general_task_param.agent_task_param.local_device_id, '4456749670361435');
  assert.equal(p.option.general_task_param.agent_task_param.local_app_id, '582478');
  assert.equal(p.option.general_task_param.agent_task_param.device_name, 'F15H');
  const initTask = JSON.parse(p.option.conversation_init_ext.agent_task_param);
  assert.equal(initTask.local_device_id, '4456749670361435');
  assert.equal(initTask.local_app_id, '582478');
});
