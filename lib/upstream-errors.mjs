/**
 * 上游错误文案的公共识别：上下文超长判定 + 上限数字解析。
 * pool / doubao-proxy 共用同一份正则，避免各家各写一套漏识别。
 */

export const TOO_LONG_RE = /prompt is too long|context[_\s-]?(?:length|window).{0,24}(?:exceed|limit|maximum)|maximum context length|exceeds? (?:the )?max(?:imum)? (?:context|token|input)|too many tokens|超过.{0,6}(?:最大|上限|长度)|输入.{0,6}(?:超长|过长)|613020001/i;

/** 上游报错文本是否表示「上下文超长」 */
export function isTooLong(text) {
  return TOO_LONG_RE.test(String(text || ''));
}

/**
 * 从报错文案里解析上下文上限（tokens）；解析不到返回 null。
 * 支持："prompt is too long: 100001 tokens > 100000 maximum"、
 * "maximum context length is 128000 tokens"、"limit 200000" 等。
 */
export function parseContextLimit(text) {
  const s = String(text || '');
  const patterns = [
    /(\d[\d,]*)\s*tokens?\s*>\s*(\d[\d,]*)\s*maximum/i,
    /maximum context (?:length|window)[^\d]{0,16}(\d[\d,]*)/i,
    /(?:context|token|input)[^\d]{0,20}(?:limit|max(?:imum)?)[^\d]{0,10}(\d[\d,]*)/i,
  ];
  for (const re of patterns) {
    const m = s.match(re);
    if (!m) continue;
    const n = Number(String(m[m.length - 1]).replace(/,/g, ''));
    if (Number.isFinite(n) && n >= 1000) return n;
  }
  return null;
}