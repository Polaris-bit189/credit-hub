/**
 * 轻量异步文件日志器：
 *  - 写入先入内存队列，批量 fs.promises.appendFile（不阻塞请求路径）
 *  - 单文件超过 maxBytes 自动轮转（file → file.1 → … → file.keep，最老的删除）
 *  - 任何 I/O 错误静默忽略（日志不能拖垮网关）
 */
import fs from 'node:fs';
import path from 'node:path';

export function createLogger(file, { maxBytes = 2 * 1024 * 1024, keep = 2 } = {}) {
  let size = null; // 惰性读取现有大小
  let queue = [];
  let flushing = null; // 正在进行的 flush Promise
  let timer = null;

  try { fs.mkdirSync(path.dirname(file), { recursive: true }); } catch {}

  function currentSize() {
    if (size === null) {
      try { size = fs.statSync(file).size; } catch { size = 0; }
    }
    return size;
  }

  function rotate(incoming) {
    if (currentSize() === 0 || currentSize() + incoming <= maxBytes) return;
    try { fs.rmSync(`${file}.${keep}`, { force: true }); } catch {}
    for (let i = keep - 1; i >= 1; i--) {
      try { fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`); } catch {}
    }
    try { fs.renameSync(file, `${file}.1`); } catch {}
    size = 0;
  }

  async function drain() {
    while (queue.length > 0) {
      const chunk = queue.join('');
      queue = [];
      rotate(Buffer.byteLength(chunk));
      try {
        await fs.promises.appendFile(file, chunk, 'utf8');
        size = (size ?? 0) + Buffer.byteLength(chunk);
      } catch {}
    }
  }

  function flush() {
    // 注意：不能在 drain() 内部 finally 里清 flushing —— 队列为空时 drain 同步跑完，
    // finally 先于 `flushing = drain()` 赋值执行，会把已完成的 Promise 留在 flushing 上，
    // 之后所有 flush() 都直接返回它，队列再也不会落盘（定时器空转的日志丢行）。
    if (!flushing) flushing = drain().finally(() => { flushing = null; });
    return flushing;
  }

  /** 追加一行（自动带 \n）；同步返回，不等待落盘 */
  function write(line) {
    queue.push(String(line) + '\n');
    if (queue.length >= 50) { void flush(); return; }
    if (!timer) {
      timer = setTimeout(() => { timer = null; void flush(); }, 50);
      timer.unref?.();
    }
  }

  return { write, flush, file };
}