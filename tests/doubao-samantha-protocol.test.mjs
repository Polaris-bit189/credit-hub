import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildSamanthaQuery,
  buildSamanthaEvent,
  buildImageGenEvent,
  parseSamanthaSseChunk,
} from '../doubao-proxy/samantha-protocol.mjs';

const UUID4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const DEVICE = {
  deviceId: '7000000000000001',
  webId: '7600000000000000001',
  fp: 'verify_abcd1234_efgh5678_ijkl_mnop_qrst_uvwx12345678',
  webTabId: '11111111-2222-4333-8444-555555555555',
};

const IDS = { localConversationId: 'conv-uuid', localMessageId: 'msg-uuid' };

function sseBlock(payload, eventName = 'message') {
  const head = eventName ? `event: ${eventName}\n` : '';
  return `${head}data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`;
}

test('samantha query: 网页端 aid/pkg_type 与身份参数', () => {
  const raw = buildSamanthaQuery(DEVICE, { msToken: 'tok-abc' });
  assert.equal(typeof raw, 'string');
  const q = new URLSearchParams(raw);
  assert.equal(q.get('aid'), '582478');
  assert.equal(q.get('real_aid'), '582478');
  assert.equal(q.get('pkg_type'), 'release_version');
  assert.equal(q.get('version_code'), '20800');
  assert.equal(q.get('pc_version'), '2.1.7');
  assert.equal(q.get('runtime_version'), '3.5.4');
  assert.equal(q.get('device_platform'), 'web');
  assert.equal(q.get('samantha_web'), '1');
  assert.equal(q.get('use-olympus-account'), '1');
  assert.equal(q.get('device_id'), DEVICE.deviceId);
  assert.equal(q.get('tea_uuid'), DEVICE.deviceId);
  assert.equal(q.get('web_id'), DEVICE.webId);
  assert.equal(q.get('fp'), DEVICE.fp);
  assert.equal(q.get('web_tab_id'), DEVICE.webTabId);
  assert.equal(q.get('msToken'), 'tok-abc');
  // 不沿用 CLI 的 aid / pkg_type
  assert.notEqual(q.get('aid'), '1072024');
  assert.notEqual(q.get('pkg_type'), 'inhouse_version');
});

test('samantha query: msToken 仅在真值时传入（空/空白/假值省略）', () => {
  for (const msToken of [undefined, null, '', '   ', 'null', 'undefined']) {
    const q = new URLSearchParams(buildSamanthaQuery(DEVICE, { msToken }));
    assert.equal(q.has('msToken'), false, `msToken=${JSON.stringify(msToken)} 不应出现`);
  }
  const withToken = new URLSearchParams(buildSamanthaQuery(DEVICE, { msToken: '  real-token  ' }));
  assert.equal(withToken.get('msToken'), 'real-token');
});

test('samantha query: web_tab_id 缺省时生成 uuid4、空设备参数优雅省略', () => {
  const q = new URLSearchParams(buildSamanthaQuery({}, {}));
  assert.match(q.get('web_tab_id'), UUID4_RE);
  assert.equal(q.get('aid'), '582478');
  assert.equal(q.get('device_id'), null);
  assert.equal(q.get('tea_uuid'), null);
  assert.equal(q.get('web_id'), null);
  assert.equal(q.get('fp'), null);
  assert.equal(q.has('msToken'), false);
});

test('samantha sent_event: 文本消息形状与 deepThink/autoCot 开关', () => {
  const ev = buildSamanthaEvent({ text: '写一首诗', deepThink: true, autoCot: true, ...IDS });
  assert.equal(Array.isArray(ev.messages), true);
  assert.equal(ev.messages.length, 1);
  const msg = ev.messages[0];
  assert.equal(msg.content_type, 2001);
  assert.deepEqual(JSON.parse(msg.content), { text: '写一首诗' });
  assert.deepEqual(msg.attachments, []);
  assert.deepEqual(msg.references, []);
  assert.equal('skill' in msg, false);
  assert.deepEqual(ev.completion_option, {
    is_regen: false,
    with_suggest: true,
    need_create_conversation: true,
    launch_stage: 1,
    is_replace: false,
    is_delete: false,
    is_ai_playground: false,
    memory_type: 2,
    message_from: 0,
    use_deep_think: true,
    use_auto_cot: true,
    resend_for_regen: false,
    enable_commerce_credit: false,
  });
  assert.deepEqual(ev.evaluate_option, { web_ab_params: '' });
  assert.equal(ev.local_conversation_id, 'conv-uuid');
  assert.equal(ev.local_message_id, 'msg-uuid');
  assert.equal('bot_id' in ev, false);

  const defaults = buildSamanthaEvent({ text: 'hi' });
  assert.equal(defaults.completion_option.use_deep_think, false);
  assert.equal(defaults.completion_option.use_auto_cot, false);
  assert.match(defaults.local_conversation_id, UUID4_RE);
  assert.match(defaults.local_message_id, UUID4_RE);
  assert.notEqual(defaults.local_conversation_id, defaults.local_message_id);
});

test('samantha sent_event: skill 透传并派生 action_bar_skill_id', () => {
  const skill = { skill_type: 17, skill_type_no_default: 17, skill_id: '17', skill_id_no_default: '17' };
  const ev = buildSamanthaEvent({ text: '生成视频', skill, ...IDS });
  assert.deepEqual(ev.messages[0].skill, skill);
  assert.equal(ev.completion_option.action_bar_skill_id, 17);
  // 不传 skill 时不带 action_bar_skill_id
  const plain = buildSamanthaEvent({ text: 'hi', ...IDS });
  assert.equal('action_bar_skill_id' in plain.completion_option, false);
});

test('samantha sent_event: 文生图变体 content_type=2009 + skill_type=3', () => {
  const ev = buildImageGenEvent({ prompt: '一只橘猫', ratio: '1:1', refImageKey: 'ref-key-1', ...IDS });
  const msg = ev.messages[0];
  assert.equal(msg.content_type, 2009);
  assert.deepEqual(msg.skill, {
    skill_type: 3,
    skill_type_no_default: 3,
    skill_id: '3',
    skill_id_no_default: '3',
  });
  assert.deepEqual(JSON.parse(msg.content), { text: '一只橘猫', ratio: '1:1' });
  assert.deepEqual(msg.attachments, [
    { type: 'image', key: 'ref-key-1', extra: { refer_types: 'overall' } },
  ]);
  assert.deepEqual(msg.references, []);
  assert.equal(ev.completion_option.action_bar_skill_id, 3);
  assert.equal(ev.completion_option.use_deep_think, false);
  assert.equal(ev.completion_option.use_auto_cot, false);
  assert.equal(ev.completion_option.need_create_conversation, true);
  assert.equal(ev.completion_option.launch_stage, 1);
  assert.deepEqual(ev.evaluate_option, { web_ab_params: '' });
  assert.equal(ev.local_conversation_id, 'conv-uuid');
  assert.equal(ev.local_message_id, 'msg-uuid');
});

test('samantha sent_event: 文生图 ratio / refImageKey 可选', () => {
  const bare = buildImageGenEvent({ prompt: 'a dog', ...IDS });
  const msg = bare.messages[0];
  assert.deepEqual(JSON.parse(msg.content), { text: 'a dog' });
  assert.deepEqual(msg.attachments, []);
  assert.equal(bare.completion_option.action_bar_skill_id, 3);

  // 空字符串 ratio / refImageKey 等同未传
  const blank = buildImageGenEvent({ prompt: 'a dog', ratio: '', refImageKey: '', ...IDS });
  assert.deepEqual(JSON.parse(blank.messages[0].content), { text: 'a dog' });
  assert.deepEqual(blank.messages[0].attachments, []);

  // 缺省 local id 生成 uuid4
  const defaults = buildImageGenEvent({ prompt: 'x' });
  assert.match(defaults.local_conversation_id, UUID4_RE);
  assert.match(defaults.local_message_id, UUID4_RE);
});

test('samantha sse: CMPL 文本块与 FIN 结束', () => {
  const cmpl = {
    event_type: 2001,
    event_data: JSON.stringify({
      message: {
        message_id: 'm-1',
        reply_id: 'r-1',
        content_type: 2001,
        content: JSON.stringify({ text: '你好' }),
        status: 1,
        chunk_seq: 1,
      },
      status: 1,
    }),
  };
  const p = parseSamanthaSseChunk(sseBlock(cmpl));
  assert.equal(p.ok, true);
  assert.equal(p.eventType, 2001);
  assert.equal(p.isCmpl, true);
  assert.equal(p.isFin, false);
  assert.equal(p.isError, false);
  assert.equal(p.contentType, 2001);
  assert.equal(p.text, '你好');
  assert.equal(p.think, '');
  assert.equal(p.messageId, 'm-1');
  assert.equal(p.replyId, 'r-1');
  assert.equal(p.status, 1);
  assert.deepEqual(p.images, []);

  // event_data 为对象（非字符串）同样可解析
  const cmplObj = {
    event_type: 2001,
    event_data: { message: { content_type: 10000, content: { text: 'world' } } },
  };
  const p2 = parseSamanthaSseChunk(sseBlock(cmplObj));
  assert.equal(p2.ok, true);
  assert.equal(p2.text, 'world');

  const fin = {
    event_type: 2003,
    event_data: JSON.stringify({
      message: { message_id: 'm-1', content_type: 2003, content: '{"text": ""}' },
      status: 2,
    }),
  };
  const f = parseSamanthaSseChunk(sseBlock(fin));
  assert.equal(f.ok, true);
  assert.equal(f.eventType, 2003);
  assert.equal(f.isFin, true);
  assert.equal(f.isCmpl, false);
  assert.equal(f.text, '');
  assert.equal(f.status, 2);

  // 纯 JSON（无 data: 前缀）也能解析
  const plain = parseSamanthaSseChunk(JSON.stringify(cmpl));
  assert.equal(plain.ok, true);
  assert.equal(plain.text, '你好');
});

test('samantha sse: 思考块（2008 / 10040）与建议（2002）', () => {
  const think = {
    event_type: 2001,
    event_data: JSON.stringify({
      message: { content_type: 2008, content: JSON.stringify({ think: '先分析题意', text: '' }) },
    }),
  };
  const t = parseSamanthaSseChunk(sseBlock(think));
  assert.equal(t.ok, true);
  assert.equal(t.contentType, 2008);
  assert.equal(t.think, '先分析题意');
  assert.equal(t.text, '');

  const mixed = {
    event_type: 2001,
    event_data: JSON.stringify({
      message: { content_type: 2008, content: JSON.stringify({ think: '', text: '答案' }) },
    }),
  };
  assert.equal(parseSamanthaSseChunk(sseBlock(mixed)).text, '答案');

  const title = {
    event_type: 2001,
    event_data: JSON.stringify({
      message: { content_type: 10040, content: JSON.stringify({ finish_title: '思考标题', title: 't', text: 'x' }) },
    }),
  };
  assert.equal(parseSamanthaSseChunk(sseBlock(title)).think, '思考标题');

  const suggest = {
    event_type: 2001,
    event_data: JSON.stringify({
      message: { content_type: 2002, content: JSON.stringify({ suggest: ['继续', '换一种说法'] }) },
    }),
  };
  assert.deepEqual(parseSamanthaSseChunk(sseBlock(suggest)).suggestions, ['继续', '换一种说法']);

  const suggestStr = {
    event_type: 2001,
    event_data: JSON.stringify({
      message: { content_type: 2002, content: JSON.stringify({ suggest: '再来一次' }) },
    }),
  };
  assert.deepEqual(parseSamanthaSseChunk(sseBlock(suggestStr)).suggestions, ['再来一次']);
});

test('samantha sse: 文生图结果提取图片 URL（content_type=2010）', () => {
  const imgEvent = {
    event_type: 2001,
    event_data: JSON.stringify({
      message: {
        message_id: 'img-msg',
        content_type: 2010,
        content: JSON.stringify({
          data: [
            {
              key: 'img-key-1',
              image_thumb: { url: 'https://cdn.example/t.jpg', width: 256, height: 256, format: 'jpeg' },
              image_ori: { url: 'https://cdn.example/o.png', width: 1024, height: 1024, format: 'png' },
              image_raw: { url: 'https://cdn.example/r.png' },
            },
            {
              key: 'img-key-2',
              image_thumb: { url: 'https://cdn.example/t2.jpg', width: 128, height: 128, format: 'jpeg' },
            },
          ],
        }),
      },
    }),
  };
  const p = parseSamanthaSseChunk(sseBlock(imgEvent));
  assert.equal(p.ok, true);
  assert.equal(p.contentType, 2010);
  assert.equal(p.images.length, 2);
  assert.deepEqual(p.images[0], {
    key: 'img-key-1',
    url: 'https://cdn.example/o.png',
    thumbUrl: 'https://cdn.example/t.jpg',
    oriUrl: 'https://cdn.example/o.png',
    rawUrl: 'https://cdn.example/r.png',
    width: 1024,
    height: 1024,
    format: 'png',
  });
  assert.equal(p.images[1].key, 'img-key-2');
  assert.equal(p.images[1].url, 'https://cdn.example/t2.jpg');
  assert.equal(p.images[1].width, 128);
  assert.equal(p.images[1].format, 'jpeg');
});

test('samantha sse: 错误事件（2005 / gateway-error）与坏数据', () => {
  const err = parseSamanthaSseChunk(sseBlock({ event_type: 2005, event_data: '当前服务访问频繁' }));
  assert.equal(err.ok, true);
  assert.equal(err.eventType, 2005);
  assert.equal(err.isError, true);
  assert.equal(err.error.message, '当前服务访问频繁');

  const gw = parseSamanthaSseChunk(sseBlock({ code: 1001, message: '登录已过期' }, 'gateway-error'));
  assert.equal(gw.ok, true);
  assert.equal(gw.event, 'gateway-error');
  assert.equal(gw.isError, true);
  assert.equal(gw.error.code, '1001');
  assert.equal(gw.error.message, '登录已过期');

  const bad = parseSamanthaSseChunk('data: {not-json\n\n');
  assert.equal(bad.ok, false);
  assert.equal(bad.eventType, 0);
  assert.equal(bad.text, '');
  assert.deepEqual(bad.images, []);
  assert.equal(bad.isError, false);

  const empty = parseSamanthaSseChunk('');
  assert.equal(empty.ok, false);
  assert.equal(empty.eventType, 0);

  const nullInput = parseSamanthaSseChunk(null);
  assert.equal(nullInput.ok, false);
});
