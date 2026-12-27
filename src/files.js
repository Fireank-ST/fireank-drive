// Fireank Drive — 文件 handler：列表 / 搜索 / 上传 / 分片 / 下载 / 删除 / 信息 / 建目录 / 移动 / 公开文件 API
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { isInternalKey, jsonResponse, sanitizeFileName } from './util.js';
import { R2_SOURCE_ID, pickSource, storageProviderInfo } from './storage-config.js';
import { loadFileMeta, getFileMeta, upsertFileMeta, deleteFileMeta, renameFileMeta, loadStorageMeta, addStorageBytes, saveStorageMeta, canAccessEntry, canAccessFile, loadStorageSettings, fixupSharesForMove, reassignSharesSource } from './db.js';
import { dataBucketFor, bucketForKey, uploadTargets, listData, saveMpuSidecar, loadMpuSidecar, saveMpuPart, loadMpuParts, deleteMpuParts, deleteMpuSidecar, serveR2Object, resolveRequestedSource } from './storage.js';

// ============ 公开文件 API（无需登录） ============

// 公开端点权限门禁：仅放行已公开(published)的文件，内部 key 一律拒绝
export async function assertPublicAccess(env, key) {
  if (isInternalKey(key)) {
    return jsonResponse({ error: 'Forbidden' }, 403);
  }
  const fm = await getFileMeta(env, key);
  if (!fm || fm.published !== true) {
    // 不区分"不存在"与"未公开"，避免泄露文件存在性
    return jsonResponse({ error: '文件不存在或未公开' }, 404);
  }
  return null;
}

export async function handlePublicFileInfo(request, env) {
  const url = new URL(request.url);
  const key = url.searchParams.get('key') || '';
  if (!key) return jsonResponse({ error: 'Missing key parameter' }, 400);

  const denied = await assertPublicAccess(env, key);
  if (denied) return denied;

  const object = await bucketForKey(env, key).then(function(b) { return b.head(key); })
    .catch(function() { return null; });
  if (!object) return jsonResponse({ error: 'File not found' }, 404);

  // 只给提供商类别；别把 src / bucket / endpoint / 自定义源名带回公开响应
  const settings = await loadStorageSettings(env);
  let fm = await getFileMeta(env, key, settings.viewSrc);
  if (!fm) fm = await getFileMeta(env, key);
  const provider = storageProviderInfo(pickSource(settings, fm && fm.src));

  return jsonResponse({
    key: key,
    fileName: key.split('/').pop(),
    size: object.size,
    type: object.httpMetadata ? object.httpMetadata.contentType : 'unknown',
    uploaded: object.uploaded,
    storageProvider: provider.key,
    storageLabel: provider.name
  });
}

export async function handlePublicDownload(request, env, path) {
  const key = decodeURIComponent(path.replace('/api/public/file/', ''));
  if (!key) return jsonResponse({ error: 'Invalid path' }, 400);

  const denied = await assertPublicAccess(env, key);
  if (denied) return denied;

  return serveR2Object(request, env, key, {
    cacheControl: 'public, max-age=3600',
    downloadName: key.split('/').pop()
  });
}

// 列出文件（单源：默认 viewSrc，?src= 可覆盖）
export async function handleListFiles(request, env, session) {
  const url = new URL(request.url);
  const prefix = url.searchParams.get('prefix') || '';
  const cursor = url.searchParams.get('cursor') || undefined;
  const limit = Math.min(parseInt(url.searchParams.get('limit') || '100'), 1000);
  const wanted = await resolveRequestedSource(env, url);
  const src = wanted.id;

  const opts = { prefix: prefix, delimiter: '/', limit: limit, src: src };
  if (cursor) opts.cursor = cursor;

  const result = await listData(env, opts);
  // 只取这个源的元数据：同一个 key 在别的源上的记录不该影响这页的归属/公开状态
  const meta = await loadFileMeta(env, src);

  // 解析目录列表
  const folders = (result.delimitedPrefixes || [])
    .filter(function(p) { return !isInternalKey(p); })
    .map(function(p) {
      return {
        name: p.replace(prefix, '').replace(/\/$/, ''),
        key: p,
        type: 'folder',
        size: 0,
        updated: null
      };
    });

  // 解析文件列表（过滤内部文件 + 按权限过滤）
  const files = (result.objects || [])
    .filter(function(o) { return !o.key.endsWith('/') || o.size > 0; })
    .filter(function(o) { return !isInternalKey(o.key); })
    .filter(function(o) {
      // 权限过滤：管理员看全部，普通用户看自己的 + 公开的
      return canAccessFile(meta, o.key, session.username, session.role);
    })
    .map(function(o) {
      const fileMeta = (meta.files || {})[o.key] || {};
      return {
        name: o.key.replace(prefix, ''),
        key: o.key,
        type: 'file',
        size: o.size,
        updated: o.uploaded,
        owner: fileMeta.owner || '',
        published: fileMeta.published || false,
        src: src
      };
    });

  return jsonResponse({
    prefix: prefix,
    src: src,
    srcName: wanted.source ? wanted.source.name : src,
    folders: folders,
    files: files,
    truncated: result.truncated || false,
    cursor: result.cursor || null,
    warning: result.error ? ('读取存储源失败：' + result.error) : undefined
  });
}

// 搜索文件（单源全桶按文件名匹配；?src= 覆盖 viewSrc）
export async function handleSearchFiles(request, env, session) {
  const url = new URL(request.url);
  const raw = (url.searchParams.get('q') || '').trim();
  if (!raw) return jsonResponse({ query: '', results: [], scanned: 0, truncated: false });
  if (raw.length > 100) return jsonResponse({ error: '搜索词过长（最多 100 字）' }, 400);

  const wanted = await resolveRequestedSource(env, url);
  const src = wanted.id;
  // 多关键词空格分隔，全部命中才返回（AND 语义）
  const terms = raw.toLowerCase().split(/\s+/).filter(function(t) { return t; });
  const meta = await loadFileMeta(env, src);
  const results = [];
  let cursor;
  let scanned = 0;
  let truncated = false;
  const MAX_SCAN = 5000;   // 最多扫描 5000 个对象，防超大桶把请求拖死
  const MAX_RESULTS = 200;

  do {
    const opts = { limit: 1000, src: src };
    if (cursor) opts.cursor = cursor;
    const page = await listData(env, opts);
    const objects = page.objects || [];
    scanned += objects.length;

    for (let i = 0; i < objects.length; i++) {
      const o = objects[i];
      if (isInternalKey(o.key)) continue;
      const isFolder = o.key.endsWith('/');
      if (isFolder && o.size > 0) continue;      // 与列表一致：忽略非零大小的“目录占位”
      const parts = o.key.replace(/\/$/, '').split('/');
      const base = parts[parts.length - 1] || o.key;
      const lower = base.toLowerCase();
      let hit = true;
      for (let k = 0; k < terms.length; k++) {
        if (lower.indexOf(terms[k]) === -1) { hit = false; break; }
      }
      if (!hit) continue;
      // 权限过滤：文件夹沿用列表页规则（目录名对所有人可见），文件走 canAccessFile
      if (!isFolder && !canAccessFile(meta, o.key, session.username, session.role)) continue;

      const fileMeta = (meta.files || {})[o.key] || {};
      results.push({
        name: base,
        key: o.key,
        type: isFolder ? 'folder' : 'file',
        size: o.size,
        updated: o.uploaded,
        owner: fileMeta.owner || '',
        published: fileMeta.published || false,
        src: src,
        parent: parts.length > 1 ? parts.slice(0, -1).join('/') + '/' : '/'
      });
      if (results.length >= MAX_RESULTS) { truncated = true; break; }
    }

    cursor = page.truncated ? page.cursor : null;
    if (truncated) break;
  } while (cursor && scanned < MAX_SCAN);

  if (cursor && scanned >= MAX_SCAN) truncated = true;

  return jsonResponse({ query: raw, src: src, results: results, scanned: scanned, truncated: truncated });
}

// 上传文件：只写当前显示的那个源（formData.src；缺省用服务端 viewSrc），不再多目标复制
export async function handleUpload(request, env, session) {
  const formData = await request.formData();
  const files = formData.getAll('file');
  const prefix = formData.get('prefix') || '';
  const wantedSrc = formData.get('src') || '';

  if (!files || files.length === 0) {
    return jsonResponse({ error: 'No file provided' }, 400);
  }

  let targets;
  try { targets = await uploadTargets(env, wantedSrc); }
  catch (e) { return jsonResponse({ error: e.message || '存储源不可用' }, 400); }
  const store = await loadStorageMeta(env);
  const uploaded = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!f || !f.name) continue;
    const fileName = sanitizeFileName(f.name);
    if (!fileName) continue;
    const key = prefix ? prefix.replace(/\/$/, '') + '/' + fileName : fileName;
    if (isInternalKey(key)) continue;

    // 普通上传本来就受请求体大小限制，单文件缓冲可接受（逐个文件处理，峰值不超过一个文件）。
    const bytes = await f.arrayBuffer();
    const wroteSrcs = [];
    for (let t = 0; t < targets.length; t++) {
      const target = targets[t];
      await target.bucket.put(key, bytes, {
        httpMetadata: { contentType: f.type || 'application/octet-stream' }
      });
      // 记录文件元数据：所有者 + 公开状态（管理员上传默认公开）+ 存储源
      await upsertFileMeta(env, key, {
        owner: session.username,
        published: session.role === 'admin',
        uploaded: new Date().toISOString(),
        src: target.src
      }, f.size);
      // 每份副本都占各自桶的空间，所以按副本分别累加
      addStorageBytes(store, target.src, f.size);
      wroteSrcs.push(target.src);
    }
    uploaded.push({
      name: fileName, key: key, size: f.size, owner: session.username,
      src: wroteSrcs[0], srcs: wroteSrcs
    });
  }

  await saveStorageMeta(env, store);
  return jsonResponse({ success: true, uploaded: uploaded });
}

// ============ 大文件分片上传（R2 / S3 multipart API） ============
// Workers 免费计划单次 POST 请求体上限 ~100MB，分片绕开此限制。
// R2 原生支持 multipart upload：init → part(×N) → complete。
// 每片 50MB，R2 最多 10000 片（理论 ~500GB 单文件）。
// R2 会在 7 天后自动清理未完成的 multipart upload。

export async function handleMultipartInit(request, env, session) {
  const body = await request.json().catch(function() { return {}; });
  const prefix = (body.prefix || '').replace(/\/$/, '');
  const fileName = (body.fileName || '').trim();
  const contentType = body.contentType || 'application/octet-stream';
  const wantedSrc = body.src || '';

  if (!fileName) return jsonResponse({ error: '缺少文件名称' }, 400);
  if (/[\\:*?"<>|]/.test(fileName)) return jsonResponse({ error: '文件名包含非法字符' }, 400);

  const key = prefix ? prefix + '/' + fileName : fileName;
  if (isInternalKey(key)) return jsonResponse({ error: '不能上传到系统路径' }, 403);

  // 只给当前显示的那个源建一个 multipart 会话（uploadId + 旁路记录记住 src）
  let targets;
  try { targets = await uploadTargets(env, wantedSrc); }
  catch (e) { return jsonResponse({ error: e.message || '存储源不可用' }, 400); }
  const created = [];
  try {
    for (let t = 0; t < targets.length; t++) {
      const target = targets[t];
      const mpu = await target.bucket.createMultipartUpload(key, {
        httpMetadata: { contentType: contentType }
      });
      await saveMpuSidecar(env, mpu.uploadId, {
        src: target.src, key: key, created: new Date().toISOString()
      });
      created.push({ src: target.src, uploadId: mpu.uploadId });
    }
  } catch (e) {
    // 有一个目标建不起来就把已经建好的收掉，不留孤儿分片
    for (let i = 0; i < created.length; i++) {
      try {
        const b = await dataBucketFor(env, created[i].src);
        await b.resumeMultipartUpload(key, created[i].uploadId).abort();
      } catch (e2) { /* 收不掉就靠后端生命周期规则 */ }
      await deleteMpuSidecar(env, created[i].uploadId);
    }
    throw e;
  }

  return jsonResponse({
    success: true,
    key: key,
    // 兼容只认单个 uploadId 的老客户端
    uploadId: created[0].uploadId,
    src: created[0].src,
    targets: created
  });
}

export async function handleMultipartPart(request, env, session) {
  const url = new URL(request.url);
  const key = url.searchParams.get('key') || '';
  const uploadId = url.searchParams.get('uploadId') || '';
  const partNumber = parseInt(url.searchParams.get('partNumber') || '0', 10);

  if (!key || !uploadId || !partNumber) return jsonResponse({ error: '缺少分片参数' }, 400);
  if (isInternalKey(key)) return jsonResponse({ error: 'Forbidden' }, 403);
  if (!request.body) return jsonResponse({ error: 'No body' }, 400);

  const sidecar = await loadMpuSidecar(env, uploadId);
  const bucket = await dataBucketFor(env, sidecar ? sidecar.src : R2_SOURCE_ID);
  const mpu = bucket.resumeMultipartUpload(key, uploadId);
  const part = await mpu.uploadPart(partNumber, request.body);
  const size = parseInt(request.headers.get('Content-Length') || '0', 10) || 0;
  await saveMpuPart(env, uploadId, part.partNumber, part.etag, size);

  return jsonResponse({ success: true, etag: part.etag, partNumber: part.partNumber });
}

// 断点续传：客户端拿 uploadId 来问「已经传了哪些片」
export async function handleMultipartStatus(env, url) {
  const uploadId = (url.searchParams.get('uploadId') || '').trim();
  if (!uploadId) return jsonResponse({ error: '缺少 uploadId' }, 400);

  const sidecar = await loadMpuSidecar(env, uploadId);
  if (!sidecar) return jsonResponse({ error: '上传会话不存在或已完成', code: 'MPU_GONE' }, 404);

  const parts = await loadMpuParts(env, uploadId);
  return jsonResponse({
    success: true,
    key: sidecar.key,
    src: sidecar.src,
    parts: parts
  }, 200, { 'Cache-Control': 'no-store' });
}

// 一个 uploadId 对应一个目标源；多源上传时客户端对每个 target 各调一次 complete。
export async function handleMultipartComplete(request, env, session) {
  const body = await request.json().catch(function() { return {}; });
  const key = (body.key || '').trim();
  const uploadId = (body.uploadId || '').trim();
  const parts = body.parts || [];

  if (!key || !uploadId || parts.length === 0) return jsonResponse({ error: '缺少完成参数' }, 400);
  if (isInternalKey(key)) return jsonResponse({ error: 'Forbidden' }, 403);

  const sidecar = await loadMpuSidecar(env, uploadId);
  const src = sidecar ? sidecar.src : R2_SOURCE_ID;
  const bucket = await dataBucketFor(env, src);
  const mpu = bucket.resumeMultipartUpload(key, uploadId);
  await mpu.complete(parts);

  // 分片上传每片的 Content-Length 只是这一片的大小，合并后要 head 一次才知道总大小。
  // （之前这里写死 0，导致 files.size 对分片上传永远是 0）
  let objectSize = 0;
  try {
    const obj = await bucket.head(key);
    if (obj) objectSize = obj.size || 0;
  } catch (e) { /* 量不到就记 0，不影响文件本身 */ }

  await upsertFileMeta(env, key, {
    owner: session.username,
    published: session.role === 'admin',
    uploaded: new Date().toISOString(),
    src: src
  }, objectSize);

  if (objectSize > 0) {
    try {
      const store = await loadStorageMeta(env);
      addStorageBytes(store, src, objectSize);
      await saveStorageMeta(env, store);
    } catch (e) { /* 统计失败不影响上传结果 */ }
  }

  await deleteMpuSidecar(env, uploadId);
  await deleteMpuParts(env, uploadId);

  return jsonResponse({ success: true, key: key, src: src });
}

export async function handleMultipartAbort(request, env, session) {
  const body = await request.json().catch(function() { return {}; });
  const key = (body.key || '').trim();
  const uploadId = (body.uploadId || '').trim();

  if (!key || !uploadId) return jsonResponse({ error: '缺少参数' }, 400);
  if (isInternalKey(key)) return jsonResponse({ error: 'Forbidden' }, 403);

  const sidecar = await loadMpuSidecar(env, uploadId);
  const bucket = await dataBucketFor(env, sidecar ? sidecar.src : R2_SOURCE_ID);
  const mpu = bucket.resumeMultipartUpload(key, uploadId);
  await mpu.abort();
  await deleteMpuSidecar(env, uploadId);
  await deleteMpuParts(env, uploadId);

  return jsonResponse({ success: true });
}

// 下载文件（?src= 指定从哪个源读；不带则按记录自动选）
export async function handleDownload(request, env, path, session) {
  const key = decodeURIComponent(path.replace('/api/file/', ''));
  if (!key) return jsonResponse({ error: 'Invalid path' }, 400);

  const url = new URL(request.url);
  const wanted = await resolveRequestedSource(env, url);
  const askedSrc = url.searchParams.get('src') || '';
  const src = askedSrc && pickSource(wanted.settings, askedSrc) ? askedSrc : '';

  // 检查访问权限（单行查，O(1)）
  const entry = await getFileMeta(env, key, src || undefined);
  if (!canAccessEntry(entry, session.username, session.role)) {
    return jsonResponse({ error: '无权访问此文件', code: 'FORBIDDEN' }, 403);
  }

  // 强制下载（可通过 ?inline=1 改为预览）
  const opts = { cacheControl: 'public, max-age=3600' };
  if (!url.searchParams.has('inline')) {
    opts.downloadName = key.split('/').pop();
  }
  if (src) opts.src = src;
  return serveR2Object(request, env, key, opts);
}

// 删除文件（管理员可删全部；普通用户仅可删自己上传的文件；文件夹仅管理员）
//
// 多源语义（固定、可预期）：
//   ?src=<id>  → 只删这个源上的那份（别的源上的同名副本不动）
//   不带 src   → 把这个 key 在**所有**源上的副本一起删掉（= 彻底删掉这个路径）
// 普通用户只删得掉自己拥有的副本：别的源上若被别人拥有，会跳过它（不越权）。
export async function handleDelete(request, env, path, session) {
  const key = decodeURIComponent(path.replace('/api/file/', ''));
  if (!key) return jsonResponse({ error: 'Invalid path' }, 400);

  if (isInternalKey(key)) {
    return jsonResponse({ error: '不能删除系统文件' }, 403);
  }

  // 文件夹删除仅管理员（文件夹内可能包含他人文件）
  if (key.endsWith('/') && session.role !== 'admin') {
    return jsonResponse({ error: '仅管理员可删除文件夹', code: 'FORBIDDEN' }, 403);
  }

  const url = new URL(request.url);
  const settings = await loadStorageSettings(env);
  const askedSrc = url.searchParams.get('src') || '';
  if (askedSrc && !pickSource(settings, askedSrc)) {
    return jsonResponse({ error: '存储源不存在' }, 404);
  }
  const srcs = askedSrc ? [askedSrc] : settings.sources.map(function(s) { return s.id; });
  const store = await loadStorageMeta(env);

  // ===== 文件夹：在每个源上按前缀递归删 =====
  if (key.endsWith('/')) {
    let deleted = 0;
    const touched = [];
    for (let i = 0; i < srcs.length; i++) {
      const id = srcs[i];
      let bucket;
      try { bucket = await dataBucketFor(env, id); } catch (e) { continue; }
      const removedKeys = [];
      let bytes = 0;
      let cursor = undefined;
      do {
        const listResult = await listData(env, { prefix: key, limit: 1000, cursor: cursor, src: id });
        const keys = [];
        for (let j = 0; j < listResult.objects.length; j++) {
          const o = listResult.objects[j];
          keys.push(o.key);
          removedKeys.push(o.key);
          bytes += o.size || 0;
        }
        if (keys.length) {
          await bucket.delete(keys);
          deleted += keys.length;
        }
        cursor = listResult.truncated ? listResult.cursor : undefined;
      } while (cursor);

      await bucket.delete(key);                     // 目录占位对象本身
      if (removedKeys.length) await deleteFileMeta(env, removedKeys, id);
      await deleteFileMeta(env, key, id);
      if (bytes) addStorageBytes(store, id, -bytes);
      touched.push(id);
    }
    await saveStorageMeta(env, store);
    return jsonResponse({ success: true, deleted: deleted + 1, srcs: touched });
  }

  // ===== 单文件：先看清每个源上有什么 =====
  const found = [];     // 存在副本的源
  const targets = [];   // 有权限删的副本
  for (let i = 0; i < srcs.length; i++) {
    const id = srcs[i];
    let bucket;
    try { bucket = await dataBucketFor(env, id); } catch (e) { continue; }
    let object = null;
    try { object = await bucket.get(key); } catch (e) { object = null; }
    if (!object) continue;
    found.push(id);
    const entry = await getFileMeta(env, key, id);
    if (session.role === 'admin' || (entry && entry.owner === session.username)) {
      targets.push({ src: id, bucket: bucket, size: object.size || 0 });
    }
  }

  if (!found.length) return jsonResponse({ error: 'File not found' }, 404);
  if (!targets.length) {
    return jsonResponse({ error: '只能删除自己上传的文件', code: 'FORBIDDEN' }, 403);
  }

  for (let i = 0; i < targets.length; i++) {
    const t = targets[i];
    await t.bucket.delete(key);
    addStorageBytes(store, t.src, -t.size);
    await deleteFileMeta(env, key, t.src);
  }
  await saveStorageMeta(env, store);
  return jsonResponse({
    success: true,
    deleted: 1,
    srcs: targets.map(function(t) { return t.src; }),
    // 有些源上有副本但没权限删 → 告诉前端还剩哪些，别让人以为删干净了
    skipped: found.filter(function(id) {
      return !targets.some(function(t) { return t.src === id; });
    })
  });
}

// 获取文件信息（校验访问权限；?src= 指定看哪个源）
export async function handleFileInfo(request, env, session) {
  const url = new URL(request.url);
  const key = url.searchParams.get('key') || '';
  if (!key) return jsonResponse({ error: 'Missing key parameter' }, 400);

  if (isInternalKey(key)) return jsonResponse({ error: 'Forbidden' }, 403);
  const askedSrc = url.searchParams.get('src') || '';
  const settings = await loadStorageSettings(env);
  if (askedSrc && !pickSource(settings, askedSrc)) {
    return jsonResponse({ error: '存储源不存在' }, 404);
  }
  const src = askedSrc || settings.viewSrc;

  const entry = await getFileMeta(env, key, src);
  if (!canAccessEntry(entry, session.username, session.role)) {
    // 这个源上没有记录时，别把「别的源上有」说出去
    return jsonResponse({ error: '无权访问此文件', code: 'FORBIDDEN' }, 403);
  }

  let object = null;
  try {
    const bucket = await dataBucketFor(env, src);
    object = await bucket.head(key);
  } catch (e) { object = null; }
  if (!object) return jsonResponse({ error: 'File not found' }, 404);

  const provider = storageProviderInfo(pickSource(settings, src));
  return jsonResponse({
    key: key,
    src: src,
    size: object.size,
    type: object.httpMetadata ? object.httpMetadata.contentType : 'unknown',
    etag: object.httpEtag,
    uploaded: object.uploaded,
    storageProvider: provider.key,
    storageLabel: provider.name
  });
}

// 创建文件夹
export async function handleMkdir(request, env) {
  const body = await request.json().catch(function() { return {}; });
  const rawName = body.name || '';
  const prefix = body.prefix || '';
  const wantedSrc = body.src || '';

  if (!rawName) return jsonResponse({ error: 'Folder name required' }, 400);

  const name = sanitizeFileName(rawName);
  if (!name) return jsonResponse({ error: '文件夹名包含非法字符' }, 400);

  const key = prefix ? prefix.replace(/\/$/, '') + '/' + name + '/' : name + '/';
  if (isInternalKey(key)) {
    return jsonResponse({ error: '不能在此路径创建文件夹' }, 403);
  }
  // 目录占位对象只写到当前显示（即将上传）的那个源；空目录靠占位对象显现
  let mkTargets;
  try { mkTargets = await uploadTargets(env, wantedSrc); }
  catch (e) { return jsonResponse({ error: e.message || '存储源不可用' }, 400); }
  for (let i = 0; i < mkTargets.length; i++) {
    await mkTargets[i].bucket.put(key, new Uint8Array(0), {
      httpMetadata: { contentType: 'application/x-directory' }
    });
  }

  return jsonResponse({ success: true, key: key });
}

// 重命名 / 移动（R2 无原生 rename，实现为 copy + delete）
// 文件：管理员或所有者；文件夹：仅管理员。
// 文件夹分批处理（每次 8 个对象，规避免费版 50 子请求/请求上限），
// 未完成时返回 done:false，前端带 cont:true 续调直到 done:true。
//
// 多源语义：每个副本**在自己的源内**搬（R2 的还留 R2、每个 S3 源各自原样），
// 这样移动不会悄悄改变数据的落点。body.src 可以只搬某一个源上的那份。
export async function handleMove(request, env, session) {
  const body = await request.json().catch(function() { return {}; });
  let oldKey = (body.oldKey || '').trim().replace(/^\/+/, '');
  let newKey = (body.newKey || '').trim().replace(/^\/+/, '');
  const isContinuation = body.cont === true;
  const settings = await loadStorageSettings(env);
  const askedSrc = String(body.src || '').trim();
  if (askedSrc && !pickSource(settings, askedSrc)) {
    return jsonResponse({ error: '存储源不存在' }, 404);
  }
  const srcs = askedSrc ? [askedSrc] : settings.sources.map(function(s) { return s.id; });

  if (!oldKey || !newKey) return jsonResponse({ error: '缺少 oldKey / newKey 参数' }, 400);
  if (isInternalKey(oldKey) || isInternalKey(newKey)) {
    return jsonResponse({ error: '不能操作系统文件' }, 403);
  }

  const isFolder = oldKey.endsWith('/');
  if (isFolder && !newKey.endsWith('/')) newKey += '/';
  if (oldKey === newKey) return jsonResponse({ error: '新旧路径相同' }, 400);
  if (!isFolder && newKey.endsWith('/')) {
    return jsonResponse({ error: '目标路径不能以 / 结尾' }, 400);
  }
  if (isFolder && newKey.startsWith(oldKey)) {
    return jsonResponse({ error: '不能移动到自身内部' }, 400);
  }

  // ===== 文件夹（仅管理员，分批） =====
  if (isFolder) {
    if (session.role !== 'admin') {
      return jsonResponse({ error: '仅管理员可重命名/移动文件夹', code: 'FORBIDDEN' }, 403);
    }
    // 首次调用检查目标位置是否已被占用（每个源都要看）
    if (!isContinuation) {
      for (let i = 0; i < srcs.length; i++) {
        let destCheck;
        try { destCheck = await listData(env, { prefix: newKey, limit: 1, src: srcs[i] }); }
        catch (e) { continue; }
        if ((destCheck.objects || []).length > 0) {
          return jsonResponse({ error: '目标位置已存在同名文件夹' }, 409);
        }
      }
    }

    // 第一轮只处理「第一个还有对象的源」的一小批；done:false 让前端续调。
    // 每轮搬完就把那批对象删掉，所以下一轮会自然落到下一个源，直到所有源都空。
    let movedCount = 0;
    let moreWork = false;
    for (let i = 0; i < srcs.length; i++) {
      const id = srcs[i];
      let bucket;
      try { bucket = await dataBucketFor(env, id); } catch (e) { continue; }
      let listResult;
      try { listResult = await listData(env, { prefix: oldKey, limit: 8, src: id }); }
      catch (e) { continue; }
      const objects = listResult.objects || [];
      if (!objects.length) continue;

      const movedKeys = [];
      for (let j = 0; j < objects.length; j++) {
        const srcKey = objects[j].key;
        const destKey = newKey + srcKey.slice(oldKey.length);
        const obj = await bucket.get(srcKey);
        if (!obj) continue;
        await bucket.put(destKey, obj.body, { httpMetadata: obj.httpMetadata });
        await renameFileMeta(env, srcKey, destKey, id);
        movedKeys.push(srcKey);
      }
      if (movedKeys.length) await bucket.delete(movedKeys);
      movedCount += movedKeys.length;
      if (listResult.truncated) moreWork = true;
      break;                                     // 这一轮只动一个源，避免单请求子请求超限
    }

    if (moreWork) {
      return jsonResponse({ success: true, done: false, moved: movedCount });
    }
    // 所有源都空了 → 清掉目录占位对象，并修分享链接
    for (let i = 0; i < srcs.length; i++) {
      try {
        const b = await dataBucketFor(env, srcs[i]);
        await b.delete(oldKey);
      } catch (e) { /* 没有占位对象就算了 */ }
    }
    await fixupSharesForMove(env, oldKey, newKey, true);
    return jsonResponse({ success: true, done: true, moved: movedCount });
  }

  // ===== 单文件：每个副本在自己的源内搬 =====
  const found = [];
  for (let i = 0; i < srcs.length; i++) {
    const id = srcs[i];
    let bucket;
    try { bucket = await dataBucketFor(env, id); } catch (e) { continue; }
    let object = null;
    try { object = await bucket.get(oldKey); } catch (e) { object = null; }
    if (!object) continue;
    const entry = await getFileMeta(env, oldKey, id);
    found.push({ src: id, bucket: bucket, object: object, entry: entry });
  }
  if (!found.length) return jsonResponse({ error: '文件不存在' }, 404);

  // 普通用户：每个副本都得是自己的（否则拒绝，避免越权搬别人的文件）
  if (session.role !== 'admin') {
    for (let i = 0; i < found.length; i++) {
      if (!found[i].entry || found[i].entry.owner !== session.username) {
        return jsonResponse({ error: '只能重命名/移动自己上传的文件', code: 'FORBIDDEN' }, 403);
      }
    }
  }

  // 目标位置占用检查（只看要动的那些源）
  for (let i = 0; i < found.length; i++) {
    let existing = null;
    try { existing = await found[i].bucket.head(newKey); } catch (e) { existing = null; }
    if (existing) return jsonResponse({ error: '目标位置已存在同名文件' }, 409);
  }

  const movedSrcs = [];
  for (let i = 0; i < found.length; i++) {
    const item = found[i];
    await item.bucket.put(newKey, item.object.body, { httpMetadata: item.object.httpMetadata });
    await item.bucket.delete(oldKey);
    await renameFileMeta(env, oldKey, newKey, item.src);
    movedSrcs.push(item.src);
  }
  await fixupSharesForMove(env, oldKey, newKey, false);

  return jsonResponse({
    success: true, done: true, oldKey: oldKey, newKey: newKey, srcs: movedSrcs
  });
}

// 跨源投递（仅管理员）：把一个存储源上的文件在服务端直接复制到另一个源，不经过用户设备。
// body: { key, from, to, move? }  move=false/缺省 → 保留来源副本；move=true → 复制成功后删除来源副本。
// 只支持单个文件（folder 需要递归、分批和断点续传，不在本接口范围内）。
export async function handleDeliverFile(request, env, session) {
  if (!session || session.role !== 'admin') {
    return jsonResponse({ error: '仅管理员可跨源投递文件', code: 'FORBIDDEN' }, 403);
  }
  const body = await request.json().catch(function() { return {}; });
  const key = String(body.key || '').trim();
  const from = String(body.from || '').trim();
  const to = String(body.to || '').trim();
  const move = body.move === true;

  if (!key) return jsonResponse({ error: '缺少文件路径' }, 400);
  if (key.endsWith('/')) return jsonResponse({ error: '跨源投递目前只支持单个文件，不支持文件夹' }, 400);
  if (isInternalKey(key)) return jsonResponse({ error: '不能操作系统文件' }, 403);
  if (!from || !to) return jsonResponse({ error: '请选择来源存储源和目标存储源' }, 400);
  if (from === to) return jsonResponse({ error: '来源与目标不能是同一个存储源' }, 400);

  const settings = await loadStorageSettings(env);
  const fromSource = pickSource(settings, from);
  const toSource = pickSource(settings, to);
  if (!fromSource) return jsonResponse({ error: '来源存储源不存在' }, 404);
  if (!toSource) return jsonResponse({ error: '目标存储源不存在' }, 404);

  let fromBucket, toBucket;
  try {
    fromBucket = await dataBucketFor(env, from);
    toBucket = await dataBucketFor(env, to);
  } catch (e) {
    return jsonResponse({ error: '存储源不可用：' + ((e && e.message) || '配置不完整') }, 400);
  }

  // 目标源已有同名文件时不覆盖（把选择权留给管理员）
  let existing = null;
  try { existing = await toBucket.head(key); } catch (e) { existing = null; }
  if (existing) return jsonResponse({ error: '目标存储源已存在同名文件，未覆盖', code: 'TARGET_EXISTS' }, 409);

  let object = null;
  try { object = await fromBucket.get(key); } catch (e) { object = null; }
  if (!object) return jsonResponse({ error: '来源存储源上没有这个文件' }, 404);

  const sourceMeta = await getFileMeta(env, key, from);
  const size = Number(object.size != null ? object.size : ((sourceMeta && sourceMeta.size) || 0)) || 0;
  try {
    const putOptions = { httpMetadata: object.httpMetadata || {} };
    // S3 PutObject 不接受无长度的普通 chunked 流；目标为 S3 时把来源大小（含 0 字节）作为 Content-Length 签进去。
    if (toBucket.kind === 's3') putOptions.contentLength = size;
    await toBucket.put(key, object.body, putOptions);
  } catch (e) {
    return jsonResponse({ error: '写入目标存储源失败：' + ((e && e.message) || '未知错误') }, 502);
  }

  const now = new Date().toISOString();
  await upsertFileMeta(env, key, {
    owner: (sourceMeta && sourceMeta.owner) || '',
    published: !!(sourceMeta && sourceMeta.published),
    uploaded: (sourceMeta && sourceMeta.uploaded) || now,
    src: to
  }, size);

  const store = await loadStorageMeta(env);
  addStorageBytes(store, to, size);

  if (move) {
    try { await fromBucket.delete(key); } catch (e) {
      await saveStorageMeta(env, store);
      return jsonResponse({ error: '已复制到目标源，但删除来源副本失败：' + ((e && e.message) || '未知错误') + '；可稍后到来源源手动删除', partial: true }, 502);
    }
    await deleteFileMeta(env, key, from);
    addStorageBytes(store, from, -size);
    await reassignSharesSource(env, key, from, to);
  }
  await saveStorageMeta(env, store);

  return jsonResponse({
    success: true,
    key: key,
    from: from,
    to: to,
    move: move,
    size: size,
    storageProvider: storageProviderInfo(toSource).key,
    storageLabel: storageProviderInfo(toSource).name
  });
}
