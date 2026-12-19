// Fireank Drive — 管理员 API：用户与文件管理 / 设置面板 / 存储源设置
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { BUILD, jsonResponse } from './util.js';
import { hashPassword } from './crypto.js';
import { R2_SOURCE_ID, newS3SourceId, pickSource, sourceUsable, publicSource, sealSecret } from './storage-config.js';
import { db, loadUsers, saveUsers, FILE_META_COLS, getFileMeta, setFilePublished, loadStorageMeta, loadStorageSettings, saveStorageSettings } from './db.js';
import { adminSecurityInfo } from './auth.js';
import { resolveS3Config, s3Backend } from './s3.js';
import { loadAppearance } from './appearance.js';
import { loadWebdavSettings, webdavPublic } from './webdav.js';

// ============ Admin API ============

export async function handleListUsers(env) {
  const users = await loadUsers(env);
  // 不返回密码哈希
  const safe = users.map(function(u) {
    return {
      username: u.username,
      role: u.role || 'user',
      created: u.created || ''
    };
  });
  return jsonResponse({ users: safe });
}

export async function handleAddUser(request, env) {
  const body = await request.json().catch(function() { return {}; });
  const username = (body.username || '').trim();
  const password = body.password || '';

  if (!username || !password) {
    return jsonResponse({ error: '用户名和密码不能为空' }, 400);
  }
  if (username === 'admin') {
    return jsonResponse({ error: '不能创建名为 admin 的用户' }, 400);
  }
  if (username.length < 1 || username.length > 50) {
    return jsonResponse({ error: '用户名长度须在 1-50 之间' }, 400);
  }
  if (password.length < 4) {
    return jsonResponse({ error: '密码至少需要 4 位' }, 400);
  }

  const users = await loadUsers(env);
  const exists = users.find(function(u) { return u.username === username; });
  if (exists) {
    return jsonResponse({ error: '用户 ' + username + ' 已存在' }, 409);
  }

  const hashed = await hashPassword(password);
  users.push({
    username: username,
    passwordHash: hashed.hash,
    passwordSalt: hashed.salt,
    role: 'user',
    created: new Date().toISOString()
  });

  await saveUsers(env, users);
  return jsonResponse({ success: true, username: username });
}

export async function handleDeleteUser(request, env) {
  const body = await request.json().catch(function() { return {}; });
  const username = (body.username || '').trim();

  if (!username) {
    return jsonResponse({ error: '请指定要删除的用户名' }, 400);
  }
  if (username === 'admin') {
    return jsonResponse({ error: '不能删除管理员账户' }, 400);
  }

  const users = await loadUsers(env);
  const idx = users.findIndex(function(u) { return u.username === username; });
  if (idx === -1) {
    return jsonResponse({ error: '用户不存在' }, 404);
  }

  users.splice(idx, 1);
  await saveUsers(env, users);
  return jsonResponse({ success: true, username: username });
}

// 管理员：列出所有文件（含元数据）。
// 按 (key, src) 逐行列：同一个路径在多个源上各有副本，两行都要看得到。
export async function handleAdminListFiles(env) {
  const database = await db(env);
  const res = await database.prepare('SELECT ' + FILE_META_COLS + ' FROM files').all();
  const fileList = (res.results || []).map(function(r) {
    return {
      key: r.key,
      src: String(r.src || R2_SOURCE_ID),
      owner: r.owner || '',
      published: !!r.published,
      uploaded: r.uploaded || '',
      size: Number(r.size) || 0
    };
  });
  // 按上传时间倒序
  fileList.sort(function(a, b) { return String(b.uploaded).localeCompare(String(a.uploaded)); });
  return jsonResponse({ files: fileList });
}

// 管理员：切换文件公开状态
export async function handleAdminPublishFile(request, env) {
  const body = await request.json().catch(function() { return {}; });
  const key = (body.key || '').trim();
  const published = body.published === true;

  if (!key) return jsonResponse({ error: '请指定文件路径' }, 400);

  const existing = await getFileMeta(env, key);
  if (!existing) {
    return jsonResponse({ error: '文件元数据不存在' }, 404);
  }

  await setFilePublished(env, key, published);
  return jsonResponse({ success: true, key: key, published: published });
}

// ============ 设置面板 API（仅管理员） ============

// 每个存储源上「有多少条文件记录、占多少字节」——直接按 files.src 聚合，
// 比列桶更准（列桶连没登记的孤儿对象也会算进去）。
export async function storageSourceStats(env) {
  const database = await db(env);
  const map = {};
  try {
    const res = await database.prepare(
      'SELECT src, COUNT(*) AS files, COALESCE(SUM(size), 0) AS bytes FROM files GROUP BY src'
    ).all();
    for (const r of (res.results || [])) {
      map[String(r.src || R2_SOURCE_ID)] = { files: Number(r.files) || 0, bytes: Number(r.bytes) || 0 };
    }
  } catch (e) { /* 统计失败不影响设置读取 */ }
  return map;
}

export async function handleGetSettings(env) {
  const settings = await loadStorageSettings(env);
  const store = await loadStorageMeta(env);
  const stats = await storageSourceStats(env);
  const sources = settings.sources.map(function(s) {
    return publicSource(s, Object.assign({ files: 0, bytes: 0 }, stats[s.id] || {}, {
      usable: sourceUsable(env, s),
      isTarget: settings.uploadTo.indexOf(s.id) >= 0,
      isView: settings.viewSrc === s.id
    }));
  });
  return jsonResponse({
    build: BUILD,
    storage: {
      sources: sources,
      uploadTo: settings.uploadTo,
      viewSrc: settings.viewSrc,
      r2Bound: !!env.MY_BUCKET,
      totalBytes: store.totalBytes || 0,
      localCounters: { r2Bytes: store.r2Bytes || 0, s3Bytes: store.s3Bytes || 0 }
    },
    appearance: await loadAppearance(env),
    webdav: webdavPublic(await loadWebdavSettings(env)),
    security: await adminSecurityInfo(env)
  });
}

// 校验 + 合并一个 S3 源的字段。
// 成功 { ok:true, source, created }；失败 { ok:false, status, error }（调用方直接回这个错）。
export async function buildS3SourceFromBody(env, settings, body) {
  const srcId = String(body.id || '').trim();
  let target = null;
  if (srcId) {
    target = pickSource(settings, srcId);
    if (!target) return { ok: false, status: 404, error: '存储源不存在' };
    if (target.type === 'r2') return { ok: false, status: 400, error: 'R2 是内置源，不能修改' };
  }

  const endpoint = String(body.endpoint || '').trim().replace(/\/+$/, '');
  const region = String(body.region || '').trim() || 'auto';
  const bucket = String(body.bucket || '').trim();
  const accessKeyIdInput = String(body.accessKeyId || '').trim();
  const secretAccessKey = String(body.secretAccessKey || '').trim();
  const pathStyle = body.pathStyle !== false;
  const name = String(body.name || '').trim().slice(0, 40);

  if (!/^https:\/\/[^\s?#]+$/i.test(endpoint)) {
    return { ok: false, status: 400, error: 'Endpoint 必须是 https:// 开头的地址（不能带查询串）' };
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,254}$/.test(bucket)) {
    return { ok: false, status: 400, error: '桶名不合法' };
  }
  // 面板回显的是打码值，输入框留空表示「沿用已保存的 Access Key / Secret」
  const accessKeyId = accessKeyIdInput || (target && target.accessKeyId) || '';
  if (!accessKeyId) return { ok: false, status: 400, error: '请填写 Access Key ID' };
  let sealed = (target && target.secret) ? target.secret : null;
  if (secretAccessKey) sealed = await sealSecret(env, secretAccessKey);
  if (!sealed) return { ok: false, status: 400, error: '第一次保存需要填写 Secret Access Key' };

  return {
    ok: true,
    created: !target,
    source: {
      id: target ? target.id : newS3SourceId(),
      type: 's3',
      name: name || (target && target.name) || ('S3 · ' + bucket),
      endpoint: endpoint,
      region: region,
      bucket: bucket,
      accessKeyId: accessKeyId,
      secret: sealed,
      pathStyle: pathStyle,
      updatedAt: new Date().toISOString()
    }
  };
}

// action: save-source —— 新增或编辑一个 S3 源。**不会**改 uploadTo（「保存配置」≠「切写入源」）
export async function storageSaveSource(env, settings, body) {
  const built = await buildS3SourceFromBody(env, settings, body);
  if (!built.ok) return jsonResponse({ error: built.error }, built.status);
  const next = {
    sources: built.created
      ? settings.sources.concat([built.source])
      : settings.sources.map(function(s) { return s.id === built.source.id ? built.source : s; }),
    uploadTo: settings.uploadTo.slice(),
    viewSrc: settings.viewSrc
  };
  const saved = await saveStorageSettings(env, next);
  return jsonResponse({
    success: true,
    created: built.created,
    source: publicSource(built.source, { usable: sourceUsable(env, built.source) }),
    uploadTo: saved.uploadTo,
    viewSrc: saved.viewSrc
  });
}

// action: delete-source —— 删源。R2 不可删。
// 该源上的文件记录与字节都**保留**（不制造数据丢失），只是界面不再列出；orphanFiles 告知数量。
export async function storageDeleteSource(env, settings, body) {
  const id = String(body.id || '').trim();
  if (!id || id === R2_SOURCE_ID) return jsonResponse({ error: 'R2 是内置源，不能删除' }, 400);
  const target = pickSource(settings, id);
  if (!target) return jsonResponse({ error: '存储源不存在' }, 404);

  const next = {
    sources: settings.sources.filter(function(s) { return s.id !== id; }),
    uploadTo: settings.uploadTo.filter(function(x) { return x !== id; }),
    viewSrc: settings.viewSrc === id ? R2_SOURCE_ID : settings.viewSrc
  };
  if (!next.uploadTo.length) next.uploadTo = [R2_SOURCE_ID];
  const saved = await saveStorageSettings(env, next);

  let orphanFiles = 0;
  try {
    const database = await db(env);
    const row = await database.prepare('SELECT COUNT(*) AS n FROM files WHERE src = ?').bind(id).first();
    orphanFiles = Number(row && row.n) || 0;
  } catch (e) { orphanFiles = 0; }

  return jsonResponse({
    success: true,
    deleted: id,
    orphanFiles: orphanFiles,
    uploadTo: saved.uploadTo,
    viewSrc: saved.viewSrc
  });
}

// action: set-targets —— 改「上传写哪些源」
export async function storageSetTargets(env, settings, body) {
  if (!Array.isArray(body.uploadTo)) return jsonResponse({ error: '缺少 uploadTo 列表' }, 400);
  const ids = [];
  for (let i = 0; i < body.uploadTo.length; i++) {
    const id = String(body.uploadTo[i] || '');
    const s = pickSource(settings, id);
    if (!s) return jsonResponse({ error: '存储源 ' + id + ' 不存在' }, 400);
    if (ids.indexOf(id) < 0) ids.push(id);
  }
  if (!ids.length) return jsonResponse({ error: '至少要选一个上传目标' }, 400);
  const saved = await saveStorageSettings(env, {
    sources: settings.sources, uploadTo: ids, viewSrc: settings.viewSrc
  });
  return jsonResponse({ success: true, uploadTo: saved.uploadTo, viewSrc: saved.viewSrc });
}

// action: set-view —— 改「列表默认显示哪个源」
export async function storageSetView(env, settings, body) {
  const id = String(body.id || body.src || '').trim();
  const target = pickSource(settings, id);
  if (!target) return jsonResponse({ error: '存储源不存在' }, 404);
  const saved = await saveStorageSettings(env, {
    sources: settings.sources, uploadTo: settings.uploadTo, viewSrc: id
  });
  return jsonResponse({ success: true, viewSrc: saved.viewSrc, uploadTo: saved.uploadTo });
}

// 老形状兼容：{ source:'r2'|'s3', endpoint, region, bucket, accessKeyId, secretAccessKey, pathStyle }
// 「保存 S3 配置」与「把新上传切到 S3」是两件事，这里保持旧语义：
//   - 填了任一 S3 字段 → 存/更新那个 S3 源
//   - source='s3' → 上传目标切成该 S3 源；source='r2' → 上传目标回到 R2
export async function storageLegacySave(env, settings, body) {
  const wantsS3 = body.source === 's3';
  const endpoint = String(body.endpoint || '').trim().replace(/\/+$/, '');
  const bucket = String(body.bucket || '').trim();
  const touchedS3 = !!(endpoint || bucket ||
    String(body.accessKeyId || '').trim() || String(body.secretAccessKey || '').trim());
  const s3List = settings.sources.filter(function(s) { return s.type === 's3'; });

  if (!touchedS3 && wantsS3 && !s3List.length) {
    return jsonResponse({ error: '首次接入 S3 需要填写 Endpoint / 桶名 / Access Key / Secret' }, 400);
  }

  let sources = settings.sources.slice();
  let uploadTo = settings.uploadTo.slice();
  let viewSrc = settings.viewSrc;
  let activeS3 = s3List.length ? s3List[0] : null;

  if (touchedS3) {
    const built = await buildS3SourceFromBody(env, settings, Object.assign({}, body, {
      id: activeS3 ? activeS3.id : ''
    }));
    if (!built.ok) return jsonResponse({ error: built.error }, built.status);
    activeS3 = built.source;
    sources = built.created
      ? sources.concat([activeS3])
      : sources.map(function(s) { return s.id === activeS3.id ? activeS3 : s; });
  }

  // viewSrc 跟写入目标保持一致：老调用方说 source='r2' 就是「我在用 R2」，
  // 那列表/WebDAV 也该看 R2；只有 source='s3' 才把视图切到那个 S3 源。
  if (wantsS3) {
    if (!activeS3) return jsonResponse({ error: '尚未配置 S3 存储源' }, 400);
    uploadTo = [activeS3.id];
    viewSrc = activeS3.id;
  } else {
    uploadTo = [R2_SOURCE_ID];
    viewSrc = R2_SOURCE_ID;
  }

  const saved = await saveStorageSettings(env, { sources: sources, uploadTo: uploadTo, viewSrc: viewSrc });
  return jsonResponse({
    success: true,
    source: saved.uploadTo[0] === R2_SOURCE_ID ? 'r2' : 's3',
    s3Configured: saved.sources.some(function(s) { return s.type === 's3'; }),
    uploadTo: saved.uploadTo,
    viewSrc: saved.viewSrc,
    sources: saved.sources.map(function(s) { return publicSource(s); })
  });
}

export async function handleSaveStorage(request, env) {
  const body = await request.json().catch(function() { return {}; });
  const settings = await loadStorageSettings(env);
  const action = String(body.action || '').trim();

  if (action === 'save-source') return await storageSaveSource(env, settings, body);
  if (action === 'delete-source') return await storageDeleteSource(env, settings, body);
  if (action === 'set-targets') return await storageSetTargets(env, settings, body);
  if (action === 'set-view') return await storageSetView(env, settings, body);
  // 没带 action → 老调用方，按旧语义处理
  return await storageLegacySave(env, settings, body);
}

// 连通性测试：优先用请求里带的配置（未保存也能测），缺的字段回落到已保存的那个源。
// body.id 指定测哪个已保存的源（编辑框里测「老密钥还通不通」也靠它）。
export async function buildTestS3Config(env, body) {
  const settings = await loadStorageSettings(env);
  const srcId = String((body && body.id) || '').trim();
  let savedSource = null;
  if (srcId) {
    const s = pickSource(settings, srcId);
    if (s && s.type === 's3') savedSource = s;
  } else {
    savedSource = settings.sources.filter(function(s) { return s.type === 's3'; })[0] || null;
  }
  let savedCfg = null;
  if (savedSource) {
    try { savedCfg = await resolveS3Config(env, savedSource); } catch (e) { savedCfg = null; }
  }
  const pick = function(field) {
    const v = body && body[field] !== undefined ? String(body[field]).trim() : '';
    if (v) return v;
    return savedCfg ? savedCfg[field] : '';
  };
  const secret = (body && String(body.secretAccessKey || '').trim()) ||
    (savedCfg ? savedCfg.secretAccessKey : '');
  if (!secret) throw new Error('请先填写 Secret Access Key');
  const cfg = {
    endpoint: String(pick('endpoint')).replace(/\/+$/, ''),
    region: String(pick('region') || 'auto'),
    bucket: String(pick('bucket')),
    accessKeyId: String(pick('accessKeyId')),
    secretAccessKey: secret,
    pathStyle: (body && body.pathStyle !== undefined)
      ? body.pathStyle !== false
      : (savedCfg ? savedCfg.pathStyle : true)
  };
  if (!/^https:\/\/[^\s?#]+$/i.test(cfg.endpoint)) throw new Error('Endpoint 必须是 https:// 开头');
  if (!cfg.bucket) throw new Error('请填写桶名');
  if (!cfg.accessKeyId) throw new Error('请填写 Access Key ID');
  return cfg;
}

export async function handleTestStorage(request, env) {
  const body = await request.json().catch(function() { return {}; });
  const started = Date.now();
  try {
    const cfg = await buildTestS3Config(env, body);
    const backend = s3Backend(cfg);
    const res = await backend.list({ prefix: '', limit: 1 });
    return jsonResponse({
      ok: true,
      latencyMs: Date.now() - started,
      message: '连接成功：可读取桶 ' + cfg.bucket + '（本次列出 ' + res.objects.length + ' 个对象）'
    });
  } catch (e) {
    return jsonResponse({
      ok: false,
      latencyMs: Date.now() - started,
      error: (e && e.message) || String(e)
    });
  }
}
