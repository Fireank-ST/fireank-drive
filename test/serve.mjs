// Local bridge: Node http server -> worker.fetch with mock R2 (for browser-based UI testing)
// 用法：node test/serve.mjs 然后浏览器开 http://127.0.0.1:8788（admin 密码: pw）
// 可选环境变量：TS_SITE_KEY / TS_SECRET 注入 Turnstile（Cloudflare 官方测试密钥：
//   站点 1x00000000000000000000AA（总是通过）/ 密钥 1x0000000000000000000000000000000AA）
import http from 'http';
import { copyFileSync } from 'fs';
import { createTestDb } from './d1.mjs';
import { fileURLToPath } from 'url';
import { dirname, join } from 'path';
const __dir = dirname(fileURLToPath(import.meta.url));
copyFileSync(join(__dir, '..', 'worker.js'), join(__dir, 'worker.mjs'));
const worker = (await import('./worker.mjs')).default;

class MockBucket {
  constructor() { this.store = new Map(); }
  async get(key, opts) {
    const e = this.store.get(key);
    if (!e) return null;
    const full = e.data;
    let view = full, rangeInfo;
    const rng = opts && opts.range;
    if (rng && typeof rng.get === 'function') {
      const hv = rng.get('range');
      if (hv) {
        const m = /^bytes=(\d*)-(\d*)$/.exec(hv.trim());
        if (!m || (m[1] === '' && m[2] === '')) throw new Error('invalid range');
        const size = full.byteLength;
        let start, end;
        if (m[1] === '') { const sfx = parseInt(m[2], 10); if (!sfx) throw new Error('bad'); start = Math.max(0, size - sfx); end = size - 1; }
        else { start = parseInt(m[1], 10); end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1); if (start >= size || start > end) throw new Error('unsat'); }
        view = full.subarray(start, end + 1);
        rangeInfo = { offset: start, length: end - start + 1 };
      }
    }
    return {
      key, size: full.byteLength,
      range: rangeInfo || { offset: 0, length: full.byteLength }, // 模拟真实 R2：普通 get 也填充 range
      httpMetadata: e.httpMetadata, httpEtag: '"mock"', uploaded: e.uploaded,
      body: new Blob([view]).stream(),
      async text() { return new TextDecoder().decode(view); },
      writeHttpMetadata(h) { if (e.httpMetadata && e.httpMetadata.contentType) h.set('content-type', e.httpMetadata.contentType); },
    };
  }
  async head(key) {
    const e = this.store.get(key);
    return e ? { key, size: e.data.byteLength, httpMetadata: e.httpMetadata, httpEtag: '"mock"', uploaded: e.uploaded } : null;
  }
  async put(key, value, opts) {
    let data;
    if (value && typeof value.getReader === 'function') {
      const chunks = []; const reader = value.getReader();
      for (;;) { const { done, value: v } = await reader.read(); if (done) break; chunks.push(Buffer.from(v)); }
      data = Buffer.concat(chunks);
    } else if (typeof value === 'string') data = Buffer.from(value);
    else if (value instanceof Uint8Array) data = Buffer.from(value);
    else if (value instanceof ArrayBuffer) data = Buffer.from(new Uint8Array(value));
    else data = Buffer.alloc(0);
    this.store.set(key, { data, httpMetadata: (opts || {}).httpMetadata || {}, uploaded: new Date().toISOString() });
  }
  async delete(keys) { (Array.isArray(keys) ? keys : [keys]).forEach(k => this.store.delete(k)); }
  // 分片上传：本地也能测断点续传（真实 R2 由 runtime 提供）
  createMultipartUpload(key) {
    this.mpuSeq = (this.mpuSeq || 0) + 1;
    return this._mpu(key, 'mpu-' + this.mpuSeq);
  }
  resumeMultipartUpload(key, uploadId) { return this._mpu(key, uploadId); }
  _mpu(key, uploadId) {
    const self = this;
    self.mpus = self.mpus || new Map();
    if (!self.mpus.has(uploadId)) self.mpus.set(uploadId, { key, parts: new Map() });
    const state = () => self.mpus.get(uploadId);
    return {
      uploadId,
      async uploadPart(partNumber, body) {
        let data;
        if (body && typeof body.getReader === 'function') {
          const chunks = []; const rd = body.getReader();
          for (;;) { const { done, value } = await rd.read(); if (done) break; chunks.push(Buffer.from(value)); }
          data = Buffer.concat(chunks);
        } else if (typeof body === 'string') data = Buffer.from(body);
        else if (body instanceof Uint8Array) data = Buffer.from(body);
        else data = Buffer.alloc(0);
        const st = state();
        if (!st) throw new Error('no such upload');
        st.parts.set(Number(partNumber), data);
        return { partNumber: Number(partNumber), etag: '"etag-' + partNumber + '"' };
      },
      async complete(parts) {
        const st = state();
        if (!st) throw new Error('no such upload');
        const list = (parts || []).slice().sort((a, b) => a.partNumber - b.partNumber);
        const bufs = list.map((p) => st.parts.get(p.partNumber) || Buffer.alloc(0));
        self.store.set(key, { data: Buffer.concat(bufs), httpMetadata: {}, uploaded: new Date().toISOString() });
        self.mpus.delete(uploadId);
      },
      async abort() { self.mpus.delete(uploadId); }
    };
  }
  async list(opts) {
    opts = opts || {};
    const prefix = opts.prefix || '', delimiter = opts.delimiter, limit = opts.limit || 1000;
    const keys = [...this.store.keys()].filter(k => k.startsWith(prefix)).sort();
    let start = opts.cursor ? parseInt(opts.cursor, 10) : 0;
    const objects = []; const delimitedPrefixes = new Set();
    let truncated = false, cursor = null, i = start;
    for (; i < keys.length; i++) {
      const k = keys[i];
      if (delimiter) {
        const rest = k.slice(prefix.length);
        const di = rest.indexOf(delimiter);
        if (di !== -1) { delimitedPrefixes.add(prefix + rest.slice(0, di + 1)); continue; }
      }
      if (objects.length >= limit) { truncated = true; cursor = String(i); break; }
      const e = this.store.get(k);
      objects.push({ key: k, size: e.data.byteLength, uploaded: e.uploaded });
    }
    return { objects, delimitedPrefixes: [...delimitedPrefixes], truncated, cursor };
  }
}

const env = {
  MY_BUCKET: new MockBucket(),
  DB: createTestDb(),
  ADMIN_PASSWORD: 'pw',
  ADMIN_PASSWORD_HASH: process.env.ADMIN_PASSWORD_HASH || '',
  TURNSTILE_SITE_KEY: process.env.TS_SITE_KEY || '',
  TURNSTILE_SECRET: process.env.TS_SECRET || '',
  // 手动测试用：调小限额就能看到进度条填充效果（线上对应 STORAGE_LIMIT_BYTES）
  STORAGE_LIMIT_BYTES: process.env.STORAGE_LIMIT_BYTES || ''
};

http.createServer(async (nodeReq, nodeRes) => {
  try {
    const url = 'http://127.0.0.1:8788' + nodeReq.url;
    const headers = {};
    for (const [k, v] of Object.entries(nodeReq.headers)) if (typeof v === 'string') headers[k] = v;
    let body;
    if (nodeReq.method !== 'GET' && nodeReq.method !== 'HEAD') {
      const chunks = []; for await (const c of nodeReq) chunks.push(c);
      body = Buffer.concat(chunks);
    }
    const resp = await worker.fetch(new Request(url, { method: nodeReq.method, headers, body }), env);
    const outHeaders = {};
    resp.headers.forEach((v, k) => { outHeaders[k] = v; });
    nodeRes.writeHead(resp.status, outHeaders);
    nodeRes.end(Buffer.from(await resp.arrayBuffer()));
  } catch (err) {
    nodeRes.writeHead(500); nodeRes.end(String(err && err.stack || err));
  }
}).listen(8788, () => console.log('bridge ready on http://127.0.0.1:8788'));
