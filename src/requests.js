// Fireank Drive — 文件请求（Request Files）：创建 / 列表 / 删除 / 信息 / 公开上传
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { REQUEST_MAX_BYTES, isInternalKey, jsonResponse, normalizeCustomId, sanitizeSegment, formatBytes } from './util.js';
import { R2_SOURCE_ID, pickSource } from './storage-config.js';
import { db, upsertFileMeta, loadStorageMeta, addStorageBytes, saveStorageMeta, loadRequest, saveRequest, deleteRequest, loadStorageSettings } from './db.js';
import { uploadTargets } from './storage.js';

// ============ 文件请求（OneDrive 风格 Request Files） ============
// 创建请求 → 生成链接 → 任何人在链接页免登录上传文件到创建者指定的目录。
// 请求 ID 用完整 UUID（128bit）：这是写操作端点，不能用分享链接那种 8 位短 ID。

export function generateRequestId() {
  return crypto.randomUUID().replace(/-/g, '');
}

export function requestExpired(req) {
  return req.expiresAt && new Date(req.expiresAt) < new Date();
}

// POST /api/request（需登录）
export async function handleCreateRequest(request, env, session) {
  const body = await request.json().catch(function() { return {}; });
  const title = (body.title || '').trim().slice(0, 100);
  let targetPrefix = (body.targetPrefix || '').trim().replace(/^\/+/, '');
  const expireHours = parseInt(body.expireHours) || 0;

  // 目录路径规范化：允许空（根目录）；必须以 / 结尾
  if (targetPrefix && !targetPrefix.endsWith('/')) targetPrefix += '/';
  if (/[\\:*?"<>|]/.test(targetPrefix) || targetPrefix.includes('..')) {
    return jsonResponse({ error: '目标目录包含非法字符' }, 400);
  }
  if (isInternalKey(targetPrefix + 'x')) {
    return jsonResponse({ error: '不能使用系统目录作为目标' }, 403);
  }

  // 自定义链接（可选），规则同分享
  const customReq = normalizeCustomId(body.customId);
  if (customReq.error) return jsonResponse({ error: customReq.error }, 400);
  if (customReq.id && await loadRequest(env, customReq.id)) {
    return jsonResponse({ error: '这个链接名已被占用，换一个', code: 'ID_TAKEN' }, 409);
  }

  const id = customReq.id || generateRequestId();
  const now = new Date();
  const reqSettings = await loadStorageSettings(env);
  const askedSrc = String(body.src || '').trim();
  if (askedSrc && !pickSource(reqSettings, askedSrc)) {
    return jsonResponse({ error: '存储源不存在' }, 400);
  }
  const reqSrc = askedSrc || reqSettings.viewSrc || R2_SOURCE_ID;
  const reqData = {
    id: id,
    title: title,
    targetPrefix: targetPrefix,
    createdBy: session.username,
    created: now.toISOString(),
    expiresAt: expireHours > 0 ? new Date(now.getTime() + expireHours * 3600000).toISOString() : null,
    expireHours: expireHours,
    fileCount: 0,
    bytesUsed: 0,
    // 记下创建时主页显示的存储源；之后别人提交到这个请求，都写到这个源
    src: reqSrc
  };

  await saveRequest(env, id, reqData);
  return jsonResponse({
    success: true,
    id: id,
    url: '/r/' + id,
    expiresAt: reqData.expiresAt
  });
}

// GET /api/requests（需登录；admin 看全部，其他看自己创建的）
export async function handleListRequests(env, session) {
  const database = await db(env);
  const sql = 'SELECT * FROM requests';
  const stmt = session.role === 'admin'
    ? database.prepare(sql + ' ORDER BY created DESC LIMIT 200')
    : database.prepare(sql + ' WHERE created_by = ? ORDER BY created DESC LIMIT 200');
  const res = await (session.role === 'admin' ? stmt : stmt.bind(session.username)).all();
  const requests = (res.results || []).map(function(r) {
    return {
      id: r.id,
      title: r.title,
      targetPrefix: r.target_prefix,
      createdBy: r.created_by,
      created: r.created,
      expiresAt: r.expires_at,
      fileCount: Number(r.file_count) || 0,
      bytesUsed: Number(r.bytes_used) || 0,
      limitBytes: REQUEST_MAX_BYTES,
      url: '/r/' + r.id
    };
  });
  return jsonResponse({ requests: requests });
}

// DELETE /api/request/<id>（创建者或 admin）
export async function handleDeleteRequestApi(env, path, session) {
  const id = path.replace('/api/request/', '').replace(/\/$/, '');
  if (!id) return jsonResponse({ error: '无效的请求ID' }, 400);
  const req = await loadRequest(env, id);
  if (!req) return jsonResponse({ error: '请求不存在' }, 404);
  if (session.role !== 'admin' && req.createdBy !== session.username) {
    return jsonResponse({ error: '只能删除自己创建的请求', code: 'FORBIDDEN' }, 403);
  }
  await deleteRequest(env, id);
  return jsonResponse({ success: true });
}

// GET /api/request/<id>/info（公开）
export async function handleRequestInfo(request, env, path) {
  const id = path.replace('/api/request/', '').replace('/info', '').replace(/\/$/, '');
  const req = await loadRequest(env, id);
  if (!req) return jsonResponse({ error: '文件请求不存在或已过期' }, 404);
  if (requestExpired(req)) return jsonResponse({ error: '文件请求已过期' }, 410);

  return jsonResponse({
    title: req.title,
    createdBy: req.createdBy,
    created: req.created,
    expiresAt: req.expiresAt,
    usedBytes: req.bytesUsed || 0,
    limitBytes: REQUEST_MAX_BYTES
  });
}

// POST /api/request/<id>/upload（公开）
export async function handleRequestUpload(request, env, path) {
  const id = path.replace('/api/request/', '').replace('/upload', '').replace(/\/$/, '');
  const req = await loadRequest(env, id);
  if (!req) return jsonResponse({ error: '文件请求不存在或已过期' }, 404);
  if (requestExpired(req)) return jsonResponse({ error: '文件请求已过期' }, 410);

  const formData = await request.formData().catch(function() { return null; });
  if (!formData) return jsonResponse({ error: '无效的表单数据' }, 400);

  const rawName = (formData.get('name') || '').trim();
  // 姓名可选：填了则落盘为「姓名_原文件名」；不填则保持原文件名不变（不加任何前缀）
  const namePrefix = rawName ? sanitizeSegment(rawName) + '_' : '';
  const files = formData.getAll('file');
  if (!files || files.length === 0) {
    return jsonResponse({ error: '没有选择文件' }, 400);
  }

  // req.bytesUsed 只在 await 之前读：await 期间可能有并发的其它提交已经把用量写进去
  const usedBytes = req.bytesUsed || 0;
  let incomingBytes = 0;
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (f && f.size) incomingBytes += f.size;
  }
  if (usedBytes + incomingBytes > REQUEST_MAX_BYTES) {
    return jsonResponse({
      error: '超出该链接的上传总量上限：上限 ' + formatBytes(REQUEST_MAX_BYTES) + '，' +
             '已用 ' + formatBytes(usedBytes) + '，本次提交 ' + formatBytes(incomingBytes),
      code: 'REQUEST_QUOTA_EXCEEDED',
      limitBytes: REQUEST_MAX_BYTES,
      usedBytes: usedBytes
    }, 413);
  }

  const store = await loadStorageMeta(env);
  // 上传写请求创建时选定的那个源（客户端无需、也无法在公开页切换存储源）
  let targets;
  try { targets = await uploadTargets(env, req.src); }
  catch (e) { return jsonResponse({ error: e.message || '目标存储源不可用' }, 400); }
  const uploaded = [];
  let addedBytes = 0;

  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    // 不跳过 f.name 为空的对象——否则下面会 continue 掉它，导致 addedBytes 与实际落盘的字节数不一致
    addedBytes += (f && f.size) || 0;
    const base = sanitizeSegment(f.name);
    // 目标路径完全由请求创建者控制 + 上传者名/文件名都过 sanitizeSegment，防路径穿越
    let key = req.targetPrefix + namePrefix + base;
    // 重名处理：追加短时间戳后缀（任一目标上已存在就算重名）
    for (let t = 0; t < targets.length; t++) {
      let exists = null;
      try { exists = await targets[t].bucket.head(key); } catch (e) { exists = null; }
      if (!exists) continue;
      const dot = base.lastIndexOf('.');
      const stem = dot > 0 ? base.slice(0, dot) : base;
      const ext = dot > 0 ? base.slice(dot) : '';
      key = req.targetPrefix + namePrefix + stem + '-' + Date.now().toString(36).slice(-4) + ext;
      break;
    }
    if (isInternalKey(key)) continue;
    const bytes = await f.arrayBuffer();
    const wroteSrcs = [];
    for (let t = 0; t < targets.length; t++) {
      await targets[t].bucket.put(key, bytes, {
        httpMetadata: { contentType: f.type || 'application/octet-stream' }
      });
      // 文件归请求创建者所有；不自动公开（创建者稍后可手动公开）
      await upsertFileMeta(env, key, {
        owner: req.createdBy,
        published: false,
        uploaded: new Date().toISOString(),
        src: targets[t].src
      }, f.size);
      addStorageBytes(store, targets[t].src, f.size);
      wroteSrcs.push(targets[t].src);
    }
    // addedBytes 已在循环开头（任何可能 continue 的语句之前）累加，此处不再重复加，否则总用量会翻倍
    uploaded.push({ name: key.split('/').pop(), size: f.size, src: wroteSrcs[0], srcs: wroteSrcs });
  }

  if (uploaded.length > 0) {
    req.fileCount = (req.fileCount || 0) + uploaded.length;
    // 累计用量只增不减：删除已收到的文件不会释放额度（防止"传满-删除-再传"绕过上限）
    // 注意：这里**不能**用 addedBytes。addedBytes 是在 await 之后累加的，而 await 之后 req 可能
    // 已被并发请求改写；只有 await 之前读到的 usedBytes + 本次核算出的 incomingBytes 才是可信的。
    // （历史 bug：这里曾写 addedBytes，当时 addedBytes 在 await 前累加 → 恒为 0，额度永远不累加）
    req.bytesUsed = usedBytes + incomingBytes;
    await saveStorageMeta(env, store);
    await saveRequest(env, id, req);
  }

  return jsonResponse({
    success: true,
    uploaded: uploaded,
    usedBytes: req.bytesUsed || usedBytes,
    limitBytes: REQUEST_MAX_BYTES
  });
}
