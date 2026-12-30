/**
 * 每日标记（例如 GINKA free 当日公共池耗尽）：按北京日期存一条 { day, exhausted }。
 * 跨天自动失效，不需要定时清理。
 */
import fs from 'node:fs';
import path from 'node:path';

export function beijingDay(ts = Date.now()) {
  const d = new Date(ts + 8 * 3600 * 1000);
  return d.getUTCFullYear() + '-' + String(d.getUTCMonth() + 1).padStart(2, '0') + '-' + String(d.getUTCDate()).padStart(2, '0');
}

export function createDailyMark(file) {
  function read() {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return {}; }
  }
  function write(mark) {
    try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(mark), 'utf8'); } catch {}
  }
  return {
    file,
    /** 今天是否已标记 */
    isMarked(ts = Date.now()) {
      const m = read();
      return m.day === beijingDay(ts) && m.exhausted === true;
    },
    mark(ts = Date.now()) {
      write({ day: beijingDay(ts), exhausted: true, at: new Date(ts).toISOString() });
    },
    clear() {
      write({ day: '', exhausted: false });
    },
  };
}