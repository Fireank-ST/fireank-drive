// E2E test for R2 Cloud Drive worker — mock R2 bucket, exercise real fetch handler
import worker from '../src/index.js';
import { storageProviderInfo } from '../src/storage-config.js';
import { createTestDb } from './d1.mjs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// ---------- Mock R2 ----------
class MockBucket {
  constructor() { this.store = new Map(); this.deleteCalls = []; }
  async get(key, opts) {
    const e = this.store.get(key);
    if (!e) return null;
    const full = e.data;
    let view = full;
    let rangeInfo;
    const rng = opts && opts.range;
    if (rng) {
      const size = full.byteLength;
      let start, end; // inclusive
      if (typeof rng.get === 'function') {
        // Headers object — parse Range header like real R2 does
        const hv = rng.get('range');
        if (hv) {
          const m = /^bytes=(\d*)-(\d*)$/.exec(hv.trim());
          if (!m || (m[1] === '' && m[2] === '')) throw new Error('invalid range');
          if (m[1] === '') {
            const suffix = parseInt(m[2], 10);
            if (!suffix) throw new Error('invalid suffix');
            start = Math.max(0, size - suffix); end = size - 1;
          } else {
            start = parseInt(m[1], 10);
            end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
            if (start >= size || start > end) throw new Error('range not satisfiable');
          }
          view = full.subarray(start, end + 1);
          rangeInfo = { offset: start, length: end - start + 1 };
        }
      } else {
        if (typeof rng.suffix === 'number') {
          start = Math.max(0, size - rng.suffix); end = size - 1;
        } else {
          start = rng.offset || 0;
          end = typeof rng.length === 'number' ? Math.min(start + rng.length - 1, size - 1) : size - 1;
          if (start >= size) throw new Error('range not satisfiable');
        }
        view = full.subarray(start, end + 1);
        rangeInfo = { offset: start, length: end - start + 1 };
      }
    }
    return {
      key, size: full.byteLength,
      // 模拟真实 R2 行为：普通 get()（未传 range 参数）也会填充 range = {offset:0, length:size}
      // —— 生产事故根源，mock 必须保真，防止"无端 206"回归
      range: rangeInfo || { offset: 0, length: full.byteLength },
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
  // 分片上传（断点续传测试要用；真实 R2 由 runtime 提供，这里实现最小语义）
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
  async delete(keys) {
    const arr = Array.isArray(keys) ? keys : [keys];
    this.deleteCalls.push({ batch: Array.isArray(keys), count: arr.length });
    arr.forEach(k => this.store.delete(k));
  }
  async list(opts) {
    opts = opts || {};
    const prefix = opts.prefix || '';
    const delimiter = opts.delimiter;
    const limit = opts.limit || 1000;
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

// ---------- helpers ----------
const env = { MY_BUCKET: new MockBucket(), DB: createTestDb(), ADMIN_PASSWORD: 'test-admin-pw' };
// 元数据现在在 D1：测试里直接查库断言（node:sqlite 是同步 API）
const dbq = (sql, ...args) => env.DB._sqlite.prepare(sql).get(...args);
const dba = (sql, ...args) => env.DB._sqlite.prepare(sql).all(...args);
const BASE = 'https://drive.test';
let passed = 0, failed = 0;
function ok(cond, name, extra) {
  if (cond) { passed++; console.log('  PASS ' + name); }
  else { failed++; console.log('  FAIL ' + name + (extra !== undefined ? ' -> ' + JSON.stringify(extra) : '')); }
}
async function api(method, path, { cookie, json, form, headers: extraHeaders, env: envOverride } = {}) {
  const headers = Object.assign({}, extraHeaders || {});
  if (cookie) headers['Cookie'] = cookie;
  let body;
  if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
  if (form !== undefined) body = form;
  const resp = await worker.fetch(new Request(BASE + path, { method, headers, body }), envOverride || env);
  let data = null;
  const ct = resp.headers.get('content-type') || '';
  if (ct.includes('json')) data = await resp.json();
  return { status: resp.status, data, resp };
}
function cookieOf(resp) {
  const sc = resp.headers.get('set-cookie') || '';
  return sc.split(';')[0];
}
function mkForm(files, prefix) {
  const fd = new FormData();
  for (const [name, content] of files) fd.append('file', new File([content], name, { type: 'text/plain' }));
  if (prefix) fd.append('prefix', prefix);
  return fd;
}

// ---------- tests ----------
console.log('== auth ==');
const adminLogin = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' } });
ok(adminLogin.status === 200 && adminLogin.data.success, 'admin login', adminLogin.data);
const adminCookie = cookieOf(adminLogin.resp);

let r = await api('POST', '/api/admin/users', { cookie: adminCookie, json: { username: 'bob', password: 'bobpw' } });
ok(r.status === 200 && r.data.success, 'create user bob', r.data);
const bobLogin = await api('POST', '/api/auth/login', { json: { username: 'bob', password: 'bobpw' } });
ok(bobLogin.status === 200 && bobLogin.data.success, 'bob login', bobLogin.data);
const bobCookie = cookieOf(bobLogin.resp);

console.log('== upload ==');
r = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm([['a.txt', 'admin file']]) });
ok(r.status === 200 && r.data.success, 'admin uploads a.txt', r.data);
r = await api('POST', '/api/upload', { cookie: bobCookie, form: mkForm([['b.txt', 'bob file']]) });
ok(r.status === 200 && r.data.success, 'bob uploads b.txt', r.data);

// 文件名清洗：文件名会进 _files_meta.json，再被管理端表格拼进 title="..." 属性。
// 浏览器 FormData 把文件名里的 " 序列化成 %22，multipart 解析时还原成 " —— 这条路真的走得通，
// 所以必须在落盘前清掉（否则就是一个存储型 XSS 的载体）。
console.log('== upload: 文件名清洗（属性注入的载体） ==');
r = await api('POST', '/api/upload', { cookie: bobCookie, form: mkForm([['a%22b.html', 'x']], 'xss') });
ok(r.status === 200 && r.data.success, '文件名含双引号仍可上传', r.data);
const dirtyKey = (r.data.uploaded && r.data.uploaded[0] && r.data.uploaded[0].key) || '';
ok(dirtyKey === 'xss/a_b.html', '落盘 key 把双引号替换为下划线', dirtyKey);
ok(!env.MY_BUCKET.store.has('xss/a"b.html'), '不存在含双引号的 key');
r = await api('POST', '/api/mkdir', { cookie: adminCookie, json: { name: 'x"y', prefix: 'xss' } });
ok(r.status === 200 && r.data.key === 'xss/x_y/', 'mkdir 同样清洗双引号', r.data);
// 清理，避免影响后续按目录/搜索结果计数的断言
await api('DELETE', '/api/file/xss/a_b.html', { cookie: adminCookie });
await api('DELETE', '/api/file/xss/x_y/', { cookie: adminCookie });

// /api/storage：优先取 Cloudflare 的真实桶用量（GraphQL Analytics），取不到回退本地计数
console.log('== /api/storage: Cloudflare 桶用量 ==');
r = await api('GET', '/api/storage', { cookie: adminCookie });
ok(r.status === 200 && r.data.source === 'local', '未配置 CF 凭据时用本地计数', r.data);
ok(r.data.limitBytes === 10 * 1024 * 1024 * 1024, '默认额度 10 GiB', r.data.limitBytes);

const storageRealFetch = globalThis.fetch;
let cfCalls = 0;
let cfShouldFail = false;
globalThis.fetch = async function (url, opts) {
  if (String(url).indexOf('api.cloudflare.com/client/v4/graphql') !== -1) {
    cfCalls++;
    if (cfShouldFail) {
      return new Response(JSON.stringify({ errors: [{ message: 'token invalid' }] }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response(JSON.stringify({
      data: { viewer: { accounts: [{ r2StorageAdaptiveGroups: [{
        max: { objectCount: 42, uploadCount: 1, payloadSize: 123456789, metadataSize: 1000 },
        dimensions: { datetime: '2026-11-14T00:00:00Z' }
      }] }] } }
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }
  return storageRealFetch(url, opts);
};

try {
  const cfEnv = Object.assign({}, env, { CF_ACCOUNT_ID: 'acc-1', CF_API_TOKEN: 'tok', R2_BUCKET_NAME: 'my-drive' });
  r = await api('GET', '/api/storage', { cookie: adminCookie, env: cfEnv });
  ok(r.status === 200 && r.data.source === 'cloudflare', '配置了凭据就走 CF 统计', r.data);
  ok(r.data.usedBytes === 123456789, 'usedBytes 取 payloadSize', r.data.usedBytes);
  ok(r.data.asOf === '2026-11-14T00:00:00Z' && r.data.objectCount === 42, '带回 asOf / objectCount', r.data);
  ok(cfCalls === 1 && r.data.cached === false, '查询了一次 GraphQL', cfCalls);

  r = await api('GET', '/api/storage', { cookie: adminCookie, env: cfEnv });
  ok(cfCalls === 1 && r.data.cached === true, '5 分钟内复用缓存，不再打 CF', { calls: cfCalls, cached: r.data.cached });

  const smallLimit = Object.assign({}, cfEnv, { STORAGE_LIMIT_BYTES: '1000' });
  r = await api('GET', '/api/storage', { cookie: adminCookie, env: smallLimit });
  ok(r.data.limitBytes === 1000 && r.data.percent === 100 && r.data.rawPercent > 100,
    '超额时进度条封顶 100%，rawPercent 保留真实值', { percent: r.data.percent, raw: r.data.rawPercent });

  cfShouldFail = true;
  const otherBucket = Object.assign({}, cfEnv, { R2_BUCKET_NAME: 'other' });
  r = await api('GET', '/api/storage', { cookie: adminCookie, env: otherBucket });
  ok(r.data.source === 'local' && /token invalid/.test(r.data.warning || ''),
    'CF 查询失败时回退本地并带回原因', r.data);
} finally {
  globalThis.fetch = storageRealFetch;
}

console.log('== rename (file) ==');
r = await api('POST', '/api/move', { cookie: bobCookie, json: { oldKey: 'b.txt', newKey: 'b-renamed.txt' } });
ok(r.status === 200 && r.data.success && r.data.done, 'bob renames own file', r.data);
ok(env.MY_BUCKET.store.has('b-renamed.txt') && !env.MY_BUCKET.store.has('b.txt'), 'object actually moved');
const renamedRow = dbq('SELECT owner FROM files WHERE key = ?', 'b-renamed.txt');
const oldRow = dbq('SELECT key FROM files WHERE key = ?', 'b.txt');
ok(renamedRow && renamedRow.owner === 'bob' && !oldRow, 'meta entry transferred');

r = await api('POST', '/api/move', { cookie: bobCookie, json: { oldKey: 'a.txt', newKey: 'hijack.txt' } });
ok(r.status === 403, 'bob cannot move admin file (403)', r.status);
r = await api('POST', '/api/move', { cookie: bobCookie, json: { oldKey: '_users/users.json', newKey: 'leak.json' } });
ok(r.status === 403, 'internal key move blocked (403)', r.status);
r = await api('POST', '/api/move', { cookie: adminCookie, json: { oldKey: 'a.txt', newKey: 'a.txt' } });
ok(r.status === 400, 'same path rejected (400)', r.status);
r = await api('POST', '/api/move', { cookie: adminCookie, json: { oldKey: 'a.txt', newKey: 'b-renamed.txt' } });
ok(r.status === 409, 'dest collision rejected (409)', r.status);

console.log('== share fixup on move ==');
r = await api('POST', '/api/share', { cookie: bobCookie, json: { key: 'b-renamed.txt', expireHours: 0 } });
ok(r.status === 200 && r.data.success, 'bob shares his file', r.data);
const shareId = r.data.shareId;
r = await api('POST', '/api/move', { cookie: bobCookie, json: { oldKey: 'b-renamed.txt', newKey: 'sub/b-final.txt' } });
ok(r.status === 200 && r.data.success, 'bob moves file into sub/', r.data);
r = await api('GET', '/api/share/' + shareId + '/info');
ok(r.status === 200 && r.data.fileKey === 'sub/b-final.txt', 'share fileKey fixed up after move', r.data);
ok(r.data.storageLabel === 'Cloudflare R2' && r.data.storageProvider === 'cloudflare' && !('src' in r.data), '★ 分享信息带存储源类别（只给提供商，不回 src）', r.data);
r = await api('GET', '/api/share/' + shareId + '/file');
ok(r.status === 200, 'share download still works after move', r.status);

console.log('== delete permissions ==');
r = await api('DELETE', '/api/file/' + encodeURIComponent('a.txt'), { cookie: bobCookie });
ok(r.status === 403, 'bob cannot delete admin file (403)', r.status);
r = await api('DELETE', '/api/file/' + encodeURIComponent('sub/b-final.txt'), { cookie: bobCookie });
ok(r.status === 200 && r.data.success, 'bob deletes own file', r.data);
r = await api('POST', '/api/upload', { cookie: bobCookie, form: mkForm([['c.txt', 'bob c']]) });
r = await api('DELETE', '/api/file/' + encodeURIComponent('c.txt'), { cookie: adminCookie });
ok(r.status === 200 && r.data.success, 'admin deletes bob file', r.data);
r = await api('POST', '/api/mkdir', { cookie: bobCookie, json: { name: 'bobdir' } });
ok(r.status === 403, 'bob mkdir still forbidden (403)', r.status);

console.log('== folder move with continuation ==');
r = await api('POST', '/api/mkdir', { cookie: adminCookie, json: { name: 'f' } });
ok(r.status === 200 && r.data.success, 'admin mkdir f/', r.data);
const many = []; for (let i = 0; i < 10; i++) many.push(['file' + i + '.txt', 'content ' + i]);
r = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm(many, 'f/') });
ok(r.status === 200 && r.data.uploaded.length === 10, 'admin uploads 10 files into f/', r.data && r.data.uploaded && r.data.uploaded.length);

r = await api('POST', '/api/move', { cookie: bobCookie, json: { oldKey: 'f/', newKey: 'g/' } });
ok(r.status === 403, 'bob cannot move folder (403)', r.status);
r = await api('POST', '/api/move', { cookie: adminCookie, json: { oldKey: 'f/', newKey: 'f/sub/' } });
ok(r.status === 400, 'folder into itself rejected (400)', r.status);

r = await api('POST', '/api/move', { cookie: adminCookie, json: { oldKey: 'f/', newKey: 'g/' } });
ok(r.status === 200 && r.data.success && r.data.done === false && r.data.moved === 8, 'folder move batch 1 (8 moved, not done)', r.data);
r = await api('POST', '/api/move', { cookie: adminCookie, json: { oldKey: 'f/', newKey: 'g/', cont: true } });
ok(r.status === 200 && r.data.success && r.data.done === true && r.data.moved === 3, 'folder move batch 2 (3 moved, done)', r.data);
const remainingF = [...env.MY_BUCKET.store.keys()].filter(k => k.startsWith('f/'));
const movedG = [...env.MY_BUCKET.store.keys()].filter(k => k.startsWith('g/'));
ok(remainingF.length === 0 && movedG.length === 11, 'all 11 objects relocated f/ -> g/', { remainingF, movedG: movedG.length });
ok(dba("SELECT key FROM files WHERE key LIKE 'g/%'").length === 10, 'meta entries transferred for folder move');
r = await api('GET', '/api/file/' + encodeURIComponent('g/file3.txt'), { cookie: adminCookie });
ok(r.status === 200, 'moved file downloadable', r.status);

console.log('== dest folder collision ==');
r = await api('POST', '/api/mkdir', { cookie: adminCookie, json: { name: 'h' } });
r = await api('POST', '/api/move', { cookie: adminCookie, json: { oldKey: 'g/', newKey: 'h/' } });
ok(r.status === 409, 'move onto existing folder rejected (409)', r.status);

console.log('== unauthenticated ==');
r = await api('POST', '/api/move', { json: { oldKey: 'a.txt', newKey: 'x.txt' } });
ok(r.status === 401, 'move without login (401)', r.status);
r = await api('DELETE', '/api/file/a.txt');
ok(r.status === 401, 'delete without login (401)', r.status);

console.log('== range support ==');
const RC = '0123456789ABCDEFGHIJ'; // 20 bytes
r = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm([['rng.txt', RC]]) });
ok(r.status === 200 && r.data.success, 'upload range test file');

async function rawGet(path, headers, noCookie) {
  const h = Object.assign(noCookie ? {} : { Cookie: adminCookie }, headers || {});
  const resp = await worker.fetch(new Request(BASE + path, { headers: h }), env);
  return { status: resp.status, text: await resp.text(), h: resp.headers };
}

let g = await rawGet('/api/file/rng.txt');
ok(g.status === 200 && g.text === RC && g.h.get('accept-ranges') === 'bytes' && !g.h.get('content-range'), 'full download: 200 + Accept-Ranges + NO Content-Range (gratuitous-206 guard)', { s: g.status, ar: g.h.get('accept-ranges'), cr: g.h.get('content-range') });

g = await rawGet('/api/file/rng.txt', { Range: 'bytes=0-4' });
ok(g.status === 206 && g.text === '01234' && g.h.get('content-range') === 'bytes 0-4/20', 'Range bytes=0-4 -> 206', { s: g.status, t: g.text, cr: g.h.get('content-range') });

g = await rawGet('/api/file/rng.txt', { Range: 'bytes=5-' });
ok(g.status === 206 && g.text === RC.slice(5) && g.h.get('content-range') === 'bytes 5-19/20', 'Range bytes=5- -> 206', { s: g.status, cr: g.h.get('content-range') });

g = await rawGet('/api/file/rng.txt', { Range: 'bytes=-4' });
ok(g.status === 206 && g.text === 'GHIJ' && g.h.get('content-range') === 'bytes 16-19/20', 'Range bytes=-4 (suffix) -> 206', { s: g.status, t: g.text, cr: g.h.get('content-range') });

g = await rawGet('/api/file/rng.txt', { Range: 'bytes=999-' });
ok(g.status === 200 && g.text === RC, 'unsatisfiable range falls back to 200 full', g.status);

r = await api('POST', '/api/share', { cookie: adminCookie, json: { key: 'rng.txt', expireHours: 0 } });
const rngShare = r.data.shareId;
g = await rawGet('/api/share/' + rngShare + '/file', { Range: 'bytes=0-9' }, true);
ok(g.status === 206 && g.text === RC.slice(0, 10), 'share download supports Range', g.status);
g = await rawGet('/api/public/file/rng.txt', { Range: 'bytes=10-14' }, true);
ok(g.status === 206 && g.text === RC.slice(10, 15), 'public download supports Range', g.status);

console.log('== batch folder delete ==');
r = await api('POST', '/api/mkdir', { cookie: adminCookie, json: { name: 'bd' } });
const many2 = []; for (let i = 0; i < 12; i++) many2.push(['d' + i + '.txt', 'data-' + i]);
r = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm(many2, 'bd/') });
ok(r.status === 200 && r.data.uploaded.length === 12, 'upload 12 files into bd/');

env.MY_BUCKET.deleteCalls.length = 0;
r = await api('DELETE', '/api/file/' + encodeURIComponent('bd/'), { cookie: adminCookie });
ok(r.status === 200 && r.data.success, 'folder delete succeeds', r.data);
const leftover = [...env.MY_BUCKET.store.keys()].filter(k => k.startsWith('bd/'));
ok(leftover.length === 0, 'all bd/ objects gone', leftover);
const batchCalls = env.MY_BUCKET.deleteCalls.filter(c => c.batch);
ok(batchCalls.length === 1 && batchCalls[0].count === 13, 'ONE batch delete call covers 13 objects (12 files + marker)', env.MY_BUCKET.deleteCalls);
ok(env.MY_BUCKET.deleteCalls.length <= 2, 'no per-object delete loop', env.MY_BUCKET.deleteCalls.length);

console.log('== P0: public endpoint gating ==');
r = await api('POST', '/api/upload', { cookie: bobCookie, form: mkForm([['p.txt', 'private data']]) });
ok(r.status === 200 && r.data.success, 'bob uploads private p.txt');
g = await rawGet('/api/public/file/p.txt', {}, true);
ok(g.status === 404, 'anonymous blocked from private file (404)', g.status);
r = await api('GET', '/api/public/info?key=p.txt');
ok(r.status === 404, 'anonymous blocked from private file info (404)', r.status);
g = await rawGet('/api/public/file/_users/users.json', {}, true);
ok(g.status === 403, 'internal key blocked on public download (403)', g.status);
r = await api('GET', '/api/public/info?key=' + encodeURIComponent('_users/users.json'));
ok(r.status === 403, 'internal key blocked on public info (403)', r.status);
g = await rawGet('/api/public/file/rng.txt', {}, true);
ok(g.status === 200 && g.text === RC, 'published file still publicly accessible', g.status);
r = await api('POST', '/api/admin/files/publish', { cookie: adminCookie, json: { key: 'rng.txt', published: false } });
g = await rawGet('/api/public/file/rng.txt', {}, true);
ok(g.status === 404, 'unpublished file now blocked (404)', g.status);
r = await api('POST', '/api/admin/files/publish', { cookie: adminCookie, json: { key: 'rng.txt', published: true } });
r = await api('GET', '/api/public/info?key=rng.txt');
ok(r.status === 200 && r.data.storageLabel === 'Cloudflare R2' && r.data.storageProvider === 'cloudflare', '★ 公开文件信息带存储源类别（Cloudflare R2）', r.data);
ok(!('src' in r.data) && !('bucket' in r.data) && !('endpoint' in r.data) && !('storageName' in r.data), '★ 公开文件信息不暴露 src / bucket / endpoint / 源名称', Object.keys(r.data));

console.log('== P0: share creation permission ==');
r = await api('POST', '/api/share', { cookie: bobCookie, json: { key: '_users/users.json', expireHours: 0 } });
ok(r.status === 403, 'bob cannot share internal file (403)', r.status);
r = await api('POST', '/api/admin/files/publish', { cookie: adminCookie, json: { key: 'a.txt', published: false } });
r = await api('POST', '/api/share', { cookie: bobCookie, json: { key: 'a.txt', expireHours: 0 } });
ok(r.status === 403, 'bob cannot share admin private file (403)', r.status);
r = await api('POST', '/api/share', { cookie: bobCookie, json: { key: 'p.txt', expireHours: 0 } });
ok(r.status === 200 && r.data.success, 'bob shares own file OK', r.data);
const bobShare2 = r.data.shareId;

console.log('== P0: share deletion ownership ==');
r = await api('DELETE', '/api/share/' + rngShare, { cookie: bobCookie });
ok(r.status === 403, 'bob cannot delete admin share (403)', r.status);
r = await api('DELETE', '/api/share/' + bobShare2, { cookie: bobCookie });
ok(r.status === 200 && r.data.success, 'bob deletes own share', r.data);
r = await api('POST', '/api/share', { cookie: bobCookie, json: { key: 'p.txt', expireHours: 0 } });
const bobShare3 = r.data.shareId;
r = await api('DELETE', '/api/share/' + bobShare3, { cookie: adminCookie });
ok(r.status === 200 && r.data.success, 'admin deletes bob share', r.data);

console.log('== P0: /api/info tightened ==');
r = await api('GET', '/api/info?key=' + encodeURIComponent('_users/users.json'), { cookie: bobCookie });
ok(r.status === 403, 'internal key blocked on /api/info (403)', r.status);
r = await api('GET', '/api/info?key=a.txt', { cookie: bobCookie });
ok(r.status === 403, 'bob cannot probe admin private file info (403)', r.status);
r = await api('GET', '/api/info?key=p.txt', { cookie: bobCookie });
ok(r.status === 200 && r.data.size > 0, 'bob reads own file info', r.data);
ok(r.data.storageLabel === 'Cloudflare R2' && r.data.storageProvider === 'cloudflare', '★ 登录态文件信息带存储源类别', r.data);

console.log('== Content-Disposition (RFC 5987, 中文文件名) ==');
r = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm([['海屿你 测试.mp3', 'chinese name content']]) });
ok(r.status === 200 && r.data.success, 'upload Chinese-named file');
g = await rawGet('/api/file/' + encodeURIComponent('海屿你 测试.mp3'));
const cd = g.h.get('content-disposition') || '';
ok(g.status === 200 && /^attachment; filename="[\x20-\x7E]+"; filename\*=UTF-8''%E6%B5%B7/.test(cd), 'dual-format header: ASCII fallback + filename*', cd);
ok(!/filename="%/.test(cd), 'no percent-encoding inside quoted filename (old broken form gone)', cd);
g = await rawGet('/api/file/' + encodeURIComponent('海屿你 测试.mp3'), { Range: 'bytes=0-6' });
ok(g.status === 206 && g.text === 'chinese', 'range download still works on Chinese-named file', g.status);

console.log('== File Request (OneDrive 风格) ==');
r = await api('POST', '/api/request', { cookie: adminCookie, json: { title: '收集照片', targetPrefix: 'inbox/', expireHours: 0 } });
ok(r.status === 200 && r.data.success && r.data.url.indexOf('/r/') === 0, 'admin creates file request', r.data);
const reqId = r.data.id;
ok(/^[0-9a-f]{32}$/.test(reqId), 'request id is full 128-bit hex', reqId);
r = await api('POST', '/api/request', { cookie: adminCookie, json: { targetPrefix: '_users/' } });
ok(r.status === 403, 'internal target prefix rejected (403)', r.status);
r = await api('POST', '/api/request', { cookie: adminCookie, json: { targetPrefix: 'a/../../b' } });
ok(r.status === 400, 'path traversal in target rejected (400)', r.status);
r = await api('POST', '/api/request', { json: { targetPrefix: 'x/' } });
ok(r.status === 401, 'unauthenticated create rejected (401)', r.status);

r = await api('GET', '/api/request/' + reqId + '/info');
ok(r.status === 200 && r.data.title === '收集照片' && r.data.createdBy === 'admin', 'public request info works', r.data);

r = await api('POST', '/api/request/' + reqId + '/upload', { form: mkForm([['无姓名提交.txt', 'anon-data']]) });
ok(r.status === 200 && r.data.success && r.data.uploaded[0].name === '无姓名提交.txt', '★ 不填姓名也能上传，且保持原文件名（不加前缀）', r.data);
r = await api('POST', '/api/request/' + reqId + '/upload', { json: { name: '张三' } });
ok(r.status === 400, 'upload without files rejected (400)', r.status);

const reqForm = new FormData();
reqForm.append('name', '张三');
reqForm.append('file', new File(['photo-data'], '照片1.jpg', { type: 'image/jpeg' }));
reqForm.append('file', new File(['doc-data'], '../../evil.txt', { type: 'text/plain' }));
r = await api('POST', '/api/request/' + reqId + '/upload', { form: reqForm });
ok(r.status === 200 && r.data.success && r.data.uploaded.length === 2, 'public upload with name works', r.data);
const reqKeys = [...env.MY_BUCKET.store.keys()].filter(k => k.startsWith('inbox/'));
const zhangsanKeys = reqKeys.filter(k => k.indexOf('张三_') !== -1);
ok(reqKeys.length === 3 && zhangsanKeys.length === 2 && zhangsanKeys.every(k => k.slice('inbox/'.length).indexOf('/') === -1), 'files land in target prefix, names sanitized to single segment', reqKeys);
ok(reqKeys.some(k => k === 'inbox/无姓名提交.txt'), '未填姓名的文件保持原文件名落在目标目录', reqKeys);
const reqRow = dbq('SELECT owner, published FROM files WHERE key = ?', reqKeys[0]);
ok(reqRow && reqRow.owner === 'admin' && reqRow.published === 0, 'request files owned by creator, private by default', reqRow);

const reqForm2 = new FormData();
reqForm2.append('name', '张三');
reqForm2.append('file', new File(['photo-data-2'], '照片1.jpg', { type: 'image/jpeg' }));
r = await api('POST', '/api/request/' + reqId + '/upload', { form: reqForm2 });
ok(r.status === 200 && r.data.uploaded[0].name !== '张三_照片1.jpg' && r.data.uploaded[0].name.indexOf('照片1-') !== -1, 'same-name upload gets suffix, no overwrite', r.data);

// 未填姓名时的重名：同样自动加后缀（前缀为空也要走碰撞检查）
r = await api('POST', '/api/request/' + reqId + '/upload', { form: mkForm([['无姓名提交.txt', 'anon-data-2']]) });
ok(r.status === 200 && r.data.uploaded[0].name !== '无姓名提交.txt' && r.data.uploaded[0].name.indexOf('无姓名提交-') === 0, '未填姓名时重名也自动加后缀、不覆盖', r.data);

r = await api('GET', '/api/requests', { cookie: adminCookie });
ok(r.status === 200 && r.data.requests.some(x => x.id === reqId && x.fileCount === 5), 'request listed with fileCount=5', r.data);
r = await api('GET', '/api/requests', { cookie: bobCookie });
ok(r.status === 200 && !r.data.requests.some(x => x.id === reqId), 'non-owner cannot see request in list', r.data);

r = await api('DELETE', '/api/request/' + reqId, { cookie: bobCookie });
ok(r.status === 403, 'non-owner cannot delete request (403)', r.status);
r = await api('DELETE', '/api/request/' + reqId, { cookie: adminCookie });
ok(r.status === 200 && r.data.success, 'owner deletes request', r.data);
r = await api('GET', '/api/request/' + reqId + '/info');
ok(r.status === 404, 'deleted request info 404', r.status);

// 过期请求:直接写入过期的 _requests JSON 后上传应 410
r = await api('POST', '/api/request', { cookie: adminCookie, json: { title: '过期', targetPrefix: 'old/', expireHours: 24 } });
const expId = r.data.id;
env.DB._sqlite.prepare('UPDATE requests SET expires_at = ? WHERE id = ?').run('2020-01-01T00:00:00.000Z', expId);
r = await api('GET', '/api/request/' + expId + '/info');
ok(r.status === 410, 'expired request info 410', r.status);
const expForm = new FormData();
expForm.append('name', '李四');
expForm.append('file', new File(['x'], 'x.txt', { type: 'text/plain' }));
r = await api('POST', '/api/request/' + expId + '/upload', { form: expForm });
ok(r.status === 410, 'expired request upload 410', r.status);

// ===== Turnstile + Passkey 测试基建 =====
const realFetch = globalThis.fetch;
let turnstileShouldPass = true;
let turnstileCalls = 0;
globalThis.fetch = async function(url, opts) {
  if (String(url).indexOf('turnstile/v0/siteverify') !== -1) {
    turnstileCalls++;
    return new Response(JSON.stringify({ success: turnstileShouldPass }), { headers: { 'content-type': 'application/json' } });
  }
  return realFetch(url, opts);
};
function b64u(bytes) {
  return Buffer.from(bytes).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}
function cborByteString(bytes) {
  const len = bytes.length;
  let header;
  if (len < 24) header = [0x40 | len];
  else if (len < 256) header = [0x58, len];
  else header = [0x59, len >> 8, len & 0xff];
  return Buffer.concat([Buffer.from(header), Buffer.from(bytes)]);
}
function cborText(s) {
  const b = Buffer.from(s, 'utf8');
  return Buffer.concat([Buffer.from([0x60 | b.length]), b]);
}
function rawToDer(raw, size) {
  const r = Buffer.from(raw.slice(0, size)), s = Buffer.from(raw.slice(size));
  function pad(b) {
    let i = 0;
    while (i < b.length - 1 && b[i] === 0 && !(b[i + 1] & 0x80)) i++;
    let out = b.slice(i);
    if (out[0] & 0x80) out = Buffer.concat([Buffer.from([0]), out]);
    return out;
  }
  const rb = pad(r), sb = pad(s);
  const body = Buffer.concat([Buffer.from([0x02, rb.length]), rb, Buffer.from([0x02, sb.length]), sb]);
  // P-521 的 DER 正文 > 127 字节，必须用长格式长度（0x81 len）
  const head = body.length < 128 ? Buffer.from([0x30, body.length]) : Buffer.from([0x30, 0x81, body.length]);
  return Buffer.concat([head, body]);
}
async function sha256b(buf) { return Buffer.from(await crypto.subtle.digest('SHA-256', buf)); }

console.log('== Turnstile 人机验证 ==');
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' } });
ok(r.status === 200, '未配置 TURNSTILE_SECRET 时登录不受影响（向后兼容）', r.status);
env.TURNSTILE_SECRET = 'test-secret';
turnstileCalls = 0;
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' } });
ok(r.status === 400 && r.data.code === 'TURNSTILE_FAILED' && turnstileCalls === 0, '配置后缺少 token 直接拒绝(400,不调用验证接口)', { s: r.status, c: r.data.code, calls: turnstileCalls });
turnstileShouldPass = false;
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw', turnstileToken: 'bad-token' } });
ok(r.status === 401 && turnstileCalls === 1, 'token 校验失败 → 401', { s: r.status, calls: turnstileCalls });
turnstileShouldPass = true;
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw', turnstileToken: 'good-token' } });
ok(r.status === 200 && r.data.success, 'token 校验通过 → 登录成功', r.status);
const adminCookie2 = cookieOf(r.resp);

console.log('== Passkey 通行密钥（真实 P-256 密钥对） ==');
const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const rawPub = Buffer.from(await crypto.subtle.exportKey('raw', kp.publicKey));
const px = rawPub.slice(1, 33), py = rawPub.slice(33, 65);
const RPID = 'drive.test', ORIGIN = 'https://drive.test';
const rpIdHash = await sha256b(Buffer.from(RPID, 'utf8'));
const credId = Buffer.from('test-credential-0001');
const coseKey = Buffer.concat([
  Buffer.from([0xa5]),
  Buffer.from([0x01, 0x02]),
  Buffer.from([0x03, 0x26]),
  Buffer.from([0x20, 0x01]),
  Buffer.from([0x21]), cborByteString(px),
  Buffer.from([0x22]), cborByteString(py)
]);
const regAuthData = Buffer.concat([
  rpIdHash, Buffer.from([0x45]), Buffer.from([0, 0, 0, 1]),
  Buffer.alloc(16), Buffer.from([0, credId.length]), credId, coseKey
]);
const attObj = Buffer.concat([
  Buffer.from([0xa3]),
  cborText('fmt'), cborText('none'),
  cborText('attStmt'), Buffer.from([0xa0]),
  cborText('authData'), cborByteString(regAuthData)
]);

r = await api('POST', '/api/passkey/register/begin', { json: {} });
ok(r.status === 401, '未登录不能注册通行密钥(401)', r.status);
r = await api('POST', '/api/passkey/register/begin', { cookie: adminCookie2, json: {} });
ok(r.status === 200 && r.data.success && r.data.publicKey.challenge, '注册 begin 返回 challenge', r.status);
const regBegin = r.data;
ok(regBegin.publicKey.authenticatorSelection && regBegin.publicKey.authenticatorSelection.residentKey === 'required', '★ 注册要求常驻密钥 residentKey=required（免用户名登录的前提）', regBegin.publicKey.authenticatorSelection);
const regClientData = JSON.stringify({ type: 'webauthn.create', challenge: regBegin.publicKey.challenge, origin: ORIGIN });
r = await api('POST', '/api/passkey/register/finish', {
  cookie: adminCookie2,
  json: { challengeToken: regBegin.challengeToken, clientDataJSON: b64u(Buffer.from(regClientData, 'utf8')), attestationObject: b64u(attObj), label: '测试设备' }
});
ok(r.status === 200 && r.data.success, '注册 finish 校验通过并落库', r.data);
const credIdB64 = r.data.id;
ok(credIdB64 === b64u(credId), 'credential ID 与认证器一致', credIdB64);

r = await api('GET', '/api/passkeys', { cookie: adminCookie2 });
ok(r.status === 200 && r.data.passkeys.length === 1 && r.data.passkeys[0].label === '测试设备' && r.data.passkeys[0].alg === 'ES256', '凭据列表包含新凭据', r.data);
const storedKey = dbq("SELECT pub_key FROM passkeys WHERE username = 'admin'");
ok(storedKey && storedKey.pub_key && storedKey.pub_key.length === 87, '公钥以 65 字节未压缩点存储(base64url=87)', storedKey && storedKey.pub_key && storedKey.pub_key.length);

r = await api('POST', '/api/passkey/login/begin', { json: { username: 'nobody-has-no-passkey' } });
ok(r.status === 404, '指定无凭据账号时 begin 返回 404', r.status);
r = await api('POST', '/api/passkey/login/begin', { json: { username: 'admin' } });
ok(r.status === 200 && r.data.publicKey.allowCredentials.length === 1 && r.data.publicKey.userVerification === 'preferred', '带用户名的 begin 返回允许凭据列表（兼容路径）', r.status);
// 免用户名（可发现凭据）：不传用户名 → 不限制凭据、要求本机验证，由系统弹凭据选择器
r = await api('POST', '/api/passkey/login/begin', { json: {} });
ok(r.status === 200 && !r.data.publicKey.allowCredentials && r.data.publicKey.userVerification === 'required', '★ 免用户名 begin：无 allowCredentials + 要求本机验证', r.data.publicKey);
const logBegin = r.data;

const logClientData = JSON.stringify({ type: 'webauthn.get', challenge: logBegin.publicKey.challenge, origin: ORIGIN });
const logAuthData = Buffer.concat([rpIdHash, Buffer.from([0x05]), Buffer.from([0, 0, 0, 2])]);
const clientHash = await sha256b(Buffer.from(logClientData, 'utf8'));
const sigRaw = Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, Buffer.concat([logAuthData, clientHash])));
const sigDer = rawToDer(sigRaw, 32);
ok(sigDer[0] === 0x30 && sigDer.length > 64, '签名已转换为 DER（模拟真实认证器）', sigDer.length);

r = await api('POST', '/api/passkey/login/finish', {
  json: { challengeToken: logBegin.challengeToken, id: credIdB64, userHandle: b64u(Buffer.from('admin', 'utf8')), clientDataJSON: b64u(Buffer.from(logClientData, 'utf8')), authenticatorData: b64u(logAuthData), signature: b64u(sigDer) }
});
ok(r.status === 200 && r.data.success && r.data.username === 'admin' && r.data.role === 'admin', '★ 免用户名通行密钥登录成功（服务端凭凭据 ID 反查账号）', r.data);
const pkCookie = cookieOf(r.resp);
r = await api('GET', '/api/auth/check', { cookie: pkCookie });
ok(r.status === 200 && r.data.username === 'admin' && r.data.role === 'admin', '通行密钥登录签发的会话有效', r.data);
ok(turnstileCalls === 2, '通行密钥登录不触发 Turnstile（仅密码登录需要）', turnstileCalls);


// 也验证"不带 userHandle"依然可用（部分认证器不返回）
r = await api('POST', '/api/passkey/login/finish', {
  json: { challengeToken: logBegin.challengeToken, id: credIdB64, clientDataJSON: b64u(Buffer.from(logClientData, 'utf8')), authenticatorData: b64u(logAuthData), signature: b64u(sigDer) }
});
ok(r.status === 200 && r.data.success, '不返回 userHandle 的认证器也能登录', r.status);
// userHandle 与凭据归属不符 → 必须拒绝
r = await api('POST', '/api/passkey/login/finish', {
  json: { challengeToken: logBegin.challengeToken, id: credIdB64, userHandle: b64u(Buffer.from('bob', 'utf8')), clientDataJSON: b64u(Buffer.from(logClientData, 'utf8')), authenticatorData: b64u(logAuthData), signature: b64u(sigDer) }
});
ok(r.status === 401, '★ userHandle 与凭据归属不符被拒绝(401)', r.status);

// 篡改签名 → 必须拒绝
const badSig = Buffer.from(sigDer);
badSig[badSig.length - 1] = badSig[badSig.length - 1] ^ 0xff;
r = await api('POST', '/api/passkey/login/finish', {
  json: { challengeToken: logBegin.challengeToken, id: credIdB64, clientDataJSON: b64u(Buffer.from(logClientData, 'utf8')), authenticatorData: b64u(logAuthData), signature: b64u(badSig) }
});
ok(r.status === 401, '★ 篡改签名被拒绝(401)', r.status);
// 篡改 challenge → 必须拒绝
const badClientData = JSON.stringify({ type: 'webauthn.get', challenge: 'AAAA' + logBegin.publicKey.challenge, origin: ORIGIN });
r = await api('POST', '/api/passkey/login/finish', {
  json: { challengeToken: logBegin.challengeToken, id: credIdB64, clientDataJSON: b64u(Buffer.from(badClientData, 'utf8')), authenticatorData: b64u(logAuthData), signature: b64u(sigDer) }
});
ok(r.status === 400, '★ 挑战值不匹配被拒绝(400)', r.status);
// 错误 origin → 必须拒绝
const badOriginData = JSON.stringify({ type: 'webauthn.get', challenge: logBegin.publicKey.challenge, origin: 'https://evil.example.com' });
r = await api('POST', '/api/passkey/login/finish', {
  json: { challengeToken: logBegin.challengeToken, id: credIdB64, clientDataJSON: b64u(Buffer.from(badOriginData, 'utf8')), authenticatorData: b64u(logAuthData), signature: b64u(sigDer) }
});
ok(r.status === 400, '★ 非法来源(origin)被拒绝(400)', r.status);
// 伪造/无效签名凭据
r = await api('POST', '/api/passkey/login/finish', {
  json: { challengeToken: logBegin.challengeToken, id: 'bm90LWEtcmVhbC1pZA', clientDataJSON: b64u(Buffer.from(logClientData, 'utf8')), authenticatorData: b64u(logAuthData), signature: b64u(sigDer) }
});
ok(r.status === 404, '未知凭据 ID 被拒绝(404)', r.status);

r = await api('DELETE', '/api/passkey/' + encodeURIComponent(credIdB64), { cookie: adminCookie2 });
ok(r.status === 200 && r.data.success, '删除通行密钥', r.data);
r = await api('GET', '/api/passkeys', { cookie: adminCookie2 });
ok(r.data.passkeys.length === 0, '删除后列表为空', r.data);
r = await api('POST', '/api/passkey/login/begin', { json: { username: 'admin' } });
ok(r.status === 404, '删除后无法再发起通行密钥登录(404)', r.status);
r = await api('POST', '/api/passkey/login/begin', { json: {} });
ok(r.status === 200, '免用户名 begin 不依赖账号状态（是否有凭据由浏览器侧决定）', r.status);

// ===== Passkey 多算法：ES384 / ES512 / EdDSA(Ed25519) / RS256-512 / PS256-512 =====
console.log('== Passkey 多算法（真实密钥对逐个注册+登录） ==');
{
  const beginAlgs = (regBegin.publicKey.pubKeyCredParams || []).map(function(p) { return p.alg; });
  const needAlgs = [-7, -8, -35, -36, -257, -258, -259, -37, -38, -39];
  ok(needAlgs.every(function(a) { return beginAlgs.indexOf(a) >= 0; }), '★ 注册 begin 的 pubKeyCredParams 下发 10 种算法', beginAlgs);
  ok(beginAlgs[0] === -7, 'ES256 仍排第一（平台默认优先）', beginAlgs[0]);

  function cborHead(major, n) {
    if (n < 24) return Buffer.from([(major << 5) | n]);
    if (n < 256) return Buffer.from([(major << 5) | 24, n]);
    if (n < 65536) return Buffer.from([(major << 5) | 25, (n >> 8) & 0xff, n & 0xff]);
    return Buffer.from([(major << 5) | 26, (n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff]);
  }
  function cborInt(n) { return n >= 0 ? cborHead(0, n) : cborHead(1, -1 - n); }
  function cborBytes(b) { return Buffer.concat([cborHead(2, b.length), Buffer.from(b)]); }
  function cborMap(pairs) {
    const parts = [cborHead(5, pairs.length)];
    for (const [k, v] of pairs) { parts.push(cborInt(k)); parts.push(v); }
    return Buffer.concat(parts);
  }
  function b64uByte(s) { return Buffer.from(s, 'base64url'); }

  const multiAlgs = [
    { name: 'ES384', alg: -35, kind: 'ec', curve: 'P-384', hash: 'SHA-384', crv: 2, size: 48 },
    { name: 'ES512', alg: -36, kind: 'ec', curve: 'P-521', hash: 'SHA-512', crv: 3, size: 66 },
    { name: 'EdDSA', alg: -8, kind: 'okp' },
    { name: 'RS256', alg: -257, kind: 'rsa', hash: 'SHA-256', rsaName: 'RSASSA-PKCS1-v1_5' },
    { name: 'RS384', alg: -258, kind: 'rsa', hash: 'SHA-384', rsaName: 'RSASSA-PKCS1-v1_5' },
    { name: 'RS512', alg: -259, kind: 'rsa', hash: 'SHA-512', rsaName: 'RSASSA-PKCS1-v1_5' },
    { name: 'PS256', alg: -37, kind: 'rsa', hash: 'SHA-256', rsaName: 'RSA-PSS', salt: 32 },
    { name: 'PS384', alg: -38, kind: 'rsa', hash: 'SHA-384', rsaName: 'RSA-PSS', salt: 48 },
    { name: 'PS512', alg: -39, kind: 'rsa', hash: 'SHA-512', rsaName: 'RSA-PSS', salt: 64 }
  ];
  let rsaPrivateJwk = null;
  for (const c of multiAlgs) {
    let coseKey, signFn;
    if (c.kind === 'ec') {
      const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: c.curve }, true, ['sign', 'verify']);
      const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
      coseKey = cborMap([[1, cborInt(2)], [3, cborInt(c.alg)], [-1, cborInt(c.crv)], [-2, cborBytes(b64uByte(jwk.x))], [-3, cborBytes(b64uByte(jwk.y))]]);
      signFn = async function(data) { return Buffer.from(await crypto.subtle.sign({ name: 'ECDSA', hash: c.hash }, kp.privateKey, data)); };
    } else if (c.kind === 'okp') {
      const kp = await crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify']);
      const jwk = await crypto.subtle.exportKey('jwk', kp.publicKey);
      coseKey = cborMap([[1, cborInt(1)], [3, cborInt(-8)], [-1, cborInt(6)], [-2, cborBytes(b64uByte(jwk.x))]]);
      signFn = async function(data) { return Buffer.from(await crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, data)); };
    } else {
      if (!rsaPrivateJwk) {
        const kp = await crypto.subtle.generateKey({ name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' }, true, ['sign', 'verify']);
        rsaPrivateJwk = await crypto.subtle.exportKey('jwk', kp.privateKey);
      }
      const privJwk = Object.assign({}, rsaPrivateJwk); delete privJwk.alg;
      const importAlg = c.rsaName === 'RSA-PSS' ? { name: 'RSA-PSS', hash: c.hash } : { name: 'RSASSA-PKCS1-v1_5', hash: c.hash };
      const priv = await crypto.subtle.importKey('jwk', privJwk, importAlg, false, ['sign']);
      coseKey = cborMap([[1, cborInt(3)], [3, cborInt(c.alg)], [-1, cborBytes(b64uByte(rsaPrivateJwk.n))], [-2, cborBytes(b64uByte(rsaPrivateJwk.e))]]);
      signFn = async function(data) {
        if (c.rsaName === 'RSA-PSS') return Buffer.from(await crypto.subtle.sign({ name: 'RSA-PSS', saltLength: c.salt }, priv, data));
        return Buffer.from(await crypto.subtle.sign({ name: 'RSASSA-PKCS1-v1_5' }, priv, data));
      };
    }

    const cid = Buffer.from('multi-' + c.name + '-cred');
    const regAD = Buffer.concat([rpIdHash, Buffer.from([0x45]), Buffer.from([0, 0, 0, 1]), Buffer.alloc(16), Buffer.from([0, cid.length]), cid, coseKey]);
    const regAtt = Buffer.concat([Buffer.from([0xa3]), cborText('fmt'), cborText('none'), cborText('attStmt'), Buffer.from([0xa0]), cborText('authData'), cborByteString(regAD)]);
    let rb = await api('POST', '/api/passkey/register/begin', { cookie: adminCookie2, json: {} });
    let rcd = JSON.stringify({ type: 'webauthn.create', challenge: rb.data.publicKey.challenge, origin: ORIGIN });
    let rr = await api('POST', '/api/passkey/register/finish', {
      cookie: adminCookie2,
      json: { challengeToken: rb.data.challengeToken, clientDataJSON: b64u(Buffer.from(rcd)), attestationObject: b64u(regAtt), label: '算法 ' + c.name }
    });
    ok(rr.status === 200 && rr.data.success, '★ 注册 ' + c.name + ' 凭据通过', rr.status + ' ' + JSON.stringify(rr.data));

    let list = await api('GET', '/api/passkeys', { cookie: adminCookie2 });
    let item = list.data.passkeys.find(function(p) { return p.id === b64u(cid); });
    ok(!!item && item.alg === c.name, c.name + ' 凭据列表 alg=' + c.name, item && item.alg);
    if (c.name === 'EdDSA') {
      const jr = dbq('SELECT pub_key, alg FROM passkeys WHERE id = ?', b64u(cid));
      ok(!!jr && jr.pub_key.indexOf('jwk:') === 0 && jr.alg === 'EdDSA', '非 ES256 公钥以 jwk: 前缀存 D1', jr && (jr.pub_key || '').slice(0, 12));
    }

    let lb = await api('POST', '/api/passkey/login/begin', { json: { username: 'admin' } });
    ok((lb.data.publicKey.allowCredentials || []).some(function(x) { return x.id === b64u(cid); }), c.name + ' login begin 的 allowCredentials 含该凭据', (lb.data.publicKey.allowCredentials || []).length);
    const lcd = JSON.stringify({ type: 'webauthn.get', challenge: lb.data.publicKey.challenge, origin: ORIGIN });
    const lad = Buffer.concat([rpIdHash, Buffer.from([0x05]), Buffer.from([0, 0, 0, 2])]);
    const lcdh = await sha256b(Buffer.from(lcd, 'utf8'));
    let sg = await signFn(Buffer.concat([lad, lcdh]));
    if (c.kind === 'ec') sg = rawToDer(sg, c.size);   // 认证器给 DER；EdDSA/RSA 原样
    const finishBody = { challengeToken: lb.data.challengeToken, id: b64u(cid), userHandle: b64u(Buffer.from('admin', 'utf8')), clientDataJSON: b64u(Buffer.from(lcd)), authenticatorData: b64u(lad), signature: b64u(sg) };
    let lr = await api('POST', '/api/passkey/login/finish', { json: finishBody });
    ok(lr.status === 200 && lr.data.success && lr.data.username === 'admin', '★ ' + c.name + ' 登录验签通过', lr.status + ' ' + JSON.stringify(lr.data));
    const bad = Buffer.from(sg); bad[bad.length - 1] ^= 0xff;
    let br = await api('POST', '/api/passkey/login/finish', { json: Object.assign({}, finishBody, { signature: b64u(bad) }) });
    ok(br.status === 401, c.name + ' 篡改签名被拒绝', br.status);
  }

  // 不支持的算法：RS1 (COSE -65535) 在注册 finish 就该被拒
  {
    const cid = Buffer.from('multi-RS1-bad');
    const cose = cborMap([[1, cborInt(3)], [3, cborInt(-65535)], [-1, cborBytes(Buffer.alloc(256, 1))], [-2, cborBytes(Buffer.from([1, 0, 1]))]]);
    const ad = Buffer.concat([rpIdHash, Buffer.from([0x45]), Buffer.from([0, 0, 0, 1]), Buffer.alloc(16), Buffer.from([0, cid.length]), cid, cose]);
    const att = Buffer.concat([Buffer.from([0xa3]), cborText('fmt'), cborText('none'), cborText('attStmt'), Buffer.from([0xa0]), cborText('authData'), cborByteString(ad)]);
    let rb = await api('POST', '/api/passkey/register/begin', { cookie: adminCookie2, json: {} });
    const cd = JSON.stringify({ type: 'webauthn.create', challenge: rb.data.publicKey.challenge, origin: ORIGIN });
    let rr = await api('POST', '/api/passkey/register/finish', { cookie: adminCookie2, json: { challengeToken: rb.data.challengeToken, clientDataJSON: b64u(Buffer.from(cd)), attestationObject: b64u(att) } });
    ok(rr.status === 400 && /不受支持/.test(rr.data.error || ''), '不支持的算法（RS1）注册被拒 400', rr.status + ' ' + JSON.stringify(rr.data));
  }

  let finalList = await api('GET', '/api/passkeys', { cookie: adminCookie2 });
  ok(finalList.data.passkeys.length === 9, '凭据列表：9 个新算法凭据都在', finalList.data.passkeys.map(function(p) { return p.alg; }).join(','));
  for (const c of multiAlgs) {
    await api('DELETE', '/api/passkey/' + encodeURIComponent(b64u(Buffer.from('multi-' + c.name + '-cred'))), { cookie: adminCookie2 });
  }
  let afterDel = await api('GET', '/api/passkeys', { cookie: adminCookie2 });
  ok(afterDel.data.passkeys.length === 0, '清理多算法凭据后列表为空', afterDel.data.passkeys.length);
}

delete env.TURNSTILE_SECRET;
globalThis.fetch = realFetch;

console.log('== 搜索（权限过滤） ==');
// 注意：admin 上传的文件默认 published=true（公开），普通用户上传默认私有
r = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm([['searchdata/管理员报告.pdf', 'secret-data']]) });
ok(r.status === 200, 'admin uploads report (public by default)', r.status);
r = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm([['searchdata/深层/深层文件.dat', 'nested-data']]) });
ok(r.status === 200, 'admin uploads nested file', r.status);
r = await api('POST', '/api/upload', { cookie: bobCookie, form: mkForm([['searchdata/bob作业.docx', 'bob-hw-data']]) });
ok(r.status === 200, 'bob uploads homework (private by default)', r.status);
r = await api('POST', '/api/admin/users', { cookie: adminCookie, json: { username: 'carol', password: 'carolpw' } });
ok(r.status === 200, 'create user carol', r.data);
const carolLogin = await api('POST', '/api/auth/login', { json: { username: 'carol', password: 'carolpw' } });
const carolCookie = cookieOf(carolLogin.resp);
ok(carolLogin.status === 200, 'carol login', carolLogin.status);
r = await api('POST', '/api/mkdir', { cookie: adminCookie, json: { prefix: '', name: '搜索测试夹' } });
ok(r.status === 200, 'admin creates folder for search test', r.status);

r = await api('GET', '/api/search?q=' + encodeURIComponent('报告'), { cookie: adminCookie });
ok(r.status === 200 && r.data.results.length === 1 && r.data.results[0].key === 'searchdata/管理员报告.pdf', '★ 管理员能搜到所有文件', r.data);
ok(r.data.results[0].parent === 'searchdata/' && r.data.results[0].type === 'file', '结果带所在目录(parent)与类型', r.data.results[0]);
r = await api('GET', '/api/search?q=' + encodeURIComponent('报告'), { cookie: bobCookie });
ok(r.status === 200 && r.data.results.length === 1, '公开文件普通用户可搜到', r.data);

// 改为私有后再验证
r = await api('POST', '/api/admin/files/publish', { cookie: adminCookie, json: { key: 'searchdata/管理员报告.pdf', published: false } });
ok(r.status === 200, 'admin sets report private', r.data);
r = await api('GET', '/api/search?q=' + encodeURIComponent('报告'), { cookie: bobCookie });
ok(r.status === 200 && r.data.results.length === 0, '★ 改私有后普通用户搜不到', r.data);
r = await api('GET', '/api/search?q=' + encodeURIComponent('报告'), { cookie: adminCookie });
ok(r.status === 200 && r.data.results.length === 1, '管理员仍能搜到私有文件', r.data);

r = await api('GET', '/api/search?q=' + encodeURIComponent('作业'), { cookie: bobCookie });
ok(r.status === 200 && r.data.results.length === 1 && r.data.results[0].owner === 'bob', '★ 普通用户能搜到自己的私有文件', r.data);
r = await api('GET', '/api/search?q=' + encodeURIComponent('作业'), { cookie: carolCookie });
ok(r.status === 200 && r.data.results.length === 0, '★ 用户之间互相搜不到对方的私有文件', r.data);
r = await api('GET', '/api/search?q=' + encodeURIComponent('作业'), { cookie: adminCookie });
ok(r.status === 200 && r.data.results.length === 1, '管理员能搜到普通用户的私有文件', r.data);

r = await api('GET', '/api/search?q=' + encodeURIComponent('深层文件'), { cookie: adminCookie });
ok(r.status === 200 && r.data.results.some(function(x) { return x.key === 'searchdata/深层/深层文件.dat'; }), '嵌套多层目录的文件可被搜到', r.data);
r = await api('GET', '/api/search?q=DEEP'.toLowerCase() + '', { cookie: adminCookie });
ok(r.status === 200, '英文查询可返回(空结果也是 200)', r.data.results.length);
r = await api('GET', '/api/search?q=' + encodeURIComponent('管理员 报告'), { cookie: adminCookie });
ok(r.status === 200 && r.data.results.length === 1, '多关键词是 AND 语义', r.data);
r = await api('GET', '/api/search?q=' + encodeURIComponent('管理员 不存在的词'), { cookie: adminCookie });
ok(r.status === 200 && r.data.results.length === 0, 'AND 语义：缺一个词就不返回', r.data);
r = await api('GET', '/api/search?q=' + encodeURIComponent('searchdata 报告'), { cookie: adminCookie });
ok(r.status === 200 && r.data.results.length === 0, '只匹配文件名（不含目录路径）', r.data);

r = await api('GET', '/api/search?q=a', {});
ok(r.status === 401, '未登录不能搜索(401)', r.status);
r = await api('GET', '/api/search?q=users.json', { cookie: adminCookie });
ok(r.status === 200 && r.data.results.length === 0, '★ 内部文件(_users 等)永不出现', r.data);
r = await api('GET', '/api/search?q=passkeys', { cookie: adminCookie });
ok(r.status === 200 && r.data.results.length === 0, '内部凭据文件不可搜到', r.data);
r = await api('GET', '/api/search?q=', { cookie: adminCookie });
ok(r.status === 200 && r.data.results.length === 0, '空查询返回空结果', r.data);
r = await api('GET', '/api/search?q=' + 'x'.repeat(101), { cookie: adminCookie });
ok(r.status === 400, '超长搜索词被拒(400)', r.status);
r = await api('GET', '/api/search?q=' + encodeURIComponent('搜索测试夹'), { cookie: adminCookie });
ok(r.status === 200 && r.data.results.some(function(x) { return x.type === 'folder' && x.key === '搜索测试夹/'; }), '文件夹可被搜到', r.data);
r = await api('GET', '/api/search?q=' + encodeURIComponent('搜索测试夹'), { cookie: bobCookie });
ok(r.status === 200 && r.data.results.length === 1 && r.data.results[0].type === 'folder', '目录名对普通用户可见（与列表页口径一致）', r.data);

console.log('== TOKEN_SECRET（会话/挑战令牌签名密钥） ==');
const envSecret = Object.assign({}, env, { TOKEN_SECRET: 'unit-test-token-secret-0123456789' });
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' }, env: envSecret });
const secretCookie = cookieOf(r.resp);
ok(r.status === 200 && !!secretCookie, '设了 TOKEN_SECRET 也能正常登录', r.status);
r = await api('GET', '/api/auth/check', { cookie: secretCookie, env: envSecret });
ok(r.status === 200 && r.data.role === 'admin', 'TOKEN_SECRET 环境下签发的会话可正常校验', r.data);
r = await api('GET', '/api/auth/check', { cookie: secretCookie });
ok(r.status === 401, '★ TOKEN_SECRET 真的参与签名：换回 ADMIN_PASSWORD 派生密钥即失效', r.status);
r = await api('GET', '/api/auth/check', { cookie: adminCookie, env: envSecret });
ok(r.status === 401, '★ 反向：ADMIN_PASSWORD 派生的旧会话在 TOKEN_SECRET 环境下失效', r.status);
// 挑战令牌（WebAuthn）走同一个密钥：换环境后用不了
r = await api('POST', '/api/passkey/register/begin', { cookie: secretCookie, json: {}, env: envSecret });
const chalToken = r.data && r.data.challengeToken;
ok(r.status === 200 && !!chalToken, 'TOKEN_SECRET 环境下可签发 WebAuthn 挑战令牌', r.status);
r = await api('POST', '/api/passkey/register/finish', { cookie: adminCookie, json: { challengeToken: chalToken, clientDataJSON: 'e30', attestationObject: 'e30' } });
ok(r.status === 400 && !!(r.data && r.data.error), '★ 挑战令牌同源签名：换密钥后校验失败(400，非 500)', r.status + ' ' + JSON.stringify(r.data));
// TOKEN_SECRET 为空串时回退用 ADMIN_PASSWORD（老部署/空值都不受影响）
const envSecretEmpty = Object.assign({}, env, { TOKEN_SECRET: '' });
r = await api('GET', '/api/auth/check', { cookie: adminCookie, env: envSecretEmpty });
ok(r.status === 200, 'TOKEN_SECRET 为空串时回退 ADMIN_PASSWORD（旧会话仍有效）', r.status);

console.log('== 管理员密码哈希（ADMIN_PASSWORD_HASH） ==');
// 跨进程调用生成脚本：它的输出必须能被 worker 校验通过（证明脚本与 worker 的格式/参数一致）
const genOut = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'hash-admin-password.mjs'), 'new-admin-pw-123'], { encoding: 'utf8' });
const genHash = String(genOut.stdout || '').trim();
ok(genOut.status === 0 && /^pbkdf2-sha256\$\d+\$[A-Za-z0-9_-]+\$[A-Za-z0-9_-]+$/.test(genHash), '生成脚本输出格式正确', genHash || String(genOut.stderr || ''));
const envHash = Object.assign({}, env, { ADMIN_PASSWORD_HASH: genHash });
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'new-admin-pw-123' }, env: envHash });
const hashCookie = cookieOf(r.resp);
ok(r.status === 200 && !!hashCookie, '★ 脚本产出的哈希被 worker 接受，正确密码可登录', r.status + ' ' + JSON.stringify(r.data));
r = await api('GET', '/api/auth/check', { cookie: hashCookie, env: envHash });
ok(r.status === 200 && r.data.role === 'admin', '哈希校验登录后的会话有效', r.data);
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'wrong-pw' }, env: envHash });
ok(r.status === 401, '哈希校验：错误密码拒绝(401)', r.status);
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' }, env: envHash });
ok(r.status === 401, '★ 设了哈希后不再接受明文 ADMIN_PASSWORD（哈希优先于明文）', r.status);
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' }, env: Object.assign({}, env, { ADMIN_PASSWORD_HASH: '' }) });
ok(r.status === 200, '哈希为空串时回退明文比较（老部署行为不变）', r.status);
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' }, env: Object.assign({}, env, { ADMIN_PASSWORD_HASH: 'not-a-valid-hash' }) });
ok(r.status === 401, '★ 哈希格式非法时 fail closed（绝不静默退回明文比较）', r.status);
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'new-admin-pw-123' }, env: Object.assign({}, env, { ADMIN_PASSWORD_HASH: genHash.replace('$100000$', '$10$') }) });
ok(r.status === 401, '迭代次数过小(<1000)的哈希被拒绝', r.status);
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'new-admin-pw-123' }, env: Object.assign({}, env, { ADMIN_PASSWORD_HASH: 'pbkdf2-sha256$100000$%%%$' + genHash.split('$')[3] }) });
ok(r.status === 401, '盐值非法时拒绝且不抛 500', r.status);

// 无密钥材料时不得签发会话（否则签名密钥退化成 sha256('r2-drive-secret:') 这个可预测固定值）
console.log('-- 无签名密钥材料（既无 ADMIN_PASSWORD 也无 TOKEN_SECRET） --');
const envNoSecret = { MY_BUCKET: env.MY_BUCKET, DB: env.DB };
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' }, env: envNoSecret });
ok(r.status === 500, '★ 无密钥材料：admin 登录被拒绝(500)', r.status + ' ' + JSON.stringify(r.data));
r = await api('POST', '/api/auth/login', { json: { username: 'bob', password: 'bobpw' }, env: envNoSecret });
ok(r.status === 500, '★ 无密钥材料：普通用户也拒绝登录（不给攻击者签发令牌的机会）', r.status + ' ' + JSON.stringify(r.data));
// 直接伪造：用「无密钥材料」下可预测的固定密钥手工签一个 admin 令牌，必须被拒
const forgedPayload = b64u(Buffer.from(JSON.stringify({ u: 'admin', r: 'admin', e: Math.floor(Date.now() / 1000) + 3600 }), 'utf8'));
const predictableKey = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('r2-drive-secret:'));
const forgedSig = b64u(await crypto.subtle.sign('HMAC', await crypto.subtle.importKey('raw', predictableKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']), new TextEncoder().encode(forgedPayload)));
r = await api('GET', '/api/auth/check', { cookie: 'r2_session=' + forgedPayload + '.' + forgedSig, env: envNoSecret });
ok(r.status === 401, '★ 用可预测固定密钥伪造的 admin 令牌被拒绝(401)', r.status);

console.log('== 内嵌哈希生成器（前端）+ 安全状态回传 ==');
r = await api('GET', '/api/auth/check', { cookie: adminCookie });
ok(r.status === 200 && r.data.security && r.data.security.adminPasswordHashed === false, '★ admin 会话返回 security.adminPasswordHashed=false（前端据此显示生成器）', r.data.security);
r = await api('GET', '/api/auth/check', { cookie: adminCookie, env: envHash });
ok(r.status === 200 && r.data.security && r.data.security.adminPasswordHashed === true, '★ 设了 ADMIN_PASSWORD_HASH 后返回 true（前端据此隐藏生成器）', r.data.security);
r = await api('GET', '/api/auth/check', { cookie: secretCookie, env: envSecret });
ok(r.data.security && r.data.security.tokenSecretSet === true, 'security 回报 tokenSecretSet', r.data.security);
r = await api('GET', '/api/auth/check', { cookie: bobCookie });
ok(r.status === 200 && r.data.security === undefined, '★ 普通用户拿不到 security（不泄露服务器配置状态）', r.data);
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' } });
ok(r.status === 200 && r.data.security && r.data.security.adminPasswordHashed === false, 'admin 登录响应也带 security', r.data.security);
r = await api('POST', '/api/auth/login', { json: { username: 'bob', password: 'bobpw' } });
ok(r.status === 200 && r.data.security === undefined, '普通用户登录响应不带 security', r.data);

// 一键生成：后端读出 env.ADMIN_PASSWORD 的当前值算哈希（前端不再含任何哈希算法）
r = await api('POST', '/api/admin/hash-password', {});
ok(r.status === 401, '未登录调用一键生成被拒(401)', r.status);
r = await api('POST', '/api/admin/hash-password', { cookie: bobCookie });
ok(r.status === 403, '★ 普通用户调用一键生成被拒(403)', r.status);
r = await api('POST', '/api/admin/hash-password', { cookie: adminCookie });
const oneClickHash = r.data && r.data.hash;
ok(r.status === 200 && /^pbkdf2-sha256\$100000\$[A-Za-z0-9_-]{22}\$[A-Za-z0-9_-]{43}$/.test(oneClickHash || ''), '★ 一键生成返回格式正确的哈希', oneClickHash || r.data);
ok(String(r.resp.headers.get('cache-control') || '').includes('no-store'), '响应带 Cache-Control: no-store（不落缓存）', r.resp.headers.get('cache-control'));
ok(r.data.applied === true, '★ 一键生成默认直接启用（写进 D1，不用手工填环境变量）', r.data.applied);
const storedHash = env.DB._sqlite.prepare("SELECT value FROM settings WHERE key = 'admin_hash'").get();
ok(!!storedHash && storedHash.value === oneClickHash, '★ 哈希已写进 D1 settings.admin_hash', storedHash && storedHash.value);
const envOneClick = Object.assign({}, env, { ADMIN_PASSWORD_HASH: oneClickHash });
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' }, env: envOneClick });
ok(r.status === 200 && !!cookieOf(r.resp), '★ 一键生成的哈希可直接用于登录（对应 env.ADMIN_PASSWORD 当前值）', r.status + ' ' + JSON.stringify(r.data));
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'some-other-pw' }, env: envOneClick });
ok(r.status === 401, '一键生成的哈希同样只认 ADMIN_PASSWORD 的值', r.status);
// 差一字节的串必须被拒（保证没有"前缀匹配"之类的宽松比较）
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' }, env: Object.assign({}, env, { ADMIN_PASSWORD_HASH: oneClickHash.slice(0, -1) + 'X' }) });
ok(r.status === 401, '哈希尾部改动一位即失效', r.status);
// 随机盐：两次一键生成的串不同（每次新取 16 字节随机盐），但两份都对应同一个密码、都能登录
const oneClick2 = await api('POST', '/api/admin/hash-password', { cookie: adminCookie });
ok(oneClick2.data.hash !== oneClickHash, '两次一键生成的串不同', oneClick2.data.hash);
ok(oneClick2.data.hash.split('$')[2] !== oneClickHash.split('$')[2], '两次生成的盐不同（随机盐）', oneClick2.data.hash.split('$')[2] + ' vs ' + oneClickHash.split('$')[2]);
ok(oneClick2.data.hash.split('$')[3] !== oneClickHash.split('$')[3], '两次生成的哈希部分也不同', oneClick2.data.hash.split('$')[3]);
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' }, env: Object.assign({}, env, { ADMIN_PASSWORD_HASH: oneClick2.data.hash }) });
ok(r.status === 200 && !!cookieOf(r.resp), '★ 第二次生成的串同样能登录（两份都有效，任选其一）', r.status + ' ' + JSON.stringify(r.data));
// 已设置哈希时拒绝重复生成（也避免把"纯密钥材料"的哈希交出去）
r = await api('POST', '/api/admin/hash-password', { cookie: adminCookie, env: envHash });
ok(r.status === 400, '★ 已设置 ADMIN_PASSWORD_HASH 时拒绝再生成(400)', r.status + ' ' + JSON.stringify(r.data));
// 回退：清掉 D1 里的哈希，恢复明文比对
r = await api('POST', '/api/admin/hash-password', { cookie: adminCookie, json: { clear: true } });
ok(r.status === 200 && r.data.success === true, '★ 可一键清除面板内设置的哈希', r.data);
ok(!env.DB._sqlite.prepare("SELECT value FROM settings WHERE key = 'admin_hash'").get(), '清除后 D1 不再有 admin_hash');
r = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' } });
ok(r.status === 200 && !!cookieOf(r.resp), '清除后仍可用明文密码登录（回退生效）', r.status);
// 没有明文可读时给出明确错误（用同一个 TOKEN_SECRET 保证会话有效）
const envOnlySigning = { MY_BUCKET: env.MY_BUCKET, DB: env.DB, TOKEN_SECRET: 'unit-test-token-secret-0123456789' };
r = await api('POST', '/api/admin/hash-password', { cookie: secretCookie, env: envOnlySigning });
ok(r.status === 400 && /ADMIN_PASSWORD/.test((r.data && r.data.error) || ''), '未配置 ADMIN_PASSWORD 时拒绝并提示(400)', r.status + ' ' + JSON.stringify(r.data));

console.log('== 外观：主题色与标题 ==');
r = await api('POST', '/api/admin/appearance', { json: { accent: '#a371f7', title: 'X', subtitle: 'Y' } });
ok(r.status === 401, '未登录保存外观被拒(401)', r.status);
r = await api('POST', '/api/admin/appearance', { cookie: bobCookie, json: { accent: '#a371f7', title: 'X', subtitle: 'Y' } });
ok(r.status === 403, '★ 普通用户保存外观被拒(403)', r.status);
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: 'purple', title: 'X', subtitle: '' } });
ok(r.status === 400, '非法颜色被拒(400)', r.status + ' ' + JSON.stringify(r.data));
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#a371f7', title: '   ', subtitle: '' } });
ok(r.status === 400, '空标题被拒(400)', r.status);
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#A371F7', title: '我的云盘', subtitle: '副标题测试' } });
ok(r.status === 200 && r.data.success && r.data.appearance.accent === '#a371f7', '★ 保存外观成功且颜色归一化为小写', JSON.stringify(r.data));
const htmlAppearance = await (await worker.fetch(new Request(BASE + '/'), env)).text();
ok(htmlAppearance.includes('--accent:#a371f7'), '★ 首页 HTML 注入主题色变量', '--accent:#a371f7');
ok(htmlAppearance.includes('我的云盘'), '★ 首页 HTML 注入自定义标题', '我的云盘');
ok(htmlAppearance.includes('副标题测试'), '★ 登录页副标题可自定义', '副标题测试');
ok(!htmlAppearance.includes('Fireank Drive</title>'), '★ 自定义标题后默认标题被替换', 'title');
r = await api('GET', '/api/admin/settings', { cookie: adminCookie });
ok(r.data.appearance && r.data.appearance.title === '我的云盘', '★ 设置接口回传外观配置', JSON.stringify(r.data.appearance));
// 显示模式：默认 default（原有 UI）→ glass（毛玻璃）→ 页面 html 属性 → 老调用保留 → 非法 400
r = await api('GET', '/api/admin/settings', { cookie: adminCookie });
ok(r.data.appearance.displayMode === 'default', '★ 外观显示模式默认 default（原有 UI）', r.data.appearance.displayMode);
ok(r.data.appearance.glassThickness === 50, '★ 玻璃厚度默认 50', r.data.appearance.glassThickness);
ok(r.data.appearance.notificationStyle === 'default', '★ 外观通知样式默认 default（原来的右上角 Toast）', r.data.appearance.notificationStyle);
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#f5923e', title: 'Fireank Drive', subtitle: 'powered by Fireank', displayMode: 'glass' } });
ok(r.status === 200 && r.data.appearance.displayMode === 'glass', '★ 显示模式可切换为 glass（毛玻璃）', r.status + ' ' + JSON.stringify(r.data.appearance));
const htmlGlassMode = await (await worker.fetch(new Request(BASE + '/'), env)).text();
ok(htmlGlassMode.indexOf('data-display-mode="glass"') >= 0, '★ 毛玻璃模式：首页 <html data-display-mode="glass">', '');
ok(htmlGlassMode.indexOf('id="displayModeSeg"') >= 0 && htmlGlassMode.indexOf('毛玻璃模式') >= 0, '外观面板有「显示模式」分段控件', '');
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#3b82f6', title: 'Fireank Drive', subtitle: 'powered by Fireank' } });
ok(r.status === 200 && r.data.appearance.accent === '#3b82f6' && r.data.appearance.displayMode === 'glass', '★ 不带 displayMode 的老调用保留毛玻璃模式', JSON.stringify(r.data.appearance));
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#f5923e', title: 'Fireank Drive', subtitle: 'powered by Fireank', displayMode: 'potato' } });
ok(r.status === 400, '非法显示模式被拒(400)', r.status);
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#f5923e', title: 'Fireank Drive', subtitle: 'powered by Fireank', displayMode: 'default' } });
ok(r.status === 200 && r.data.appearance.displayMode === 'default', '显示模式可切回 default', r.status);

// 通知样式：默认 default → island → 根属性/面板控件 → 即时偏好接口 → 老调用保留 → 非法 400
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#f5923e', title: 'Fireank Drive', subtitle: 'powered by Fireank', notificationStyle: 'island' } });
ok(r.status === 200 && r.data.appearance.notificationStyle === 'island' && r.data.appearance.displayMode === 'default', '★ 通知样式可切换为 island（岛型模式）并保留显示模式', r.status + ' ' + JSON.stringify(r.data.appearance));
const htmlIslandMode = await (await worker.fetch(new Request(BASE + '/'), env)).text();
ok(htmlIslandMode.indexOf('data-notification-style="island"') >= 0, '★ 岛型通知：首页 <html data-notification-style="island">', '');
ok(htmlIslandMode.indexOf('id="notificationStyleSeg"') >= 0 && htmlIslandMode.indexOf('岛型模式') >= 0 && htmlIslandMode.indexOf('id="notifyPreviewBtn"') >= 0, '外观面板有「通知样式」分段控件与预览按钮', '');
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#3b82f6', title: 'Fireank Drive', subtitle: 'powered by Fireank' } });
ok(r.status === 200 && r.data.appearance.notificationStyle === 'island' && r.data.appearance.accent === '#3b82f6', '★ 不带 notificationStyle 的老调用保留岛型通知', JSON.stringify(r.data.appearance));
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#f5923e', title: 'Fireank Drive', subtitle: 'powered by Fireank', notificationStyle: 'potato' } });
ok(r.status === 400, '非法通知样式被拒(400)', r.status);
r = await api('POST', '/api/admin/appearance/prefs', { cookie: adminCookie, json: { notificationStyle: 'default' } });
ok(r.status === 200 && r.data.appearance.notificationStyle === 'default' && r.data.appearance.accent === '#3b82f6' && r.data.appearance.title === 'Fireank Drive' && r.data.appearance.glassThickness === 50, '★ 通知样式可即时保存且不动主题色/标题/厚度', r.status + ' ' + JSON.stringify(r.data.appearance));
r = await api('POST', '/api/admin/appearance/prefs', { cookie: adminCookie, json: { notificationStyle: 'potato' } });
ok(r.status === 400, '即时偏好接口非法通知样式被拒(400)', r.status);
r = await api('POST', '/api/admin/appearance/prefs', { cookie: adminCookie, json: { notificationStyle: 'island' } });
ok(r.status === 200 && r.data.appearance.notificationStyle === 'island' && r.data.appearance.displayMode === 'default', '★ 即时偏好接口可切换岛型通知并保留显示模式', JSON.stringify(r.data.appearance));
r = await api('POST', '/api/admin/appearance/prefs', { cookie: adminCookie, json: { displayMode: 'glass' } });
ok(r.status === 200 && r.data.appearance.displayMode === 'glass' && r.data.appearance.notificationStyle === 'island', '★ 即时切换显示模式不会冲掉通知样式', JSON.stringify(r.data.appearance));
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#f5923e', title: 'Fireank Drive', subtitle: 'powered by Fireank', displayMode: 'default', notificationStyle: 'default' } });
ok(r.status === 200 && r.data.appearance.notificationStyle === 'default' && r.data.appearance.displayMode === 'default', '通知样式可全量保存切回 default', r.status);

// 玻璃厚度 + 即时偏好接口（点一下/拖一下立即保存，不用再点「保存」）
r = await api('POST', '/api/admin/appearance/prefs', { json: { glassThickness: 72 } });
ok(r.status === 401, '未登录改显示偏好被拒(401)', r.status);
r = await api('POST', '/api/admin/appearance/prefs', { cookie: bobCookie, json: { glassThickness: 72 } });
ok(r.status === 403, '★ 普通用户改显示偏好被拒(403)', r.status);
r = await api('POST', '/api/admin/appearance/prefs', { cookie: adminCookie, json: { glassThickness: 72 } });
ok(r.status === 200 && r.data.appearance.glassThickness === 72 && r.data.appearance.displayMode === 'default' && r.data.appearance.accent === '#f5923e' && r.data.appearance.title === 'Fireank Drive', '★ 玻璃厚度可即时保存（不动主题色/标题）', r.status + ' ' + JSON.stringify(r.data.appearance));
r = await api('POST', '/api/admin/appearance/prefs', { cookie: adminCookie, json: { displayMode: 'glass' } });
ok(r.status === 200 && r.data.appearance.displayMode === 'glass' && r.data.appearance.glassThickness === 72, '★ 即时切换显示模式会保留厚度等其它外观', JSON.stringify(r.data.appearance));
const htmlThick = await (await worker.fetch(new Request(BASE + '/'), env)).text();
ok(htmlThick.indexOf('--glass-t:72;') >= 0 && htmlThick.indexOf('data-display-mode="glass"') >= 0, '★ 玻璃厚度注入页面 CSS 变量（--glass-t:72）', '');
ok(htmlThick.indexOf('id="glassThickness"') >= 0 && htmlThick.indexOf('type="range"') >= 0, '外观面板有玻璃厚度滑块', '');
for (const bad of [101, -1, 2.5, 'abc']) {
  r = await api('POST', '/api/admin/appearance/prefs', { cookie: adminCookie, json: { glassThickness: bad } });
  ok(r.status === 400, '非法玻璃厚度被拒(400): ' + JSON.stringify(bad), r.status);
}
r = await api('POST', '/api/admin/appearance/prefs', { cookie: adminCookie, json: {} });
ok(r.status === 400, '即时偏好接口空请求被拒(400)', r.status);
r = await api('POST', '/api/admin/appearance/prefs', { cookie: adminCookie, json: { displayMode: 'potato' } });
ok(r.status === 400, '即时偏好接口非法显示模式被拒(400)', r.status);
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#3b82f6', title: 'Fireank Drive', subtitle: 'powered by Fireank' } });
ok(r.status === 200 && r.data.appearance.displayMode === 'glass' && r.data.appearance.glassThickness === 72, '★ 不带显示模式/厚度的全量保存保留当前值', JSON.stringify(r.data.appearance));
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#f5923e', title: 'Fireank Drive', subtitle: 'powered by Fireank', displayMode: 'default', glassThickness: 35 } });
ok(r.status === 200 && r.data.appearance.displayMode === 'default' && r.data.appearance.glassThickness === 35, '全量保存可同时写显示模式与玻璃厚度', r.status);
const htmlDefaultThick = await (await worker.fetch(new Request(BASE + '/'), env)).text();
ok(htmlDefaultThick.indexOf('--glass-t:35;') >= 0 && htmlDefaultThick.indexOf('data-display-mode="default"') >= 0, '切回默认模式后厚度仍保留在 HTML 变量里', '');
// 复位，避免影响后续断言
r = await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#f5923e', title: 'Fireank Drive', subtitle: 'powered by Fireank', displayMode: 'default', glassThickness: 50 } });
ok(r.status === 200, '外观可恢复默认', r.status);
const htmlReset = await (await worker.fetch(new Request(BASE + '/'), env)).text();
ok(htmlReset.includes('--accent:#f5923e') && htmlReset.includes('<title>Fireank Drive</title>'), '★ 恢复默认后首页回到默认主题', '--accent:#f5923e');
ok(htmlReset.indexOf('--glass-t:50;') >= 0 && htmlReset.indexOf('data-display-mode="default"') >= 0, '★ 恢复默认后玻璃厚度回到 50、默认模式', '');

console.log('== 文件请求：单链接上传总量上限（750MB） ==');
const LIMIT = 750 * 1024 * 1024;
// 直接改 mock 桶里的请求记录来预置用量（避免真传 750MB）
function setReqUsage(id, used) {
  env.DB._sqlite.prepare('UPDATE requests SET bytes_used = ? WHERE id = ?').run(used === undefined ? 0 : used, id);
}
const countQuotaFiles = () => [...env.MY_BUCKET.store.keys()].filter((k) => k.startsWith('quota/')).length;

r = await api('POST', '/api/request', { cookie: adminCookie, json: { title: '额度测试', targetPrefix: 'quota/', expireHours: 0 } });
const qId = r.data.id;
ok(r.status === 200 && !!qId, '创建额度测试用请求', r.status);
r = await api('GET', '/api/request/' + qId + '/info');
ok(r.status === 200 && r.data.usedBytes === 0 && r.data.limitBytes === LIMIT, '★ info 回传 usedBytes=0 / limitBytes=750MB', r.data);

// 正常提交：用量累加，响应里带最新用量
r = await api('POST', '/api/request/' + qId + '/upload', { form: mkForm([['第一份.txt', 'x'.repeat(100)]]) });
ok(r.status === 200 && r.data.usedBytes === 100 && r.data.limitBytes === LIMIT, '★ 提交后用量累加（响应回传 usedBytes=100）', r.data);
r = await api('POST', '/api/request/' + qId + '/upload', { form: mkForm([['第二份.txt', 'y'.repeat(200)]]) });
ok(r.status === 200 && r.data.usedBytes === 300, '多次提交累计用量（100+200=300）', r.data);
r = await api('GET', '/api/request/' + qId + '/info');
ok(r.data.usedBytes === 300, 'info 反映累计用量', r.data.usedBytes);
r = await api('GET', '/api/requests', { cookie: adminCookie });
const qRow = r.data.requests.find((x) => x.id === qId);
ok(qRow && qRow.bytesUsed === 300 && qRow.limitBytes === LIMIT, '请求列表带用量与上限', qRow);

// 边界①：恰好填满上限 → 允许
setReqUsage(qId, LIMIT - 100);
const beforeExact = countQuotaFiles();
r = await api('POST', '/api/request/' + qId + '/upload', { form: mkForm([['刚好填满.txt', 'z'.repeat(100)]]) });
ok(r.status === 200 && r.data.usedBytes === LIMIT, '★ 恰好达到上限的提交被接受（used == limit）', r.status + ' ' + JSON.stringify(r.data));
ok(countQuotaFiles() === beforeExact + 1, '这一份确实落盘了', beforeExact + ' -> ' + countQuotaFiles());

// 边界②：已满再传 1 字节 → 413，且一个文件都不落盘
const beforeReject = countQuotaFiles();
r = await api('POST', '/api/request/' + qId + '/upload', { form: mkForm([['超一字节.txt', 'a']]) });
ok(r.status === 413 && r.data.code === 'REQUEST_QUOTA_EXCEEDED', '★ 超出上限被拒(413 REQUEST_QUOTA_EXCEEDED)', r.status + ' ' + JSON.stringify(r.data));
ok(r.data.limitBytes === LIMIT && r.data.usedBytes === LIMIT, '拒绝响应里带上限与已用量（便于前端提示）', r.data);
ok(countQuotaFiles() === beforeReject, '★ 超限时一个文件都不落盘（不是"收了一半才失败"）', beforeReject + ' -> ' + countQuotaFiles());

// 多文件整体核算：同一次提交里前面几个能放下、最后一个超限 → 整批都不落盘
setReqUsage(qId, LIMIT - 150);
const beforeBatch = countQuotaFiles();
const batchForm = new FormData();
batchForm.append('file', new File(['x'.repeat(100)], '批A.txt'));
batchForm.append('file', new File(['x'.repeat(100)], '批B.txt'));
r = await api('POST', '/api/request/' + qId + '/upload', { form: batchForm });
ok(r.status === 413 && countQuotaFiles() === beforeBatch, '★ 批量提交里超限则整批不落盘（含本可放下的那几个）', beforeBatch + ' -> ' + countQuotaFiles());

// 兼容旧记录：没有 bytesUsed 字段时按 0 处理
setReqUsage(qId, undefined);
r = await api('POST', '/api/request/' + qId + '/upload', { form: mkForm([['旧记录.txt', 'x'.repeat(10)]]) });
ok(r.status === 200 && r.data.usedBytes === 10, '旧记录缺 bytesUsed 时按 0 起算', r.data);

// 上限只作用于请求链接，不影响登录用户自己的上传
setReqUsage(qId, LIMIT);
r = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm([['不计入额度.txt', 'x'.repeat(50)]], 'quota/') });
ok(r.status === 200, '★ 登录用户的普通上传不受请求额度限制', r.status);
r = await api('POST', '/api/request/' + qId + '/upload', { form: mkForm([['仍然被拦.txt', 'x']]) });
ok(r.status === 413, '同一链接仍然被拦', r.status);

// 抓「引用了未定义的变量」这类运行期错误（node --check 只查语法，查不出这个）
// 手法：把页面里的内联脚本交给 new Function 编译——只编译、不执行，所以不会真的跑浏览器代码。
// 需要把浏览器全局名声明为形参，否则会把 document/fetch 等误判成未定义。
// 起因：413 分支曾引用函数里并不存在的 usedBytes → 真触发时 ReferenceError → 500
const pageSource = await (await worker.fetch(new Request(BASE + '/', { method: 'GET' }), env)).text();
const scriptMatch = pageSource.match(/<script[^>]*>([\s\S]*?)<\/script>/);
ok(!!scriptMatch, '页面里能取到内联脚本', !!scriptMatch);
const scriptJs = scriptMatch ? scriptMatch[1] : '';
const browserGlobals = ['window', 'document', 'console', 'fetch', 'FormData', 'File', 'Blob', 'URL', 'URLSearchParams',
  'XMLHttpRequest', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'JSON', 'Date', 'Math', 'Object',
  'Array', 'String', 'Number', 'Boolean', 'Error', 'Promise', 'RegExp', 'Map', 'Set', 'WeakMap', 'Uint8Array',
  'ArrayBuffer', 'TextEncoder', 'TextDecoder', 'atob', 'btoa', 'encodeURIComponent', 'decodeURIComponent',
  'parseInt', 'parseFloat', 'isNaN', 'navigator', 'localStorage', 'sessionStorage', 'location', 'history', 'alert',
  'confirm', 'Image', 'crypto', 'requestAnimationFrame', 'performance', 'Event', 'CustomEvent', 'HTMLElement',
  'MutationObserver', 'IntersectionObserver', 'DataView', 'Int8Array', 'Uint16Array', 'Int32Array', 'Uint32Array',
  'Float32Array', 'Float64Array', 'Symbol', 'BigInt', 'Proxy', 'Reflect', 'Intl', 'AbortController', 'Headers',
  'Request', 'Response', 'getComputedStyle', 'structuredClone', 'queueMicrotask'];
let compileErr = null;
let compiledOk = false;
try {
  // 注意形参必须是逗号分隔的标识符列表，不能加引号
  new Function(browserGlobals.join(','), '"use strict";return function(){' + scriptJs + '};');
  compiledOk = true;
} catch (e) { compileErr = String(e && e.message || e); }
ok(compiledOk, '★ 前端脚本编译期无未定义引用（内联脚本整体可编译）', compileErr);



console.log('== 分享提取码 ==');
// 造一个带提取码的分享
const pcFileKey = 'pc-test.txt';
await env.MY_BUCKET.put(pcFileKey, 'passcode protected content', { httpMetadata: { contentType: 'text/plain' } });
// 直接用 API 建分享（带提取码）
r = await api('POST', '/api/share', { cookie: adminCookie, json: { key: pcFileKey, expireHours: 24, passcode: '9457' } });
ok(r.status === 200 && r.data.success === true && r.data.hasPasscode === true, '★ 带提取码创建分享成功', r.status + ' ' + JSON.stringify(r.data));
const pcShareId = r.data.shareId;

// 不带提取码访问 info → 401 needPasscode，且不泄露文件名
r = await api('GET', '/api/share/' + pcShareId + '/info');
ok(r.status === 401 && r.data.needPasscode === true, '★ 无提取码访问 info 被拦(401 needPasscode)', r.status + ' ' + JSON.stringify(r.data));
ok(!r.data.fileName && !r.data.fileKey, '★ 被拦时不泄露文件名/路径', { fileName: r.data.fileName, fileKey: r.data.fileKey });

// 不带提取码下载文件 → 被拦（这是关键：不能只挡 info）
r = await api('GET', '/api/share/' + pcShareId + '/file');
ok(r.status === 401, '★ 无提取码直接下载文件被拦(401)', r.status);

// 错误提取码
r = await api('GET', '/api/share/' + pcShareId + '/info', { headers: { 'X-Share-Passcode': '0000' } });
ok(r.status === 403 && r.data.code === 'BAD_PASSCODE', '★ 提取码错误拒绝(403)', r.status + ' ' + JSON.stringify(r.data));

// 正确提取码（header 方式）
r = await api('GET', '/api/share/' + pcShareId + '/info', { headers: { 'X-Share-Passcode': '9457' } });
ok(r.status === 200 && r.data.fileName === pcFileKey, '★ 正确提取码可读 info', r.status + ' ' + JSON.stringify(r.data));
ok(r.data.hasPasscode === true, 'info 回传 hasPasscode', r.data.hasPasscode);

// 正确提取码下载
r = await api('GET', '/api/share/' + pcShareId + '/file', { headers: { 'X-Share-Passcode': '9457' } });
ok(r.status === 200, '★ 正确提取码可下载', r.status);

// unlock 换取通行证 cookie
r = await api('POST', '/api/share/' + pcShareId + '/unlock', { json: { passcode: '9457' } });
ok(r.status === 200 && r.data.success === true, '★ unlock 正确提取码成功', r.status);
const passCookie = r.resp.headers.get('set-cookie');
ok(!!passCookie && /r2_share_pass=/.test(passCookie), '★ unlock 下发通行证 cookie', passCookie ? passCookie.slice(0, 40) : null);
ok(/HttpOnly/.test(passCookie || ''), '通行证 cookie 带 HttpOnly', !!passCookie);

// unlock 错误提取码
r = await api('POST', '/api/share/' + pcShareId + '/unlock', { json: { passcode: 'wrong' } });
ok(r.status === 403 && r.data.code === 'BAD_PASSCODE', 'unlock 错误提取码拒绝', r.status);

// unlock 空提取码
r = await api('POST', '/api/share/' + pcShareId + '/unlock', { json: {} });
ok(r.status === 400, 'unlock 空提取码拒绝(400)', r.status);

// 拿通行证 cookie 访问 info / file（免重复输入）
const ck = (passCookie || '').split(';')[0];
r = await api('GET', '/api/share/' + pcShareId + '/info', { headers: { Cookie: ck } });
ok(r.status === 200, '★ 持通行证 cookie 可免提取码访问 info', r.status);
r = await api('GET', '/api/share/' + pcShareId + '/file', { headers: { Cookie: ck } });
ok(r.status === 200, '★ 持通行证 cookie 可下载', r.status);

// 通行证不能跨分享复用
const other = await api('POST', '/api/share', { cookie: adminCookie, json: { key: pcFileKey, expireHours: 24, passcode: 'zzzz' } });
ok(other.status === 200, '创建第二个带提取码分享', other.status);
r = await api('GET', '/api/share/' + other.data.shareId + '/info', { headers: { Cookie: ck } });
ok(r.status === 401, '★ 通行证不能跨分享复用', r.status);

// 伪造通行证
r = await api('GET', '/api/share/' + pcShareId + '/info', { headers: { Cookie: 'r2_share_pass=fake.sig' } });
ok(r.status === 401, '★ 伪造通行证无效', r.status);

// 提取码长度校验
r = await api('POST', '/api/share', { cookie: adminCookie, json: { key: pcFileKey, expireHours: 24, passcode: '12' } });
ok(r.status === 400, '提取码过短拒绝(400)', r.status);

// 不带提取码的老分享完全不受影响（向后兼容）
const openShare = await api('POST', '/api/share', { cookie: adminCookie, json: { key: pcFileKey, expireHours: 24 } });
ok(openShare.status === 200 && openShare.data.hasPasscode === false, '★ 不填提取码 = 公开分享（老行为不变）', JSON.stringify(openShare.data));
const openId = openShare.data.shareId;
r = await api('GET', '/api/share/' + openId + '/info');
ok(r.status === 200 && r.data.fileName === pcFileKey, '★ 公开分享无需提取码即可访问', r.status);
r = await api('GET', '/api/share/' + openId + '/file');
ok(r.status === 200, '★ 公开分享无需提取码即可下载', r.status);

// 分享记录里不能出现明文提取码
const shareObj = dbq('SELECT * FROM shares WHERE id = ?', pcShareId);
ok(!JSON.stringify(shareObj).includes('9457'), '★ 分享记录不存明文提取码（只存哈希）', Object.keys(shareObj));
ok(!!shareObj.passcode_hash && !!shareObj.passcode_salt, '存的是哈希 + 独立盐（与 users 表同构）', ['passcode_hash', 'passcode_salt']);



// ---- 自动生成随机提取码（勾选复选框的模式）----
const autoShare = await api('POST', '/api/share', { cookie: adminCookie, json: { key: pcFileKey, expireHours: 24, autoPasscode: true } });
ok(autoShare.status === 200 && autoShare.data.hasPasscode === true, '★ autoPasscode 生成带码分享', autoShare.status + ' ' + JSON.stringify(autoShare.data));
const autoCode = autoShare.data.passcode;
ok(typeof autoCode === 'string' && /^\d{4}$/.test(autoCode), '★ 回传 4 位数字提取码', autoCode);
const autoId = autoShare.data.shareId;

// 该码可用
r = await api('GET', '/api/share/' + autoId + '/info', { headers: { 'X-Share-Passcode': autoCode } });
ok(r.status === 200 && r.data.fileName === pcFileKey, '★ 自动生成的码可用', r.status);
// 不带动
r = await api('GET', '/api/share/' + autoId + '/info');
ok(r.status === 401 && r.data.needPasscode === true, '自动生成的码同样受保护', r.status);
// 文件出口也受保护
r = await api('GET', '/api/share/' + autoId + '/file');
ok(r.status === 401, '★ autoPasscode 分享的文件字节同样受保护', r.status);

// 两次生成应基本不同（随机性）
const auto2 = await api('POST', '/api/share', { cookie: adminCookie, json: { key: pcFileKey, expireHours: 24, autoPasscode: true } });
ok(auto2.status === 200 && /^\d{4}$/.test(auto2.data.passcode), '第二次自动生成也返回 4 位码', auto2.data.passcode);
let diffCount = 0;
const codes = [];
for (let i = 0; i < 8; i++) {
  const s = await api('POST', '/api/share', { cookie: adminCookie, json: { key: pcFileKey, expireHours: 24, autoPasscode: true } });
  codes.push(s.data.passcode);
}
const uniq = new Set(codes);
ok(uniq.size >= 6, '★ 多次生成的提取码不重复（随机性）', uniq.size + '/8 个不同');

// autoPasscode 生成的码只存哈希，不存明文
const autoObj = dbq('SELECT * FROM shares WHERE id = ?', autoId);
ok(autoObj.passcode_hash && autoObj.passcode_salt, '自动生成的码也存哈希+盐', ['passcode_hash', 'passcode_salt']);
ok(!JSON.stringify(autoObj).includes(autoCode), '★ 记录里不含自动生成码的明文', autoCode);
ok(!('passcode' in autoObj), '★ 记录里根本没有 passcode 明文字段', Object.keys(autoObj));

// 不勾选 = 公开（老行为）
const noAuto = await api('POST', '/api/share', { cookie: adminCookie, json: { key: pcFileKey, expireHours: 24, autoPasscode: false } });
ok(noAuto.status === 200 && noAuto.data.hasPasscode === false, '★ autoPasscode=false → 公开分享', JSON.stringify(noAuto.data));

// 手输模式仍可用（向后兼容）
const manual = await api('POST', '/api/share', { cookie: adminCookie, json: { key: pcFileKey, expireHours: 24, passcode: '5566' } });
ok(manual.status === 200 && manual.data.hasPasscode === true, '手输提取码仍可用（兼容）', manual.status);
r = await api('GET', '/api/share/' + manual.data.shareId + '/info', { headers: { 'X-Share-Passcode': '5566' } });
ok(r.status === 200, '手输模式校验正常', r.status);


console.log('== HTML 预览 ==');
// HTML 文件：后端只需正常提供字节；源码/运行两种模式由前端渲染（其静态断言在 extract.mjs）
const htmlFd = new FormData();
htmlFd.append('file', new File(['<!DOCTYPE html><html><body><h1>hi</h1></body></html>'], 'page.html', { type: 'text/html' }));
const htmlUp = await api('POST', '/api/upload', { cookie: adminCookie, form: htmlFd });
ok(htmlUp.status === 200 && htmlUp.data.success, '上传 .html 文件', htmlUp.status);
const htmlKey = htmlUp.data.uploaded[0].key;
r = await api('GET', '/api/file/' + htmlKey, { cookie: adminCookie });
ok(r.status === 200, '★ HTML 文件字节可正常取回', r.status);
r = await api('GET', '/api/info?key=' + encodeURIComponent(htmlKey), { cookie: adminCookie });
ok(r.status === 200, 'HTML 文件元信息可读', r.status);
r = await api('DELETE', '/api/file/' + encodeURIComponent(htmlKey), { cookie: adminCookie });
ok(r.status === 200, '清理测试 HTML', r.status);


console.log('== 登录 / 提取码 失败限速 ==');
// 用独立用户名，避免干扰前面的 admin/bob 会话
const RL_USER = 'rateuser';
await api('POST', '/api/admin/users', { cookie: adminCookie, json: { username: RL_USER, password: 'correct-horse' } });
const RL_IP = '203.0.113.77';
const rlEnv = (extra) => Object.assign({}, env, extra || {});
const rlLogin = (pwd, ip, envOverride) => api('POST', '/api/auth/login', {
  json: { username: RL_USER, password: pwd },
  headers: { 'CF-Connecting-IP': ip || RL_IP },
  env: envOverride
});

// 初始：错误一次 → 提示剩余次数
r = await rlLogin('wrong-1');
ok(r.status === 401 && r.data.failsLeft === 9, '★ 输错 1 次提示「还可输错 9 次」', r.status + ' ' + JSON.stringify(r.data));
ok(/9 次/.test(r.data.error || ''), '错误信息里带上剩余次数', r.data.error);

// 连续错到第 9 次：仍返回 401，failsLeft=1
for (let i = 2; i <= 9; i++) {
  r = await rlLogin('wrong-' + i);
}
ok(r.status === 401 && r.data.failsLeft === 1, '★ 第 9 次仍可尝试（failsLeft=1）', r.status + ' ' + JSON.stringify(r.data));

// 第 10 次 → 锁定
r = await rlLogin('wrong-10');
ok(r.status === 429 && r.data.code === 'TOO_MANY_ATTEMPTS', '★ 第 10 次触发锁定(429)', r.status + ' ' + JSON.stringify(r.data));
ok(!!r.data.lockedUntil && r.data.lockedUntil > Date.now(), '锁定返回 lockedUntil（未来时间）', new Date(r.data.lockedUntil).toISOString());
ok(/限制/.test(r.data.error || ''), '锁定提示文案正确', r.data.error);

// 锁定期内：即使密码正确也拒绝
r = await rlLogin('correct-horse');
ok(r.status === 429, '★ 锁定期内即使密码正确也拒绝(429)', r.status + ' ' + JSON.stringify(r.data));

// 锁定期内换个 IP 也被拦（因为用户名维度已锁）
r = await rlLogin('correct-horse', '198.51.100.9');
ok(r.status === 429, '★ 同用户名换 IP 仍被锁（用户名维度生效）', r.status);

// 但另一个用户名 + 另一个 IP 不受影响
await api('POST', '/api/admin/users', { cookie: adminCookie, json: { username: 'rateuser2', password: 'other-pass' } });
r = await api('POST', '/api/auth/login', { json: { username: 'rateuser2', password: 'other-pass' }, headers: { 'CF-Connecting-IP': '198.51.100.9' } });
ok(r.status === 200 && r.data.success === true, '★ 其它账号不受影响', r.status);

// 计数持久化在 D1
const attemptKeys = dba('SELECT key FROM attempts').map((r) => r.key);
ok(attemptKeys.some((k) => k.includes('rateuser')), '★ 失败计数落盘到 _attempts/', attemptKeys.length + ' 个键');
// 计数内容
const oneObj = dbq("SELECT fails, locked_until FROM attempts WHERE key LIKE 'u:%' ORDER BY fails DESC LIMIT 1");
ok(oneObj && oneObj.fails >= 10 && oneObj.locked_until > Date.now(), '计数记录了 fails 与 lockedUntil', JSON.stringify(oneObj));

// 内部文件不会出现在文件列表/搜索里
r = await api('GET', '/api/files?prefix=', { cookie: adminCookie });
ok(!(r.data.files || []).some((f) => f.key.startsWith('_attempts/')), '★ _attempts/ 不出现在文件列表', (r.data.files || []).length);
r = await api('GET', '/api/search?q=attempts', { cookie: adminCookie });
ok(!(r.data.results || []).some((f) => (f.key || '').startsWith('_attempts/')), '_attempts/ 不出现在搜索', (r.data.results || []).length);

// 锁到期后自动解锁（直接把 lockedUntil 改到过去）
// 锁到期（直接把 D1 里的 locked_until 改到过去）
env.DB._sqlite.prepare('UPDATE attempts SET locked_until = ? WHERE locked_until > 0').run(Date.now() - 1000);
r = await rlLogin('correct-horse');
ok(r.status === 200 && r.data.success === true, '★ 锁到期后可正常登录', r.status);

// 成功登录清零计数
const cleared = dba("SELECT key FROM attempts WHERE key LIKE 'u:rateuser%'");
ok(cleared.length === 0, '★ 登录成功后清零该用户计数', cleared);

// ---- 提取码限速 ----
const rlShare = await api('POST', '/api/share', { cookie: adminCookie, json: { key: pcFileKey, expireHours: 24, passcode: '4321' } });
const rlShareId = rlShare.data.shareId;
const rlUnlock = (code, ip) => api('POST', '/api/share/' + rlShareId + '/unlock', {
  json: { passcode: code }, headers: { 'CF-Connecting-IP': ip || '203.0.113.88' }
});
r = await rlUnlock('0000');
ok(r.status === 403 && r.data.failsLeft === 9, '★ 提取码错 1 次提示剩余 9 次', r.status + ' ' + JSON.stringify(r.data));
ok(/9 次/.test(r.data.error || ''), '提取码错误信息带剩余次数', r.data.error);
for (let i = 2; i <= 10; i++) { r = await rlUnlock('000' + (i % 10)); }
ok(r.status === 429 && r.data.code === 'TOO_MANY_ATTEMPTS', '★ 提取码错 10 次锁定(429)', r.status + ' ' + JSON.stringify(r.data));
r = await rlUnlock('4321');
ok(r.status === 429, '★ 锁定后正确提取码也被拒', r.status);
// 另一个分享不受影响
const otherShare = await api('POST', '/api/share', { cookie: adminCookie, json: { key: pcFileKey, expireHours: 24, passcode: '8888' } });
r = await api('POST', '/api/share/' + otherShare.data.shareId + '/unlock', { json: { passcode: '8888' }, headers: { 'CF-Connecting-IP': '203.0.113.99' } });
ok(r.status === 200, '★ 其它分享/其它 IP 不受影响', r.status);

// ============ 设置面板：存储源（多源：R2 + N 个 S3） ============
// 用内存假 S3 代替真实服务：验证签名请求的形态、多源读写、以及 Secret 加密落盘。
// 桶名就是隔离维度 —— 两个 S3 源用不同桶名就能在同一份假服务上互不干扰。
console.log('== 设置面板：存储源（多源） ==');

function makeFakeS3() {
  const store = new Map(); // 'bucket/key' -> { bytes, type }
  const calls = [];
  const mpus = new Map(); // uploadId -> { bucket, key, parts: Map<number, bytes> }
  let mpuSeq = 0;

  const fake = async function (url, opts) {
    const u = new URL(String(url));
    const method = (opts && opts.method) || 'GET';
    calls.push(method + ' ' + u.pathname + (u.search || ''));
    if (u.host === 's3.invalid.test') throw new Error('getaddrinfo ENOTFOUND s3.invalid.test');
    const path = decodeURIComponent(u.pathname).replace(/^\//, '');
    const parts = path.split('/');
    const bucket = parts.shift();
    const key = parts.join('/');
    const full = bucket + '/' + key;
    const q = u.searchParams;

    // ---- 分片上传 ----
    if (q.get('uploads') !== null) {
      const uploadId = 's3mpu-' + (++mpuSeq);
      mpus.set(uploadId, { bucket: bucket, key: key, parts: new Map() });
      const xml = '<?xml version="1.0" encoding="UTF-8"?><InitiateMultipartUploadResult>' +
        '<Bucket>' + bucket + '</Bucket><Key>' + key + '</Key>' +
        '<UploadId>' + uploadId + '</UploadId></InitiateMultipartUploadResult>';
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (method === 'PUT' && q.get('uploadId') && q.get('partNumber')) {
      const st = mpus.get(q.get('uploadId'));
      if (!st) return new Response('no such upload', { status: 404 });
      const bytes = opts && opts.body
        ? new Uint8Array(await new Response(opts.body).arrayBuffer())
        : new Uint8Array(0);
      st.parts.set(Number(q.get('partNumber')), bytes);
      return new Response(null, { status: 200, headers: { etag: '"etag-' + q.get('partNumber') + '"' } });
    }
    if (method === 'POST' && q.get('uploadId')) {
      const id = q.get('uploadId');
      const st = mpus.get(id);
      if (!st) return new Response('no such upload', { status: 404 });
      const nums = [...st.parts.keys()].sort((a, b) => a - b);
      const buf = Buffer.concat(nums.map(n => Buffer.from(st.parts.get(n))));
      store.set(st.bucket + '/' + st.key, { bytes: new Uint8Array(buf), type: 'application/octet-stream' });
      mpus.delete(id);
      const xml = '<?xml version="1.0" encoding="UTF-8"?><CompleteMultipartUploadResult>' +
        '<Bucket>' + st.bucket + '</Bucket><Key>' + st.key + '</Key>' +
        '<ETag>&quot;complete-' + st.key + '&quot;</ETag></CompleteMultipartUploadResult>';
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (method === 'DELETE' && q.get('uploadId')) {
      mpus.delete(q.get('uploadId'));
      return new Response(null, { status: 204 });
    }

    if (method === 'GET' && q.get('list-type') === '2') {
      const prefix = q.get('prefix') || '';
      const keys = [...store.keys()]
        .filter(k => k.startsWith(bucket + '/') && k.slice(bucket.length + 1).startsWith(prefix))
        .map(k => k.slice(bucket.length + 1));
      const xml = '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>' +
        keys.map(k => '<Contents><Key>' + k + '</Key><Size>' + store.get(bucket + '/' + k).bytes.length +
          '</Size><ETag>&quot;etag-' + k + '&quot;</ETag><LastModified>2026-11-14T00:00:00.000Z</LastModified></Contents>').join('') +
        '<IsTruncated>false</IsTruncated></ListBucketResult>';
      return new Response(xml, { status: 200, headers: { 'content-type': 'application/xml' } });
    }
    if (method === 'PUT') {
      const bytes = opts && opts.body
        ? new Uint8Array(await new Response(opts.body).arrayBuffer())
        : new Uint8Array(0);
      const type = (opts && opts.headers && opts.headers.get && opts.headers.get('content-type')) || 'application/octet-stream';
      store.set(full, { bytes: bytes, type: type });
      return new Response(null, { status: 200, headers: { etag: '"etag-' + key + '"' } });
    }
    if (method === 'HEAD') {
      const o = store.get(full);
      if (!o) return new Response(null, { status: 404 });
      return new Response(null, {
        status: 200,
        headers: { 'content-length': String(o.bytes.length), 'content-type': o.type, etag: '"etag-' + key + '"' }
      });
    }
    if (method === 'GET') {
      const o = store.get(full);
      if (!o) return new Response('', { status: 404 });
      return new Response(o.bytes, {
        status: 200,
        headers: { 'content-length': String(o.bytes.length), 'content-type': o.type, etag: '"etag-' + key + '"' }
      });
    }
    if (method === 'DELETE') {
      store.delete(full);
      return new Response(null, { status: 204 });
    }
    return new Response('', { status: 400 });
  };
  fake.store = store;
  fake.calls = calls;
  return fake;
}

r = await api('GET', '/api/admin/settings', { cookie: adminCookie });
ok(r.status === 200 && r.data.storage.sources.length === 1 && r.data.storage.sources[0].id === 'r2',
  '★ 初始状态：只有内置 R2 源', r.data.storage);
ok(r.data.storage.sources[0].builtin === true, '内置源带 builtin 标记');
ok(!('uploadTo' in r.data.storage) && !('isTarget' in r.data.storage.sources[0]), '★ 存储配置不再有 uploadTo / isTarget（「写入」开关已取消）', Object.keys(r.data.storage));
ok(r.data.storage.viewSrc === 'r2', '★ 初始 viewSrc = r2', r.data.storage.viewSrc);
r = await api('GET', '/api/admin/settings');
ok(r.status === 401, '未登录读设置 → 401', r.status);
r = await api('GET', '/api/admin/settings', { cookie: bobCookie });
ok(r.status === 403, '普通用户读设置 → 403', r.status);

console.log('== 存储源展示标签（公开页脱敏） ==');
const providerCases = [
  [{ id: 'r2', type: 'r2' }, 'cloudflare', 'Cloudflare R2'],
  [{ id: 's3-11111111', type: 's3', endpoint: 'https://abc.r2.cloudflarestorage.com' }, 'cloudflare', 'Cloudflare R2'],
  [{ id: 's3-22222222', type: 's3', endpoint: 'https://s3.us-east-1.amazonaws.com' }, 'aws', 'Amazon S3'],
  [{ id: 's3-33333333', type: 's3', endpoint: 'https://s3.us-west-004.backblazeb2.com' }, 'backblaze', 'Backblaze B2'],
  [{ id: 's3-44444444', type: 's3', endpoint: 'https://minio.example.test' }, 'minio', 'MinIO'],
  [{ id: 's3-55555555', type: 's3', endpoint: 'https://s3.example.test', name: '机密桶名' }, 's3', 'S3 兼容存储'],
  [null, '', '云存储']
];
for (const [srcObj, wantKey, wantLabel] of providerCases) {
  const got = storageProviderInfo(srcObj);
  ok(got.key === wantKey && got.name === wantLabel, '★ 存储源展示标签只给提供商类别: ' + wantLabel, got);
}

const fakeS3 = makeFakeS3();
const realSettingsFetch = globalThis.fetch;
globalThis.fetch = fakeS3;
try {
  const baseCfg = {
    action: 'save-source',
    name: '备份桶 A',
    endpoint: 'https://s3.example.test',
    region: 'auto',
    bucket: 'drive',
    accessKeyId: 'AKIDEXAMPLE1234',
    secretAccessKey: 'supersecret-value'
  };

  r = await api('POST', '/api/admin/settings/storage/test', { cookie: adminCookie, json: baseCfg });
  ok(r.status === 200 && r.data.ok === true, '测试连接成功', r.data);

  // ---- 新增两个 S3 源 ----
  let sa = await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: baseCfg });
  ok(sa.status === 200 && sa.data.created === true, '★ 新增 S3 源 A', sa.data);
  const srcA = (sa.data.source || {}).id || '';
  ok(/^s3-[0-9a-f]{8}$/.test(srcA), '★ S3 源 id 形如 s3-<8hex>', srcA);

  let sb = await api('POST', '/api/admin/settings/storage', {
    cookie: adminCookie,
    json: Object.assign({}, baseCfg, { name: '备份桶 B', bucket: 'drive2', accessKeyId: 'AKIDB', secretAccessKey: 'secret-b' })
  });
  ok(sb.status === 200 && sb.data.created === true, '★ 新增 S3 源 B', sb.data);
  const srcB = (sb.data.source || {}).id || '';
  ok(/^s3-[0-9a-f]{8}$/.test(srcB) && srcB !== srcA, '★ 两个源 id 不同', { srcA, srcB });

  // 保存源不会顺手改当前显示 / 上传源
  let gs = await api('GET', '/api/admin/settings', { cookie: adminCookie });
  ok(gs.data.storage.viewSrc === 'r2' && !('uploadTo' in gs.data.storage),
    '★ 只保存源、不改 viewSrc（且没有 uploadTo）', gs.data.storage.viewSrc);
  ok(gs.data.storage.sources.length === 3, '★ 三个源（r2 + A + B）', gs.data.storage.sources.length);

  const rawSettings = dbq("SELECT value FROM settings WHERE key = 'storage'").value;
  ok(!rawSettings.includes('supersecret-value') && !rawSettings.includes('secret-b'), 'Secret 不以明文落盘');
  ok(rawSettings.includes('s3.example.test'), '非敏感字段明文保存');
  const settingsJson = JSON.parse(rawSettings);
  ok(Array.isArray(settingsJson.sources) && settingsJson.sources.length === 3 && !('uploadTo' in settingsJson) && settingsJson.viewSrc === 'r2',
    '★ 落盘就是新形状 {sources, viewSrc}（无 uploadTo）', Object.keys(settingsJson));

  r = await api('GET', '/api/admin/settings', { cookie: adminCookie });
  ok(!JSON.stringify(r.data).includes('supersecret-value'), 'GET 不回传 Secret');
  const pubA = r.data.storage.sources.filter(s => s.id === srcA)[0] || {};
  ok(pubA.accessKeyId === 'AKID****1234', 'Access Key 打码回显', pubA.accessKeyId);

  // ---- 「写入」开关接口已取消，set-view 决定当前显示 / 上传源 ----
  let st1 = await api('POST', '/api/admin/settings/storage', {
    cookie: adminCookie, json: { action: 'set-targets', uploadTo: [srcA, srcB] }
  });
  ok(st1.status === 400 && st1.data.code === 'WRITE_TARGETS_REMOVED', '★ 旧 set-targets（写入开关）返回 400 明示已取消', st1.data);

  let st2 = await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: { action: 'set-view', id: srcA } });
  ok(st2.status === 200 && st2.data.viewSrc === srcA && !('uploadTo' in st2.data), '★ set-view 切到源 A（它同时就是上传源）', st2.data);

  let bad = await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: { action: 'set-view', id: 's3-deadbeef' } });
  ok(bad.status === 404, '★ set-view 引用不存在的源 → 404', bad.status);

  // ---- 上传：只写当前显示的源 ----
  r = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm([['multi.txt', 'only-a']], 'ms') });
  ok(r.status === 200 && r.data.uploaded[0].srcs.length === 1 && r.data.uploaded[0].srcs[0] === srcA,
    '★ 上传只写当前显示源 A（未传 src 时用 viewSrc）', r.data.uploaded);
  ok(fakeS3.store.has('drive/ms/multi.txt') && !fakeS3.store.has('drive2/ms/multi.txt') && !env.MY_BUCKET.store.has('ms/multi.txt'),
    '★ 其他源不会收到副本（A 有、B / R2 没有）');
  let rows = dba('SELECT src, size FROM files WHERE key = ?', 'ms/multi.txt');
  ok(rows.length === 1 && rows[0].src === srcA, '★ files 表只有 A 一条记录', rows);

  // 客户端主页切到 B 后，上传请求显式带 src=B（覆盖服务端 viewSrc）
  const fdExplicitB = mkForm([['explicit-b.txt', 'to-b']], 'ms'); fdExplicitB.append('src', srcB);
  r = await api('POST', '/api/upload', { cookie: adminCookie, form: fdExplicitB });
  ok(r.status === 200 && r.data.uploaded[0].srcs.length === 1 && r.data.uploaded[0].srcs[0] === srcB,
    '★ 显式 src=B 时上传写 B（跟随主页当前显示源）', r.data.uploaded);
  ok(fakeS3.store.has('drive2/ms/explicit-b.txt') && !fakeS3.store.has('drive/ms/explicit-b.txt'),
    '★ B 收到文件、A 没收到（不再多目标写入）');

  const fdBadSrc = mkForm([['bad-src.txt', 'x']], 'ms'); fdBadSrc.append('src', 's3-deadbeef');
  r = await api('POST', '/api/upload', { cookie: adminCookie, form: fdBadSrc });
  ok(r.status === 400 && /存储源/.test(r.data.error || ''), '★ 上传 src 不存在 → 400 明示错误', r.status + ' ' + JSON.stringify(r.data));

  // ---- 详情页「存储源」：只给提供商类别，公开接口不回源名 / 桶 / endpoint / 密钥 ----
  r = await api('GET', '/api/info?key=' + encodeURIComponent('ms/multi.txt'), { cookie: adminCookie });
  ok(r.status === 200 && r.data.storageLabel === 'S3 兼容存储' && r.data.storageProvider === 's3' && r.data.src === srcA, '★ S3 文件详情带存储源类别（S3 兼容存储）', r.data);
  r = await api('GET', '/api/public/info?key=' + encodeURIComponent('ms/multi.txt'));
  const s3PublicRaw = JSON.stringify(r.data);
  ok(r.status === 200 && r.data.storageLabel === 'S3 兼容存储' && r.data.storageProvider === 's3', '★ 公开文件信息带 S3 兼容存储类别', r.data);
  ok(!('src' in r.data) && !('bucket' in r.data) && !('endpoint' in r.data) && !('accessKeyId' in r.data) && !('region' in r.data) && !('storageName' in r.data) && !s3PublicRaw.includes('s3.example.test') && !s3PublicRaw.includes('备份桶'), '★ 公开文件信息不泄漏源名 / 桶 / endpoint / 密钥', s3PublicRaw);
  r = await api('POST', '/api/share', { cookie: adminCookie, json: { key: 'ms/multi.txt', expireHours: 0 } });
  const tmpS3Share = r.data.shareId;
  r = await api('GET', '/api/share/' + tmpS3Share + '/info');
  const s3ShareRaw = JSON.stringify(r.data);
  ok(r.status === 200 && r.data.storageLabel === 'S3 兼容存储' && r.data.storageProvider === 's3', '★ 分享信息带 S3 兼容存储类别', r.data);
  ok(!('src' in r.data) && !('bucket' in r.data) && !('endpoint' in r.data) && !('accessKeyId' in r.data) && !('region' in r.data) && !('storageName' in r.data) && !s3ShareRaw.includes('s3.example.test') && !s3ShareRaw.includes('备份桶'), '★ 分享信息不泄漏源名 / 桶 / endpoint / 密钥', s3ShareRaw);
  await api('DELETE', '/api/share/' + tmpS3Share, { cookie: adminCookie });

  // ---- 按源列表：各看各的 ----
  r = await api('GET', '/api/files?prefix=ms', { cookie: adminCookie });
  ok(r.data.src === srcA, '★ 不带 src 时用 viewSrc=A', r.data.src);
  ok((r.data.files || []).some(f => f.key === 'ms/multi.txt') && !(r.data.files || []).some(f => f.key === 'ms/explicit-b.txt'), '★ A 的列表只有 A 上的文件', r.data.files && r.data.files.map(f => f.key));
  r = await api('GET', '/api/files?prefix=ms&src=' + encodeURIComponent(srcB), { cookie: adminCookie });
  ok(r.data.src === srcB && (r.data.files || []).some(f => f.key === 'ms/explicit-b.txt') && !(r.data.files || []).some(f => f.key === 'ms/multi.txt'), '★ ?src=B 只看到 B 上的文件', r.data.src);

  // ---- 同名文件在两个源各一份、互不影响 ----
  const fdBUpload = mkForm([['multi.txt', 'only-b']], 'ms'); fdBUpload.append('src', srcB);
  r = await api('POST', '/api/upload', { cookie: adminCookie, form: fdBUpload });
  ok(r.status === 200 && r.data.uploaded[0].srcs.length === 1 && r.data.uploaded[0].srcs[0] === srcB,
    '★ 往 B 上传同名 multi.txt 只写 B', r.data.uploaded);
  r = await api('GET', '/api/file/ms/multi.txt?src=' + encodeURIComponent(srcA), { cookie: adminCookie });
  ok(r.status === 200 && (await r.resp.text()) === 'only-a', '★ A 上的副本内容不变', r.status);
  r = await api('GET', '/api/file/ms/multi.txt?src=' + encodeURIComponent(srcB), { cookie: adminCookie });
  ok(r.status === 200 && (await r.resp.text()) === 'only-b', '★ B 上的同名副本是后写的内容', r.status);
  ok(dba('SELECT src FROM files WHERE key = ?', 'ms/multi.txt').length === 2,
    '★ 两源各有独立记录（同 key 不同 src）');

  // ---- 跨源投递：权限 / 参数 / 冲突 ----
  console.log('== 跨源投递（服务端直接复制 / 移动） ==');
  r = await api('POST', '/api/file/deliver', { cookie: bobCookie, json: { key: 'ms/multi.txt', from: srcA, to: srcB } });
  ok(r.status === 403, '★ 普通用户不能跨源投递（403）', r.status);
  r = await api('POST', '/api/file/deliver', { cookie: adminCookie, json: { key: 'ms/multi.txt', from: srcA, to: srcA } });
  ok(r.status === 400, '★ 来源与目标相同 → 400', r.status);
  r = await api('POST', '/api/file/deliver', { cookie: adminCookie, json: { key: 'ms/nope.txt', from: srcA, to: srcB } });
  ok(r.status === 404, '★ 来源源上不存在该文件 → 404', r.status);
  r = await api('POST', '/api/file/deliver', { cookie: adminCookie, json: { key: '_users/users.json', from: srcA, to: srcB } });
  ok(r.status === 403, '★ 内部 key 不能投递', r.status);
  r = await api('POST', '/api/file/deliver', { cookie: adminCookie, json: { key: 'ms/', from: srcA, to: srcB } });
  ok(r.status === 400, '★ 文件夹投递暂不支持 → 400', r.status);
  r = await api('POST', '/api/file/deliver', { cookie: adminCookie, json: { key: 'ms/multi.txt', from: 's3-deadbeef', to: srcB } });
  ok(r.status === 404, '★ 来源存储源不存在 → 404', r.status);
  r = await api('POST', '/api/file/deliver', { cookie: adminCookie, json: { key: 'ms/multi.txt', from: srcA, to: srcB } });
  ok(r.status === 409 && r.data.code === 'TARGET_EXISTS', '★ 目标源已有同名文件时不覆盖（409）', r.status + ' ' + JSON.stringify(r.data));
  ok(fakeS3.store.has('drive/ms/multi.txt') && Buffer.from(fakeS3.store.get('drive/ms/multi.txt').bytes).toString() === 'only-a' &&
    fakeS3.store.has('drive2/ms/multi.txt') && Buffer.from(fakeS3.store.get('drive2/ms/multi.txt').bytes).toString() === 'only-b',
    '★ 冲突后两边内容都未变');

  // ---- 跨源投递：复制 A→B（默认保留来源） ----
  r = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm([['deliver.txt', 'from-a']], 'ms') });
  ok(r.status === 200 && r.data.uploaded[0].srcs[0] === srcA, '准备投递源文件 deliver.txt（写在 A）');
  r = await api('POST', '/api/file/deliver', { cookie: adminCookie, json: { key: 'ms/deliver.txt', from: srcA, to: srcB } });
  ok(r.status === 200 && r.data.success && r.data.move === false && r.data.size === 6, '★ 复制投递 A→B 成功（默认保留来源）', r.data);
  ok(fakeS3.store.has('drive/ms/deliver.txt') && fakeS3.store.has('drive2/ms/deliver.txt'), '★ 来源与目标两边各有一份');
  ok(Buffer.from(fakeS3.store.get('drive2/ms/deliver.txt').bytes).toString() === 'from-a', '★ 目标源字节与来源一致');
  rows = dba('SELECT src FROM files WHERE key = ?', 'ms/deliver.txt');
  ok(rows.length === 2, '★ 复制后 files 表里两条记录', rows);

  // 空文件也能复制到 S3（Content-Length: 0 也必须参与签名）
  r = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm([['empty.txt', '']], 'ms') });
  ok(r.status === 200 && r.data.uploaded[0].size === 0 && r.data.uploaded[0].srcs[0] === srcA, '准备空文件 empty.txt（写在 A）');
  r = await api('POST', '/api/file/deliver', { cookie: adminCookie, json: { key: 'ms/empty.txt', from: srcA, to: srcB } });
  ok(r.status === 200 && fakeS3.store.has('drive2/ms/empty.txt') && fakeS3.store.get('drive2/ms/empty.txt').bytes.length === 0,
    '★ 空文件也能跨源投递到 S3（content-length: 0）', r.data);
  await api('DELETE', '/api/file/ms/empty.txt', { cookie: adminCookie });

  // ---- 跨源投递：移动 A→B，分享链接跟着换源 ----
  r = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm([['moveme.txt', 'move-payload']], 'ms') });
  ok(r.status === 200 && r.data.uploaded[0].srcs[0] === srcA, '准备 moveme.txt（写在 A）');
  r = await api('POST', '/api/share', { cookie: adminCookie, json: { key: 'ms/moveme.txt', expireHours: 0 } });
  const mvShareId = r.data.shareId;
  r = await api('POST', '/api/file/deliver', { cookie: adminCookie, json: { key: 'ms/moveme.txt', from: srcA, to: srcB, move: true } });
  ok(r.status === 200 && r.data.success && r.data.move === true, '★ 移动投递 A→B 成功', r.data);
  ok(!fakeS3.store.has('drive/ms/moveme.txt') && fakeS3.store.has('drive2/ms/moveme.txt'), '★ 来源副本被删、目标副本存在');
  rows = dba('SELECT src FROM files WHERE key = ?', 'ms/moveme.txt');
  ok(rows.length === 1 && rows[0].src === srcB, '★ 移动后元数据只剩 B', rows);
  r = await api('GET', '/api/share/' + mvShareId + '/file');
  ok(r.status === 200 && (await r.resp.text()) === 'move-payload', '★ 移动后旧分享链接仍可读（share.src 自动改指向 B）', r.status);
  await api('DELETE', '/api/share/' + mvShareId, { cookie: adminCookie });

  // ---- 跨源投递：S3→R2 与 R2→S3 ----
  r = await api('POST', '/api/file/deliver', { cookie: adminCookie, json: { key: 'ms/explicit-b.txt', from: srcB, to: 'r2' } });
  ok(r.status === 200 && env.MY_BUCKET.store.has('ms/explicit-b.txt'), '★ 投递到内置 R2 成功（S3→R2）', r.data);
  r = await api('GET', '/api/file/ms/explicit-b.txt?src=r2', { cookie: adminCookie });
  ok(r.status === 200 && (await r.resp.text()) === 'to-b', '★ R2 上的字节与来源一致', r.status);

  const fdR2 = mkForm([['r2src.txt', 'r2-bytes']], 'ms'); fdR2.append('src', 'r2');
  r = await api('POST', '/api/upload', { cookie: adminCookie, form: fdR2 });
  ok(r.status === 200 && r.data.uploaded[0].srcs[0] === 'r2', '★ 显式 src=r2 上传到内置 R2', r.data.uploaded);
  r = await api('POST', '/api/file/deliver', { cookie: adminCookie, json: { key: 'ms/r2src.txt', from: 'r2', to: srcA } });
  ok(r.status === 200 && fakeS3.store.has('drive/ms/r2src.txt') && Buffer.from(fakeS3.store.get('drive/ms/r2src.txt').bytes).toString() === 'r2-bytes', '★ R2→S3 投递成功', r.data);

  // ---- 文件请求 / mkdir 跟随当前显示源或显式 src ----
  r = await api('POST', '/api/request', { cookie: adminCookie, json: { title: 'src req', targetPrefix: 'reqin/', src: 's3-deadbeef' } });
  ok(r.status === 400, '★ 文件请求引用不存在的存储源 → 400', r.status);
  r = await api('POST', '/api/request', { cookie: adminCookie, json: { title: 'src req', targetPrefix: 'reqin/', src: srcB } });
  ok(r.status === 200 && r.data.success, '准备指定了源 B 的文件请求', r.data);
  const reqSrcId = r.data.id;
  const rqForm = new FormData(); rqForm.append('file', new File(['request-bytes'], 'incoming.txt', { type: 'text/plain' }));
  const rqUp = await api('POST', '/api/request/' + reqSrcId + '/upload', { form: rqForm });
  ok(rqUp.status === 200 && rqUp.data.success && fakeS3.store.has('drive2/reqin/incoming.txt') && !fakeS3.store.has('drive/reqin/incoming.txt'),
    '★ 文件请求上传写到创建时选定的存储源 B', rqUp.data);
  await api('DELETE', '/api/request/' + reqSrcId, { cookie: adminCookie });

  r = await api('POST', '/api/mkdir', { cookie: adminCookie, json: { name: 'msdir', prefix: 'ms', src: srcB } });
  ok(r.status === 200 && fakeS3.store.has('drive2/ms/msdir/') && !fakeS3.store.has('drive/ms/msdir/'), '★ 新建文件夹写到显式 src=B（其他源不建占位）', r.data);
  r = await api('DELETE', '/api/file/ms/msdir/?src=' + encodeURIComponent(srcB), { cookie: adminCookie });
  ok(r.status === 200, '清理 B 上的测试目录', r.status);

  // ---- 按源删除：只删该副本 ----
  r = await api('DELETE', '/api/file/ms/multi.txt?src=' + encodeURIComponent(srcB), { cookie: adminCookie });
  ok(r.status === 200 && (r.data.srcs || []).length === 1 && r.data.srcs[0] === srcB, '★ 按源删除只删 B', r.data);
  ok(!fakeS3.store.has('drive2/ms/multi.txt') && fakeS3.store.has('drive/ms/multi.txt'), '★ B 副本消失、A 副本还在');
  rows = dba('SELECT src FROM files WHERE key = ?', 'ms/multi.txt');
  ok(rows.length === 1 && rows[0].src === srcA, '★ 元数据只剩 A 那条', rows);

  // ---- 不带 src 删除：删掉所有副本 ----
  r = await api('DELETE', '/api/file/ms/deliver.txt', { cookie: adminCookie });
  ok(r.status === 200 && (r.data.srcs || []).length === 2, '★ 不带 src 删除 = 删掉所有副本（A + B）', r.data);
  ok(!fakeS3.store.has('drive/ms/deliver.txt') && !fakeS3.store.has('drive2/ms/deliver.txt'), '★ 两个源上的对象都被删掉');
  ok(dba('SELECT src FROM files WHERE key = ?', 'ms/deliver.txt').length === 0, '★ 元数据全清');

  // 为下面的用量断言清空 A 上的测试文件
  await api('DELETE', '/api/file/ms/multi.txt?src=' + encodeURIComponent(srcA), { cookie: adminCookie });
  await api('DELETE', '/api/file/ms/r2src.txt?src=' + encodeURIComponent(srcA), { cookie: adminCookie });

  // ---- 用量：每个源各自算 ----
  r = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm([['u.txt', '12345']], 'ms') });
  ok(r.status === 200 && r.data.uploaded[0].srcs[0] === srcA, '准备用量测试文件 u.txt（写在 A）');
  r = await api('GET', '/api/storage?src=' + encodeURIComponent(srcA), { cookie: adminCookie });
  ok(r.status === 200 && r.data.current === srcA && r.data.currentType === 's3', '★ /api/storage?src=A', r.data.current);
  ok(r.data.usedBytes === 5, '★ A 的用量 = 5 字节（只有 u.txt）', r.data.usedBytes);
  ok(r.data.sources.length === 3, '★ sources 列出 3 个源', r.data.sources.length);
  ok(String(r.resp.headers.get('cache-control') || '').includes('no-store'), 'S3 用量响应不缓存');
  r = await api('GET', '/api/storage', { cookie: adminCookie });
  ok(r.data.current === srcA, '不带 src 时用 viewSrc=A', r.data.current);
  r = await api('GET', '/api/storage?src=r2', { cookie: adminCookie });
  ok(r.data.current === 'r2' && r.data.currentType === 'r2', '★ 显式 src=r2 回到 R2 视角', r.data.current);

  // ---- 搜索按源 ----
  r = await api('GET', '/api/search?q=u.txt&src=' + encodeURIComponent(srcA), { cookie: adminCookie });
  ok(r.status === 200 && (r.data.results || []).some(f => f.key === 'ms/u.txt'), '★ 搜索按 src 走', r.data.results);
  r = await api('GET', '/api/search?q=multi.txt&src=' + encodeURIComponent(srcB), { cookie: adminCookie });
  ok((r.data.results || []).length === 0, '★ B 上没有 multi.txt（A 才有）', r.data.results);

  // ---- 删除源：先清空 B 上其余测试文件，只留一个孤儿记录 ----
  await api('DELETE', '/api/file/ms/moveme.txt?src=' + encodeURIComponent(srcB), { cookie: adminCookie });
  await api('DELETE', '/api/file/ms/explicit-b.txt?src=' + encodeURIComponent(srcB), { cookie: adminCookie });
  await api('DELETE', '/api/file/reqin/incoming.txt?src=' + encodeURIComponent(srcB), { cookie: adminCookie });
  const fdBOrphan = mkForm([['b-orphan.txt', 'b-only']], 'ms'); fdBOrphan.append('src', srcB);
  r = await api('POST', '/api/upload', { cookie: adminCookie, form: fdBOrphan });
  ok(r.status === 200 && r.data.uploaded[0].srcs[0] === srcB, '在 B 上准备一条孤儿记录');
  r = await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: { action: 'delete-source', id: 'r2' } });
  ok(r.status === 400, '★ R2 不能删', r.status);
  r = await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: { action: 'delete-source', id: srcB } });
  ok(r.status === 200 && r.data.orphanFiles === 1, '★ 删 B：报告 1 条孤儿记录', r.data);
  gs = await api('GET', '/api/admin/settings', { cookie: adminCookie });
  ok(gs.data.storage.sources.length === 2, '删源后只剩 r2 + A', gs.data.storage.sources.length);
  ok(gs.data.storage.viewSrc === srcA && !('uploadTo' in gs.data.storage), '★ 删 B 不影响 viewSrc=A（也没有 uploadTo）', gs.data.storage.viewSrc);

  // ---- 分片上传：只给当前显示的源建一个 multipart ----
  const mpInit = await api('POST', '/api/upload/multipart/init', {
    cookie: bobCookie, json: { fileName: 'multi.bin', prefix: 'ms2', contentType: 'application/octet-stream', src: srcA }
  });
  ok(mpInit.status === 200 && (mpInit.data.targets || []).length === 1 && mpInit.data.targets[0].src === srcA,
    '★ 分片 init 只建一个目标（源 A）', mpInit.data);
  ok(mpInit.data.src === srcA, '★ init 返回的 src 就是目标源', mpInit.data.src);

  for (const t of mpInit.data.targets) {
    for (const [n, body] of [[1, 'AAAA'], [2, 'BB']]) {
      const resp = await worker.fetch(new Request(BASE + '/api/upload/multipart/part?key=' + encodeURIComponent(mpInit.data.key) +
        '&uploadId=' + encodeURIComponent(t.uploadId) + '&partNumber=' + n, {
        method: 'POST', headers: { Cookie: bobCookie, 'Content-Type': 'application/octet-stream' }, body
      }), env);
      ok(resp.status === 200, '分片 ' + t.src + ' #' + n + ' 上传成功', resp.status);
    }
    const stt = await api('GET', '/api/upload/multipart/status?uploadId=' + encodeURIComponent(t.uploadId), { cookie: bobCookie });
    ok(stt.status === 200 && stt.data.src === t.src, '★ status 的 src 是该目标源', stt.data.src);
    const done = await api('POST', '/api/upload/multipart/complete', {
      cookie: bobCookie, json: { key: mpInit.data.key, uploadId: t.uploadId, parts: stt.data.parts }
    });
    ok(done.status === 200 && done.data.src === t.src, '★ complete 落到该目标源', done.data);
  }
  ok(!env.MY_BUCKET.store.has('ms2/multi.bin'), '★ R2 没收到分片上传（上传源是 A）');
  ok(fakeS3.store.get('drive/ms2/multi.bin') &&
    Buffer.from(fakeS3.store.get('drive/ms2/multi.bin').bytes).toString() === 'AAAABB', '★ S3 源 A 合并后内容正确');
  rows = dba('SELECT src FROM files WHERE key = ?', 'ms2/multi.bin');
  ok(rows.length === 1 && rows[0].src === srcA, '★ 分片上传也只写一条元数据（源 A）', rows);

  // ---- 连接失败要给出可读原因 ----
  r = await api('POST', '/api/admin/settings/storage/test', {
    cookie: adminCookie,
    json: Object.assign({}, baseCfg, { endpoint: 'https://s3.invalid.test' })
  });
  ok(r.status === 200 && r.data.ok === false && /ENOTFOUND/.test(r.data.error || ''), '连接失败返回原因', r.data);

  // ---- 非法配置被拒 ----
  r = await api('POST', '/api/admin/settings/storage', {
    cookie: adminCookie,
    json: Object.assign({}, baseCfg, { endpoint: 'http://plain.test' })
  });
  ok(r.status === 400, '非 https 的 Endpoint 被拒', r.status);
  r = await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: Object.assign({}, baseCfg, { bucket: '' }) });
  ok(r.status === 400, '★ 桶名不合法被拒', r.status);

  // ---- 清理 ----
  await api('DELETE', '/api/file/ms/u.txt?src=' + encodeURIComponent(srcA), { cookie: adminCookie });
  await api('DELETE', '/api/file/ms2/multi.bin', { cookie: adminCookie });
  await api('DELETE', '/api/file/ms/explicit-b.txt', { cookie: adminCookie });
  await api('DELETE', '/api/file/ms/r2src.txt', { cookie: adminCookie });
  await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: { action: 'set-view', id: 'r2' } });
} finally {
  globalThis.fetch = realSettingsFetch;
}

// ============ 存储源：老调用形状兼容 ============
console.log('== 存储源：老调用形状兼容 ==');
// 现在池子里只剩 R2 + 源 A。老调用 {source:'r2'|'s3'} 仍要能用（兼容还留着老前端/脚本的部署）
let sv = await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: { source: 'r2' } });
ok(sv.status === 200 && sv.data.source === 'r2' && sv.data.s3Configured === true, '★ 老形状 {source:"r2"} → 切回 R2', sv.data);

sv = await api('POST', '/api/admin/settings/storage', {
  cookie: adminCookie,
  json: { source: 'r2', endpoint: 'https://s3.keep.test', region: 'auto', bucket: 'keepbucket', accessKeyId: 'AKKEEP', secretAccessKey: 'keepsecret', pathStyle: true }
});
ok(sv.status === 200 && sv.data.source === 'r2' && sv.data.s3Configured === true,
  '★ 填了 S3 字段但当前显示源仍选 R2：配置也要存下来', sv.data);

let gs2 = await api('GET', '/api/admin/settings', { cookie: adminCookie });
ok(gs2.data.storage.viewSrc === 'r2' && !('uploadTo' in gs2.data.storage), '★ 回读：当前显示 / 上传源仍是 R2（无 uploadTo）', gs2.data.storage.viewSrc);
const keptSrc = gs2.data.storage.sources.filter(s => (s.bucket || '') === 'keepbucket')[0] || {};
ok(keptSrc.endpoint === 'https://s3.keep.test' && keptSrc.bucket === 'keepbucket', '回读的桶名 / Endpoint 正确', keptSrc);

sv = await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: { source: 's3' } });
ok(sv.status === 200 && sv.data.source === 's3' && sv.data.s3Configured === true,
  '★ 只切到 S3 源、S3 字段留空：沿用已保存配置', sv.data);
gs2 = await api('GET', '/api/admin/settings', { cookie: adminCookie });
const nowS3 = gs2.data.storage.sources.filter(s => s.type === 's3');
ok(nowS3.some(s => s.bucket === 'keepbucket' && s.endpoint === 'https://s3.keep.test'),
  '★ 切当前源不会弄丢已有 S3 配置', nowS3.map(s => s.bucket));

sv = await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: { source: 'r2', endpoint: 'https://s3.half.test' } });
ok(sv.status === 400, '★ 只填 Endpoint 没填桶名 → 400（不静默忽略）', sv.status + ' ' + JSON.stringify(sv.data));

// 收尾：回到「只有内置 R2」的干净状态，后面的 WebDAV / D1 段按 R2 跑
await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: { source: 'r2' } });
for (const s of (await api('GET', '/api/admin/settings', { cookie: adminCookie })).data.storage.sources) {
  if (s.type === 's3') {
    await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: { action: 'delete-source', id: s.id } });
  }
}
gs2 = await api('GET', '/api/admin/settings', { cookie: adminCookie });
ok(gs2.data.storage.sources.length === 1 && gs2.data.storage.sources[0].id === 'r2' &&
  gs2.data.storage.viewSrc === 'r2' && !('uploadTo' in gs2.data.storage),
  '★ 收尾后只剩内置 R2，viewSrc=r2 且没有 uploadTo', gs2.data.storage);

await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: { source: 'r2' } });

// ============ 部署前已有的内置 R2 对象：首次启动自动认领 ============
console.log('== 部署前已有的内置 R2 对象 ==');
const preBucket = new MockBucket();
preBucket.store.set('pre-existing-root.txt', { data: Buffer.from('hello legacy'), httpMetadata: { contentType: 'text/plain' }, uploaded: '2026-01-01T00:00:00.000Z' });
preBucket.store.set('pre-existing-dir/nested.txt', { data: Buffer.from('nested legacy'), httpMetadata: { contentType: 'text/plain' }, uploaded: '2026-01-02T00:00:00.000Z' });
preBucket.store.set('_users/users.json', { data: Buffer.from('[]'), httpMetadata: { contentType: 'application/json' }, uploaded: '2026-01-01T00:00:00.000Z' });
const preEnv = { MY_BUCKET: preBucket, DB: createTestDb(), ADMIN_PASSWORD: 'pre-admin-pw' };
const preLogin = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'pre-admin-pw' }, env: preEnv });
ok(preLogin.status === 200, '部署前 R2 对象：管理员首次登录成功');
const preCookie = cookieOf(preLogin.resp);
const preRows = preEnv.DB._sqlite.prepare("SELECT key, owner, published, size FROM files WHERE src = 'r2' ORDER BY key").all();
ok(preRows.length === 2 && preRows.some(row => row.key === 'pre-existing-root.txt' && row.owner === 'admin' && row.published === 0 && row.size === 12) && preRows.some(row => row.key === 'pre-existing-dir/nested.txt' && row.size === 13),
  '★ 首次启动把 R2 里已有对象认领为 admin 私有文件（跳过内部 _users）', preRows);
ok(!!preEnv.DB._sqlite.prepare("SELECT value FROM settings WHERE key = 'r2_objects_adopted'").get(), '认领完成标记 r2_objects_adopted 已写入');
let preR = await api('GET', '/api/files?src=r2', { cookie: preCookie, env: preEnv });
ok(preR.status === 200 && (preR.data.files || []).some(f => f.key === 'pre-existing-root.txt' && f.owner === 'admin' && f.published === false),
  '★ 认领后管理员列表有归属/公开状态', preR.data.files);
preR = await api('GET', '/api/storage?src=r2', { cookie: preCookie, env: preEnv });
ok(preR.status === 200 && preR.data.usedBytes === 25, '★ 认领的既有对象计入本地用量统计（12+13）', preR.data.usedBytes);
preR = await api('GET', '/api/admin/files', { cookie: preCookie, env: preEnv });
ok(preR.status === 200 && (preR.data.files || []).some(f => f.key === 'pre-existing-dir/nested.txt' && f.size === 13),
  '★ 管理后台「文件」列表能看到既有对象', preR.data.files);
preR = await api('POST', '/api/admin/users', { cookie: preCookie, json: { username: 'bob', password: 'bobpw' }, env: preEnv });
ok(preR.status === 200, '部署前对象：创建普通用户 bob');
const preBobLogin = await api('POST', '/api/auth/login', { json: { username: 'bob', password: 'bobpw' }, env: preEnv });
const preBobCookie = cookieOf(preBobLogin.resp);
preR = await api('GET', '/api/files?src=r2', { cookie: preBobCookie, env: preEnv });
ok(!(preR.data.files || []).some(f => f.key === 'pre-existing-root.txt'), '认领文件默认私有：普通用户起初看不到（避免把旧桶对象直接公开）', preR.data.files);
preR = await api('POST', '/api/admin/files/publish', { cookie: preCookie, json: { key: 'pre-existing-root.txt', published: true }, env: preEnv });
ok(preR.status === 200 && preR.data.published === true, '管理员可把认领文件设为公开');
preR = await api('GET', '/api/files?src=r2', { cookie: preBobCookie, env: preEnv });
ok((preR.data.files || []).some(f => f.key === 'pre-existing-root.txt'), '★ 设为公开后普通用户可见', preR.data.files);
preR = await api('GET', '/api/file/pre-existing-root.txt?src=r2', { cookie: preBobCookie, env: preEnv });
ok(preR.status === 200 && (await preR.resp.text()) === 'hello legacy', '★ 认领并公开后的既有对象可正常下载');
preR = await api('GET', '/api/search?q=root.txt&src=r2', { cookie: preBobCookie, env: preEnv });
ok((preR.data.results || []).some(f => f.key === 'pre-existing-root.txt'), '认领后的既有对象可被搜索到');

const manyBucket = new MockBucket();
for (let mi = 0; mi < 1001; mi++) manyBucket.store.set('bulk/f' + String(mi).padStart(4, '0') + '.txt', { data: Buffer.from('x'), httpMetadata: { contentType: 'text/plain' }, uploaded: '2026-01-03T00:00:00.000Z' });
const manyEnv = { MY_BUCKET: manyBucket, DB: createTestDb(), ADMIN_PASSWORD: 'many-admin-pw' };
const manyLogin = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'many-admin-pw' }, env: manyEnv });
ok(manyLogin.status === 200, '分页认领：管理员登录成功');
const manyCookie = cookieOf(manyLogin.resp);
await api('GET', '/api/files?prefix=bulk&limit=10', { cookie: manyCookie, env: manyEnv });
const manyCount = Number(manyEnv.DB._sqlite.prepare("SELECT COUNT(*) AS n FROM files WHERE src = 'r2' AND key LIKE 'bulk/%'").get().n);
ok(manyCount === 1001, '★ 超过 1000 个既有对象时分页游标继续认领，不遗漏', manyCount);

// ============ 站点图标（外观）============
console.log('== 站点图标 ==');
const PNG_1PX = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
const iconReq = async (method, body, headers) => {
  const h = Object.assign({ Cookie: adminCookie }, headers || {});
  const resp = await worker.fetch(new Request(BASE + '/api/admin/appearance/icon', { method, headers: h, body }), env);
  const text = await resp.text();
  let data = text;
  try { data = JSON.parse(text); } catch (e) {}
  return { status: resp.status, data, headers: resp.headers };
};

let fav = await worker.fetch(new Request(BASE + '/favicon'), env);
let favText = await fav.text();
ok(fav.status === 200 && String(fav.headers.get('content-type')).includes('image/svg+xml'), '★ 没上传图标时 /favicon 返回默认 SVG', fav.status + ' ' + fav.headers.get('content-type'));
ok(favText.includes('<svg') && favText.includes('#f5923e'), '默认图标跟随主题色', favText.slice(0, 80));

ok((await iconReq('POST', PNG_1PX, { 'Content-Type': 'text/plain' })).status === 415, '★ 非图片类型 → 415', 'text/plain');
ok((await iconReq('POST', PNG_1PX, { 'Content-Type': 'image/png', Cookie: bobCookie })).status === 403, '★ 非管理员上传图标 → 403', 'bob');
ok((await iconReq('POST', Buffer.alloc(1024 * 1024 + 10), { 'Content-Type': 'image/png' })).status === 413, '★ 超过 1 MB → 413', 'big');

await api('POST', '/api/admin/appearance/prefs', { cookie: adminCookie, json: { notificationStyle: 'island' } });
const upIcon = await iconReq('POST', PNG_1PX, { 'Content-Type': 'image/png' });
ok(upIcon.status === 200 && upIcon.data.success && upIcon.data.icon, '★ 上传自定义图标成功', JSON.stringify(upIcon.data));
ok(env.MY_BUCKET.store.has('_settings/site-icon'), '图标字节落在 R2', '_settings/site-icon');
let stIconAfterUpload = await api('GET', '/api/admin/settings', { cookie: adminCookie });
ok(stIconAfterUpload.data.appearance.notificationStyle === 'island', '★ 上传站点图标不会丢失通知样式', stIconAfterUpload.data.appearance.notificationStyle);

fav = await worker.fetch(new Request(BASE + '/favicon'), env);
const favBytes = Buffer.from(await fav.arrayBuffer());
ok(fav.status === 200 && String(fav.headers.get('content-type')).includes('image/png'), '★ /favicon 吐出上传的 PNG', fav.headers.get('content-type'));
ok(favBytes.equals(PNG_1PX), '★ /favicon 字节与上传一致', favBytes.length + 'B');
const etag = fav.headers.get('etag') || '';
ok(!!etag, '/favicon 带 ETag', etag);
const cached = await worker.fetch(new Request(BASE + '/favicon', { headers: { 'If-None-Match': etag } }), env);
ok(cached.status === 304, '★ 带 If-None-Match → 304', cached.status);

let pageHtml = await (await worker.fetch(new Request(BASE + '/'), env)).text();
ok(/<link rel="icon" href="\/favicon\?v=/.test(pageHtml), '★ 页面 favicon 链接带版本号（缓存失效）', 'head');
ok(pageHtml.includes('class="site-icon"'), '★ 页面 logo 换成上传的图片', 'header');
ok(pageHtml.includes('id="siteIconPreview"'), '外观面板有图标预览区', 'pane');

// 保存主题色不能把图标弄丢
await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#3b82f6', title: 'Fireank Drive', subtitle: 'powered by Fireank' } });
let stIcon = await api('GET', '/api/admin/settings', { cookie: adminCookie });
ok(stIcon.data.appearance.icon === upIcon.data.icon, '★ 改主题色不会清掉站点图标', stIcon.data.appearance.icon);
ok(stIcon.data.appearance.notificationStyle === 'island', '★ 改主题色不会清掉通知样式', stIcon.data.appearance.notificationStyle);
await api('POST', '/api/admin/appearance', { cookie: adminCookie, json: { accent: '#f5923e', title: 'Fireank Drive', subtitle: 'powered by Fireank' } });

const delIcon = await iconReq('DELETE');
ok(delIcon.status === 200 && delIcon.data.success, '★ 恢复默认图标', JSON.stringify(delIcon.data));
let stIconAfterDelete = await api('GET', '/api/admin/settings', { cookie: adminCookie });
ok(stIconAfterDelete.data.appearance.notificationStyle === 'island', '★ 删除站点图标不会丢失通知样式', stIconAfterDelete.data.appearance.notificationStyle);
await api('POST', '/api/admin/appearance/prefs', { cookie: adminCookie, json: { notificationStyle: 'default' } });
fav = await worker.fetch(new Request(BASE + '/favicon'), env);
ok(String(fav.headers.get('content-type')).includes('image/svg+xml'), '恢复后 /favicon 回到默认 SVG', fav.headers.get('content-type'));
pageHtml = await (await worker.fetch(new Request(BASE + '/'), env)).text();
ok(pageHtml.includes('<link rel="icon" href="/favicon">'), '恢复后页面不再带版本号', 'head');

// ============ 自定义分享 / 请求链接 ============
console.log('== 自定义分享 / 请求链接 ==');
await api('POST', '/api/upload', { cookie: bobCookie, form: mkForm([['custom-link.txt', 'hello custom']], '') });

let custom = await api('POST', '/api/share', { cookie: bobCookie, json: { key: 'custom-link.txt', expireHours: 24, customId: 'my-report' } });
ok(custom.status === 200 && custom.data.success && custom.data.url === '/s/my-report', '★ 分享可自定义链接（/s/my-report）', JSON.stringify(custom.data));
ok((await api('GET', '/api/share/my-report/info')).status === 200, '★ 自定义分享链接能打开', 'info');

let dup = await api('POST', '/api/share', { cookie: bobCookie, json: { key: 'custom-link.txt', customId: 'my-report' } });
ok(dup.status === 409 && dup.data.code === 'ID_TAKEN', '★ 重复的自定义链接 → 409', dup.status + ' ' + JSON.stringify(dup.data));

for (const bad of ['ab', 'has space', '中文链接', 'admin']) {
  const r = await api('POST', '/api/share', { cookie: bobCookie, json: { key: 'custom-link.txt', customId: bad } });
  ok(r.status === 400, '自定义链接非法被拒：' + JSON.stringify(bad), r.status + ' ' + JSON.stringify(r.data));
}

let auto = await api('POST', '/api/share', { cookie: bobCookie, json: { key: 'custom-link.txt' } });
ok(auto.status === 200 && /^\/s\/[0-9a-f]{8}$/.test(auto.data.url), '不填自定义链接仍走随机 8 位', auto.data.url);

let creq = await api('POST', '/api/request', { cookie: bobCookie, json: { title: '收作业', targetPrefix: 'homework', expireHours: 24, customId: 'collect-1' } });
ok(creq.status === 200 && creq.data.url === '/r/collect-1', '★ 文件请求可自定义链接（/r/collect-1）', JSON.stringify(creq.data));
ok((await api('GET', '/api/request/collect-1/info')).status === 200, '★ 自定义请求链接能打开', 'info');

let dupReq = await api('POST', '/api/request', { cookie: bobCookie, json: { title: 'x', customId: 'collect-1' } });
ok(dupReq.status === 409 && dupReq.data.code === 'ID_TAKEN', '★ 重复的请求链接 → 409', dupReq.status);

let badReq = await api('POST', '/api/request', { cookie: bobCookie, json: { title: 'x', customId: 'a/b' } });
ok(badReq.status === 400, '请求链接不允许带 /', badReq.status);

// ============ 分片上传 / 断点续传 ============
console.log('== 分片上传 / 断点续传 ==');
const mpuPart = async (key, uploadId, n, body) => {
  const resp = await worker.fetch(new Request(BASE + '/api/upload/multipart/part?key=' + encodeURIComponent(key) +
    '&uploadId=' + encodeURIComponent(uploadId) + '&partNumber=' + n, {
    method: 'POST', headers: { Cookie: bobCookie, 'Content-Type': 'application/octet-stream' }, body
  }), env);
  return { status: resp.status, data: JSON.parse(await resp.text()) };
};

let mp = await api('POST', '/api/upload/multipart/init', { cookie: bobCookie, json: { fileName: 'big.bin', prefix: '', contentType: 'application/octet-stream' } });
ok(mp.status === 200 && mp.data.success && mp.data.uploadId, '★ 分片上传 init 返回 uploadId', JSON.stringify(mp.data));
const mpKey = mp.data.key, mpId = mp.data.uploadId;

let bad = await api('POST', '/api/upload/multipart/init', { cookie: bobCookie, json: { fileName: 'x', prefix: '_users' } });
ok(bad.status === 403, '★ 分片 init 拦内部路径', bad.status);

let p1 = await mpuPart(mpKey, mpId, 1, 'AAAA');
ok(p1.status === 200 && p1.data.success && p1.data.etag === '"etag-1"', '★ 上传第 1 片', JSON.stringify(p1.data));

let st = await api('GET', '/api/upload/multipart/status?uploadId=' + encodeURIComponent(mpId), { cookie: bobCookie });
ok(st.status === 200 && st.data.parts.length === 1 && st.data.parts[0].partNumber === 1, '★ status 返回已传分片（断点续传的依据）', JSON.stringify(st.data.parts));
ok(st.data.key === mpKey && st.data.src === 'r2', 'status 带上 key 与存储源', JSON.stringify({ key: st.data.key, src: st.data.src }));

let p2 = await mpuPart(mpKey, mpId, 2, 'BB');
ok(p2.status === 200, '上传第 2 片', p2.status);
st = await api('GET', '/api/upload/multipart/status?uploadId=' + encodeURIComponent(mpId), { cookie: bobCookie });
ok(st.data.parts.length === 2, '★ 续传时能看到两片都在', st.data.parts.length);

let done = await api('POST', '/api/upload/multipart/complete', { cookie: bobCookie, json: { key: mpKey, uploadId: mpId, parts: st.data.parts } });
ok(done.status === 200 && done.data.success, '★ 分片合并完成', JSON.stringify(done.data));
ok(env.MY_BUCKET.store.get('big.bin') && env.MY_BUCKET.store.get('big.bin').data.toString() === 'AAAABB', '★ 合并后内容正确（按片号拼接）', 'big.bin');
const mpRow = dbq('SELECT owner, size FROM files WHERE key = ?', 'big.bin');
ok(mpRow && mpRow.owner === 'bob' && mpRow.size === 6, '★ 分片上传写入元数据（owner/size）', JSON.stringify(mpRow));

let stGone = await api('GET', '/api/upload/multipart/status?uploadId=' + encodeURIComponent(mpId), { cookie: bobCookie });
ok(stGone.status === 404, '★ 完成后 status 返回 404（记录已清）', stGone.status);
ok(!dbq('SELECT part_number FROM mpu_parts WHERE upload_id = ?', mpId), '完成后分片记录被清理');

// 取消：记录也要清掉
mp = await api('POST', '/api/upload/multipart/init', { cookie: bobCookie, json: { fileName: 'abort.bin' } });
await mpuPart(mp.data.key, mp.data.uploadId, 1, 'XX');
let ab = await api('POST', '/api/upload/multipart/abort', { cookie: bobCookie, json: { key: mp.data.key, uploadId: mp.data.uploadId } });
ok(ab.status === 200, '★ abort 成功', ab.status);
ok(!dbq('SELECT part_number FROM mpu_parts WHERE upload_id = ?', mp.data.uploadId), 'abort 后分片记录被清理');
ok((await api('GET', '/api/upload/multipart/status?uploadId=' + encodeURIComponent(mp.data.uploadId), { cookie: bobCookie })).status === 404, 'abort 后 status 404');

let noParts = await api('POST', '/api/upload/multipart/complete', { cookie: bobCookie, json: { key: 'big.bin', uploadId: 'nope', parts: [] } });
ok(noParts.status === 400, 'complete 缺分片 → 400', noParts.status);

// ============ WebDAV ============
console.log('== WebDAV ==');
const davReq = async (method, p, opts = {}) => {
  const headers = Object.assign({}, opts.headers || {});
  if (opts.auth) headers.Authorization = 'Basic ' + Buffer.from(opts.auth).toString('base64');
  const resp = await worker.fetch(new Request(BASE + p, { method, headers, body: opts.body }), env);
  const text = await resp.text();
  return { status: resp.status, headers: resp.headers, text };
};
const ADMIN_AUTH = 'admin:test-admin-pw';
const BOB_AUTH = 'bob:bobpw';

// 新版 WebDAV 默认关闭：要在「设置 → WebDAV」里手动启用
let wdGet = await api('GET', '/api/admin/settings', { cookie: adminCookie });
ok(wdGet.status === 200 && wdGet.data.webdav && wdGet.data.webdav.enabled === false, '★ WebDAV 默认关闭', wdGet.data && wdGet.data.webdav);
ok(wdGet.data.webdav && wdGet.data.webdav.mainSrc === 'r2' && wdGet.data.webdav.paths.r2 === '/dav', 'WebDAV 默认主源 r2、路径 /dav', wdGet.data.webdav);
let wdOff = await davReq('PROPFIND', '/dav', { auth: ADMIN_AUTH, headers: { Depth: '0' } });
ok(wdOff.status === 404, '★ 未启用时 /dav → 404', wdOff.status);
let wdSave = await api('POST', '/api/admin/settings/webdav', { cookie: adminCookie, json: { enabled: true, mainSrc: 'r2', paths: { r2: '/dav' } } });
ok(wdSave.status === 200 && wdSave.data.success && wdSave.data.webdav.enabled === true && wdSave.data.webdav.paths.r2 === '/dav', '★ 设置 → WebDAV 手动启用成功', wdSave.status + ' ' + JSON.stringify(wdSave.data));

let d = await davReq('OPTIONS', '/dav');
ok(d.status === 200 && /1, ?2/.test(d.headers.get('dav') || ''), '★ WebDAV OPTIONS 声明 DAV: 1,2', d.status + ' dav=' + d.headers.get('dav'));

d = await davReq('PROPFIND', '/dav');
ok(d.status === 401 && /Basic/.test(d.headers.get('www-authenticate') || ''), '★ 未认证 PROPFIND → 401 + Basic 挑战', d.status);
d = await davReq('PROPFIND', '/dav', { auth: 'admin:wrong' });
ok(d.status === 401, '错误密码 → 401', d.status);

d = await davReq('PROPFIND', '/dav', { auth: ADMIN_AUTH, headers: { Depth: '1' } });
ok(d.status === 207 && d.text.includes('<D:multistatus'), '★ 管理员 PROPFIND 根目录 → 207 multistatus', d.status);
ok(d.text.includes('<D:collection/>'), '根目录响应里含 collection', d.text.includes('<D:collection/>'));

d = await davReq('MKCOL', '/dav/davdir', { auth: BOB_AUTH });
ok(d.status === 201, '★ MKCOL 建目录 → 201', d.status);

d = await davReq('PUT', '/dav/davdir/hello.txt', { auth: BOB_AUTH, body: 'hello dav', headers: { 'Content-Type': 'text/plain' } });
ok(d.status === 201, '★ PUT 上传 → 201', d.status);
const davRow = dbq('SELECT owner, size, src FROM files WHERE key = ?', 'davdir/hello.txt');
ok(davRow && davRow.owner === 'bob' && davRow.size === 9 && davRow.src === 'r2', '★ PUT 写入 D1 元数据（owner/size/src）', JSON.stringify(davRow));

d = await davReq('GET', '/dav/davdir/hello.txt', { auth: BOB_AUTH });
ok(d.status === 200 && d.text === 'hello dav', '★ GET 内容正确', d.status + ' ' + JSON.stringify(d.text));
d = await davReq('HEAD', '/dav/davdir/hello.txt', { auth: BOB_AUTH });
ok(d.status === 200 && d.headers.get('content-length') === '9', 'HEAD 带 Content-Length', d.status + ' ' + d.headers.get('content-length'));
d = await davReq('GET', '/dav/davdir/hello.txt', { auth: BOB_AUTH, headers: { Range: 'bytes=0-4' } });
ok(d.status === 206 && d.text === 'hello', '★ GET 支持 Range（206 部分内容）', d.status + ' ' + JSON.stringify(d.text));

d = await davReq('PROPFIND', '/dav/davdir/', { auth: BOB_AUTH, headers: { Depth: '1' } });
ok(d.status === 207 && d.text.includes('hello.txt'), '★ PROPFIND 能列出目录内容', d.status);

// 权限：carol 看不到 bob 的私有文件
d = await davReq('PROPFIND', '/dav/davdir/', { auth: 'carol:carolpw', headers: { Depth: '1' } });
ok(d.status === 207 && !d.text.includes('hello.txt'), '★ 他人 PROPFIND 看不到私有文件', d.status);
d = await davReq('GET', '/dav/davdir/hello.txt', { auth: 'carol:carolpw' });
ok(d.status === 404, '★ 他人 GET 私有文件 → 404（不泄露存在性）', d.status);

// 系统文件 / 路径穿越
d = await davReq('PUT', '/dav/_users/x.json', { auth: ADMIN_AUTH, body: 'x' });
ok(d.status === 403, '★ 内部路径被拒（不能碰系统文件）', d.status);
// 带 .. 的路径会被 URL 规范化提前吃掉，根本到不了 WebDAV 处理器
d = await davReq('PROPFIND', '/dav/%2e%2e/etc', { auth: ADMIN_AUTH, headers: { Depth: '0' } });
ok(d.status === 401 && !d.headers.get('dav'), '★ 路径穿越被 URL 规范化挡在 WebDAV 之外', d.status + ' dav=' + d.headers.get('dav'));

// MOVE / COPY
d = await davReq('MOVE', '/dav/davdir/hello.txt', { auth: BOB_AUTH, headers: { Destination: BASE + '/dav/davdir/renamed.txt' } });
ok(d.status === 201, '★ MOVE 重命名 → 201', d.status);
ok(!env.MY_BUCKET.store.has('davdir/hello.txt') && env.MY_BUCKET.store.has('davdir/renamed.txt'), 'MOVE 后对象真的搬了');
ok(!!dbq('SELECT key FROM files WHERE key = ?', 'davdir/renamed.txt') && !dbq('SELECT key FROM files WHERE key = ?', 'davdir/hello.txt'), '★ MOVE 同步了元数据', 'files 表');
d = await davReq('COPY', '/dav/davdir/renamed.txt', { auth: BOB_AUTH, headers: { Destination: BASE + '/dav/davdir/copy.txt' } });
ok(d.status === 201 && env.MY_BUCKET.store.has('davdir/copy.txt'), '★ COPY → 201 且对象存在', d.status);

// LOCK / UNLOCK + 写保护
d = await davReq('LOCK', '/dav/davdir/copy.txt', { auth: BOB_AUTH, body: '<?xml version="1.0"?><D:lockinfo xmlns:D="DAV:"><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockinfo>' });
const lockToken = d.headers.get('lock-token') || '';
ok(d.status === 200 && lockToken.indexOf('opaquelocktoken:') >= 0, '★ LOCK 返回 lock token', d.status + ' ' + lockToken);
d = await davReq('PUT', '/dav/davdir/copy.txt', { auth: ADMIN_AUTH, body: 'blocked' });
ok(d.status === 423, '★ 被锁定后无 token 写入 → 423', d.status);
d = await davReq('PUT', '/dav/davdir/copy.txt', { auth: BOB_AUTH, body: 'unlocked', headers: { 'If': '(' + lockToken + ')' } });
ok(d.status === 204, '★ 带上 If token 可以写（覆盖已有文件 → 204）', d.status);
d = await davReq('UNLOCK', '/dav/davdir/copy.txt', { auth: BOB_AUTH, headers: { 'Lock-Token': lockToken } });
ok(d.status === 204, 'UNLOCK → 204', d.status);

// 删除权限
d = await davReq('DELETE', '/dav/davdir/renamed.txt', { auth: 'carol:carolpw' });
ok(d.status === 403, '★ 非所有者删除 → 403', d.status);
d = await davReq('DELETE', '/dav/davdir/', { auth: BOB_AUTH });
ok(d.status === 403, '★ 普通用户删文件夹 → 403（与网页端一致）', d.status);
d = await davReq('DELETE', '/dav/davdir/', { auth: ADMIN_AUTH });
ok(d.status === 204, '★ 管理员删文件夹 → 204 递归删除', d.status);
ok(!env.MY_BUCKET.store.has('davdir/copy.txt') && !dbq('SELECT key FROM files WHERE key = ?', 'davdir/copy.txt'), '删文件夹后对象与元数据都清掉', 'davdir/');

d = await davReq('PROPFIND', '/dav/nope/', { auth: ADMIN_AUTH, headers: { Depth: '0' } });
ok(d.status === 404, '不存在的目录 PROPFIND → 404', d.status);

// ============ WebDAV 设置：自定义链接 / 主源 / 多源 / 自定义账号 ============
console.log('== WebDAV 设置 ==');
{
  const saveWd = (json) => api('POST', '/api/admin/settings/webdav', { cookie: adminCookie, json });

  let p = await api('POST', '/api/admin/settings/webdav', { json: { enabled: true } });
  ok(p.status === 401, '未登录改 WebDAV 设置 → 401', p.status);
  p = await api('POST', '/api/admin/settings/webdav', { cookie: bobCookie, json: { enabled: true } });
  ok(p.status === 403, '普通用户改 WebDAV 设置 → 403', p.status);

  p = await saveWd({ enabled: true, mainSrc: 'r2', paths: { r2: '/api/x' } });
  ok(p.status === 400, '★ 保留前缀 /api/x → 400', p.status + ' ' + JSON.stringify(p.data));
  p = await saveWd({ enabled: true, mainSrc: 'r2', paths: { r2: '/' } });
  ok(p.status === 400, '★ 路径不能是 /', p.status);
  p = await saveWd({ enabled: true, mainSrc: 'r2', paths: { r2: '/has space' } });
  ok(p.status === 400, '路径含空格 → 400', p.status);
  p = await saveWd({ enabled: true, mainSrc: 'nope', paths: { r2: '/dav' } });
  ok(p.status === 400, '主源不存在 → 400', p.status);
  p = await saveWd({ enabled: true, mainSrc: 'r2', paths: { r2: '/dav' }, username: 'davuser', password: '' });
  ok(p.status === 400, '只填自定义用户名没填密码 → 400', p.status);

  // 加一个 S3 源做多源场景
  const fetchBeforeDav = globalThis.fetch;
  globalThis.fetch = fakeS3;
  try {
    let sr = await api('POST', '/api/admin/settings/storage', {
      cookie: adminCookie,
      json: { action: 'save-source', name: 'WebDAV 备份源', endpoint: 'https://s3.example.test', region: 'auto', bucket: 'drive-wd', accessKeyId: 'AKIDWD', secretAccessKey: 'secret-wd' }
    });
    ok(sr.status === 200 && sr.data.created, 'WebDAV 设置测试：新增 S3 源', sr.data);
    const srcW = (sr.data.source || {}).id || '';

    let g = await api('GET', '/api/admin/settings', { cookie: adminCookie });
    ok(g.data.webdav.paths[srcW] === '/dav-' + srcW, '★ 新源自动获得默认链接 /dav-<id>', g.data.webdav.paths);

    p = await saveWd({ enabled: true, mainSrc: 'r2', paths: { r2: '/dav', [srcW]: '/dav' } });
    ok(p.status === 400, '★ 两条链接不能相同 → 400', p.status + ' ' + JSON.stringify(p.data));
    p = await saveWd({ enabled: true, mainSrc: 'r2', paths: { r2: '/dav', [srcW]: '/dav/x' } });
    ok(p.status === 400, '★ 链接不能互相包含前缀 → 400', p.status);
    p = await saveWd({ enabled: true, mainSrc: 'r2', paths: { r2: '/dav', [srcW]: '/my-dav' }, username: 'davuser', password: 'davpass' });
    ok(p.status === 200 && p.data.webdav.mainSrc === 'r2' && p.data.webdav.paths[srcW] === '/my-dav' && p.data.webdav.username === 'davuser' && p.data.webdav.hasPassword === true, '★ 自定义链接 + 用户名密码保存', p.status + ' ' + JSON.stringify(p.data));
    ok(!('passwordHash' in p.data.webdav) && !('password' in p.data.webdav), '保存响应不回传密码/hash');

    d = await davReq('PROPFIND', '/my-dav', { auth: 'davuser:davpass', headers: { Depth: '0' } });
    ok(d.status === 207, '★ 未选中的源用自己的自定义链接访问 → 207', d.status);
    d = await davReq('PUT', '/my-dav/wd-note.txt', { auth: 'davuser:davpass', body: 'wd on s3', headers: { 'Content-Type': 'text/plain' } });
    ok(d.status === 201, '★ 自定义链接 PUT → 201', d.status);
    const wdRow = dbq('SELECT key, src, owner FROM files WHERE key = ?', 'wd-note.txt');
    ok(wdRow && wdRow.src === srcW, '★ 走未选中源的链接写入的是该源', wdRow);
    d = await davReq('GET', '/my-dav/wd-note.txt', { auth: 'davuser:davpass' });
    ok(d.status === 200 && d.text === 'wd on s3', '自定义链接 GET 读得到', d.status + ' ' + d.text.slice(0, 30));

    d = await davReq('PROPFIND', '/dav', { auth: 'davuser:davpass', headers: { Depth: '1' } });
    ok(d.status === 207 && !d.text.includes('wd-note.txt'), '★ 主链接（r2）看不到 S3 源的文件', d.status);
    d = await davReq('PROPFIND', '/dav', { auth: ADMIN_AUTH, headers: { Depth: '0' } });
    ok(d.status === 401, '★ 自定义凭据生效后，admin 密码不再能过 WebDAV Basic', d.status);
    d = await davReq('PROPFIND', '/dav', { auth: 'davuser:wrongpw', headers: { Depth: '0' } });
    ok(d.status === 401, '自定义凭据密码错误 → 401', d.status);

    p = await saveWd({ enabled: true, mainSrc: srcW, paths: { r2: '/dav', [srcW]: '/my-dav' }, username: 'davuser', password: '' });
    ok(p.status === 200 && p.data.webdav.mainSrc === srcW && p.data.webdav.hasPassword === true, '★ 主源可改选为 S3 源；密码留空沿用已存的', p.status + ' ' + JSON.stringify(p.data));
    p = await saveWd({ enabled: true, mainSrc: srcW, paths: { r2: '/dav', [srcW]: '/wd-s3' }, username: 'davuser', password: '' });
    ok(p.status === 200 && p.data.webdav.paths[srcW] === '/wd-s3', '链接可再改名', p.status);
    d = await davReq('PROPFIND', '/wd-s3', { auth: 'davuser:davpass', headers: { Depth: '0' } });
    ok(d.status === 207, '改名后新链接可用', d.status);

    p = await saveWd({ enabled: true, mainSrc: srcW, paths: { r2: '/dav', [srcW]: '/wd-s3' }, username: '' });
    ok(p.status === 200 && p.data.webdav.hasPassword === false && p.data.webdav.username === '', '★ 清空用户名 = 清除自定义凭据', p.status + ' ' + JSON.stringify(p.data));
    d = await davReq('PROPFIND', '/wd-s3', { auth: ADMIN_AUTH, headers: { Depth: '0' } });
    ok(d.status === 207, '★ 清除自定义凭据后网盘账号密码又能用', d.status);

    p = await saveWd({ enabled: false, mainSrc: srcW, paths: { r2: '/dav', [srcW]: '/wd-s3' } });
    ok(p.status === 200 && p.data.webdav.enabled === false, '可以关闭 WebDAV', p.status);
    d = await davReq('OPTIONS', '/wd-s3');
    ok(!(d.status === 200 && d.headers.get('dav')), '关闭后自定义链接不再是 WebDAV', d.status);

    p = await saveWd({ enabled: true, mainSrc: 'r2', paths: { r2: '/dav' } });
    ok(p.status === 200, '可重新启用（只留 r2）', p.status + ' ' + JSON.stringify(p.data));
    await api('POST', '/api/admin/settings/storage', { cookie: adminCookie, json: { action: 'delete-source', id: srcW } });
    g = await api('GET', '/api/admin/settings', { cookie: adminCookie });
    ok(g.data.webdav.mainSrc === 'r2' && !g.data.webdav.paths[srcW], '★ 删除源后它的 WebDAV 链接一并消失', g.data.webdav);
    ok(g.data.webdav.enabled === true, '删除源不影响 WebDAV 启用状态', g.data.webdav.enabled);

    await saveWd({ enabled: true, mainSrc: 'r2', paths: { r2: '/dav' }, username: '' });
  } finally {
    globalThis.fetch = fetchBeforeDav;
  }
}

// ============ D1 元数据层 ============
console.log('== D1: 元数据迁移与绑定 ==');
ok(!env.MY_BUCKET.store.has('_files_meta.json'), '元数据不再写回 R2 的 _files_meta.json');
ok(!env.MY_BUCKET.store.has('_storage_meta.json'), '用量计数不再写回 R2 的 _storage_meta.json');
ok(!!dbq("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'files'"), '首次请求自动建表');

// 缺 DB 绑定时要给出可读错误，而不是崩溃
r = await api('POST', '/api/auth/login', {
  json: { username: 'admin', password: 'test-admin-pw' },
  env: { MY_BUCKET: env.MY_BUCKET, ADMIN_PASSWORD: 'test-admin-pw' }
});
ok(r.status === 500 && /D1/.test((r.data && r.data.error) || ''), '未绑定 D1 时返回可读错误', r.status + ' ' + JSON.stringify(r.data));

// 旧版 R2 JSON 自动导入：用主环境的真实密码哈希造一份旧数据，换一套全新 DB
console.log('== D1: 旧版 R2 JSON 自动导入 ==');
const bobRow = dbq("SELECT password_hash, password_salt FROM users WHERE username = 'bob'");
ok(!!bobRow, '主库里能读到 bob 的密码哈希');
const legacyBucket = new MockBucket();
await legacyBucket.put('_users/users.json', JSON.stringify([
  { username: 'bob', passwordHash: bobRow.password_hash, passwordSalt: bobRow.password_salt, role: 'user', created: '2026-01-01T00:00:00.000Z' }
]));
await legacyBucket.put('_files_meta.json', JSON.stringify({
  files: { 'legacy.txt': { owner: 'bob', published: true, uploaded: '2026-01-01T00:00:00.000Z', src: 'r2' } }
}));
await legacyBucket.put('_storage_meta.json', JSON.stringify({ totalBytes: 4096 }));
const legacyDb = createTestDb();
const legacyEnv = { MY_BUCKET: legacyBucket, DB: legacyDb, ADMIN_PASSWORD: 'legacy-signing-key' };

r = await api('POST', '/api/auth/login', { json: { username: 'bob', password: 'bobpw' }, env: legacyEnv });
ok(r.status === 200 && r.data.success, '★ 旧 users.json 自动导入后可直接登录', r.status + ' ' + JSON.stringify(r.data));
const legacyFile = legacyDb._sqlite.prepare('SELECT owner, published FROM files WHERE key = ?').get('legacy.txt');
ok(legacyFile && legacyFile.owner === 'bob' && legacyFile.published === 1, '★ 旧 _files_meta.json 自动导入', legacyFile);
const legacyStorage = legacyDb._sqlite.prepare('SELECT total_bytes FROM storage WHERE id = 1').get();
ok(legacyStorage && legacyStorage.total_bytes === 4096, '旧 _storage_meta.json 自动导入', legacyStorage);
const imported = legacyDb._sqlite.prepare("SELECT value FROM settings WHERE key = 'legacy_imported'").get();
ok(imported && imported.value, '写入了 legacy_imported 标记（不会重复导入）', imported);

// 二次请求不会重复导入（标记生效）
r = await api('POST', '/api/auth/login', { json: { username: 'bob', password: 'bobpw' }, env: legacyEnv });
const usersCount = legacyDb._sqlite.prepare('SELECT COUNT(*) AS n FROM users').get();
ok(r.status === 200 && usersCount.n === 1, '重复请求不会重复导入', usersCount);

// ============ D1: 多存储源结构迁移 ============
console.log('== D1: 多存储源结构迁移 ==');

// 1) 老形状 storage 设置（{source,s3}）读到即迁移成新形状并写回，且幂等
{
  const oldBucket = new MockBucket();
  const oldDb = createTestDb();
  // 手工造「更早版本」的表：files 是 key 单主键，settings 先建出来好塞老配置
  oldDb._sqlite.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  oldDb._sqlite.exec('CREATE TABLE files (key TEXT PRIMARY KEY, owner TEXT, published INTEGER NOT NULL DEFAULT 0, uploaded TEXT, src TEXT NOT NULL DEFAULT \'r2\', size INTEGER NOT NULL DEFAULT 0)');
  oldDb._sqlite.exec("INSERT INTO files (key, owner, published, uploaded, src, size) VALUES ('old-r2.txt', 'bob', 1, '2026-01-01T00:00:00.000Z', 'r2', 11)");
  oldDb._sqlite.exec("INSERT INTO files (key, owner, published, uploaded, src, size) VALUES ('old-s3.txt', 'bob', 0, '2026-01-02T00:00:00.000Z', 's3', 22)");
  oldDb._sqlite.prepare("INSERT INTO settings (key, value) VALUES ('storage', ?)").run(JSON.stringify({
    source: 's3',
    s3: {
      endpoint: 'https://old.example.test', region: 'auto', bucket: 'oldbucket',
      accessKeyId: 'AKOLD', pathStyle: true, updatedAt: '2026-01-01T00:00:00.000Z',
      secret: { iv: 'x', data: 'y' }
    }
  }));

  const oldEnv = { MY_BUCKET: oldBucket, DB: oldDb, ADMIN_PASSWORD: 'test-admin-pw' };

  const oldLogin = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' }, env: oldEnv });
  ok(oldLogin.status === 200, '老库管理员可登录（触发建表/迁移）', oldLogin.status);
  const oldCookie = cookieOf(oldLogin.resp);

  const filesSql = oldDb._sqlite.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'files'").get();
  ok(/primary\s+key\s*\(\s*key\s*,\s*src\s*\)/i.test(String((filesSql || {}).sql || '')),
    '★ files 已迁到复合主键 (key, src)', String((filesSql || {}).sql || '').replace(/\s+/g, ' '));
  const keptR2 = oldDb._sqlite.prepare("SELECT owner, published, size FROM files WHERE key = 'old-r2.txt'").get();
  ok(keptR2 && keptR2.owner === 'bob' && keptR2.published === 1 && keptR2.size === 11,
    '★ 迁移保留了老行（owner/published/size）', keptR2);
  ok(!oldDb._sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'files_pk_upgrade'").get(),
    '★ 迁移用的中间表已清掉');

  const shareCols = oldDb._sqlite.prepare('PRAGMA table_info(shares)').all().map(c => c.name);
  const reqCols = oldDb._sqlite.prepare('PRAGMA table_info(requests)').all().map(c => c.name);
  ok(shareCols.indexOf('src') >= 0, '★ shares 补上了 src 列', shareCols);
  ok(reqCols.indexOf('src') >= 0, '★ requests 补上了 src 列', reqCols);

  // 复合主键真的生效：同 key 可以在不同源各插一条
  oldDb._sqlite.exec("INSERT INTO files (key, owner, published, uploaded, src, size) VALUES ('old-r2.txt', 'bob', 0, '2026-01-03T00:00:00.000Z', 's3-aaaaaaaa', 33)");
  const dupRows = oldDb._sqlite.prepare("SELECT src FROM files WHERE key = 'old-r2.txt'").all();
  ok(dupRows.length === 2, '★ 同 key 不同 src 可以共存（复合主键生效）', dupRows);

  // 老 storage 设置迁移
  const oldSet = await api('GET', '/api/admin/settings', { cookie: oldCookie, env: oldEnv });
  ok(oldSet.status === 200, '老库能读设置', oldSet.status);
  const os = oldSet.data.storage;
  ok(os.sources.length === 2 && os.sources[0].id === 'r2' && os.sources[0].builtin === true,
    '★ 老 {source,s3} 迁移成 sources=[r2, s3]', os.sources.map(s => s.id));
  const migratedS3 = os.sources[1] || {};
  ok(migratedS3.type === 's3' && migratedS3.bucket === 'oldbucket' && migratedS3.endpoint === 'https://old.example.test',
    '★ 迁移保留了 endpoint/桶名', migratedS3);
  ok(/^s3-[0-9a-f]{8}$/.test(migratedS3.id || ''), '★ 迁移出来的 S3 源 id 合法', migratedS3.id);
  ok(!('uploadTo' in os), '★ 老 source="s3" 迁移后不再有 uploadTo（上传跟随 viewSrc）', Object.keys(os));
  ok(os.viewSrc === migratedS3.id, '★ 老 source="s3" → viewSrc 也在该 S3 源', os.viewSrc);

  const rawAfter = JSON.parse(oldDb._sqlite.prepare("SELECT value FROM settings WHERE key = 'storage'").get().value);
  ok(Array.isArray(rawAfter.sources) && rawAfter.sources.length === 2,
    '★ 迁移结果已写回 D1（不是每次读都重算）', Object.keys(rawAfter));

  // 幂等：再读一次，id 不变（否则每次刷新都会多造一个源）
  const oldSet2 = await api('GET', '/api/admin/settings', { cookie: oldCookie, env: oldEnv });
  ok(oldSet2.data.storage.sources.length === 2 && oldSet2.data.storage.sources[1].id === migratedS3.id,
    '★ 迁移幂等：再读一次源数量与 id 都不变', oldSet2.data.storage.sources.map(s => s.id));

  // 老元数据里的 src='s3' 被改写成迁移后的真实源 id
  const remapped = oldDb._sqlite.prepare("SELECT src FROM files WHERE key = 'old-s3.txt'").get();
  ok(remapped && remapped.src === migratedS3.id, '★ 老 src="s3" 的记录被改写成真实源 id', remapped);
}

// 2) 旧版 R2 JSON 元数据里 src='s3' 的导入后同样要指向真实源 id
{
  const s3Bucket = new MockBucket();
  const s3Db = createTestDb();
  await s3Bucket.put('_files_meta.json', JSON.stringify({
    files: { 'legacy-s3.txt': { owner: 'bob', published: false, uploaded: '2026-01-01T00:00:00.000Z', src: 's3' } }
  }));
  await s3Bucket.put('_settings/storage.json', JSON.stringify({
    source: 's3',
    s3: { endpoint: 'https://legacy.example.test', bucket: 'legacybucket', accessKeyId: 'AKL', pathStyle: true }
  }));
  const s3Env = { MY_BUCKET: s3Bucket, DB: s3Db, ADMIN_PASSWORD: 'test-admin-pw' };
  const lr = await api('POST', '/api/auth/login', { json: { username: 'admin', password: 'test-admin-pw' }, env: s3Env });
  ok(lr.status === 200, '旧版 JSON 库可登录', lr.status);
  const lgCookie = cookieOf(lr.resp);
  const lgSet = await api('GET', '/api/admin/settings', { cookie: lgCookie, env: s3Env });
  const lgS3 = (lgSet.data.storage.sources || []).filter(s => s.type === 's3')[0] || {};
  const lgRow = s3Db._sqlite.prepare("SELECT src FROM files WHERE key = 'legacy-s3.txt'").get();
  ok(lgRow && lgRow.src === lgS3.id, '★ 旧 JSON 导入的 src="s3" 也指向真实源 id', { row: lgRow, id: lgS3.id });
}


console.log('== 设备互传（P2P 信令：D1 轮询 / 可选 DO） ==');
{
  const ipA = { 'CF-Connecting-IP': '203.0.113.50' };
  // 1) 没绑 DO → 走 D1
  const created = await api('POST', '/api/transfer/room', { headers: ipA, json: {} });
  ok(created.status === 200 && created.data && created.data.success, '创建传输房间成功（无需登录、未绑定 DO）', created.data);
  ok(/^[A-HJ-NP-Z2-9]{6}$/.test(created.data.code || ''), '传输码为 6 位且排除易混字符', created.data.code);
  ok(created.data.role === 'host' && /^[0-9a-f]{48}$/.test(created.data.token || ''), '创建者拿到 host 角色与 48 位十六进制令牌', created.data.role);
  ok(created.data.signaling === 'd1', '★ 未绑定 TRANSFER_ROOM → signaling=d1（走 D1 轮询）', created.data.signaling);
  ok(created.data.expiresAt > Date.now() + 9 * 60 * 1000 && created.data.expiresAt <= Date.now() + 10 * 60 * 1000, '房间有效期约 10 分钟', created.data.expiresAt - Date.now());
  const roomCode = created.data.code;
  const hostToken = created.data.token;
  ok(dba('SELECT code FROM transfer_rooms WHERE code = ?', roomCode).length === 1, '房间已写入 D1 transfer_rooms');
  ok(dba('SELECT code FROM transfer_signals WHERE code = ?', roomCode).length === 0, '新房间还没有信令');

  // 2) 加入校验
  const bad = await api('POST', '/api/transfer/room/000000/join', { headers: { 'CF-Connecting-IP': '203.0.113.51' }, json: {} });
  ok(bad.status === 400 && bad.data.code === 'BAD_CODE', '非法传输码（易混字符 0）被拒 400 BAD_CODE', bad.data);
  const missCode = roomCode === 'AAAAAA' ? 'BBBBBB' : 'AAAAAA';
  const miss = await api('POST', '/api/transfer/room/' + missCode + '/join', { headers: { 'CF-Connecting-IP': '203.0.113.51' }, json: {} });
  ok(miss.status === 404 && miss.data.code === 'ROOM_NOT_FOUND', '不存在的房间 → 404 ROOM_NOT_FOUND', miss.data);
  const joined = await api('POST', '/api/transfer/room/' + roomCode.toLowerCase() + '/join', { headers: { 'CF-Connecting-IP': '203.0.113.52' }, json: {} });
  ok(joined.status === 200 && joined.data.success && joined.data.role === 'guest' && /^[0-9a-f]{48}$/.test(joined.data.token || ''), '第二台设备加入成功，拿到 guest 令牌（传输码大小写不敏感）', joined.data);
  ok(joined.data.signaling === 'd1' && joined.data.expiresAt === created.data.expiresAt, '加入响应同样带 signaling 与相同的过期时间', joined.data);
  const guestToken = joined.data.token;
  ok(guestToken !== hostToken, 'guest 令牌与 host 令牌不同');
  const joinedAgain = await api('POST', '/api/transfer/room/' + roomCode + '/join', { headers: { 'CF-Connecting-IP': '203.0.113.53' }, json: {} });
  ok(joinedAgain.status === 409 && joinedAgain.data.code === 'ROOM_FULL', '房间已满（只允许两台设备）→ 409 ROOM_FULL', joinedAgain.data);
  const resumeHost = await api('POST', '/api/transfer/room/' + roomCode + '/join', { headers: { 'CF-Connecting-IP': '203.0.113.54' }, json: { token: hostToken } });
  ok(resumeHost.status === 200 && resumeHost.data.role === 'host' && resumeHost.data.token === hostToken, '持 host 令牌可恢复会话（刷新页面不丢房间）', resumeHost.data.role);
  const resumeGuest = await api('POST', '/api/transfer/room/' + roomCode + '/join', { headers: { 'CF-Connecting-IP': '203.0.113.54' }, json: { token: guestToken } });
  ok(resumeGuest.status === 200 && resumeGuest.data.role === 'guest' && resumeGuest.data.token === guestToken, '持 guest 令牌可恢复会话', resumeGuest.data.role);
  const resumeBad = await api('POST', '/api/transfer/room/' + roomCode + '/join', { headers: { 'CF-Connecting-IP': '203.0.113.54' }, json: { token: 'f'.repeat(48) } });
  ok(resumeBad.status === 403 && resumeBad.data.code === 'FORBIDDEN', '恢复会话时错误令牌 → 403', resumeBad.status);

  // 3) 信令权限 / 格式校验
  const noTokenPoll = await api('GET', '/api/transfer/room/' + roomCode + '/poll?since=0', {});
  ok(noTokenPoll.status === 403, '轮询不带令牌 → 403', noTokenPoll.status);
  const noTokenSig = await api('POST', '/api/transfer/room/' + roomCode + '/signal', { json: { message: { type: 'offer', sdp: 'x' } } });
  ok(noTokenSig.status === 403, '发信令不带令牌 → 403', noTokenSig.status);
  const wrongTokenSig = await api('POST', '/api/transfer/room/' + roomCode + '/signal', { headers: { 'X-Transfer-Token': 'f'.repeat(48) }, json: { message: { type: 'offer', sdp: 'x' } } });
  ok(wrongTokenSig.status === 403, '发信令用错令牌 → 403', wrongTokenSig.status);
  const badType = await api('POST', '/api/transfer/room/' + roomCode + '/signal', { headers: { 'X-Transfer-Token': guestToken }, json: { message: { type: 'hello' } } });
  ok(badType.status === 400, '不支持的信号类型 → 400', badType.status);
  const noMsg = await api('POST', '/api/transfer/room/' + roomCode + '/signal', { headers: { 'X-Transfer-Token': guestToken }, json: { message: 'x' } });
  ok(noMsg.status === 400, '信令 message 不是对象 → 400', noMsg.status);
  const tooBig = await api('POST', '/api/transfer/room/' + roomCode + '/signal', { headers: { 'X-Transfer-Token': guestToken }, json: { message: { type: 'offer', sdp: 'x'.repeat(20000) } } });
  ok(tooBig.status === 413, '超长信令 → 413', tooBig.status);
  ok(dba('SELECT id FROM transfer_signals WHERE code = ?', roomCode).length === 0, '被拒的信令没有落库');

  // 4) D1 信令：guest → host → guest，各自只看到对方的消息
  const offerMsg = { type: 'offer', sdp: 'v=0-test-offer' };
  const s1 = await api('POST', '/api/transfer/room/' + roomCode + '/signal', { headers: { 'X-Transfer-Token': guestToken }, json: { message: offerMsg } });
  ok(s1.status === 200 && s1.data.success, 'guest 写入 offer 信令成功', s1.data);
  const hostPoll1 = await api('GET', '/api/transfer/room/' + roomCode + '/poll?since=0', { headers: { 'X-Transfer-Token': hostToken } });
  ok(hostPoll1.status === 200 && hostPoll1.data.messages.length === 1, 'host 轮询收到 1 条新信令', hostPoll1.data && hostPoll1.data.messages && hostPoll1.data.messages.length);
  const firstMsg = hostPoll1.data.messages && hostPoll1.data.messages[0];
  ok(firstMsg && firstMsg.from === 'guest' && firstMsg.message && firstMsg.message.type === 'offer' && firstMsg.message.sdp === 'v=0-test-offer', '★ host 收到的是 guest 发来的原始 offer', firstMsg);
  const sinceId = firstMsg ? firstMsg.id : 0;
  const hostPoll2 = await api('GET', '/api/transfer/room/' + roomCode + '/poll?since=' + sinceId, { headers: { 'X-Transfer-Token': hostToken } });
  ok(hostPoll2.status === 200 && hostPoll2.data.messages.length === 0, 'since=最新 id → 不再重复返回旧信令', hostPoll2.data && hostPoll2.data.messages && hostPoll2.data.messages.length);
  const guestPollOwn = await api('GET', '/api/transfer/room/' + roomCode + '/poll?since=0', { headers: { 'X-Transfer-Token': guestToken } });
  ok(guestPollOwn.status === 200 && guestPollOwn.data.messages.length === 0, '发送方轮询看不到自己写的信令', guestPollOwn.data && guestPollOwn.data.messages && guestPollOwn.data.messages.length);
  const answerMsg = { type: 'answer', sdp: 'v=0-test-answer' };
  const s2 = await api('POST', '/api/transfer/room/' + roomCode + '/signal', { headers: { 'X-Transfer-Token': hostToken }, json: { message: answerMsg } });
  ok(s2.status === 200, 'host 写入 answer 信令成功', s2.status);
  const guestPoll1 = await api('GET', '/api/transfer/room/' + roomCode + '/poll?since=0', { headers: { 'X-Transfer-Token': guestToken } });
  ok(guestPoll1.status === 200 && guestPoll1.data.messages.length === 1 && guestPoll1.data.messages[0].from === 'host' && guestPoll1.data.messages[0].message.type === 'answer', '★ guest 轮询收到 host 的 answer', guestPoll1.data && guestPoll1.data.messages);
  const iceMsg = { type: 'ice', candidate: { candidate: 'candidate:1 1 UDP 1 192.0.2.1 5000 typ host', sdpMid: '0', sdpMLineIndex: 0 } };
  // 注意：sdpMid 为 '0'，sdpMLineIndex 为 0
  const s3 = await api('POST', '/api/transfer/room/' + roomCode + '/signal', { headers: { 'X-Transfer-Token': guestToken }, json: { message: iceMsg } });
  ok(s3.status === 200, 'ICE 候选信令可写入', s3.status);
  const hostPollIce = await api('GET', '/api/transfer/room/' + roomCode + '/poll?since=' + sinceId, { headers: { 'X-Transfer-Token': hostToken } });
  ok(hostPollIce.status === 200 && hostPollIce.data.messages.length === 1 && hostPollIce.data.messages[0].message.type === 'ice' && hostPollIce.data.messages[0].message.candidate.candidate === iceMsg.candidate.candidate && hostPollIce.data.messages[0].id > sinceId, '增量轮询只返回 since 之后、对方发来的信令（旧的 offer 与自己发的 answer 都不重复）', hostPollIce.data && hostPollIce.data.messages && hostPollIce.data.messages.map(m => m.message.type));
  ok(dba('SELECT sender FROM transfer_signals WHERE code = ? ORDER BY id', roomCode).map(r => r.sender).join(',') === 'guest,host,guest', 'D1 里三条信令的发送方记录正确', dba('SELECT sender FROM transfer_signals WHERE code = ? ORDER BY id', roomCode).map(r => r.sender).join(','));

  // 5) 过期处理：房间与它的信令都失效，过期房间在访问时被清掉
  const expCreated = await api('POST', '/api/transfer/room', { headers: ipA, json: {} });
  const expCode = expCreated.data.code;
  await api('POST', '/api/transfer/room/' + expCode + '/join', { headers: { 'CF-Connecting-IP': '203.0.113.55' }, json: {} });
  await api('POST', '/api/transfer/room/' + expCode + '/signal', { headers: { 'X-Transfer-Token': expCreated.data.token }, json: { message: { type: 'offer', sdp: 'x' } } });
  env.DB._sqlite.prepare('UPDATE transfer_rooms SET expires_at = ? WHERE code = ?').run(Date.now() - 1000, expCode);
  const expPoll = await api('GET', '/api/transfer/room/' + expCode + '/poll?since=0', { headers: { 'X-Transfer-Token': expCreated.data.token } });
  ok(expPoll.status === 404 && expPoll.data.code === 'ROOM_NOT_FOUND', '过期房间轮询 → 404 ROOM_NOT_FOUND', expPoll.status);
  ok(dba('SELECT code FROM transfer_rooms WHERE code = ?', expCode).length === 0 && dba('SELECT id FROM transfer_signals WHERE code = ?', expCode).length === 0, '过期房间及其信令被清掉');
  const expJoin = await api('POST', '/api/transfer/room/' + expCode + '/join', { headers: { 'CF-Connecting-IP': '203.0.113.56' }, json: {} });
  ok(expJoin.status === 404, '过期房间无法加入 → 404', expJoin.status);
  const expSig = await api('POST', '/api/transfer/room/' + expCode + '/signal', { headers: { 'X-Transfer-Token': expCreated.data.token }, json: { message: { type: 'offer', sdp: 'x' } } });
  ok(expSig.status === 404, '过期房间不能再写信令 → 404', expSig.status);
  // 创建新房间时顺手清理过期房间
  env.DB._sqlite.prepare('INSERT INTO transfer_rooms (code, host_token, guest_token, guest_joined, created_at, expires_at) VALUES (?, ?, ?, 0, ?, ?)').run('QWERTY', 'h', 'g', 1, Date.now() - 20 * 60 * 1000);
  env.DB._sqlite.prepare('INSERT INTO transfer_signals (code, sender, payload, created_at) VALUES (?, ?, ?, ?)').run('QWERTY', 'host', '{}', Date.now() - 20 * 60 * 1000);
  const created2 = await api('POST', '/api/transfer/room', { headers: ipA, json: {} });
  ok(created2.status === 200 && dba('SELECT code FROM transfer_rooms WHERE code = ?', 'QWERTY').length === 0 && dba('SELECT id FROM transfer_signals WHERE code = ?', 'QWERTY').length === 0, '创建新房间时顺手清理过期房间与信令', created2.status);
  ok(dba('SELECT code FROM transfer_rooms WHERE code = ?', roomCode).length === 1, '清理过期房间不会误删未过期的房间');

  // 6) 加入失败按 IP 限速（20 次后锁定，锁定期内即使房间码正确也拒绝）
  const ipR = { 'CF-Connecting-IP': '203.0.113.77' };
  const lockTarget = (roomCode === 'HHHHHH') ? 'JJJJJJ' : 'HHHHHH';
  let lastStatus = 0;
  for (let i = 0; i < 20; i++) {
    const rr = await api('POST', '/api/transfer/room/' + lockTarget + '/join', { headers: ipR, json: {} });
    lastStatus = rr.status;
  }
  ok(lastStatus === 404, '前 20 次错误传输码按 404 处理', lastStatus);
  const lockedJoin = await api('POST', '/api/transfer/room/' + lockTarget + '/join', { headers: ipR, json: {} });
  ok(lockedJoin.status === 429 && lockedJoin.data.code === 'TOO_MANY_ATTEMPTS' && lockedJoin.data.lockedUntil > Date.now(), '★ 第 21 次加入失败 → 429 TOO_MANY_ATTEMPTS 并带回锁定时间', lockedJoin.data && lockedJoin.data.code);
  const lockedRightCode = await api('POST', '/api/transfer/room/' + roomCode + '/join', { headers: ipR, json: {} });
  ok(lockedRightCode.status === 429, '锁定期内即使输入正确传输码也被拒（429）', lockedRightCode.status);

  // 7) 绑定 DO → signaling=do；WS 入口校验并转发给房间 DO；未绑定时 404
  const doCalls = [];
  const fakeNs = {
    idFromName: function(name) { doCalls.push({ t: 'id', name: name }); return 'id:' + name; },
    get: function(id) {
      return { fetch: async function(req) {
        doCalls.push({ t: 'fetch', id: id, url: req.url, upgrade: req.headers.get('Upgrade') });
        return new Response('do-stub-response', { status: 200 });
      } };
    }
  };
  const envDo = Object.assign({}, env, { TRANSFER_ROOM: fakeNs });
  const cDo = await api('POST', '/api/transfer/room', { headers: ipA, json: {}, env: envDo });
  ok(cDo.status === 200 && cDo.data.signaling === 'do', '★ 绑定了 TRANSFER_ROOM → 创建房间返回 signaling=do', cDo.data && cDo.data.signaling);
  const doCode = cDo.data.code;
  const doHostToken = cDo.data.token;
  const jDo = await api('POST', '/api/transfer/room/' + doCode + '/join', { headers: { 'CF-Connecting-IP': '203.0.113.60' }, json: {}, env: envDo });
  ok(jDo.status === 200 && jDo.data.signaling === 'do' && jDo.data.role === 'guest', '绑定 DO 时加入房间也返回 do', jDo.data && jDo.data.signaling);
  const doGuestToken = jDo.data.token;
  let wsResp = await api('GET', '/api/transfer/ws?code=' + doCode + '&role=guest&token=wrong', { headers: { Upgrade: 'websocket' }, env: envDo });
  ok(wsResp.status === 403, 'WS 入口拒绝错误令牌（403）', wsResp.status);
  wsResp = await api('GET', '/api/transfer/ws?code=' + doCode + '&role=host&token=' + doHostToken, { env: envDo });
  ok(wsResp.status === 426, 'WS 入口非 Upgrade 请求返回 426', wsResp.status);
  wsResp = await api('GET', '/api/transfer/ws?code=' + doCode + '&role=guest&token=' + doGuestToken, { headers: { Upgrade: 'websocket' }, env: envDo });
  ok(wsResp.status === 200 && doCalls.some(c => c.t === 'fetch' && c.id === 'id:transfer-room:' + doCode && c.url.indexOf('role=guest') >= 0 && c.upgrade === 'websocket'), '★ 校验通过后把 WebSocket 请求转发给该房间的 DO stub', { status: wsResp.status, calls: doCalls.length });
  wsResp = await api('GET', '/api/transfer/ws?code=' + doCode + '&role=guest&token=' + doGuestToken, { headers: { Upgrade: 'websocket' }, env: env });
  ok(wsResp.status === 404 && wsResp.data && wsResp.data.code === 'DO_NOT_BOUND', '未绑定 DO 时 WS 入口 → 404 DO_NOT_BOUND（客户端自动走 D1）', wsResp.data);

  // 8) TransferRoom（DO 类）中继逻辑：用假 WebSocketPair / 假 state 直接测
  const transferMod = await import('../src/transfer.js');
  const RealResponse = globalThis.Response;
  class FakeUpgradeResponse extends RealResponse {
    constructor(body, init) {
      if (init && init.status === 101) {
        super(null, { status: 200 });
        Object.defineProperty(this, 'status', { value: 101 });
        this.webSocket = init.webSocket;
      } else super(body, init);
    }
  }
  globalThis.Response = FakeUpgradeResponse;
  try {
    const pairs = [];
    function fakeSock() {
      return { sent: [], closed: null, att: null, tags: [],
        send: function(m) { this.sent.push(m); },
        close: function(code, reason) { this.closed = { code: code, reason: reason }; },
        serializeAttachment: function(a) { this.att = a; },
        deserializeAttachment: function() { return this.att; } };
    }
    globalThis.WebSocketPair = function() { const c = fakeSock(); const s = fakeSock(); pairs.push({ client: c, server: s }); return [c, s]; };
    const state = {
      list: [],
      acceptWebSocket: function(ws, tags) { ws.tags = tags || []; this.list.push(ws); },
      getWebSockets: function(tag) { return tag ? this.list.filter(function(w) { return (w.tags || []).indexOf(tag) >= 0; }) : this.list.slice(); }
    };
    const room = new transferMod.TransferRoom(state, {});
    const upReq = function(role) { return new Request('https://do.test/ws?code=' + doCode + '&role=' + role, { headers: { Upgrade: 'websocket' } }); };
    const r1 = await room.fetch(upReq('host'));
    ok(r1.status === 101, 'TransferRoom.fetch 对 WebSocket 升级返回 101', r1.status);
    const hostSock = pairs[pairs.length - 1].server;
    const r2 = await room.fetch(upReq('guest'));
    const guestSock = pairs[pairs.length - 1].server;
    ok(r2.status === 101 && state.list.length === 2, '房间 DO 同时接纳 host 与 guest 两条连接', state.list.length);
    ok(hostSock.sent.some(function(m) { return m.indexOf('peer-joined') >= 0; }), 'guest 接入后通知已有的 host：peer-joined');
    await room.webSocketMessage(guestSock, JSON.stringify({ type: 'offer', sdp: 'v=0-offer' }));
    ok(hostSock.sent.some(function(m) { return m.indexOf('v=0-offer') >= 0; }) && !guestSock.sent.some(function(m) { return m.indexOf('v=0-offer') >= 0; }), '★ DO 把一端发来的信令原样转发给另一端（不回显给发送方）');
    const hostSentBefore = hostSock.sent.length;
    await room.webSocketMessage(guestSock, new Uint8Array([1, 2, 3]));
    ok(hostSock.sent.length === hostSentBefore, 'DO 不转发二进制消息（信令只接受 JSON 文本）');
    await room.webSocketMessage(hostSock, JSON.stringify({ type: 'answer', sdp: 'v=0-answer' }));
    ok(guestSock.sent.some(function(m) { return m.indexOf('v=0-answer') >= 0; }), '反向转发：host 的 answer 到达 guest');
    await room.webSocketClose(guestSock, 1000, 'bye');
    ok(hostSock.sent.some(function(m) { return m.indexOf('peer-left') >= 0; }), 'guest 断开后通知 host：peer-left');
    const r3 = await room.fetch(upReq('host'));
    const hostSock2 = pairs[pairs.length - 1].server;
    ok(r3.status === 101 && hostSock.closed && hostSock.closed.code === 4001 && hostSock2.tags[0] === 'host', '同一角色重连会关闭旧连接（刷新页面不占两个座位）', hostSock.closed);
    const r4 = await room.fetch(new Request('https://do.test/ws?role=host'));
    ok(r4.status === 426, 'TransferRoom.fetch 对非 WebSocket 请求返回 426', r4.status);
    const r5 = await room.fetch(new Request('https://do.test/ws?role=bad', { headers: { Upgrade: 'websocket' } }));
    ok(r5.status === 400, 'TransferRoom.fetch 对非法 role 返回 400', r5.status);
  } finally {
    globalThis.Response = RealResponse;
    delete globalThis.WebSocketPair;
  }
}


console.log('== 设备互传：附近设备自动发现（同网络在场 + 一键邀请） ==');
{
  const nearIp = { 'CF-Connecting-IP': '198.51.100.20' };
  const otherIp = { 'CF-Connecting-IP': '198.51.100.99' };
  const idA = 'a'.repeat(32);
  const idB = 'b'.repeat(32);
  const idC = 'c'.repeat(32);
  const badId = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: 'not-hex', label: 'x' } });
  ok(badId.status === 400, '在线心跳：非法设备标识 → 400', badId.status);
  const pA1 = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idA, label: 'Windows 电脑 · Chrome' } });
  ok(pA1.status === 200 && pA1.data.success && pA1.data.peers.length === 0 && pA1.data.invite === null, 'A 上线后附近暂无其它设备', pA1.data);
  const pB1 = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idB, label: 'iPhone / iPad · Safari' } });
  ok(pB1.status === 200 && pB1.data.peers.length === 1 && pB1.data.peers[0].id === idA && pB1.data.peers[0].label === 'Windows 电脑 · Chrome', '★ 同一网络下另一台设备打开页面后自动出现在附近列表', pB1.data.peers);
  const pC1 = await api('POST', '/api/transfer/presence', { headers: otherIp, json: { id: idC, label: '其它网络设备' } });
  ok(pC1.status === 200 && pC1.data.peers.length === 0, '★ 不同公网出口的设备不会出现在附近列表（按同一网络分组）', pC1.data.peers);
  const pA2 = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idA, label: 'Windows 电脑 · Chrome' } });
  ok(pA2.data.peers.length === 1 && pA2.data.peers[0].id === idB, 'A 心跳时也看到 B（双向可见）', pA2.data.peers);
  ok(dba('SELECT id FROM transfer_presence WHERE id = ?', idA).length === 1 && dba('SELECT id FROM transfer_presence WHERE id = ?', idB).length === 1, '同一设备重复心跳只占一行（UPSERT）');
  const pLabel = await api('POST', '/api/transfer/presence', { headers: otherIp, json: { id: idC, label: '  x\u0007\u0002 ' + 'L'.repeat(60) } });
  const storedLabel = dba('SELECT label FROM transfer_presence WHERE id = ?', idC)[0].label;
  ok(pLabel.status === 200 && storedLabel.length <= 40 && storedLabel.indexOf('\u0007') < 0, '心跳标签会去掉控制字符并截断到 40 字', storedLabel.length);
  ok(pLabel.data.peers.length === 0, '其它网络组仍然互相看不到', pLabel.data.peers);

  // 一键邀请：B 点 A 的「连接」→ B 建房间 → 把房间码投递给 A
  const roomB = await api('POST', '/api/transfer/room', { headers: nearIp, json: {} });
  ok(roomB.status === 200 && roomB.data.success, 'B 发起连接时先创建房间', roomB.status);
  const invCode = roomB.data.code;
  const inv0 = await api('POST', '/api/transfer/presence/invite', { headers: nearIp, json: { id: idB, targetId: idA, code: invCode } });
  ok(inv0.status === 200 && inv0.data.success, '★ 把房间码（邀请）投递给同组的 A 成功', inv0.data);
  const pollA = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idA, label: 'Windows 电脑 · Chrome' } });
  ok(pollA.data.invite && pollA.data.invite.code === invCode && pollA.data.invite.fromId === idB && pollA.data.invite.fromLabel === 'iPhone / iPad · Safari', '★ A 下一次心跳自动收到 B 的邀请（带发起方设备名）', pollA.data.invite);
  const pollC = await api('POST', '/api/transfer/presence', { headers: otherIp, json: { id: idC, label: '其它网络设备' } });
  ok(pollC.data.invite === null, '邀请只投递给同一网络组的目标设备（C 收不到）', pollC.data.invite);
  const pollB = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idB, label: 'iPhone / iPad · Safari' } });
  ok(pollB.data.invite === null, '非目标设备（发起方自己）收不到这条邀请', pollB.data.invite);
  const invCross = await api('POST', '/api/transfer/presence/invite', { headers: otherIp, json: { id: idC, targetId: idA, code: invCode } });
  ok(invCross.status === 404 && invCross.data.code === 'TARGET_GONE', '其它网络的设备看不到同组目标，不能跨组邀请（404 TARGET_GONE）', invCross.data);
  const invOffline = await api('POST', '/api/transfer/presence/invite', { headers: nearIp, json: { id: idB, targetId: 'd'.repeat(32), code: invCode } });
  ok(invOffline.status === 404 && invOffline.data.code === 'TARGET_GONE', '目标不在线 → 404 TARGET_GONE', invOffline.data);
  const invSelf = await api('POST', '/api/transfer/presence/invite', { headers: nearIp, json: { id: idB, targetId: idB, code: invCode } });
  ok(invSelf.status === 400 && invSelf.data.code === 'BAD_INVITE', '不能邀请自己 → 400', invSelf.status);
  const invBadRoom = await api('POST', '/api/transfer/presence/invite', { headers: nearIp, json: { id: idB, targetId: idA, code: 'ZZZZZZ' } });
  ok(invBadRoom.status === 404 && invBadRoom.data.code === 'ROOM_NOT_FOUND', '邀请引用不存在的房间 → 404', invBadRoom.status);
  const joinedViaInvite = await api('POST', '/api/transfer/room/' + invCode + '/join', { headers: nearIp, json: {} });
  ok(joinedViaInvite.status === 200 && joinedViaInvite.data.role === 'guest', '★ 被邀请方凭邀请里的房间码加入成功（免输入传输码）', joinedViaInvite.data.role);
  ok(dba('SELECT code FROM transfer_invites WHERE code = ?', invCode).length === 0, '加入成功后该邀请被消费删除');
  const pollA2 = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idA, label: 'Windows 电脑 · Chrome' } });
  ok(pollA2.data.invite === null, '已消费的邀请不会再投递', pollA2.data.invite);
  const invFull = await api('POST', '/api/transfer/presence/invite', { headers: nearIp, json: { id: idB, targetId: idA, code: invCode } });
  ok(invFull.status === 409 && invFull.data.code === 'ROOM_FULL', '房间已满时不能再投递邀请 → 409', invFull.status);

  // 失效清理：邀请过期
  const roomE = await api('POST', '/api/transfer/room', { headers: nearIp, json: {} });
  const invE = await api('POST', '/api/transfer/presence/invite', { headers: nearIp, json: { id: idB, targetId: idA, code: roomE.data.code } });
  ok(invE.status === 200, '再投递一条邀请用于过期测试', invE.status);
  env.DB._sqlite.prepare('UPDATE transfer_invites SET expires_at = ? WHERE code = ?').run(Date.now() - 1000, roomE.data.code);
  const pollAExp = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idA, label: 'Windows 电脑 · Chrome' } });
  ok(pollAExp.data.invite === null && dba('SELECT code FROM transfer_invites WHERE code = ?', roomE.data.code).length === 0, '过期邀请不会被投递，并在心跳时清掉', pollAExp.data.invite);

  // 心跳过期：对方关闭页面 / 离开后从附近消失
  env.DB._sqlite.prepare('UPDATE transfer_presence SET last_seen = ? WHERE id IN (?, ?)').run(Date.now() - 60000, idA, idB);
  const pB2 = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idB, label: 'iPhone / iPad · Safari' } });
  ok(pB2.data.peers.length === 0, '★ 对方离开 / 关闭页面超过心跳有效期后从附近列表消失', pB2.data.peers);
  ok(dba('SELECT id FROM transfer_presence WHERE id = ?', idA).length === 0, '过期的在线记录被清掉（仍新鲜的其它组设备不受影响）');
  const pB3 = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idB, label: 'iPhone / iPad · Safari' } });
  const pA3 = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idA, label: 'Windows 电脑 · Chrome' } });
  const pB4 = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idB, label: 'iPhone / iPad · Safari' } });
  ok(pB3.data.peers.length === 0 && pA3.data.peers.length === 1 && pA3.data.peers[0].id === idB && pB4.data.peers.length === 1 && pB4.data.peers[0].id === idA, '两台设备重新心跳即恢复互相可见', { b3: pB3.data.peers.length, a3: pA3.data.peers.length, b4: pB4.data.peers.length });

  // 发起方点「连接」投递邀请后会马上注销在场（进房）；它发出的邀请必须保留到对方来领取
  const roomK = await api('POST', '/api/transfer/room', { headers: nearIp, json: {} });
  await api('POST', '/api/transfer/presence/invite', { headers: nearIp, json: { id: idB, targetId: idA, code: roomK.data.code } });
  const leaveB = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idB, leave: true } });
  const pollAKeep = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idA, label: 'Windows 电脑 · Chrome' } });
  ok(leaveB.data.left === true && pollAKeep.data.invite && pollAKeep.data.invite.code === roomK.data.code, '★ 发起方注销在场（进房）后，它发出的邀请仍保留给目标领取', pollAKeep.data.invite);
  // 主动离开（进入房间 / 离开页面 / 关闭附近可见）：立即从同行设备列表消失
  const leaveA = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idA, leave: true } });
  const pB5 = await api('POST', '/api/transfer/presence', { headers: nearIp, json: { id: idB, label: 'iPhone / iPad · Safari' } });
  ok(leaveA.status === 200 && leaveA.data.left === true && pB5.data.peers.length === 0, '设备主动注销在场后立刻从附近列表消失（不用等 TTL）', { left: leaveA.data.left, peers: pB5.data.peers.length });
  ok(dba('SELECT id FROM transfer_presence WHERE id = ?', idA).length === 0, '主动离开后在场记录已删除');

  // 绑定 DO 时心跳响应同样带 signaling=do（附近发现本身不依赖 DO，始终走 D1 在场表）
  const doNearIp = { 'CF-Connecting-IP': '198.51.100.21' };
  const pDo = await api('POST', '/api/transfer/presence', { headers: doNearIp, json: { id: 'e'.repeat(32), label: 'DO 设备' }, env: Object.assign({}, env, { TRANSFER_ROOM: { idFromName: function() { return 'x'; }, get: function() { return { fetch: async function() { return new Response('x'); } }; } } }) });
  ok(pDo.status === 200 && pDo.data.signaling === 'do' && pDo.data.peers.length === 0, '★ 绑定 DO 时在场发现照常工作，响应带 signaling=do（邀请到的房间仍走 DO 信令）', pDo.data && pDo.data.signaling);
}


console.log('== 分享管理 + 浏览 / 下载统计 ==');
{
  const upR = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm([['share-stat-file.txt', 'share stats content 123']]) });
  const statKey = (upR.data && upR.data.uploaded && upR.data.uploaded[0] && upR.data.uploaded[0].key) || 'share-stat-file.txt';
  ok(upR.status === 200 && upR.data.success, '准备：上传分享统计测试文件', upR.data);
  const createdShare = await api('POST', '/api/share', { cookie: adminCookie, json: { key: statKey, expireHours: 24, autoPasscode: true } });
  ok(createdShare.status === 200 && createdShare.data.success && createdShare.data.hasPasscode, '准备：创建带提取码的分享', createdShare.data);
  const statShareId = createdShare.data.shareId;
  const statPass = createdShare.data.passcode;
  const wrongPass = statPass === '0000' ? '1111' : '0000';
  let listR = await api('GET', '/api/shares', { cookie: adminCookie });
  let item = (listR.data.shares || []).filter(function(s) { return s.shareId === statShareId; })[0];
  ok(item && item.views === 0 && item.downloads === 0 && item.hasPasscode === true && !!item.expiresAt && item.expireHours === 24 && item.url === '/s/' + statShareId, '★ 分享列表返回浏览/下载计数、过期时间与提取码标记', item);
  ok(item && !('passcodeHash' in item) && !('passcodeSalt' in item) && !('src' in item), '分享列表不回传提取码哈希 / 盐 / 存储源', Object.keys(item || {}));
  let gR = await api('GET', '/api/share/' + statShareId + '/info');
  ok(gR.status === 401 && gR.data.needPasscode, '未带提取码读分享信息被拒(401)', gR.status);
  gR = await api('GET', '/api/share/' + statShareId + '/file');
  ok(gR.status === 401, '未带提取码下载被拒(401)', gR.status);
  let dbRow = env.DB._sqlite.prepare('SELECT views, downloads FROM shares WHERE id = ?').get(statShareId);
  ok(dbRow && dbRow.views === 0 && dbRow.downloads === 0, '被拒的访问不计入浏览 / 下载', dbRow);
  gR = await api('GET', '/api/share/' + statShareId + '/info', { headers: { 'X-Share-Passcode': statPass } });
  ok(gR.status === 200 && gR.data.fileName === 'share-stat-file.txt', '带正确提取码读取分享信息成功', gR.status);
  dbRow = env.DB._sqlite.prepare('SELECT views, downloads FROM shares WHERE id = ?').get(statShareId);
  ok(dbRow && dbRow.views === 1 && dbRow.downloads === 0, '★ 通过提取码的分享信息访问使浏览计数 +1', dbRow);
  let dR = await api('GET', '/api/share/' + statShareId + '/file', { headers: { 'X-Share-Passcode': statPass } });
  ok(dR.status === 200, '带正确提取码下载成功', dR.status);
  dbRow = env.DB._sqlite.prepare('SELECT views, downloads FROM shares WHERE id = ?').get(statShareId);
  ok(dbRow && dbRow.downloads === 1 && dbRow.views === 1, '★ 成功下载使下载计数 +1（浏览计数不变）', dbRow);
  dR = await api('GET', '/api/share/' + statShareId + '/file', { headers: { 'X-Share-Passcode': statPass, Range: 'bytes=0-4' } });
  ok(dR.status === 206, 'Range 下载返回 206', dR.status);
  dbRow = env.DB._sqlite.prepare('SELECT views, downloads FROM shares WHERE id = ?').get(statShareId);
  ok(dbRow && dbRow.downloads === 2, '★ Range 成功下载也计入下载次数', dbRow);
  gR = await api('GET', '/api/share/' + statShareId + '/info', { headers: { 'X-Share-Passcode': wrongPass } });
  ok(gR.status === 403, '错误提取码读 info 被拒(403)', gR.status);
  gR = await api('GET', '/api/share/' + statShareId + '/file', { headers: { 'X-Share-Passcode': wrongPass } });
  ok(gR.status === 403, '错误提取码下载被拒(403)', gR.status);
  dbRow = env.DB._sqlite.prepare('SELECT views, downloads FROM shares WHERE id = ?').get(statShareId);
  ok(dbRow && dbRow.views === 1 && dbRow.downloads === 2, '错误提取码的请求不计入统计', dbRow);
  listR = await api('GET', '/api/shares', { cookie: adminCookie });
  item = (listR.data.shares || []).filter(function(s) { return s.shareId === statShareId; })[0];
  ok(item && item.views === 1 && item.downloads === 2, '★ 分享列表反映最新浏览 / 下载次数', item && { views: item.views, downloads: item.downloads });
  const bobList = await api('GET', '/api/shares', { cookie: bobCookie });
  ok(bobList.status === 200 && !(bobList.data.shares || []).some(function(s) { return s.shareId === statShareId; }), '普通用户的分享列表看不到别人的分享', bobList.status);
  const bobDel = await api('DELETE', '/api/share/' + statShareId, { cookie: bobCookie });
  ok(bobDel.status === 403, '普通用户不能删除别人的分享(403)', bobDel.status);
  const delR = await api('DELETE', '/api/share/' + statShareId, { cookie: adminCookie });
  ok(delR.status === 200 && delR.data.success, '管理员删除自己的分享成功', delR.data);
  listR = await api('GET', '/api/shares', { cookie: adminCookie });
  ok(!(listR.data.shares || []).some(function(s) { return s.shareId === statShareId; }), '删除后不再出现在分享列表');
  const gone = await api('GET', '/api/share/' + statShareId + '/info');
  ok(gone.status === 404, '删除后分享链接 404', gone.status);
  await api('DELETE', '/api/file/' + encodeURIComponent(statKey), { cookie: adminCookie });
  // 无提取码的公开分享也计入统计
  const upR2 = await api('POST', '/api/upload', { cookie: adminCookie, form: mkForm([['share-stat-open.txt', 'open share stats']]) });
  const openKey = (upR2.data && upR2.data.uploaded && upR2.data.uploaded[0] && upR2.data.uploaded[0].key) || 'share-stat-open.txt';
  const openShare = await api('POST', '/api/share', { cookie: adminCookie, json: { key: openKey, expireHours: 0 } });
  const openId = openShare.data.shareId;
  await api('GET', '/api/share/' + openId + '/info');
  await api('GET', '/api/share/' + openId + '/file');
  const openRow = env.DB._sqlite.prepare('SELECT views, downloads FROM shares WHERE id = ?').get(openId);
  ok(openRow && openRow.views === 1 && openRow.downloads === 1, '公开分享（无提取码）访问 info / 下载同样计数', openRow);
  await api('DELETE', '/api/share/' + openId, { cookie: adminCookie });
  await api('DELETE', '/api/file/' + encodeURIComponent(openKey), { cookie: adminCookie });
  const shareCols = dba('PRAGMA table_info(shares)').map(function(c) { return c.name; });
  ok(shareCols.indexOf('views') >= 0 && shareCols.indexOf('downloads') >= 0, 'shares 表包含 views / downloads 列', shareCols);
}

process.exit(failed ? 1 : 0);
