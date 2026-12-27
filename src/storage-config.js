// Fireank Drive — 存储源配置模型：默认值 / 归一化 / 老形状迁移 / 按 id 选源 / secret 加解密（纯函数，不碰 D1）
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { base64urlEncode, base64urlDecode, encoder, decoder, sha256 } from './crypto.js';

// ============ 存储源（多源：内置 R2 + N 个兼容 S3） ============
// 设计要点（改之前先读）：
//   1) **控制面永远在 D1**：用户 / 通行密钥 / 文件索引 / 分享 / 请求 / 分片记录都在 D1。
//      接入存储源只搬「文件字节」，所以增删源、换目标都不会丢用户、分享和元数据。
//   2) **每个文件记 (key, src)**：同一路径可以在多个源上各有一条记录，互不影响。
//      读取永远按记录里的 src 选后端，与「当前写入目标」无关 —— 切 uploadTo 不会让旧文件失联。
//   3) **S3 Secret 加密后存 D1**：AES-GCM，密钥材料来自 TOKEN_SECRET（或 ADMIN_PASSWORD）。
//      换掉 TOKEN_SECRET 会导致解不开 —— 面板里会明确提示「重新填写 Secret」，不是数据损坏。
//   4) 上传写 uploadTo 里的**每一个**源；viewSrc 只决定界面默认显示哪个源的文件列表。
//
// settings.storage 的形状：
//   { sources: [{id, type:'r2'|'s3', name, endpoint?, region?, bucket?, accessKeyId?,
//                secret?{iv,data}, pathStyle?, updatedAt?}],
//     uploadTo: [id...], viewSrc: id }
//   - r2 是内置源：id 固定 'r2'、永远排第一、不可删改
//   - S3 源 id 形如 's3-<8hex>'
// 老形状 { source:'r2'|'s3', s3:{...} } 读到就迁移并写回（幂等）。

export const R2_SOURCE_ID = 'r2';

export function defaultR2Source() {
  return { id: R2_SOURCE_ID, type: 'r2', name: 'R2（内置）' };
}

export function defaultStorageSettings() {
  return { sources: [defaultR2Source()], uploadTo: [R2_SOURCE_ID], viewSrc: R2_SOURCE_ID };
}

export function newS3SourceId() {
  const b = new Uint8Array(4);
  crypto.getRandomValues(b);
  const hex = Array.prototype.map.call(b, function(x) { return x.toString(16).padStart(2, '0'); }).join('');
  return 's3-' + hex;
}

// 老配置迁移用的稳定 id：同一份 {endpoint,bucket} 每次算出同一个 id，
// 这样并发读不会一人造一个源。（只用于迁移，新建源走 newS3SourceId。）
export function legacyS3SourceId(cfg) {
  const seed = String((cfg && cfg.endpoint) || '') + '|' + String((cfg && cfg.bucket) || '');
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = ((h << 5) - h + seed.charCodeAt(i)) | 0;
  return 's3-' + (Math.abs(h) >>> 0).toString(16).padStart(8, '0').slice(0, 8);
}

// 单个源对象 → 规范化。形状不对返回 null（宁可不认，也不要半残的源）。
export function normalizeSource(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = raw.type === 's3' ? 's3' : (raw.type === 'r2' ? 'r2' : null);
  if (!type) return null;
  if (type === 'r2') return defaultR2Source();
  const id = String(raw.id || '').trim();
  if (!/^s3-[0-9a-f]{8}$/.test(id)) return null;
  const out = {
    id: id,
    type: 's3',
    name: String(raw.name || '').trim().slice(0, 40) || 'S3 存储源',
    endpoint: String(raw.endpoint || '').trim().replace(/\/+$/, ''),
    region: String(raw.region || '').trim() || 'auto',
    bucket: String(raw.bucket || '').trim(),
    accessKeyId: String(raw.accessKeyId || '').trim(),
    pathStyle: raw.pathStyle !== false
  };
  if (raw.secret && raw.secret.iv && raw.secret.data) {
    out.secret = { iv: String(raw.secret.iv), data: String(raw.secret.data) };
  }
  if (raw.updatedAt) out.updatedAt = String(raw.updatedAt);
  return out;
}

// 新形状规范化：R2 永远在第一位；丢掉形状坏/重复的源；引用失效的 id 从 uploadTo 里剔除
export function normalizeStorageSettings(raw) {
  const sources = [defaultR2Source()];
  const seen = {};
  seen[R2_SOURCE_ID] = true;
  const list = (raw && Array.isArray(raw.sources)) ? raw.sources : [];
  for (let i = 0; i < list.length; i++) {
    const s = normalizeSource(list[i]);
    if (!s || seen[s.id]) continue;
    seen[s.id] = true;
    sources.push(s);
  }
  let uploadTo = [];
  const want = (raw && Array.isArray(raw.uploadTo)) ? raw.uploadTo : [];
  for (let i = 0; i < want.length; i++) {
    const id = String(want[i] || '');
    if (seen[id] && uploadTo.indexOf(id) < 0) uploadTo.push(id);
  }
  if (!uploadTo.length) uploadTo = [R2_SOURCE_ID];
  const viewSrc = (raw && seen[raw.viewSrc]) ? raw.viewSrc : R2_SOURCE_ID;
  return { sources: sources, uploadTo: uploadTo, viewSrc: viewSrc };
}

// 老形状 { source, s3 } → 新形状。纯函数（不碰 env），方便单测与幂等写回。
export function migrateLegacyStorageSettings(raw) {
  if (!raw || typeof raw !== 'object') return defaultStorageSettings();
  if (Array.isArray(raw.sources)) return normalizeStorageSettings(raw);
  const s3 = (raw.s3 && typeof raw.s3 === 'object') ? raw.s3 : null;
  if (!s3) return defaultStorageSettings();
  const one = normalizeSource(Object.assign({}, s3, {
    id: legacyS3SourceId(s3),
    type: 's3',
    name: s3.name || 'S3 兼容存储'
  }));
  if (!one) return defaultStorageSettings();
  const onS3 = raw.source === 's3';
  return {
    sources: [defaultR2Source(), one],
    uploadTo: [onS3 ? one.id : R2_SOURCE_ID],
    viewSrc: onS3 ? one.id : R2_SOURCE_ID
  };
}

// 按 id 取源。找不到返回 null —— 不静默回退 r2，否则「以为在写 A，结果写进 R2」更难查。
export function pickSource(settings, id) {
  const want = String(id == null ? '' : id);
  const list = (settings && settings.sources) || [];
  for (let i = 0; i < list.length; i++) if (list[i].id === want) return list[i];
  return null;
}

// 详情页对外展示的「存储源」只给提供商类别，不返回自定义源名 / 源 id / bucket / endpoint / region。
// 详情页、分享页、公开文件页都可能被未登录访客访问，所以这里的返回值可以直接放进公开 API。
export function storageProviderInfo(source) {
  if (!source) return { key: '', name: '云存储' };
  if (source.type === 'r2' || source.id === R2_SOURCE_ID) return { key: 'cloudflare', name: 'Cloudflare R2' };
  const endpoint = String(source.endpoint || '');
  let host = '';
  try { host = new URL(endpoint).hostname.toLowerCase(); } catch (e) { host = endpoint.toLowerCase(); }
  if (host.indexOf('cloudflarestorage.com') >= 0) return { key: 'cloudflare', name: 'Cloudflare R2' };
  if (host.indexOf('amazonaws.com') >= 0 || host.indexOf('aws.amazon.com') >= 0) return { key: 'aws', name: 'Amazon S3' };
  if (host.indexOf('backblazeb2.com') >= 0) return { key: 'backblaze', name: 'Backblaze B2' };
  if (host.indexOf('minio') >= 0) return { key: 'minio', name: 'MinIO' };
  return { key: 's3', name: 'S3 兼容存储' };
}

// 这个源现在能不能用：面板用它打「不可用」，上传路径用它做前置校验
export function sourceUsable(env, source) {
  if (!source) return false;
  if (source.type === 'r2') return !!env.MY_BUCKET;
  return !!(source.endpoint && source.bucket && source.accessKeyId && source.secret);
}

// 源 → 可直接用于发请求的形状（不含 secret）
export function resolveSourceConfig(source) {
  if (!source) return null;
  if (source.type === 'r2') return { id: R2_SOURCE_ID, type: 'r2', name: source.name };
  return {
    id: source.id,
    type: 's3',
    name: source.name,
    endpoint: String(source.endpoint || '').replace(/\/+$/, ''),
    region: source.region || 'auto',
    bucket: source.bucket,
    accessKeyId: source.accessKeyId,
    pathStyle: source.pathStyle !== false
  };
}

// 源 → 给前端的公开形状（永不带 secret）。字段规范化复用 resolveSourceConfig，
// 免得「面板上显示的 endpoint」和「真正发请求用的 endpoint」出现两套规则。
export function publicSource(source, stats) {
  const cfg = resolveSourceConfig(source);
  if (!cfg) return null;
  const out = {
    id: cfg.id,
    type: cfg.type,
    name: cfg.name,
    builtin: cfg.id === R2_SOURCE_ID
  };
  if (cfg.type === 's3') {
    out.endpoint = cfg.endpoint;
    out.region = cfg.region;
    out.bucket = cfg.bucket;
    out.accessKeyId = maskAccessKey(cfg.accessKeyId);
    out.pathStyle = cfg.pathStyle;
    out.updatedAt = source.updatedAt || '';
    out.hasSecret = !!source.secret;
  }
  if (stats) Object.assign(out, stats);
  return out;
}

// —— S3 凭证加密：AES-GCM，密钥由 TOKEN_SECRET/ADMIN_PASSWORD 派生 ——
export async function settingsAesKey(env) {
  const material = env.TOKEN_SECRET || env.ADMIN_PASSWORD || '';
  if (!material) throw new Error('缺少 TOKEN_SECRET / ADMIN_PASSWORD，无法加密存储凭证');
  const raw = await sha256(encoder.encode('r2-drive/settings-enc/v1:' + material));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function sealSecret(env, plain) {
  const key = await settingsAesKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, encoder.encode(String(plain)));
  return { iv: base64urlEncode(iv), data: base64urlEncode(new Uint8Array(ct)) };
}

export async function openSecret(env, sealed) {
  const key = await settingsAesKey(env);
  const iv = base64urlDecode(sealed.iv);
  const data = base64urlDecode(sealed.data);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv }, key, data);
  return decoder.decode(pt);
}

export function maskAccessKey(id) {
  const s = String(id || '');
  if (s.length <= 8) return s ? s.slice(0, 2) + '****' : '';
  return s.slice(0, 4) + '****' + s.slice(-4);
}
