/**
 * cdp.js —— 极简 Chrome DevTools Protocol 客户端（Node 原生 WebSocket）
 *
 * 只够这个项目用：连上、发命令、听事件。
 */

"use strict";

class CDP {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this._id = 0;
    this._pending = new Map();
    this._handlers = new Map();
  }

  connect() {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error("连接超时")), 8000);

      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(this);
      });
      ws.addEventListener("error", (e) => {
        clearTimeout(timer);
        reject(new Error("WebSocket 错误：" + (e.message || "unknown")));
      });
      ws.addEventListener("message", (ev) => {
        let msg;
        try {
          msg = JSON.parse(ev.data);
        } catch (_) {
          return;
        }
        if (msg.id && this._pending.has(msg.id)) {
          const { resolve: res, reject: rej } = this._pending.get(msg.id);
          this._pending.delete(msg.id);
          if (msg.error) rej(new Error(`${msg.error.message} (${msg.error.code})`));
          else res(msg.result);
          return;
        }
        if (msg.method) {
          const hs = this._handlers.get(msg.method);
          if (hs) for (const h of hs) h(msg.params);
        }
      });
    });
  }

  send(method, params) {
    const id = ++this._id;
    return new Promise((resolve, reject) => {
      this._pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params: params || {} }));
      setTimeout(() => {
        if (this._pending.has(id)) {
          this._pending.delete(id);
          reject(new Error(`命令超时：${method}`));
        }
      }, 15000);
    });
  }

  on(method, handler) {
    if (!this._handlers.has(method)) this._handlers.set(method, []);
    this._handlers.get(method).push(handler);
  }

  /** 等某个事件出现（带超时） */
  waitFor(method, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`等待事件超时：${method}`)), timeoutMs);
      const handler = (params) => {
        clearTimeout(timer);
        const arr = this._handlers.get(method) || [];
        const i = arr.indexOf(handler);
        if (i >= 0) arr.splice(i, 1);
        resolve(params);
      };
      this.on(method, handler);
    });
  }

  close() {
    try {
      this.ws.close();
    } catch (_) {
      /* ignore */
    }
  }
}

/** 取浏览器级 WebSocket 地址 */
async function browserWs(port = 9222) {
  const r = await fetch(`http://127.0.0.1:${port}/json/version`);
  const v = await r.json();
  return v.webSocketDebuggerUrl;
}

/** 取所有页面级目标 */
async function listTargets(port = 9222) {
  const r = await fetch(`http://127.0.0.1:${port}/json/list`);
  return await r.json();
}

module.exports = { CDP, browserWs, listTargets };
