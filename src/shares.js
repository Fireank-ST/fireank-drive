// Fireank Drive — 分享链接：创建 / 列表 / 删除 / 提取码与通行证 / 分享信息与下载
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { isInternalKey, jsonResponse, normalizeCustomId, readCookie } from './util.js';
import { base64urlEncode, base64urlDecode, encoder, decoder, hmacSign, hashPassword, verifyPassword } from './crypto.js';
import { pickSource, storageProviderInfo } from './storage-config.js';
import { db, getFileMeta, canAccessEntry, clearAttempt, loadShare, saveShare, deleteShare, loadStorageSettings, bumpShareStat } from './db.js';
import { getTokenSecret, checkLocked, recordFail, formatLockRemaining, clientIp } from './auth.js';
import { bucketForKey, serveR2Object } from './storage.js';

// ============ 分享链接管理 ============

export function generateShareId() {
  return crypto.randomUUID ? crypto.randomUUID().slice(0, 8) :
    Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
}

// 生成 4 位随机数字提取码（0000-9999，含前导零，均匀分布）
// 刻意不用 Math.random：crypto 是密码学安全随机源，避免提取码可被预测
export function generateNumericPasscode() {
  const buf = crypto.getRandomValues(new Uint32Array(1));
  return String(buf[0] % 10000).padStart(4, '0');
}

        // 登录锁 24 小时
export const MAX_PASSCODE_FAILS = 10;

export const PASSCODE_LOCK_MS = 24 * 60 * 60 * 1000;

 // 提取码同样规则

// 分享提取码通行证有效期（通过后 12 小时内免重复输入）
export const SHARE_PASS_TTL_MS = 12 * 60 * 60 * 1000;

// ============ 分享链接 API ============

// 创建分享
export async function handleCreateShare(request, env, session) {
  const body = await request.json().catch(function() { return {}; });
  const key = (body.key || '').trim();
  const expireHours = parseInt(body.expireHours) || 0; // 0 = never expires
  if (!key) return jsonResponse({ error: '请指定文件路径' }, 400);

  // 内部文件一律禁止分享
  if (isInternalKey(key)) return jsonResponse({ error: '不能分享系统文件' }, 403);

  // 权限：管理员任意；普通用户仅自己上传的或已公开的文件
  const askedSrc = String(body.src || '').trim();
  const permSettings = await loadStorageSettings(env);
  const permSrc = askedSrc && pickSource(permSettings, askedSrc) ? askedSrc : permSettings.viewSrc;
  const permEntry = await getFileMeta(env, key, permSrc);
  if (!canAccessEntry(permEntry, session.username, session.role)) {
    return jsonResponse({ error: '无权分享此文件', code: 'FORBIDDEN' }, 403);
  }

  // 检查文件是否存在（head 即可，无需拉取文件体）
  const shareBucket = await bucketForKey(env, key, permSrc);
  const object = await shareBucket.head(key);
  if (!object) return jsonResponse({ error: '文件不存在' }, 404);

  // 自定义链接（可选）：查重后再用，避免覆盖别人的分享
  const customShare = normalizeCustomId(body.customId);
  if (customShare.error) return jsonResponse({ error: customShare.error }, 400);
  if (customShare.id && await loadShare(env, customShare.id)) {
    return jsonResponse({ error: '这个链接名已被占用，换一个', code: 'ID_TAKEN' }, 409);
  }

  const shareId = customShare.id || generateShareId();
  const now = new Date();
  // 提取码（可选）：
  //   autoPasscode=true → 服务端生成 4 位随机数字（前端勾选「需提取码」复选框）
  //   body.passcode 有值 → 用调用方指定的
  //   都没有 → 公开链接（老行为完全不变）
  const generatedPasscode = body.autoPasscode ? generateNumericPasscode() : '';
  const rawPasscode = generatedPasscode || (body.passcode || '').trim();
  if (rawPasscode && rawPasscode.length < 4) {
    return jsonResponse({ error: '提取码至少 4 位' }, 400);
  }
  if (rawPasscode && rawPasscode.length > 64) {
    return jsonResponse({ error: '提取码过长' }, 400);
  }
  const pcHashed = rawPasscode ? await hashPassword(rawPasscode) : null;
  const shareData = {
    fileKey: key,
    createdBy: session.username,
    created: now.toISOString(),
    fileName: key.split('/').pop(),
    fileSize: object.size,
    fileType: object.httpMetadata ? object.httpMetadata.contentType : 'unknown',
    expireHours: expireHours,
    expiresAt: expireHours > 0 ? new Date(now.getTime() + expireHours * 3600000).toISOString() : null,
    // 只存哈希，不存明文（复用普通用户密码那套 PBKDF2）
    passcodeHash: pcHashed ? pcHashed.hash : '',
    passcodeSalt: pcHashed ? pcHashed.salt : '',
    // 钉住这个分享读哪个源（详见 loadShare 的注释）
    src: permSrc
  };

  await saveShare(env, shareId, shareData);
  return jsonResponse({
    success: true,
    shareId: shareId,
    url: '/s/' + shareId,
    expiresAt: shareData.expiresAt,
    expireHours: expireHours,
    hasPasscode: !!shareData.passcodeHash,
    // 自动生成时回传，方便创建者转告对方（这是创建者自己的请求，不构成泄露）
    passcode: generatedPasscode || undefined
  });
}

// 列出我的分享（管理员看全部）
export async function handleListShares(env, session) {
  const database = await db(env);
  const sql = 'SELECT id, file_key, file_name, created_by, created, expires_at, expire_hours, passcode_hash, views, downloads FROM shares';
  const stmt = session.role === 'admin'
    ? database.prepare(sql + ' ORDER BY created DESC LIMIT 500')
    : database.prepare(sql + ' WHERE created_by = ? ORDER BY created DESC LIMIT 500');
  const res = await (session.role === 'admin' ? stmt : stmt.bind(session.username)).all();
  const shares = (res.results || []).map(function(r) {
    return {
      shareId: r.id,
      fileKey: r.file_key,
      fileName: r.file_name,
      createdBy: r.created_by,
      created: r.created,
      expiresAt: r.expires_at || null,
      expireHours: Number(r.expire_hours) || 0,
      // 只回「是否有提取码」，绝不把哈希 / 盐回给前端
      hasPasscode: !!r.passcode_hash,
      views: Number(r.views) || 0,
      downloads: Number(r.downloads) || 0,
      url: '/s/' + r.id
    };
  });
  return jsonResponse({ shares: shares });
}

// 删除分享（管理员任意；普通用户仅能删自己创建的）
export async function handleDeleteShareApi(request, env, path, session) {
  const shareId = path.replace('/api/share/', '').replace(/\/$/, '');
  if (!shareId) return jsonResponse({ error: '无效的分享ID' }, 400);
  const share = await loadShare(env, shareId);
  if (!share) return jsonResponse({ error: '分享不存在' }, 404);
  if (session.role !== 'admin' && share.createdBy !== session.username) {
    return jsonResponse({ error: '只能删除自己创建的分享', code: 'FORBIDDEN' }, 403);
  }
  await deleteShare(env, shareId);
  return jsonResponse({ success: true });
}

// 公开：获取分享文件信息
// ============ 分享提取码 ============
// 提取码只存哈希，且校验全程在服务端：/info 与 /file 在未通过校验时一律拒绝，
// 避免"提取码只是前端摆设、拿到 URL 就能直接下载"。

// 生成通行证：把 shareId 签进 HMAC 令牌，放 cookie。不用把提取码本身放进 URL/存储
export async function signSharePass(env, shareId) {
  const payload = JSON.stringify({ s: shareId, e: Date.now() + SHARE_PASS_TTL_MS });
  const payloadB64 = base64urlEncode(encoder.encode(payload));
  const secret = await getTokenSecret(env);
  return payloadB64 + '.' + base64urlEncode(await hmacSign(secret, encoder.encode(payloadB64)));
}

export async function verifySharePass(env, token, shareId) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return false;
    const secret = await getTokenSecret(env);
    const expected = base64urlEncode(await hmacSign(secret, encoder.encode(parts[0])));
    if (expected !== parts[1]) return false;
    const payload = JSON.parse(decoder.decode(base64urlDecode(parts[0])));
    if (payload.s !== shareId) return false;
    if (!payload.e || payload.e < Date.now()) return false;
    return true;
  } catch (e) { return false; }
}

// 该请求是否已通过这个分享的提取码校验
export async function hasSharePass(request, env, shareId) {
  return verifySharePass(env, readCookie(request, 'r2_share_pass'), shareId);
}

// 统一的提取码校验入口：返回 null 表示放行，否则返回该直接回给客户端的 Response
export async function requireSharePass(request, env, shareId, share) {
  if (!share.passcodeHash) return null; // 未设提取码，公开
  if (await hasSharePass(request, env, shareId)) return null;
  const provided = (request.headers.get('X-Share-Passcode') || '').trim();
  if (provided) {
    const ok = await verifyPassword(provided, share.passcodeHash, share.passcodeSalt);
    if (ok) return null;
    return jsonResponse({ error: '提取码错误', code: 'BAD_PASSCODE', needPasscode: true }, 403);
  }
  return jsonResponse({ error: '需要提取码', code: 'NEED_PASSCODE', needPasscode: true }, 401);
}

// 公开：提交提取码换取通行证 cookie
export async function handleShareUnlock(request, env, path) {
  const shareId = path.replace('/api/share/', '').replace('/unlock', '').replace(/\/$/, '');
  const share = await loadShare(env, shareId);
  if (!share) return jsonResponse({ error: '分享不存在或已过期' }, 404);
  if (share.expiresAt && new Date(share.expiresAt) < new Date()) {
    return jsonResponse({ error: '分享链接已过期' }, 410);
  }
  if (!share.passcodeHash) return jsonResponse({ success: true, noPasscode: true });

  // 提取码同样按「分享」和「IP」两个维度限速（防止暴力穷举 4 位码）
  const passKeys = ['sp:' + shareId, 'ip:' + clientIp(request)];
  const passLock = await checkLocked(env, passKeys);
  if (passLock.locked) {
    return jsonResponse({
      error: '提取码错误次数过多，请 ' + formatLockRemaining(passLock.remainingMs) + '后再试',
      code: 'TOO_MANY_ATTEMPTS', lockedUntil: passLock.until
    }, 429);
  }

  const body = await request.json().catch(function() { return {}; });
  const provided = (body.passcode || '').trim();
  if (!provided) return jsonResponse({ error: '请输入提取码', code: 'NEED_PASSCODE' }, 400);

  const ok = await verifyPassword(provided, share.passcodeHash, share.passcodeSalt);
  if (!ok) {
    const f = await recordFail(env, [passKeys[0], passKeys[1]], MAX_PASSCODE_FAILS, PASSCODE_LOCK_MS);
    if (f.locked) {
      return jsonResponse({
        error: '提取码错误次数过多，请 ' + formatLockRemaining(f.until - Date.now()) + '后再试',
        code: 'TOO_MANY_ATTEMPTS', lockedUntil: f.until
      }, 429);
    }
    return jsonResponse({ error: '提取码错误，还可输错 ' + f.failsLeft + ' 次', code: 'BAD_PASSCODE', failsLeft: f.failsLeft }, 403);
  }
  await clearAttempt(env, passKeys[0]);
  if (passKeys[1] !== 'ip:unknown') await clearAttempt(env, passKeys[1]);

  const token = await signSharePass(env, shareId);
  return jsonResponse({ success: true }, 200, {
    // 不设 HttpOnly：这枚令牌只用于放行一个分享，前端无需读它，但保留 HttpOnly 更稳妥
    'Set-Cookie': 'r2_share_pass=' + encodeURIComponent(token) + '; Path=/; Max-Age=' + Math.floor(SHARE_PASS_TTL_MS / 1000) + '; SameSite=Lax; HttpOnly'
  });
}

export async function handleShareInfo(request, env, path) {
  const shareId = path.replace('/api/share/', '').replace('/info', '').replace(/\/$/, '');
  const share = await loadShare(env, shareId);
  if (!share) return jsonResponse({ error: '分享不存在或已过期' }, 404);

  // 检查是否过期
  if (share.expiresAt && new Date(share.expiresAt) < new Date()) {
    return jsonResponse({ error: '分享链接已过期' }, 410);
  }

  // 提取码门禁：未通过校验时不泄露文件名等任何元信息，只回 needPasscode
  const blocked = await requireSharePass(request, env, shareId, share);
  if (blocked) {
    const data = await blocked.clone().json().catch(function() { return {}; });
    return jsonResponse({
      needPasscode: true,
      error: data.error || '需要提取码',
      code: data.code || 'NEED_PASSCODE'
    }, blocked.status);
  }

  // 分享页是公开页：只回提供商类别，不回 share.src / bucket / endpoint / 自定义源名
  const storageSettings = await loadStorageSettings(env);
  const provider = storageProviderInfo(pickSource(storageSettings, share.src));
  // 浏览计数：只有通过提取码门禁、真正返回分享信息时才计一次
  await bumpShareStat(env, shareId, 'views');

  return jsonResponse({
    fileName: share.fileName,
    fileKey: share.fileKey,
    fileSize: share.fileSize,
    fileType: share.fileType,
    createdBy: share.createdBy,
    created: share.created,
    expiresAt: share.expiresAt,
    expireHours: share.expireHours || 0,
    hasPasscode: !!share.passcodeHash,
    storageProvider: provider.key,
    storageLabel: provider.name
  });
}

// 公开：下载分享文件
export async function handleShareDownload(request, env, path) {
  const shareId = path.replace('/api/share/', '').replace('/file', '').replace(/\/$/, '');
  const share = await loadShare(env, shareId);
  if (!share) return jsonResponse({ error: '分享不存在或已过期' }, 404);

  // 检查是否过期
  if (share.expiresAt && new Date(share.expiresAt) < new Date()) {
    return jsonResponse({ error: '分享链接已过期' }, 410);
  }

  // 提取码门禁：文件字节同样受保护，否则提取码可被绕过
  const blocked = await requireSharePass(request, env, shareId, share);
  if (blocked) return blocked;

  const downloadResponse = await serveR2Object(request, env, share.fileKey, {
    downloadName: share.fileName,
    src: share.src
  });
  // 下载计数：只有真正成功返回文件（200 / 206 Range）才计；提取码未过、文件不存在都不计
  if (downloadResponse && downloadResponse.ok) await bumpShareStat(env, shareId, 'downloads');
  return downloadResponse;
}
