/**
 * Panel（多模型面板 / 多模型互评）：一个虚拟模型，把同一个请求并行发给多个「成员」模型，
 * 收集各自的回答，可选再用一个「汇总模型」融合成一个答案。
 *
 * config.panels 形状：
 *   "panel:code-review": {
 *     "members": ["pool-main", "pool-minimax"],       // 成员：route 名 / modelGroup 名 / panel 名
 *     "merge": "pool-main"                            // 可选：融合用的模型（不填则直接把各成员答案拼起来）
 *   }
 *
 * 请求 `model: "panel:code-review"` 时，客户端会收到一个 Anthropic Message，
 * 内容里带每个成员的回答 + 融合结论（纯网关侧，客户端零改动）。
 *
 * 纯函数部分（isPanel / panelMembers / buildMergePrompt / formatPanelAnswer / anonymizeAnswers / buildReviewPrompt）无 I/O，便于单测。
 */

/** 是否是 panel 请求（model 名以 `panel:` 开头，或命中 config.panels） */
export function isPanelName(cfg, name) {
  const n = String(name || '');
  if (n.startsWith('panel:')) return true;
  return !!(cfg?.panels && Object.prototype.hasOwnProperty.call(cfg.panels, n));
}

/** 取某个 panel 的成员列表（去重、保序、过滤空） */
export function panelMembers(cfg, name) {
  const p = cfg?.panels?.[String(name || '')];
  const list = Array.isArray(p?.members) ? p.members : [];
  const out = [];
  const seen = new Set();
  for (const m of list) {
    const s = String(m || '').trim();
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

/** 取 panel 的融合模型（可选） */
export function panelMergeModel(cfg, name) {
  const p = cfg?.panels?.[String(name || '')];
  return typeof p?.merge === 'string' ? p.merge : '';
}

/** 是否启用 Review 阶段（panel 配置里 review === true 才启用，默认 false → 两阶段） */
export function panelReviewEnabled(cfg, name) {
  const p = cfg?.panels?.[String(name || '')];
  return p?.review === true;
}

/** 把各成员的回答匿名化：去掉 member 名，按顺序标为答案 A/B/C...，供评审阶段使用 */
export function anonymizeAnswers(answers) {
  const list = Array.isArray(answers) ? answers : [];
  return list.map((a, i) => ({ label: String.fromCharCode(65 + (i % 26)), text: String(a?.text || '').trim() || '（无回答）' }));
}

/**
 * 评审提示词：让成员对匿名化后的各答案做评分/点评。
 * @param {string} question 原始问题
 * @param {Array<{label: string, text: string}>} anonymousAnswers anonymizeAnswers 的输出
 */
export function buildReviewPrompt(question, anonymousAnswers) {
  const list = Array.isArray(anonymousAnswers) ? anonymousAnswers : [];
  const parts = list.map((a, i) => `【回答 ${String(a?.label || String.fromCharCode(65 + (i % 26)))}】\n${String(a?.text || '').trim() || '（无回答）'}`).join('\n\n');
  return `你是多模型评审的评审者。请基于原问题对下面匿名化后的各份回答做评分与点评，指出错误、遗漏与更优的做法。\n\n【原问题】\n${String(question || '').trim()}\n\n【各回答】\n${parts}\n\n请输出：\n1. 对每个回答的评分（1-10）与简短理由\n2. 哪个回答最好及理由\n3. 你认可的最终答案要点`;
}

/**
 * 把各成员的回答拼成给「汇总模型」的提示词：让它比较并给出最终结论。
 * @param {string} question 原始问题
 * @param {Array<{member: string, text: string}>} answers
 * @param {Array<{member: string, text: string}>} [reviews] 可选：互评结果（有则一并喂给汇总模型）
 */
export function buildMergePrompt(question, answers, reviews) {
  const list = Array.isArray(answers) ? answers : [];
  const parts = list.map((a, i) => `【成员 ${i + 1}：${a.member}】\n${String(a.text || '').trim() || '（无回答）'}`).join('\n\n');
  const rlist = Array.isArray(reviews) ? reviews : [];
  let reviewSection = '';
  if (rlist.length) {
    const rparts = rlist.map((r, i) => `【成员 ${i + 1}：${r.member}】\n${String(r.text || '').trim() || '（无回答）'}`).join('\n\n');
    reviewSection = `\n\n【各成员互评】\n${rparts}`;
  }
  return `你是多模型评审的汇总者。下面是多个模型对同一个问题的回答，请比较它们的异同、指出分歧，并给出最终结论。\n\n【原问题】\n${String(question || '').trim()}\n\n【各模型回答】\n${parts}${reviewSection}\n\n请输出：\n1. 各模型回答的要点对比（简短）\n2. 分歧点（如果有）\n3. 最终结论`;
}

/** 把各成员的回答格式化成面板结果（没有汇总模型时直接用） */
export function formatPanelAnswer(answers, { merged = '', reviews } = {}) {
  const list = Array.isArray(answers) ? answers : [];
  const head = list.map((a, i) => `### 成员 ${i + 1}：${a.member}\n${String(a.text || '').trim() || '（无回答）'}`).join('\n\n');
  const rlist = Array.isArray(reviews) ? reviews : [];
  let out = head;
  if (rlist.length) {
    const rparts = rlist.map((r, i) => `#### 成员 ${i + 1}：${r.member}\n${String(r.text || '').trim() || '（无回答）'}`).join('\n\n');
    out = `${head}\n\n### 互评\n${rparts}`;
  }
  return merged ? `${out}\n\n### 汇总\n${String(merged).trim()}` : out;
}

/** 成员回答的文本提取：Anthropic Message JSON 的 content 里取 text 块拼接 */
export function extractTextFromAnthropicMessage(msg) {
  const blocks = Array.isArray(msg?.content) ? msg.content : [];
  return blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('');
}

/** 成员回答的文本提取：OpenAI chat.completion JSON */
export function extractTextFromOpenAIMessage(oai) {
  return String(oai?.choices?.[0]?.message?.content || '');
}
