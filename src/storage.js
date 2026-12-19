// Fireank Drive — 多存储源调度：按 src 选后端 / 上传目标 / 单源列表 / 用量统计 / R2 对象响应 / 分片旁路表
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { jsonResponse, formatBytes } from './util.js';
import { R2_SOURCE_ID, pickSource, sourceUsable } from './storage-config.js';
import { db, getFileMeta, loadStorageMeta, loadStorageSettings } from './db.js';
import { resolveS3Config, s3Backend } from './s3.js';

// 按源 id 取后端：'r2' 用绑定本身，其它 id 现场构造 S3 适配器。
// 源被删掉/配置不全时明确报错 —— 让调用方看到「文件所在源已不可用」，而不是静默读空。
export async function dataBucketFor(env, src) {
  const id = String(src || R2_SOURCE_ID);
  if (id === R2_SOURCE_ID) {
    if (!env.MY_BUCKET) throw new Error('未绑定 R2 桶：请添加名为 MY_BUCKET 的 R2 绑定');
    return env.MY_BUCKET;
  }
  const settings = await loadStorageSettings(env);
  const source = pickSource(settings, id);
  if (!source) throw new Error('存储源 ' + id + ' 已被移除，无法读取该源上的文件');
  return s3Backend(await resolveS3Config(env, source));
}

// 读某个 key 应该走哪个后端。
//   带 src  → 直接用它（列表/下载/删除带上 ?src= 时走这条）
//   不带 src → 先按 viewSrc 找这条记录，再退到「这个 key 任意一条记录」，最后退 r2
// 注意：这里选的是**记录里的 src**，不是当前 uploadTo —— 切写入目标不会让旧文件失联。
export async function bucketForKey(env, key, src) {
  if (src) {
    const settings = await loadStorageSettings(env);
    if (!pickSource(settings, src)) {
      throw new Error('存储源 ' + src + ' 不存在');
    }
    return dataBucketFor(env, src);
  }
  const settings = await loadStorageSettings(env);
  const fm = await getFileMeta(env, key, settings.viewSrc);
  if (fm) return dataBucketFor(env, fm.src);
  const any = await getFileMeta(env, key);
  return dataBucketFor(env, any ? any.src : R2_SOURCE_ID);
}

// 新上传要写哪些后端（看设置里的 uploadTo）。
// 解析不出来就抛错：宁可整个上传失败，也不要「以为写了两份、其实只写了一份」。
export async function uploadTargets(env) {
  const settings = await loadStorageSettings(env);
  const ids = (settings.uploadTo && settings.uploadTo.length) ? settings.uploadTo : [R2_SOURCE_ID];
  const out = [];
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const source = pickSource(settings, id);
    if (!source) throw new Error('上传目标 ' + id + ' 已被移除，请到设置里重新选择');
    if (!sourceUsable(env, source)) throw new Error('上传目标「' + source.name + '」配置不完整，请到设置里检查');
    out.push({ src: id, bucket: await dataBucketFor(env, id) });
  }
  if (!out.length) out.push({ src: R2_SOURCE_ID, bucket: await dataBucketFor(env, R2_SOURCE_ID) });
  return out;
}

// 列一个源的对象（单源，不再合并）。
// 光标就是该后端的原生 cursor（R2 绑定与 S3 适配器都返回不透明字符串）。
export async function listData(env, opts) {
  opts = opts || {};
  const src = String(opts.src || R2_SOURCE_ID);
  const per = Math.max(1, Math.min(opts.limit || 100, 1000));
  const bucket = await dataBucketFor(env, src);
  let res;
  try {
    res = await bucket.list({
      prefix: opts.prefix || '', delimiter: opts.delimiter, limit: per,
      cursor: opts.cursor || undefined
    });
  } catch (e) {
    return {
      src: src, objects: [], delimitedPrefixes: [], truncated: false, cursor: null,
      error: String((e && e.message) || e)
    };
  }
  const truncated = !!(res && res.truncated);
  return {
    src: src,
    objects: (res && res.objects) || [],
    delimitedPrefixes: (res && res.delimitedPrefixes) || [],
    truncated: truncated,
    cursor: truncated ? ((res && res.cursor) || null) : null,
    error: ''
  };
}

// 分片上传的 src 旁路记录：uploadId → { src, key }
// src 是存储源 id（'r2' 或 's3-xxxxxxxx'）—— complete/part/abort 都靠它找后端，
// 所以上传过程中改设置也不会把分片写到别处去。
export async function saveMpuSidecar(env, uploadId, data) {
  const database = await db(env);
  await database.prepare(
    'INSERT INTO mpu (upload_id, src, key, created) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(upload_id) DO UPDATE SET src = excluded.src, key = excluded.key, created = excluded.created'
  ).bind(uploadId, String((data && data.src) || R2_SOURCE_ID), data.key || '', data.created || '').run();
}

export async function loadMpuSidecar(env, uploadId) {
  try {
    const database = await db(env);
    const r = await database.prepare('SELECT src, key, created FROM mpu WHERE upload_id = ?').bind(uploadId).first();
    if (!r) return null;
    return { src: String(r.src || R2_SOURCE_ID), key: r.key, created: r.created };
  } catch (e) { return null; }
}

// 已传分片自己记在 D1：R2 绑定的 resumeMultipartUpload 没有 listParts，S3 的 ListParts
// 也要额外解析 XML；统一记账让两个后端行为一致，断点续传只依赖我们自己的表。
export async function saveMpuPart(env, uploadId, partNumber, etag, size) {
  const database = await db(env);
  await database.prepare(
    'INSERT INTO mpu_parts (upload_id, part_number, etag, size, created) VALUES (?, ?, ?, ?, ?) ' +
    'ON CONFLICT(upload_id, part_number) DO UPDATE SET etag = excluded.etag, size = excluded.size'
  ).bind(uploadId, Number(partNumber) || 0, etag || '', Number(size) || 0, new Date().toISOString()).run();
}

export async function loadMpuParts(env, uploadId) {
  const database = await db(env);
  const res = await database.prepare(
    'SELECT part_number, etag, size FROM mpu_parts WHERE upload_id = ? ORDER BY part_number'
  ).bind(uploadId).all();
  return (res.results || []).map(function(r) {
    return { partNumber: Number(r.part_number) || 0, etag: r.etag || '', size: Number(r.size) || 0 };
  });
}

export async function deleteMpuParts(env, uploadId) {
  const database = await db(env);
  await database.prepare('DELETE FROM mpu_parts WHERE upload_id = ?').bind(uploadId).run();
}

export async function deleteMpuSidecar(env, uploadId) {
  try {
    const database = await db(env);
    await database.prepare('DELETE FROM mpu WHERE upload_id = ?').bind(uploadId).run();
  } catch (e) { /* 忽略 */ }
}

// ============ R2 文件操作 ============

// 桶真实用量：R2 **没有**「查桶大小」的 REST 接口，Dashboard 的 Metrics 页走的是
// GraphQL Analytics（r2StorageAdaptiveGroups）。所以「直接查 CF」= 用 API Token 调 GraphQL。
// 特性（决定了 UI 该怎么呈现）：
//   - 按小时聚合、有延迟（新桶可能要几小时才出第一条数据），不是逐字节实时值
//   - 只保留 31 天，查询窗口必须带 accountTag
//   - 需要 CF_ACCOUNT_ID + CF_API_TOKEN + R2_BUCKET_NAME 三个变量；缺一个就回退本地计数
// 缓存 5 分钟：一次页面刷新可能触发多次 loadStorage，别每次都打 CF 的 API。
export const CF_USAGE_CACHE_MS = 5 * 60 * 1000;

export const CF_USAGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

export const DEFAULT_STORAGE_LIMIT = 10 * 1024 * 1024 * 1024;

 // 10 GiB（R2 免费额度）
export let cfUsageCache = null;

 // { key, at, data }

export const R2_USAGE_QUERY = [
  'query R2Storage($accountTag: string!, $startDate: Time, $endDate: Time, $bucketName: string) {',
  '  viewer {',
  '    accounts(filter: { accountTag: $accountTag }) {',
  '      r2StorageAdaptiveGroups(',
  '        limit: 1',
  '        filter: { datetime_geq: $startDate, datetime_leq: $endDate, bucketName: $bucketName }',
  '        orderBy: [datetime_DESC]',
  '      ) {',
  '        max { objectCount uploadCount payloadSize metadataSize }',
  '        dimensions { datetime }',
  '      }',
  '    }',
  '  }',
  '}'
].join('\n');

// 返回 null 表示「未配置」；抛错表示「配置了但查不到」，由调用方回退
export async function fetchBucketUsageFromCloudflare(env) {
  const accountId = (env.CF_ACCOUNT_ID || '').trim();
  const token = (env.CF_API_TOKEN || '').trim();
  const bucket = (env.R2_BUCKET_NAME || '').trim();
  if (!accountId || !token || !bucket) return null;

  const cacheKey = accountId + '/' + bucket;
  if (cfUsageCache && cfUsageCache.key === cacheKey && Date.now() - cfUsageCache.at < CF_USAGE_CACHE_MS) {
    return Object.assign({}, cfUsageCache.data, { cached: true });
  }

  const end = new Date();
  const start = new Date(end.getTime() - CF_USAGE_WINDOW_MS);
  const res = await fetch('https://api.cloudflare.com/client/v4/graphql', {
    method: 'POST',
    headers: {
      'Authorization': 'Bearer ' + token,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({
      query: R2_USAGE_QUERY,
      variables: {
        accountTag: accountId,
        startDate: start.toISOString(),
        endDate: end.toISOString(),
        bucketName: bucket
      }
    })
  });
  if (!res.ok) throw new Error('GraphQL HTTP ' + res.status);
  const json = await res.json();
  if (json.errors && json.errors.length) {
    throw new Error(json.errors[0].message || 'GraphQL 返回错误');
  }
  const accounts = (json.data && json.data.viewer && json.data.viewer.accounts) || [];
  const groups = (accounts[0] && accounts[0].r2StorageAdaptiveGroups) || [];
  if (!groups.length) throw new Error('该桶暂无存储统计数据（新桶通常要等几小时）');

  const g = groups[0];
  const m = g.max || {};
  const data = {
    usedBytes: Number(m.payloadSize) || 0,
    metadataBytes: Number(m.metadataSize) || 0,
    objectCount: Number(m.objectCount) || 0,
    uploadCount: Number(m.uploadCount) || 0,
    asOf: (g.dimensions && g.dimensions.datetime) || null,
    cached: false
  };
  cfUsageCache = { key: cacheKey, at: Date.now(), data: data };
  return data;
}

// 存储用量：优先取 CF 的真实桶用量，取不到（未配置 / 报错 / 无数据）回退本地累计计数
// S3 兼容存储没有统一的「用量统计」接口，只能分页列对象累加（每页 1000，最多 200 页）。
// 缓存按**源 id** 分开（不是全局一份）：多个 S3 源各有自己的用量，混用缓存会串数字。
export const s3UsageCaches = new Map();

 // srcId → { at, bytes, objects, error, truncated }
export const S3_USAGE_TTL = 5 * 60 * 1000;

export async function computeS3Usage(env, srcId, force) {
  const id = String(srcId || '');
  if (!id || id === R2_SOURCE_ID) return { configured: false, bytes: 0, objects: 0 };
  const settings = await loadStorageSettings(env);
  const source = pickSource(settings, id);
  if (!source) return { configured: false, bytes: 0, objects: 0 };

  const now = Date.now();
  const hit = s3UsageCaches.get(id);
  if (!force && hit && hit.at && now - hit.at < S3_USAGE_TTL) {
    return {
      configured: true, bytes: hit.bytes, objects: hit.objects,
      error: hit.error, truncated: hit.truncated, cached: true
    };
  }
  try {
    const bucket = await dataBucketFor(env, id);
    let bytes = 0, objects = 0, cursor = undefined, pages = 0;
    while (pages < 200) {
      const res = await bucket.list({ prefix: '', limit: 1000, cursor: cursor });
      const list = (res && res.objects) || [];
      for (let i = 0; i < list.length; i++) { bytes += list[i].size || 0; objects++; }
      pages++;
      if (!res || !res.truncated || !res.cursor) break;
      cursor = res.cursor;
    }
    s3UsageCaches.set(id, { at: now, bytes: bytes, objects: objects, error: '', truncated: pages >= 200 });
    return { configured: true, bytes: bytes, objects: objects, error: '', truncated: pages >= 200 };
  } catch (e) {
    const msg = String((e && e.message) || e);
    s3UsageCaches.set(id, { at: now, bytes: 0, objects: 0, error: msg, truncated: false });
    return { configured: true, bytes: 0, objects: 0, error: msg };
  }
}

export async function handleStorageUsage(env, url) {
  const configuredLimit = Number(env.STORAGE_LIMIT_BYTES);
  const limit = configuredLimit > 0 ? configuredLimit : DEFAULT_STORAGE_LIMIT;

  // 一次请求只返回一个存储源的用量；sources 告诉前端有哪些源可切
  const settings = await loadStorageSettings(env);
  const force = !!url && !!url.searchParams.get('fresh');
  const sources = settings.sources.map(function(s) {
    return { id: s.id, label: s.name, type: s.type, usable: sourceUsable(env, s) };
  });
  const requested = (url && url.searchParams.get('src')) || settings.viewSrc;
  const current = pickSource(settings, requested) ? requested : R2_SOURCE_ID;
  const currentSource = pickSource(settings, current);

  if (current !== R2_SOURCE_ID) {
    const u = await computeS3Usage(env, current, force);
    const used = u.bytes || 0;
    const pct = limit > 0 ? (used / limit) * 100 : 0;
    return jsonResponse({
      source: 's3',
      current: current,
      currentType: 's3',
      currentName: currentSource ? currentSource.name : current,
      // uploadTo 让前端能标出「哪些源是写入目标」
      uploadTo: settings.uploadTo,
      viewSrc: settings.viewSrc,
      sources: sources,
      usedBytes: used,
      limitBytes: limit,
      usedFormatted: formatBytes(used),
      limitFormatted: formatBytes(limit),
      percent: Math.min(100, Math.round(pct * 100) / 100),
      rawPercent: Math.round(pct * 100) / 100,
      s3Bytes: used,
      s3Objects: u.objects || 0,
      cached: !!u.cached,
      truncated: !!u.truncated,
      warning: u.error ? ('S3 用量查询失败：' + u.error) : undefined
    }, 200, { 'Cache-Control': 'no-store' });
  }

  let live = null;
  let warning = '';
  try {
    live = await fetchBucketUsageFromCloudflare(env);
  } catch (e) {
    warning = 'Cloudflare 用量查询失败，已回退本地计数：' + ((e && e.message) || e);
  }

  const store = await loadStorageMeta(env);
  let usedBytes;
  const payload = {};
  if (live) {
    // 统计只覆盖 R2 桶；其它源的用量走各自的 computeS3Usage
    usedBytes = live.usedBytes;
    payload.source = 'cloudflare';
    payload.r2Bytes = live.usedBytes;
    payload.asOf = live.asOf;
    payload.objectCount = live.objectCount;
    payload.uploadCount = live.uploadCount;
    payload.metadataBytes = live.metadataBytes;
    payload.cached = !!live.cached;
  } else {
    usedBytes = store.r2Bytes || 0;
    payload.source = 'local';
    payload.r2Bytes = store.r2Bytes || 0;
  }

  const rawPercent = limit > 0 ? (usedBytes / limit) * 100 : 0;
  return jsonResponse(Object.assign(payload, {
    usedBytes: usedBytes,
    limitBytes: limit,
    usedFormatted: formatBytes(usedBytes),
    limitFormatted: formatBytes(limit),
    // percent 给进度条用（封顶 100），rawPercent 给文案/调试用（可能超过 100）
    percent: Math.min(100, Math.round(rawPercent * 100) / 100),
    rawPercent: Math.round(rawPercent * 100) / 100,
    warning: warning || undefined,
    current: R2_SOURCE_ID,
    currentType: 'r2',
    currentName: currentSource ? currentSource.name : 'R2',
    uploadTo: settings.uploadTo,
    viewSrc: settings.viewSrc,
    sources: sources
  }));
}

// 统一的文件下载响应（支持 HTTP Range：视频/音频拖动播放、下载断点续传）
// opts.src：显式指定从哪个存储源读（接口层带 ?src= 时用）；不传就按文件的记录自动选。
export async function serveR2Object(request, env, key, opts) {
  opts = opts || {};
  const bucket = opts.bucket || await bucketForKey(env, key, opts.src);
  let object = null;
  let ranged = false; // 仅当客户端真的带了 Range 且后端成功按范围读取时，才允许回 206

  // 带 Range 头时尝试部分读取；Range 无法满足时回退整文件
  if (request.headers.get('Range')) {
    try {
      object = await bucket.get(key, { range: request.headers });
      if (object) ranged = true;
    } catch (e) {
      object = null;
    }
  }
  if (!object) {
    object = await bucket.get(key);
    ranged = false;
  }
  if (!object) return jsonResponse({ error: 'File not found' }, 404);

  const headers = new Headers();
  object.writeHttpMetadata(headers);
  headers.set('etag', object.httpEtag);
  headers.set('Accept-Ranges', 'bytes');
  if (opts.cacheControl) headers.set('Cache-Control', opts.cacheControl);
  if (opts.downloadName) {
    // RFC 5987/6266 双格式：ASCII 回退名 + filename*（中文等非 ASCII 文件名的唯一规范写法；
    // 旧写法把 percent-encoding 塞进 filename="…" 会导致部分移动端下载管道落盘失败）
    const rawName = String(opts.downloadName);
    const asciiFallback = rawName.replace(/[^\x20-\x7E]/g, '_').replace(/["\\]/g, '_');
    headers.set('Content-Disposition',
      'attachment; filename="' + asciiFallback + '"; filename*=UTF-8\'\'' + encodeURIComponent(rawName));
  }

  // 部分内容：206 + Content-Range
  // 注意：真实 R2 对**未请求 Range** 的普通 get() 也会填充 object.range（{offset:0,length:size}）。
  // 若仅凭 object.range 判断就回 206，普通下载会变成"无端 206 + Content-Range"——
  // 移动端 Chrome 下载管理器视其为非法响应，直接判失败（症状："未发现文件"）。必须以 ranged 为准。
  let status = 200;
  if (ranged && object.range) {
    const size = object.size;
    let start, end;
    if (typeof object.range.suffix === 'number') {
      start = Math.max(0, size - object.range.suffix);
      end = size - 1;
    } else {
      start = object.range.offset || 0;
      end = (typeof object.range.length === 'number') ? start + object.range.length - 1 : size - 1;
    }
    if (end > size - 1) end = size - 1;
    headers.set('Content-Range', 'bytes ' + start + '-' + end + '/' + size);
    status = 206;
  }

  return new Response(object.body, { status: status, headers: headers });
}

// 从查询串解析「要看哪个源」：显式 ?src= 优先，否则用设置里的 viewSrc。
// 返回 {id, source}；id 一定存在（不存在就退回 viewSrc / r2），避免路径上莫名 500。
export async function resolveRequestedSource(env, url) {
  const settings = await loadStorageSettings(env);
  const asked = url ? url.searchParams.get('src') : '';
  const id = (asked && pickSource(settings, asked)) ? asked : settings.viewSrc;
  return { id: id, source: pickSource(settings, id), settings: settings };
}
