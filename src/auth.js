// Fireank Drive — 鉴权与会话：管理员密码哈希 / 会话令牌 / 登录限速 / Turnstile / 登录与登出路由
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { jsonResponse, setSessionCookie, clearSessionCookie } from './util.js';
import { base64urlEncode, base64urlDecode, encoder, decoder, sha256, hmacSign, hashPassword, verifyPassword, timingSafeEqualStr } from './crypto.js';
import { db, loadUsers, loadAttempt, saveAttempt, clearAttempt } from './db.js';

// 管理员密码校验：
//   1) 设了 ADMIN_PASSWORD_HASH → 用 PBKDF2 哈希校验（与普通用户同一套参数：PBKDF2-SHA256/100000 次/256 位）
//      格式：pbkdf2-sha256$<迭代次数>$<base64url 盐>$<base64url 哈希>，用 tools/hash-admin-password.mjs 生成
//   2) 未设则回退明文比较 ADMIN_PASSWORD（老部署行为不变，但改用定长扫描比较）
// 哈希格式非法一律判定失败（fail closed：绝不静默退化成明文比较）
export async function verifyAdminPassword(env, password) {
  const stored = (await getAdminHash(env)).hash;
  if (stored) {
    const parts = stored.split('$');
    if (parts.length !== 4 || parts[0] !== 'pbkdf2-sha256') return false;
    const iterations = parseInt(parts[1], 10);
    if (!iterations || iterations < 1000) return false;
    let saltBytes;
    try { saltBytes = base64urlDecode(parts[2]); } catch (e) { return false; }
    if (!saltBytes || !saltBytes.length) return false;
    const keyMaterial = await crypto.subtle.importKey(
      'raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']
    );
    const bits = await crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' },
      keyMaterial, 256
    );
    return timingSafeEqualStr(base64urlEncode(new Uint8Array(bits)), parts[3]);
  }
  const plain = env.ADMIN_PASSWORD || '';
  if (!plain) return false;
  return timingSafeEqualStr(password, plain);
}

// 是否具备签发会话的密钥材料
// 关键：若 ADMIN_PASSWORD 与 TOKEN_SECRET 都为空，签名密钥会退化成 sha256('r2-drive-secret:')
// 这个可预测的固定值——任何人都能离线算出并伪造 admin 会话，所以此时必须拒绝签发
export function hasSigningMaterial(env) {
  return !!(env.TOKEN_SECRET || env.ADMIN_PASSWORD);
}

// 管理员密码哈希的存放位置：
//   1) 环境变量 ADMIN_PASSWORD_HASH（运维显式设置，优先级最高，面板不能覆盖）
//   2) 面板生成后写进 D1 settings 的 admin_hash（见 handleGenerateAdminHash）
// 之所以不用「面板直接改环境变量」：Workers 运行时拿到的 env 是只读快照，改密文只能靠
// 带 Workers Scripts:Edit 权限的 API token 去调 CF API——那等于把「能改登录凭据」的能力
// 塞进 Worker，泄露一次就能永久接管，不值得。
export async function getAdminHash(env) {
  const fromEnv = (env.ADMIN_PASSWORD_HASH || '').trim();
  if (fromEnv) return { hash: fromEnv, source: 'env' };
  try {
    const database = await db(env);
    const row = await database.prepare("SELECT value FROM settings WHERE key = 'admin_hash'").first();
    const fromDb = row && row.value ? String(row.value).trim() : '';
    if (fromDb) return { hash: fromDb, source: 'd1' };
  } catch (e) {
    console.warn('[admin-hash] 读取 D1 失败：' + (e && e.message));
  }
  return { hash: '', source: null };
}

export async function saveAdminHash(env, hash) {
  const database = await db(env);
  await database.prepare(
    "INSERT INTO settings (key, value) VALUES ('admin_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(hash).run();
}

export async function clearAdminHash(env) {
  const database = await db(env);
  await database.prepare("DELETE FROM settings WHERE key = 'admin_hash'").run();
}

// 管理员安全配置状态（只回给 admin 会话；普通用户不返回，避免泄露服务器配置）
// 前端据此决定是否展示「管理员密码哈希生成器」（已设哈希就没必要再显示）
export async function adminSecurityInfo(env) {
  const current = await getAdminHash(env);
  return {
    adminPasswordHashed: !!current.hash,
    adminHashSource: current.source,
    tokenSecretSet: !!env.TOKEN_SECRET,
    turnstileOn: !!(env.TURNSTILE_SITE_KEY && env.TURNSTILE_SECRET)
  };
}

// 一键生成管理员密码哈希：读出 env.ADMIN_PASSWORD 的当前值算出哈希，
// 默认直接写进 D1 并立即生效（不用再手工填环境变量），同时把串返回给前端做备份。
// 收敛措施（这条路径会把哈希经网络交到浏览器，所以刻意限制）：
//   1) 环境变量已设 ADMIN_PASSWORD_HASH 时直接拒绝——env 优先，面板设置会被覆盖，没有意义
//   2) 响应带 Cache-Control: no-store，不落浏览器/中间层缓存
//   3) 生成后用同一个校验函数自检，确保发出去的串一定能用（否则 500，绝不交出坏串）
export async function handleGenerateAdminHash(env, request) {
  let body = {};
  try { body = (await request.json()) || {}; } catch (e) { body = {}; }
  if (body.clear) {
    await clearAdminHash(env);
    return jsonResponse({ success: true, cleared: true }, 200, { 'Cache-Control': 'no-store' });
  }
  if ((env.ADMIN_PASSWORD_HASH || '').trim()) {
    return jsonResponse({ error: '已通过环境变量设置 ADMIN_PASSWORD_HASH（优先于面板设置）；想用面板管理请先移除该变量' }, 400);
  }
  const plain = env.ADMIN_PASSWORD || '';
  if (!plain) {
    return jsonResponse({ error: '未配置 ADMIN_PASSWORD，无法据此生成哈希；请改用命令行工具为指定密码生成' }, 400);
  }
  const generated = await hashPassword(plain);
  const combined = 'pbkdf2-sha256$100000$' + generated.salt + '$' + generated.hash;
  if (!(await verifyAdminPassword({ ADMIN_PASSWORD_HASH: combined }, plain))) {
    return jsonResponse({ error: '生成结果自检未通过，已中止' }, 500);
  }
  let applied = false;
  if (body.apply !== false) {
    await saveAdminHash(env, combined);
    applied = true;
  }
  return jsonResponse({ hash: combined, applied }, 200, { 'Cache-Control': 'no-store' });
}

// ============ 会话管理 ============

export async function getTokenSecret(env) {
  // 签名密钥来源：优先 TOKEN_SECRET，未设置则回退用 ADMIN_PASSWORD 派生（老部署行为完全不变）
  // 注意：换 TOKEN_SECRET（或换 ADMIN_PASSWORD）都会换掉密钥 → 所有已签发的会话与挑战令牌立即失效
  const source = env.TOKEN_SECRET || env.ADMIN_PASSWORD || '';
  if (!source) {
    // 两者都没配：绝不退回可预测的固定密钥，宁可报错也不能让会话可被伪造
    throw new Error('未配置签名密钥：请设置 ADMIN_PASSWORD 或 TOKEN_SECRET');
  }
  const data = encoder.encode('r2-drive-secret:' + source);
  return new Uint8Array(await sha256(data));
}

export async function createSessionToken(username, role, env) {
  const expiry = Math.floor(Date.now() / 1000) + 7 * 24 * 3600; // 7 天有效
  const payload = JSON.stringify({ u: username, r: role, e: expiry });
  const payloadB64 = base64urlEncode(encoder.encode(payload));
  const secret = await getTokenSecret(env);
  const signature = base64urlEncode(await hmacSign(secret, encoder.encode(payloadB64)));
  return payloadB64 + '.' + signature;
}

export async function verifySessionToken(token, env) {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;

    const secret = await getTokenSecret(env);
    const expectedSig = base64urlEncode(await hmacSign(secret, encoder.encode(parts[0])));
    if (expectedSig !== parts[1]) return null;

    const payload = JSON.parse(decoder.decode(base64urlDecode(parts[0])));
    if (payload.e < Math.floor(Date.now() / 1000)) return null;

    // 检查用户是否仍然存在（admin 总是有效）
    if (payload.r === 'admin') {
      return { username: payload.u, role: 'admin' };
    }

    // 普通用户：检查是否仍在用户列表中
    const users = await loadUsers(env);
    const found = users.find(function(u) { return u.username === payload.u; });
    if (!found) return null;

    return { username: payload.u, role: payload.r };
  } catch (e) {
    return null;
  }
}

export async function getSession(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(/r2_session=([^;]+)/);
  if (!match) return null;
  return await verifySessionToken(match[1], env);
}

// 检查一组计数键是否处于锁定期。返回 {locked, until, remaining}
export async function checkLocked(env, keys) {
  let worst = 0;
  for (let i = 0; i < keys.length; i++) {
    const st = await loadAttempt(env, keys[i]);
    if (st.lockedUntil > worst) worst = st.lockedUntil;
  }
  if (worst > Date.now()) {
    return { locked: true, until: worst, remainingMs: worst - Date.now() };
  }
  return { locked: false, until: 0, remainingMs: 0 };
}

// 记一次失败：所有维度各自 +1，任一达到上限就把该维度锁定
// 返回 {locked, until, failsLeft}（failsLeft 为各维度中剩余次数的最小值）
export async function recordFail(env, keys, maxFails, lockMs) {
  let failsLeft = maxFails;
  let lockedUntil = 0;
  for (let i = 0; i < keys.length; i++) {
    const st = await loadAttempt(env, keys[i]);
    const fails = st.fails + 1;
    let until = st.lockedUntil;
    if (fails >= maxFails) {
      until = Date.now() + lockMs;
      if (until > lockedUntil) lockedUntil = until;
    }
    await saveAttempt(env, keys[i], { fails: fails, lockedUntil: until });
    const left = Math.max(0, maxFails - fails);
    if (left < failsLeft) failsLeft = left;
  }
  return { locked: lockedUntil > Date.now(), until: lockedUntil, failsLeft: failsLeft };
}

// 人类可读的剩余锁定时间
export function formatLockRemaining(ms) {
  const mins = Math.ceil(ms / 60000);
  if (mins < 60) return mins + ' 分钟';
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest ? hours + ' 小时 ' + rest + ' 分钟' : hours + ' 小时';
}

// 取客户端 IP（Cloudflare 会填 CF-Connecting-IP）
export function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || 'unknown';
}

// ============ Auth API ============

// ============ Turnstile 人机验证（仅用于账号密码登录） ============
// 未配置 TURNSTILE_SECRET 时自动跳过（向后兼容，不影响既有部署）
export async function verifyTurnstile(env, token, ip) {
  const secret = env.TURNSTILE_SECRET || '';
  if (!secret) return { ok: true, skipped: true };
  if (!token) return { ok: false, status: 400, error: '请先完成人机验证' };
  try {
    const form = new FormData();
    form.append('secret', secret);
    form.append('response', token);
    if (ip) form.append('remoteip', ip);
    const res = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
      method: 'POST',
      body: form
    });
    const data = await res.json();
    if (data && data.success) return { ok: true };
    return { ok: false, status: 401, error: '人机验证未通过，请重试' };
  } catch (e) {
    return { ok: false, status: 502, error: '人机验证服务暂时不可用，请稍后重试' };
  }
}

export async function handleLogin(request, env) {
  const body = await request.json().catch(function() { return {}; });
  const username = (body.username || '').trim();
  const password = body.password || '';

  if (!username || !password) {
    return jsonResponse({ error: '请输入用户名和密码' }, 400);
  }

  // 限速检查放在最前：已锁定时直接拒绝，不必再走 Turnstile
  const loginKeys = ['u:' + username.toLowerCase(), 'ip:' + clientIp(request)];
  const lockState = await checkLocked(env, loginKeys);
  if (lockState.locked) {
    return jsonResponse({
      error: '失败次数过多，登录已被限制，请 ' + formatLockRemaining(lockState.remainingMs) + '后再试',
      code: 'TOO_MANY_ATTEMPTS',
      lockedUntil: lockState.until
    }, 429);
  }

  // 账号密码登录必须先过 Turnstile（通行密钥登录走 /api/passkey/login/*，不受此限）
  const ts = await verifyTurnstile(env, body.turnstileToken, request.headers.get('CF-Connecting-IP'));
  if (!ts.ok) {
    return jsonResponse({ error: ts.error, code: 'TURNSTILE_FAILED' }, ts.status || 400);
  }

  // 没有任何密钥材料时拒绝签发会话（否则签名密钥会退化成可预测的固定值）
  if (!hasSigningMaterial(env)) {
    return jsonResponse({ error: '服务器未配置签名密钥（请设置 ADMIN_PASSWORD 或 TOKEN_SECRET）' }, 500);
  }

  // 检查是否是管理员登录
  if (username === 'admin') {
    const hasHash = !!(env.ADMIN_PASSWORD_HASH || '').trim();
    if (!hasHash && !env.ADMIN_PASSWORD) {
      return jsonResponse({ error: '服务器未配置管理员密码' }, 500);
    }
    if (!(await verifyAdminPassword(env, password))) {
      const f = await recordFail(env, loginKeys, MAX_LOGIN_FAILS, LOCK_MS);
      if (f.locked) {
        return jsonResponse({
          error: '失败次数过多，登录已被限制，请 ' + formatLockRemaining(f.until - Date.now()) + '后再试',
          code: 'TOO_MANY_ATTEMPTS', lockedUntil: f.until
        }, 429);
      }
      return jsonResponse({ error: '管理员密码错误，还可输错 ' + f.failsLeft + ' 次', code: 'BAD_CREDENTIALS', failsLeft: f.failsLeft }, 401);
    }
    await clearAttempt(env, loginKeys[0]);
    if (loginKeys[1] !== 'ip:unknown') await clearAttempt(env, loginKeys[1]);
    const token = await createSessionToken('admin', 'admin', env);
    const resp = jsonResponse({ success: true, username: 'admin', role: 'admin', security: await adminSecurityInfo(env) });
    setSessionCookie(resp, token);
    return resp;
  }

  // 普通用户登录
  const users = await loadUsers(env);
  const user = users.find(function(u) { return u.username === username; });

  // 统一处理「用户不存在」与「密码错误」：都用同一套计数，且错误信息不区分（避免用户名枚举）
  async function failLogin() {
    const f = await recordFail(env, loginKeys, MAX_LOGIN_FAILS, LOCK_MS);
    if (f.locked) {
      return jsonResponse({
        error: '失败次数过多，登录已被限制，请 ' + formatLockRemaining(f.until - Date.now()) + '后再试',
        code: 'TOO_MANY_ATTEMPTS', lockedUntil: f.until
      }, 429);
    }
    return jsonResponse({ error: '用户名或密码错误，还可输错 ' + f.failsLeft + ' 次', code: 'BAD_CREDENTIALS', failsLeft: f.failsLeft }, 401);
  }

  if (!user) return failLogin();
  const valid = await verifyPassword(password, user.passwordHash, user.passwordSalt);
  if (!valid) return failLogin();

  await clearAttempt(env, loginKeys[0]);
  if (loginKeys[1] !== 'ip:unknown') await clearAttempt(env, loginKeys[1]);
  const token = await createSessionToken(username, user.role || 'user', env);
  const resp = jsonResponse({ success: true, username: username, role: user.role || 'user' });
  setSessionCookie(resp, token);
  return resp;
}

export function handleLogout() {
  const resp = jsonResponse({ success: true });
  clearSessionCookie(resp);
  return resp;
}

export async function handleAuthCheck(request, env) {
  const session = await getSession(request, env);
  if (!session) {
    return jsonResponse({ error: '未登录', code: 'AUTH_REQUIRED' }, 401);
  }
  const payload = { username: session.username, role: session.role };
  // 仅管理员返回安全配置状态（普通用户返回会让配置状态外泄）
  if (session.role === 'admin') payload.security = await adminSecurityInfo(env);
  return jsonResponse(payload);
}

// ============ 失败次数限速 ============
// 规则：连续输错 MAX_FAILS 次 → 锁定 LOCK_MS。计数按「用户名」和「IP」两个维度各记一份，
// 任一维度达到上限即拒绝。存 R2（项目无 Durable Objects，且 Workers 实例间不共享内存）。
export const MAX_LOGIN_FAILS = 10;

export const LOCK_MS = 24 * 60 * 60 * 1000;
