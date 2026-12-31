// Fireank Drive — WebDAV 挂载点（/dav）：Basic 鉴权与 PROPFIND / GET / PUT / MOVE / LOCK 等
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { isInternalKey, jsonResponse } from './util.js';
import { verifyPassword, hashPassword } from './crypto.js';
import { db, loadUsers, loadFileMeta, upsertFileMeta, deleteFileMeta, renameFileMeta, canAccessFile, loadStorageSettings, fixupSharesForMove } from './db.js';
import { verifyAdminPassword, getSession, checkLocked, recordFail } from './auth.js';
import { xmlEscape } from './s3.js';
import { dataBucketFor, listData, serveR2Object } from './storage.js';

// ============ WebDAV ============
// 挂载点 /dav。鉴权用 HTTP Basic（Windows 资源管理器 / macOS Finder / rclone / RaiDrive 都认），
// 也接受浏览器里已有的会话 Cookie。路径空间和网盘完全一致，文件夹以 / 结尾。
// 写操作刻意走网页端同一套底层函数（uploadTarget / upsertFileMeta / dataBucketFor / deleteFileMeta），
// 所以 WebDAV 传上来的文件在网页里立刻可见，反过来也一样——不存在第二套元数据。

export const DAV_ALLOW = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK';

export const DAV_MAX_CHILDREN = 2000;

 // 单次 PROPFIND 最多返回的条目，避免大目录把响应撑爆

export function davHeaders(extra) {
  const h = new Headers(extra || {});
  h.set('DAV', '1, 2');
  h.set('MS-Author-Via', 'DAV');
  return h;
}

export function davEmpty(status, extra) {
  const h = davHeaders(extra);
  if (!h.has('Content-Type')) h.set('Content-Type', 'text/plain; charset=utf-8');
  // 204/205/304 必须是 null body，否则 Response 构造直接抛
  const nullBody = status === 204 || status === 205 || status === 304;
  return new Response(nullBody ? null : '', { status: status, headers: h });
}

export function davXmlResponse(body, status) {
  return new Response(body, {
    status: status || 200,
    headers: davHeaders({ 'Content-Type': 'application/xml; charset=utf-8' })
  });
}

export function davHttpDate(value) {
  const d = value instanceof Date ? value : new Date(value || Date.now());
  return isNaN(d.getTime()) ? new Date().toUTCString() : d.toUTCString();
}

// /dav/a%20b/c → "a b/c"（base 可自定义，如 /my-dav）；含 .. / . / NUL 的一律拒绝
export function davKeyOf(pathname, base) {
  var b = base || '/dav';
  var pn = String(pathname || '');
  var raw;
  if (pn === b) raw = '/';
  else if (pn.indexOf(b + '/') === 0) raw = pn.slice(b.length);
  else return null;
  let key = '';
  try { key = decodeURIComponent(raw); } catch (e) { return null; }
  key = key.replace(/^\/+/, '');
  const parts = key.split('/');
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i];
    if (!p) continue;
    if (p === '.' || p === '..') return null;
    if (p.indexOf('\u0000') >= 0) return null;
  }
  return key;
}

export function davHref(key, base) {
  const segs = String(key || '').split('/').map(function(s) { return encodeURIComponent(s); });
  return (base || '/dav') + '/' + segs.join('/');
}

export const DAV_MIME = {
  txt: 'text/plain', md: 'text/markdown', json: 'application/json', html: 'text/html', css: 'text/css',
  js: 'text/javascript', csv: 'text/csv', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', pdf: 'application/pdf',
  zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar', '7z': 'application/x-7z-compressed',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav',
  m4a: 'audio/mp4', ogg: 'audio/ogg', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};

export function davMime(key) {
  const m = String(key).toLowerCase().match(/\.([a-z0-9]+)$/);
  return (m && DAV_MIME[m[1]]) || 'application/octet-stream';
}

// Basic 鉴权：设置了自定义 WebDAV 用户名密码时只用它；否则 admin 走密码/哈希，普通用户走 users 表。
// 失败按主体 + IP 计数限速。cfg 由 handleWebdav 传入（含自定义凭据）。
export async function davAuthenticate(request, env, cfg) {
  const header = request.headers.get('Authorization') || '';
  if (header.slice(0, 6).toLowerCase() === 'basic ') {
    let decoded = '';
    try { decoded = atob(header.slice(6).trim()); } catch (e) { return null; }
    const sep = decoded.indexOf(':');
    if (sep < 0) return null;
    const username = decoded.slice(0, sep);
    const password = decoded.slice(sep + 1);
    if (!username) return null;

    const ip = request.headers.get('CF-Connecting-IP') || 'unknown';
    const lockKeys = ['_attempts/dav-user-' + username, '_attempts/dav-ip-' + ip];
    const locked = await checkLocked(env, lockKeys);
    if (locked && locked.locked) return { limited: true };

    let role = '';
    let ok = false;
    if (cfg && cfg.username && cfg.passwordHash) {
      // 自定义 WebDAV 凭据：只接受设置页里配置的这一个账号（管理员级权限）
      if (username === cfg.username) {
        ok = await verifyPassword(password, cfg.passwordHash, cfg.passwordSalt);
        role = 'admin';
      }
    } else if (username === 'admin') {
      ok = await verifyAdminPassword(env, password);
      role = 'admin';
    } else {
      const users = await loadUsers(env);
      for (let i = 0; i < users.length; i++) {
        if (users[i].username === username) {
          ok = await verifyPassword(password, users[i].passwordHash, users[i].passwordSalt);
          role = users[i].role || 'user';
          break;
        }
      }
    }
    if (!ok) {
      await recordFail(env, lockKeys, 8, 15 * 60 * 1000);
      return null;
    }
    return { username: username, role: role || 'user' };
  }

  const session = await getSession(request, env);
  if (session) return { username: session.username, role: session.role };
  return null;
}

// 锁：只用来满足 Windows / Office 的 LOCK 往返，不做精细互斥
export async function davActiveLockFor(env, key) {
  const database = await db(env);
  const rows = await database.prepare('SELECT token, path, owner, expires FROM dav_locks WHERE expires > ?').bind(Date.now()).all();
  const list = rows.results || [];
  for (let i = 0; i < list.length; i++) {
    const p = list[i].path;
    if (p === key) return list[i];
    if (p.endsWith('/') && key.indexOf(p) === 0) return list[i];
  }
  return null;
}

export function davTokenFromIf(request) {
  const h = request.headers.get('If') || '';
  const m = h.match(/<(opaquelocktoken:[^>]+)>/) || h.match(/\(<([^>]+)>\)/);
  return m ? m[1] : '';
}

// 写操作前检查：有别人的锁且请求没带对应 token → 423
export async function davLockGuard(env, key, request) {
  const lock = await davActiveLockFor(env, key);
  if (!lock) return null;
  const token = davTokenFromIf(request);
  if (token && token === lock.token) return null;
  return davEmpty(423);
}

// WebDAV 这一期只在一个源上工作（settings.viewSrc）：
// 挂载点里看不到别的源上的文件，写进去的文件也只落在 viewSrc。
// src 由 handleWebdav 解析后显式传下来，避免每个函数各查一次设置。
export async function davStatFile(env, key, src) {
  const bucket = await dataBucketFor(env, src);
  let info = null;
  try { info = await bucket.head(key); } catch (e) { info = null; }
  if (!info) {
    try {
      const obj = await bucket.get(key);
      if (obj) info = { size: obj.size, uploaded: obj.uploaded, httpMetadata: obj.httpMetadata };
    } catch (e) { info = null; }
  }
  return info;
}

export async function davExists(env, key, src) {
  if (!key) return true; // 根
  if (key.endsWith('/')) {
    const res = await listData(env, { prefix: key, delimiter: '/', limit: 1, src: src });
    if ((res.objects || []).length > 0 || (res.delimitedPrefixes || []).length > 0) return true;
    const bucket = await dataBucketFor(env, src);
    let obj = null;
    try { obj = await bucket.head(key); } catch (e) { obj = null; }
    return !!obj;
  }
  return !!(await davStatFile(env, key, src));
}

export function davLockDiscovery(lock, base) {
  if (!lock) return '<D:lockdiscovery/>';
  return '<D:lockdiscovery><D:activelock>' +
    '<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope>' +
    '<D:depth>infinity</D:depth>' +
    '<D:owner><D:href>' + xmlEscape(lock.owner || '') + '</D:href></D:owner>' +
    '<D:timeout>Second-' + Math.max(0, Math.floor((lock.expires - Date.now()) / 1000)) + '</D:timeout>' +
    '<D:locktoken><D:href>' + xmlEscape(lock.token) + '</D:href></D:locktoken>' +
    '<D:lockroot><D:href>' + xmlEscape(davHref(lock.path || '', base)) + '</D:href></D:lockroot>' +
    '</D:activelock></D:lockdiscovery>';
}

export function davPropResponse(key, info, lock, base) {
  const isFolder = !key || key.endsWith('/');
  const name = key ? key.replace(/\/$/, '').split('/').pop() : '';
  let p = '<D:response><D:href>' + xmlEscape(davHref(key, base)) + '</D:href><D:propstat><D:prop>';
  p += '<D:displayname>' + xmlEscape(name) + '</D:displayname>';
  if (isFolder) {
    p += '<D:resourcetype><D:collection/></D:resourcetype>';
    p += '<D:getcontentlength>0</D:getcontentlength>';
  } else {
    const size = info && typeof info.size === 'number' ? info.size : 0;
    p += '<D:resourcetype/>';
    p += '<D:getcontentlength>' + size + '</D:getcontentlength>';
    p += '<D:getcontenttype>' + xmlEscape(davMime(key)) + '</D:getcontenttype>';
    p += '<D:getetag>"' + size.toString(16) + '-' + Math.abs(hashCode(key)).toString(16) + '"</D:getetag>';
  }
  p += '<D:getlastmodified>' + davHttpDate(info && info.uploaded) + '</D:getlastmodified>';
  p += '<D:creationdate>' + (info && info.uploaded ? new Date(info.uploaded).toISOString() : new Date().toISOString()) + '</D:creationdate>';
  p += '<D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock>';
  p += davLockDiscovery(lock, base);
  p += '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
  return p;
}

export function hashCode(str) {
  let h = 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) { h = ((h << 5) - h + s.charCodeAt(i)) | 0; }
  return h;
}

export async function davListChildren(env, prefix, session, meta, src) {
  const out = [];
  let cursor = undefined;
  while (out.length < DAV_MAX_CHILDREN) {
    const opts = { prefix: prefix, delimiter: '/', limit: 1000, src: src };
    if (cursor) opts.cursor = cursor;
    const res = await listData(env, opts);
    const prefixes = res.delimitedPrefixes || [];
    for (let i = 0; i < prefixes.length; i++) {
      const p = prefixes[i];
      if (isInternalKey(p)) continue;
      out.push({ key: p, info: { folder: true } });
      if (out.length >= DAV_MAX_CHILDREN) break;
    }
    const objects = res.objects || [];
    for (let i = 0; i < objects.length; i++) {
      const o = objects[i];
      if (o.key.endsWith('/')) continue;          // 目录占位对象，已由 CommonPrefixes 表示
      if (isInternalKey(o.key)) continue;
      if (!canAccessFile(meta, o.key, session.username, session.role)) continue;
      out.push({ key: o.key, info: { size: o.size, uploaded: o.uploaded } });
      if (out.length >= DAV_MAX_CHILDREN) break;
    }
    if (!res.truncated || !res.cursor || out.length >= DAV_MAX_CHILDREN) break;
    cursor = res.cursor;
  }
  return out;
}

export async function davPropfind(request, env, key, session, src, base) {
  const depth = String(request.headers.get('Depth') || '1').toLowerCase();
  const meta = await loadFileMeta(env, src);
  let body = '<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">';

  if (key && !key.endsWith('/')) {
    const info = await davStatFile(env, key, src);
    if (!info) return davEmpty(404);
    if (!canAccessFile(meta, key, session.username, session.role)) return davEmpty(403);
    body += davPropResponse(key, info, await davActiveLockFor(env, key), base);
  } else {
    if (!(await davExists(env, key, src))) return davEmpty(404);
    body += davPropResponse(key, null, await davActiveLockFor(env, key), base);
    if (depth !== '0') {
      const children = await davListChildren(env, key, session, meta, src);
      for (let i = 0; i < children.length; i++) {
        body += davPropResponse(children[i].key, children[i].info, await davActiveLockFor(env, children[i].key), base);
      }
    }
  }

  body += '</D:multistatus>';
  return davXmlResponse(body, 207);
}

export async function davGet(request, env, key, session, headOnly, src) {
  if (!key || key.endsWith('/')) return davEmpty(404);
  const meta = await loadFileMeta(env, src);
  if (!canAccessFile(meta, key, session.username, session.role)) return davEmpty(404);
  if (headOnly) {
    const info = await davStatFile(env, key, src);
    if (!info) return davEmpty(404);
    return new Response(null, {
      status: 200,
      headers: davHeaders({
        'Content-Type': davMime(key),
        'Content-Length': String(info.size || 0),
        'Last-Modified': davHttpDate(info.uploaded)
      })
    });
  }
  return await serveR2Object(request, env, key, { src: src });
}

export async function davPut(request, env, key, session, src) {
  if (!key || key.endsWith('/')) return davEmpty(409);
  if (isInternalKey(key)) return davEmpty(403);
  const guard = await davLockGuard(env, key, request);
  if (guard) return guard;

  const meta = await loadFileMeta(env, src);
  const existing = (meta.files || {})[key];
  if (existing && session.role !== 'admin' && existing.owner !== session.username) return davEmpty(403);

  const bucket = await dataBucketFor(env, src);
  const contentType = request.headers.get('Content-Type') || davMime(key);
  const declared = parseInt(request.headers.get('Content-Length') || '0', 10) || 0;
  let size = declared;
  try {
    const obj = await bucket.put(key, request.body, { httpMetadata: { contentType: contentType } });
    if (obj && typeof obj.size === 'number') size = obj.size;
  } catch (e) {
    return davEmpty(507);
  }
  // 有些实现 put 不回 size（测试用的内存桶就是），补一次 head，别把元数据记成 0
  if (!size) {
    const info = await davStatFile(env, key, src);
    if (info && typeof info.size === 'number') size = info.size;
  }

  await upsertFileMeta(env, key, {
    owner: existing && existing.owner ? existing.owner : session.username,
    uploaded: new Date().toISOString(),
    src: src,
    published: existing ? existing.published : 0
  }, size);

  return davEmpty(existing ? 204 : 201);
}

export async function davDelete(env, key, session, src) {
  if (!key) return davEmpty(403);           // 不能删根
  if (isInternalKey(key)) return davEmpty(403);

  const bucket = await dataBucketFor(env, src);
  const meta = await loadFileMeta(env, src);

  if (key.endsWith('/')) {
    // 文件夹递归删除：仅管理员（和网页端一致）
    if (session.role !== 'admin') return davEmpty(403);
    if (!(await davExists(env, key, src))) return davEmpty(404);
    for (let round = 0; round < 200; round++) {
      const listed = await listData(env, { prefix: key, limit: 1000, src: src });
      const objects = listed.objects || [];
      if (!objects.length) break;
      const keys = objects.map(function(o) { return o.key; });
      await bucket.delete(keys);
      await deleteFileMeta(env, keys, src);
      if (objects.length < 1000) break;
    }
    await bucket.delete(key);
    await deleteFileMeta(env, key, src);
    return davEmpty(204);
  }

  const existing = (meta.files || {})[key];
  if (!existing) {
    if (!(await davStatFile(env, key, src))) return davEmpty(404);
    if (session.role !== 'admin') return davEmpty(403);
  } else if (session.role !== 'admin' && existing.owner !== session.username) {
    return davEmpty(403);
  }
  await bucket.delete(key);
  await deleteFileMeta(env, key, src);
  return davEmpty(204);
}

export async function davMkcol(env, key, session, src) {
  if (!key) return davEmpty(405);
  if (!key.endsWith('/')) key += '/';
  if (isInternalKey(key)) return davEmpty(403);
  if (await davExists(env, key, src)) return davEmpty(405);
  const bucket = await dataBucketFor(env, src);
  await bucket.put(key, new Uint8Array(0), { httpMetadata: { contentType: 'application/x-directory' } });
  return davEmpty(201);
}

export async function davMoveCopy(request, env, key, session, isCopy, src, base) {
  if (!key) return davEmpty(403);
  if (isInternalKey(key)) return davEmpty(403);

  const destHeader = request.headers.get('Destination');
  if (!destHeader) return davEmpty(400);
  let destKey = null;
  try {
    destKey = davKeyOf(new URL(destHeader, request.url).pathname, base);
  } catch (e) { destKey = null; }
  if (!destKey) return davEmpty(400);
  if (isInternalKey(destKey)) return davEmpty(403);
  if (destKey === key) return davEmpty(204);

  const isFolder = key.endsWith('/');
  if (isFolder && !destKey.endsWith('/')) destKey += '/';
  if (!isFolder && destKey.endsWith('/')) return davEmpty(400);
  if (isFolder && destKey.indexOf(key) === 0) return davEmpty(409);

  const overwrite = String(request.headers.get('Overwrite') || 'T').toUpperCase() !== 'F';
  if (!overwrite && (await davExists(env, destKey, src))) return davEmpty(412);

  const guard = await davLockGuard(env, key, request);
  if (guard) return guard;

  const meta = await loadFileMeta(env, src);
  const bucket = await dataBucketFor(env, src);
  const created = !(await davExists(env, key, src));

  if (isFolder) {
    if (session.role !== 'admin') return davEmpty(403);
    if (created) return davEmpty(404);
    const destGuard = await davLockGuard(env, destKey, request);
    if (destGuard) return destGuard;

    let moved = 0;
    for (let round = 0; round < 200; round++) {
      const listed = await listData(env, { prefix: key, limit: 1000, src: src });
      const objects = listed.objects || [];
      if (!objects.length) break;
      const movedKeys = [];
      for (let i = 0; i < objects.length; i++) {
        const srcKey = objects[i].key;
        const nextKey = destKey + srcKey.slice(key.length);
        const obj = await bucket.get(srcKey);
        if (!obj) continue;
        await bucket.put(nextKey, obj.body, { httpMetadata: obj.httpMetadata });
        await renameFileMeta(env, srcKey, nextKey, src);
        movedKeys.push(srcKey);
        moved++;
      }
      if (!isCopy) await bucket.delete(movedKeys);
      if (objects.length < 1000) break;
    }
    if (!isCopy) {
      await bucket.delete(key);
      await fixupSharesForMove(env, key, destKey, true);
    }
    await bucket.put(destKey, new Uint8Array(0), { httpMetadata: { contentType: 'application/x-directory' } });
    return davEmpty(isCopy ? 201 : (moved ? 201 : 204));
  }

  const info = await davStatFile(env, key, src);
  if (!info) return davEmpty(404);
  const fm = (meta.files || {})[key];
  if (session.role !== 'admin' && (!fm || fm.owner !== session.username)) {
    if (!(fm && fm.published)) return davEmpty(403);
  }

  const obj = await bucket.get(key);
  if (!obj) return davEmpty(404);

  const putResult = await bucket.put(destKey, obj.body, { httpMetadata: obj.httpMetadata });
  const size = putResult && typeof putResult.size === 'number' ? putResult.size : (info.size || 0);
  // COPY/MOVE 都留在同一个源内（WebDAV 只操作 viewSrc）
  await upsertFileMeta(env, destKey, {
    owner: fm && fm.owner ? fm.owner : session.username,
    uploaded: new Date().toISOString(),
    src: src,
    published: fm ? fm.published : 0
  }, size);

  if (!isCopy) {
    await bucket.delete(key);
    await deleteFileMeta(env, key, src);
    await fixupSharesForMove(env, key, destKey, false);
  }
  return davEmpty(201);
}

export async function davLock(request, env, key, session, base) {
  const timeoutHeader = request.headers.get('Timeout') || 'Second-3600';
  const m = /Second-(\d+)/i.exec(timeoutHeader);
  let seconds = m ? parseInt(m[1], 10) : 3600;
  if (!seconds || seconds < 30) seconds = 3600;
  if (seconds > 604800) seconds = 604800;
  const expires = Date.now() + seconds * 1000;

  const token = davTokenFromIf(request);
  if (token) {
    const database = await db(env);
    const row = await database.prepare('SELECT token, path FROM dav_locks WHERE token = ?').bind(token).first();
    if (row) {
      await database.prepare('UPDATE dav_locks SET expires = ? WHERE token = ?').bind(expires, token).run();
      return davXmlResponse('<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:">' +
        davLockDiscovery({ token: token, path: row.path, owner: session.username, expires: expires }, base) + '</D:prop>', 200);
    }
  }

  const database = await db(env);
  const newToken = 'opaquelocktoken:' + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
  await database.prepare('DELETE FROM dav_locks WHERE expires <= ?').bind(Date.now()).run();
  await database.prepare('DELETE FROM dav_locks WHERE path = ?').bind(key).run();
  await database.prepare('INSERT INTO dav_locks (token, path, owner, created, expires) VALUES (?, ?, ?, ?, ?)')
    .bind(newToken, key, session.username, new Date().toISOString(), expires).run();

  const lock = { token: newToken, path: key, owner: session.username, expires: expires };
  return new Response('<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:">' + davLockDiscovery(lock, base) + '</D:prop>', {
    status: 200,
    headers: davHeaders({ 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': '<' + newToken + '>' })
  });
}

export async function davUnlock(request, env, key) {
  const token = (String(request.headers.get('Lock-Token') || '').match(/<([^>]+)>/) || [])[1] || davTokenFromIf(request);
  if (!token) return davEmpty(400);
  const database = await db(env);
  const row = await database.prepare('SELECT token, path FROM dav_locks WHERE token = ?').bind(token).first();
  if (!row) return davEmpty(409);
  await database.prepare('DELETE FROM dav_locks WHERE token = ?').bind(token).run();
  return davEmpty(204);
}

export async function davProppatch(env, key, request, base) {
  const text = await request.text().catch(function() { return ''; });
  const props = [];
  const re = /<([A-Za-z0-9]+:)?([A-Za-z0-9_:-]+)[^>]*\/?>/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    const name = m[2];
    if (!name || name === 'propertyupdate' || name === 'set' || name === 'prop') continue;
    if (props.indexOf(name) < 0) props.push(name);
  }
  if (!props.length) props.push('Win32LastModifiedTime');
  let body = '<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:"><D:response><D:href>' +
    xmlEscape(davHref(key, base)) + '</D:href><D:propstat><D:prop>';
  for (let i = 0; i < props.length; i++) body += '<D:' + props[i] + '/>';
  body += '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>';
  return davXmlResponse(body, 207);
}

// ============ WebDAV 设置（设置 → WebDAV）：手动启用 / 自定义链接 / 自定义账号 ============
// 存 D1 settings 的 'webdav' 行：{ enabled, mainSrc, paths:{srcId:'/xxx'}, username, passwordHash, passwordSalt }
// paths 每个存储源一条（mainSrc 是「连接 WebDAV 时进入的存储源」），每条路径是独立前缀。
export const WEBDAV_PATH_MAX = 64;
export const WEBDAV_INVALID_PATH_PREFIXES = ['api', 's', 'r', 'favicon', 'transfer'];

// 规范化一个 WebDAV 链接路径（只接受 path，例如 /dav 或 /docs/dav）：返回 '' 表示不合法
export function normalizeWebdavPath(input) {
  let p = String(input == null ? '' : input).trim();
  if (!p) return '';
  if (p.charAt(0) !== '/') p = '/' + p;
  if (p.length > 1) p = p.replace(/\/+$/, '');
  if (p === '/') return '';
  if (!/^\/[A-Za-z0-9._~-]+(\/[A-Za-z0-9._~-]+)*$/.test(p)) return '';
  if (p.length > WEBDAV_PATH_MAX) return '';
  const first = p.slice(1).split('/')[0].toLowerCase();
  if (WEBDAV_INVALID_PATH_PREFIXES.indexOf(first) >= 0) return '';
  return p;
}

// 某个源没配置时的默认路径：主源 /dav，其它源 /dav-<id>
export function defaultWebdavPath(srcId, mainSrc) {
  return srcId === mainSrc ? '/dav' : '/dav-' + srcId;
}

export function defaultWebdavSettings(storage) {
  const ids = (storage.sources || []).map(function(s) { return s.id; });
  const mainSrc = ids.indexOf(storage.viewSrc) >= 0 ? storage.viewSrc : (ids[0] || 'r2');
  const paths = {};
  for (let i = 0; i < ids.length; i++) paths[ids[i]] = defaultWebdavPath(ids[i], mainSrc);
  return { enabled: false, mainSrc: mainSrc, paths: paths, username: '', passwordHash: '', passwordSalt: '' };
}

export async function loadWebdavSettings(env) {
  const storage = await loadStorageSettings(env);
  const base = defaultWebdavSettings(storage);
  const ids = (storage.sources || []).map(function(s) { return s.id; });
  let raw = null;
  try {
    const database = await db(env);
    const row = await database.prepare("SELECT value FROM settings WHERE key = 'webdav'").first();
    if (row && row.value) raw = JSON.parse(row.value);
  } catch (e) { raw = null; }
  if (!raw || typeof raw !== 'object') return base;

  const mainSrc = ids.indexOf(raw.mainSrc) >= 0 ? raw.mainSrc : base.mainSrc;
  const enabled = raw.enabled === true;
  const username = typeof raw.username === 'string' ? raw.username.slice(0, 64) : '';
  const passwordHash = typeof raw.passwordHash === 'string' ? raw.passwordHash : '';
  const passwordSalt = typeof raw.passwordSalt === 'string' ? raw.passwordSalt : '';

  // 路径：存着的合法路径优先；缺失 / 非法 / 与前面冲突的源回退默认
  const paths = {};
  const used = [];
  const conflicts = function(a, b) { return a === b || a.indexOf(b + '/') === 0 || b.indexOf(a + '/') === 0; };
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    let p = normalizeWebdavPath(raw.paths && raw.paths[id]);
    if (!p || used.some(function(x) { return conflicts(x, p); })) {
      p = defaultWebdavPath(id, mainSrc);
      let n = 2;
      while (used.some(function(x) { return conflicts(x, p); })) { p = defaultWebdavPath(id, mainSrc) + '-' + n; n++; }
    }
    used.push(p);
    paths[id] = p;
  }
  return { enabled: enabled, mainSrc: mainSrc, paths: paths, username: username, passwordHash: passwordHash, passwordSalt: passwordSalt };
}

export async function saveWebdavSettings(env, next) {
  const database = await db(env);
  await database.prepare(
    "INSERT INTO settings (key, value) VALUES ('webdav', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(JSON.stringify(next)).run();
}

// 给前端的形状（绝不回传 hash / salt）
export function webdavPublic(settings) {
  return { enabled: settings.enabled === true, mainSrc: settings.mainSrc, paths: settings.paths, username: settings.username || '', hasPassword: !!settings.passwordHash };
}

// 请求路径 → 该走哪个源的 WebDAV（未启用返回 null）。最长前缀优先。
export async function resolveWebdavRoute(env, pathname) {
  const cfg = await loadWebdavSettings(env);
  if (!cfg.enabled) return null;
  const entries = Object.keys(cfg.paths).map(function(id) { return { src: id, base: cfg.paths[id] }; });
  entries.sort(function(a, b) { return b.base.length - a.base.length; });
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    if (pathname === e.base || pathname.indexOf(e.base + '/') === 0) return e;
  }
  return null;
}

// POST /api/admin/settings/webdav（仅管理员）：保存启用状态 / 主源 / 各源链接 / 自定义用户名密码
export async function handleSaveWebdav(request, env) {
  let body = {};
  try { body = (await request.json()) || {}; } catch (e) { return jsonResponse({ error: '请求格式错误' }, 400); }
  const storage = await loadStorageSettings(env);
  const cur = await loadWebdavSettings(env);
  const ids = (storage.sources || []).map(function(s) { return s.id; });

  const enabled = body.enabled === true;
  const mainSrc = String(body.mainSrc == null ? cur.mainSrc : body.mainSrc);
  if (ids.indexOf(mainSrc) < 0) return jsonResponse({ error: '请选择一个存在的存储源作为 WebDAV 的默认源' }, 400);

  const inPaths = (body.paths && typeof body.paths === 'object') ? body.paths : {};
  const paths = {};
  for (let i = 0; i < ids.length; i++) {
    const id = ids[i];
    const rawP = Object.prototype.hasOwnProperty.call(inPaths, id) ? inPaths[id] : cur.paths[id];
    const p = normalizeWebdavPath(rawP);
    if (!p) {
      return jsonResponse({ error: '链接路径不合法：以 / 开头，只能用字母数字 . _ ~ - 和 /，不能以 /api、/s、/r、/favicon、/transfer 开头，最长 ' + WEBDAV_PATH_MAX + ' 个字符' }, 400);
    }
    paths[id] = p;
  }
  const entries = ids.map(function(id) { return { id: id, p: paths[id] }; });
  for (let i = 0; i < entries.length; i++) {
    for (let j = i + 1; j < entries.length; j++) {
      const a = entries[i].p, b = entries[j].p;
      if (a === b || a.indexOf(b + '/') === 0 || b.indexOf(a + '/') === 0) {
        return jsonResponse({ error: '链接不能相同或互相包含：' + a + ' 与 ' + b }, 400);
      }
    }
  }

  let username = String(body.username == null ? cur.username : body.username).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (username.length > 64) return jsonResponse({ error: 'WebDAV 用户名最多 64 个字符' }, 400);
  let passwordHash = cur.passwordHash || '';
  let passwordSalt = cur.passwordSalt || '';
  const newPassword = body.password == null ? '' : String(body.password);
  if (!username) {
    // 清空用户名 = 不使用自定义凭据（回到用网盘账号密码登录 WebDAV）
    passwordHash = ''; passwordSalt = '';
  } else if (newPassword) {
    if (newPassword.length < 4) return jsonResponse({ error: 'WebDAV 密码至少 4 位' }, 400);
    if (newPassword.length > 128) return jsonResponse({ error: 'WebDAV 密码最多 128 位' }, 400);
    const h = await hashPassword(newPassword);
    passwordHash = h.hash; passwordSalt = h.salt;
  } else if (!passwordHash) {
    return jsonResponse({ error: '自定义用户名需要同时设置密码' }, 400);
  }

  const next = { enabled: enabled, mainSrc: mainSrc, paths: paths, username: username, passwordHash: passwordHash, passwordSalt: passwordSalt };
  await saveWebdavSettings(env, next);
  return jsonResponse({ success: true, webdav: webdavPublic(next) }, 200, { 'Cache-Control': 'no-store' });
}

export async function handleWebdav(request, env, path, davRoute) {
  const cfg = await loadWebdavSettings(env);
  if (!cfg.enabled) {
    return new Response('WebDAV 未启用：请在网盘的「设置 → WebDAV」里开启。', {
      status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' }
    });
  }
  const route = davRoute || { src: cfg.mainSrc, base: cfg.paths[cfg.mainSrc] || '/dav' };
  const base = route.base || '/dav';
  const davSrc = route.src;

  if (request.method === 'OPTIONS') {
    return davEmpty(200, { 'Allow': DAV_ALLOW, 'Content-Length': '0' });
  }

  const auth = await davAuthenticate(request, env, cfg);
  if (!auth) {
    return new Response('需要登录：请用网盘账号密码或「设置 → WebDAV」里自定义的账号做 Basic 认证', {
      status: 401,
      headers: davHeaders({ 'WWW-Authenticate': 'Basic realm="Fireank Drive", charset="UTF-8"' })
    });
  }
  if (auth.limited) return davEmpty(429);

  const key = davKeyOf(new URL(request.url).pathname, base);
  if (key === null) return davEmpty(400);
  if (key && isInternalKey(key)) return davEmpty(403);

  const method = request.method;

  if (method === 'PROPFIND') return await davPropfind(request, env, key, auth, davSrc, base);
  if (method === 'PROPPATCH') return await davProppatch(env, key, request, base);
  if (method === 'GET') return await davGet(request, env, key, auth, false, davSrc);
  if (method === 'HEAD') return await davGet(request, env, key, auth, true, davSrc);
  if (method === 'PUT') return await davPut(request, env, key, auth, davSrc);
  if (method === 'DELETE') return await davDelete(env, key, auth, davSrc);
  if (method === 'MKCOL') return await davMkcol(env, key, auth, davSrc);
  if (method === 'MOVE') return await davMoveCopy(request, env, key, auth, false, davSrc, base);
  if (method === 'COPY') return await davMoveCopy(request, env, key, auth, true, davSrc, base);
  if (method === 'LOCK') return await davLock(request, env, key, auth, base);
  if (method === 'UNLOCK') return await davUnlock(request, env, key);

  return davEmpty(405, { 'Allow': DAV_ALLOW });
}
