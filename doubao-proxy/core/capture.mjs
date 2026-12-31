/**
 * 内部捕获 sink + 最小假响应：用于 compact 摘要在进程内调用共享通道而不走 HTTP 响应。
 */
import { EventEmitter } from 'node:events';

export function createMemoryResponse() {
  const emitter = new EventEmitter();
  const res = {
    statusCode: 200, headersSent: false, writableEnded: false, headers: {}, chunks: [],
    socket: { setNoDelay() {} },
    on(ev, fn) { emitter.on(ev, fn); return res; },
    once(ev, fn) { emitter.once(ev, fn); return res; },
    emit(ev, ...args) { return emitter.emit(ev, ...args); },
    setHeader(k, v) { res.headers[String(k).toLowerCase()] = v; },
    getHeader(k) { return res.headers[String(k).toLowerCase()]; },
    removeHeader(k) { delete res.headers[String(k).toLowerCase()]; },
    writeHead(status, headers) {
      res.statusCode = status;
      res.headersSent = true;
      if (headers && typeof headers === 'object') for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
      return res;
    },
    write(chunk) {
      if (chunk != null) res.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      return true;
    },
    end(chunk) {
      if (chunk != null) res.chunks.push(Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk));
      if (!res.writableEnded) { res.writableEnded = true; emitter.emit('close'); }
      return res;
    },
    text() { return res.chunks.join(''); },
  };
  return res;
}

export function createCaptureSink() {
  let started = false;
  const sink = {
    protocol: 'capture',
    id: 'cap_' + Date.now().toString(36),
    result: null,
    get started() { return started; },
    start() { started = true; },
    setInputTokens() {},
    thinking(delta) {
      if (delta) sink.pendingThought = (sink.pendingThought || '') + delta;
    },
    text(delta) {
      if (delta) sink.pendingText = (sink.pendingText || '') + delta;
    },
    toolUse() {},
    closeOpen() {},
    finish({ blocks = [], stopReason = 'end_turn', usage = {} } = {}) {
      sink.result = { ok: true, blocks: Array.isArray(blocks) ? blocks : [], stopReason, usage };
    },
    error(status, info = {}) {
      sink.result = { ok: false, status, error: info };
    },
    streamError(message) {
      sink.result = { ok: false, status: 502, error: { message: String(message || '') } };
    },
    streamErrorEvent(info = {}) {
      sink.result = { ok: false, status: 400, error: info };
    },
  };
  return sink;
}
