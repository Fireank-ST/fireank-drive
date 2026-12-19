/**
 * R2 Cloud Drive — Cloudflare Workers + R2 网盘（带登录鉴权）
 * 
 * 部署方式：粘贴到 Cloudflare Dashboard → Workers → Quick Edit
 * 需要绑定 R2 bucket（变量名: MY_BUCKET）
 * 需要设置环境变量 ADMIN_PASSWORD（管理员密码）
 * 可选设置 ADMIN_PASSWORD_HASH（管理员密码的 PBKDF2 哈希，设了就用它校验、不再比对明文；用 tools/hash-admin-password.mjs 生成）
 * 可选设置 TOKEN_SECRET（会话/挑战令牌的签名密钥；不设则自动从 ADMIN_PASSWORD 派生）
 */

// ============ 主入口 ============
export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const method = request.method;

    // CORS 预检请求（/dav 除外：WebDAV 的 OPTIONS 要回 DAV / Allow 头，不能被这里吞掉）
    if (method === 'OPTIONS' && !(path === '/dav' || path.startsWith('/dav/'))) {
      return corsResponse(null);
    }

    try {
      // === 公开路由（无需登录） ===

      // 登录
      if (path === '/api/auth/login' && method === 'POST') {
        return await handleLogin(request, env);
      }
      // 登出
      if (path === '/api/auth/logout' && method === 'POST') {
        return await handleLogout();
      }
      // 检查登录状态
      if (path === '/api/auth/check' && method === 'GET') {
        return await handleAuthCheck(request, env);
      }

      // 通行密钥登录（公开，无需登录；本身即鉴权手段，不走 Turnstile）
      if (path === '/api/passkey/login/begin' && method === 'POST') {
        return await handlePasskeyLoginBegin(request, env);
      }
      if (path === '/api/passkey/login/finish' && method === 'POST') {
        return await handlePasskeyLoginFinish(request, env);
      }

      // 分享链接公开 API（无需登录）
      if (path.startsWith('/api/share/') && path.endsWith('/unlock') && method === 'POST') {
        return await handleShareUnlock(request, env, path);
      }
      if (path.startsWith('/api/share/') && path.endsWith('/info') && method === 'GET') {
        return await handleShareInfo(request, env, path);
      }
      if (path.startsWith('/api/share/') && path.endsWith('/file') && method === 'GET') {
        return await handleShareDownload(request, env, path);
      }
      // 文件请求公开 API（无需登录）
      if (path.startsWith('/api/request/') && path.endsWith('/info') && method === 'GET') {
        return await handleRequestInfo(request, env, path);
      }
      if (path.startsWith('/api/request/') && path.endsWith('/upload') && method === 'POST') {
        return await handleRequestUpload(request, env, path);
      }
      // 公开文件 API（无需登录，供详情页使用）
      if (path === '/api/public/info' && method === 'GET') {
        return await handlePublicFileInfo(request, env);
      }
      if (path.startsWith('/api/public/file/') && method === 'GET') {
        return await handlePublicDownload(request, env, path);
      }

      // 站点图标：公开路由，浏览器标签和顶栏都从这里取（自定义图标在 R2，没传就吐默认 SVG）
      if (path === '/favicon' && method === 'GET') {
        return await serveFavicon(request, env);
      }

      // === WebDAV：自带 Basic 鉴权，必须排在页面兜底之前 ===
      if (path === '/dav' || path.startsWith('/dav/')) {
        return await handleWebdav(request, env, path);
      }

      // 返回前端页面（无需登录——前端自己处理鉴权 UI）
      if (method === 'GET' && !path.startsWith('/api/')) {
        return await servePage(env);
      }

      // === 以下路由需要登录 ===
      const session = await getSession(request, env);
      if (!session) {
        return jsonResponse({ error: '未登录，请先登录', code: 'AUTH_REQUIRED' }, 401);
      }

      // 存储用量
      if (path === '/api/storage' && method === 'GET') {
        return await handleStorageUsage(env, new URL(request.url));
      }

      // === 通行密钥管理（需登录） ===
      if (path === '/api/passkey/register/begin' && method === 'POST') {
        return await handlePasskeyRegisterBegin(request, env, session);
      }
      if (path === '/api/passkey/register/finish' && method === 'POST') {
        return await handlePasskeyRegisterFinish(request, env, session);
      }
      if (path === '/api/passkeys' && method === 'GET') {
        return await handleListPasskeys(env, session);
      }
      if (path.startsWith('/api/passkey/') && method === 'DELETE') {
        return await handleDeletePasskey(env, path, session);
      }

      // === 管理员路由 ===
      if (path === '/api/admin/users' && method === 'GET') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleListUsers(env);
      }
      if (path === '/api/admin/users' && method === 'POST') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleAddUser(request, env);
      }
      if (path === '/api/admin/users' && method === 'DELETE') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleDeleteUser(request, env);
      }
      if (path === '/api/admin/appearance' && method === 'POST') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleSaveAppearance(request, env);
      }
      if (path === '/api/admin/appearance/icon' && method === 'POST') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleUploadSiteIcon(request, env);
      }
      if (path === '/api/admin/appearance/icon' && method === 'DELETE') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleDeleteSiteIcon(env);
      }
      if (path === '/api/admin/hash-password' && method === 'POST') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleGenerateAdminHash(env, request);
      }
      // 管理员：文件管理（查看所有文件元数据 / 切换公开状态）
      if (path === '/api/admin/files' && method === 'GET') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleAdminListFiles(env);
      }
      if (path === '/api/admin/files/publish' && method === 'POST') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleAdminPublishFile(request, env);
      }

      // === 设置面板（仅管理员） ===
      if (path === '/api/admin/settings' && method === 'GET') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleGetSettings(env);
      }
      if (path === '/api/admin/settings/storage/test' && method === 'POST') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleTestStorage(request, env);
      }
      if (path === '/api/admin/settings/storage' && method === 'POST') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleSaveStorage(request, env);
      }

      // === 分享链接管理（需登录） ===
      if (path === '/api/share' && method === 'POST') {
        return await handleCreateShare(request, env, session);
      }
      if (path === '/api/shares' && method === 'GET') {
        return await handleListShares(env, session);
      }
      if (path.startsWith('/api/share/') && method === 'DELETE') {
        return await handleDeleteShareApi(request, env, path, session);
      }

      // === 文件请求管理（需登录） ===
      if (path === '/api/request' && method === 'POST') {
        return await handleCreateRequest(request, env, session);
      }
      if (path === '/api/requests' && method === 'GET') {
        return await handleListRequests(env, session);
      }
      if (path.startsWith('/api/request/') && method === 'DELETE') {
        return await handleDeleteRequestApi(env, path, session);
      }

      // === 文件操作路由（根据权限过滤） ===
      // 列出文件/目录
      if (path === '/api/files' && method === 'GET') {
        return await handleListFiles(request, env, session);
      }
      // 搜索文件（权限过滤后返回）
      if (path === '/api/search' && method === 'GET') {
        return await handleSearchFiles(request, env, session);
      }
      // 获取单个文件元数据
      if (path === '/api/info' && method === 'GET') {
        return await handleFileInfo(request, env, session);
      }
      // 下载/读取文件（检查访问权限）
      if (path.startsWith('/api/file/') && method === 'GET') {
        return await handleDownload(request, env, path, session);
      }

      // === 大文件分片上传（所有登录用户都可以，绕开 100MB 请求体限制） ===
      if (path === '/api/upload/multipart/init' && method === 'POST') {
        return await handleMultipartInit(request, env, session);
      }
      if (path === '/api/upload/multipart/part' && method === 'POST') {
        return await handleMultipartPart(request, env, session);
      }
      if (path === '/api/upload/multipart/status' && method === 'GET') {
        return await handleMultipartStatus(env, new URL(request.url));
      }
      if (path === '/api/upload/multipart/complete' && method === 'POST') {
        return await handleMultipartComplete(request, env, session);
      }
      if (path === '/api/upload/multipart/abort' && method === 'POST') {
        return await handleMultipartAbort(request, env, session);
      }

      // === 上传（所有已登录用户都可以） ===
      if (path === '/api/upload' && method === 'POST') {
        return await handleUpload(request, env, session);
      }

      // === 重命名 / 移动（文件：管理员或所有者；文件夹：仅管理员） ===
      if (path === '/api/move' && method === 'POST') {
        return await handleMove(request, env, session);
      }

      // === 删除（文件：管理员或所有者；文件夹：仅管理员） ===
      if (path.startsWith('/api/file/') && method === 'DELETE') {
        return await handleDelete(request, env, path, session);
      }

      // === 写操作（仅管理员） ===
      if (session.role !== 'admin') {
        return jsonResponse({ error: '当前用户无此操作权限', code: 'FORBIDDEN' }, 403);
      }

      // 创建文件夹
      if (path === '/api/mkdir' && method === 'POST') {
        return await handleMkdir(request, env);
      }

      // === 默认：返回前端页面 ===
      return await servePage(env);
    } catch (err) {
      return jsonResponse({ error: err.message || 'Internal error' }, 500);
    }
  }
};

// ============ 内部前缀过滤 ============
const INTERNAL_PREFIXES = ['_users/', '_shares/', '_requests/', '_attempts/', '_settings/', '_files_meta.json', '_storage_meta.json'];

// 单个文件请求链接的累计上传总量上限（1024 进制，与项目其它阈值口径一致）
const REQUEST_MAX_BYTES = 750 * 1024 * 1024;

// 构建标识：每次改动 worker.js 后更新，用于确认浏览器加载的是哪个版本
const BUILD = '2026-12-13.20';

function isInternalKey(key) {
  for (let i = 0; i < INTERNAL_PREFIXES.length; i++) {
    if (key.startsWith(INTERNAL_PREFIXES[i])) return true;
  }
  return false;
}

// ============ CORS / 响应工具 ============
function corsResponse(body, status) {
  status = status || (body ? 200 : 204);
  const headers = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Allow-Credentials': 'true',
    'Access-Control-Max-Age': '86400'
  };
  if (body) {
    headers['Content-Type'] = 'application/json; charset=utf-8';
    return new Response(JSON.stringify(body), { status: status, headers: headers });
  }
  return new Response(null, { status: status, headers: headers });
}

function jsonResponse(data, status, extraHeaders) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Credentials': 'true'
    }, extraHeaders || {})
  });
}

function setSessionCookie(response, token) {
  response.headers.set('Set-Cookie',
    'r2_session=' + token +
    '; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800'  // 7 days
  );
}

function clearSessionCookie(response) {
  response.headers.set('Set-Cookie',
    'r2_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'
  );
}

// ============ 加密工具（Web Crypto API） ============

function base64urlEncode(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

function base64urlDecode(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function sha256(data) {
  return await crypto.subtle.digest('SHA-256', data);
}

async function hmacSign(keyBytes, data) {
  const cryptoKey = await crypto.subtle.importKey(
    'raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return await crypto.subtle.sign('HMAC', cryptoKey, data);
}

async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const keyMaterial = await crypto.subtle.importKey(
    'raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt, iterations: 100000, hash: 'SHA-256' },
    keyMaterial, 256
  );
  return {
    hash: base64urlEncode(new Uint8Array(bits)),
    salt: base64urlEncode(salt)
  };
}

async function verifyPassword(password, storedHash, storedSalt) {
  const saltBytes = base64urlDecode(storedSalt);
  const keyMaterial = await crypto.subtle.importKey(
    'raw', encoder.encode(password), 'PBKDF2', false, ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations: 100000, hash: 'SHA-256' },
    keyMaterial, 256
  );
  return base64urlEncode(new Uint8Array(bits)) === storedHash;
}

// ============ 密码比较与管理员密码校验 ============

// 全程扫完、不因长度或首个不同字符提前返回（避免 === 的短路带来计时差异）
// 说明：JS 无法提供严格的常量时间保证，这里是纵深防御，不是绝对屏障
function timingSafeEqualStr(a, b) {
  const ab = encoder.encode(String(a));
  const bb = encoder.encode(String(b));
  let diff = ab.length ^ bb.length;
  const n = Math.max(ab.length, bb.length);
  for (let i = 0; i < n; i++) {
    diff |= (ab[i] === undefined ? 0 : ab[i]) ^ (bb[i] === undefined ? 0 : bb[i]);
  }
  return diff === 0;
}

// 管理员密码校验：
//   1) 设了 ADMIN_PASSWORD_HASH → 用 PBKDF2 哈希校验（与普通用户同一套参数：PBKDF2-SHA256/100000 次/256 位）
//      格式：pbkdf2-sha256$<迭代次数>$<base64url 盐>$<base64url 哈希>，用 tools/hash-admin-password.mjs 生成
//   2) 未设则回退明文比较 ADMIN_PASSWORD（老部署行为不变，但改用定长扫描比较）
// 哈希格式非法一律判定失败（fail closed：绝不静默退化成明文比较）
async function verifyAdminPassword(env, password) {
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
function hasSigningMaterial(env) {
  return !!(env.TOKEN_SECRET || env.ADMIN_PASSWORD);
}

// 管理员密码哈希的存放位置：
//   1) 环境变量 ADMIN_PASSWORD_HASH（运维显式设置，优先级最高，面板不能覆盖）
//   2) 面板生成后写进 D1 settings 的 admin_hash（见 handleGenerateAdminHash）
// 之所以不用「面板直接改环境变量」：Workers 运行时拿到的 env 是只读快照，改密文只能靠
// 带 Workers Scripts:Edit 权限的 API token 去调 CF API——那等于把「能改登录凭据」的能力
// 塞进 Worker，泄露一次就能永久接管，不值得。
async function getAdminHash(env) {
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

async function saveAdminHash(env, hash) {
  const database = await db(env);
  await database.prepare(
    "INSERT INTO settings (key, value) VALUES ('admin_hash', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(hash).run();
}

async function clearAdminHash(env) {
  const database = await db(env);
  await database.prepare("DELETE FROM settings WHERE key = 'admin_hash'").run();
}

// 管理员安全配置状态（只回给 admin 会话；普通用户不返回，避免泄露服务器配置）
// 前端据此决定是否展示「管理员密码哈希生成器」（已设哈希就没必要再显示）
async function adminSecurityInfo(env) {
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
async function handleGenerateAdminHash(env, request) {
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

// 保存外观（主题色 / 标题）：只接受合法的 #rrggbb 与受控长度的文本
async function handleSaveAppearance(request, env) {
  let body = {};
  try { body = (await request.json()) || {}; } catch (e) {
    return jsonResponse({ error: '请求格式错误' }, 400);
  }
  const accent = normalizeAccent(body.accent);
  if (!accent) return jsonResponse({ error: '主题色必须是 #RRGGBB 格式' }, 400);
  const title = String(body.title == null ? '' : body.title).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  const subtitle = String(body.subtitle == null ? '' : body.subtitle).replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!title) return jsonResponse({ error: '标题不能为空' }, 400);
  if (title.length > 40) return jsonResponse({ error: '标题最多 40 个字符' }, 400);
  if (subtitle.length > 80) return jsonResponse({ error: '副标题最多 80 个字符' }, 400);
  const cur = await loadAppearance(env);
  const next = { accent: accent, title: title, subtitle: subtitle, icon: cur.icon || '' };
  await saveAppearance(env, next);
  return jsonResponse({ success: true, appearance: next }, 200, { 'Cache-Control': 'no-store' });
}

// ============ 站点图标（外观的一部分）============
// 图片字节存 R2 的 _settings/site-icon；appearance.icon 只存一个版本号，用来拼 ?v= 做缓存失效。
const SITE_ICON_KEY = '_settings/site-icon';
const SITE_ICON_MAX_BYTES = 1024 * 1024;

async function handleUploadSiteIcon(request, env) {
  if (!env.MY_BUCKET) return jsonResponse({ error: '未绑定 R2 存储桶，无法保存图标' }, 400);
  const type = String(request.headers.get('Content-Type') || '').toLowerCase().split(';')[0].trim();
  if (!/^image\/[a-z0-9.+-]+$/.test(type)) {
    return jsonResponse({ error: '只支持图片文件（PNG / JPG / WebP / SVG / ICO 等）' }, 415);
  }
  const buf = await request.arrayBuffer();
  if (!buf || !buf.byteLength) return jsonResponse({ error: '图片是空的' }, 400);
  if (buf.byteLength > SITE_ICON_MAX_BYTES) {
    return jsonResponse({ error: '图片太大了（上限 1 MB）' }, 413);
  }
  await env.MY_BUCKET.put(SITE_ICON_KEY, buf, {
    httpMetadata: { contentType: type, cacheControl: 'public, max-age=300' }
  });
  const cur = await loadAppearance(env);
  const version = String(Date.now());
  await saveAppearance(env, { accent: cur.accent, title: cur.title, subtitle: cur.subtitle, icon: version });
  return jsonResponse({ success: true, icon: version, iconUrl: '/favicon?v=' + encodeURIComponent(version) }, 200, { 'Cache-Control': 'no-store' });
}

async function handleDeleteSiteIcon(env) {
  try {
    if (env.MY_BUCKET) await env.MY_BUCKET.delete(SITE_ICON_KEY);
  } catch (e) { /* 桶里本来就没有也无所谓 */ }
  const cur = await loadAppearance(env);
  await saveAppearance(env, { accent: cur.accent, title: cur.title, subtitle: cur.subtitle, icon: '' });
  return jsonResponse({ success: true, iconUrl: '/favicon' }, 200, { 'Cache-Control': 'no-store' });
}

// 公开路由：没上传过就吐跟随主题色的默认 SVG；上传过就直接吐 R2 里的字节
async function serveFavicon(request, env) {
  const site = await loadAppearance(env);
  const etag = '"' + (site.icon || 'default') + '"';
  const inm = request.headers.get('If-None-Match');
  if (inm && inm === etag) return new Response(null, { status: 304, headers: { ETag: etag } });

  const base = { 'ETag': etag, 'X-Content-Type-Options': 'nosniff' };
  if (site.icon && env.MY_BUCKET) {
    const obj = await env.MY_BUCKET.get(SITE_ICON_KEY);
    if (obj) {
      const type = (obj.httpMetadata && obj.httpMetadata.contentType) || 'application/octet-stream';
      const headers = Object.assign({}, base, {
        'Content-Type': type,
        'Cache-Control': 'public, max-age=300'
      });
      // 允许上传 SVG；万一有人直接打开这个 URL，用 CSP 把脚本掐掉
      if (/svg/i.test(type)) headers['Content-Security-Policy'] = "default-src 'none'; style-src 'unsafe-inline'; sandbox";
      return new Response(obj.body, { status: 200, headers });
    }
  }
  return new Response(defaultFaviconSvg(site.accent), {
    status: 200,
    headers: Object.assign({}, base, {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'Cache-Control': 'public, max-age=60'
    })
  });
}

// ============ WebDAV ============
// 挂载点 /dav。鉴权用 HTTP Basic（Windows 资源管理器 / macOS Finder / rclone / RaiDrive 都认），
// 也接受浏览器里已有的会话 Cookie。路径空间和网盘完全一致，文件夹以 / 结尾。
// 写操作刻意走网页端同一套底层函数（uploadTarget / upsertFileMeta / dataBucketFor / deleteFileMeta），
// 所以 WebDAV 传上来的文件在网页里立刻可见，反过来也一样——不存在第二套元数据。

const DAV_ALLOW = 'OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, MOVE, COPY, LOCK, UNLOCK';
const DAV_MAX_CHILDREN = 2000; // 单次 PROPFIND 最多返回的条目，避免大目录把响应撑爆

function davHeaders(extra) {
  const h = new Headers(extra || {});
  h.set('DAV', '1, 2');
  h.set('MS-Author-Via', 'DAV');
  return h;
}

function davEmpty(status, extra) {
  const h = davHeaders(extra);
  if (!h.has('Content-Type')) h.set('Content-Type', 'text/plain; charset=utf-8');
  // 204/205/304 必须是 null body，否则 Response 构造直接抛
  const nullBody = status === 204 || status === 205 || status === 304;
  return new Response(nullBody ? null : '', { status: status, headers: h });
}

function davXmlResponse(body, status) {
  return new Response(body, {
    status: status || 200,
    headers: davHeaders({ 'Content-Type': 'application/xml; charset=utf-8' })
  });
}

function davHttpDate(value) {
  const d = value instanceof Date ? value : new Date(value || Date.now());
  return isNaN(d.getTime()) ? new Date().toUTCString() : d.toUTCString();
}

// /dav/a%20b/c → "a b/c"；含 .. / . / NUL 的一律拒绝
function davKeyOf(pathname) {
  const raw = String(pathname || '').replace(/^\/dav\/?/, '/');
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

function davHref(key) {
  const segs = String(key || '').split('/').map(function(s) { return encodeURIComponent(s); });
  return '/dav/' + segs.join('/');
}

const DAV_MIME = {
  txt: 'text/plain', md: 'text/markdown', json: 'application/json', html: 'text/html', css: 'text/css',
  js: 'text/javascript', csv: 'text/csv', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
  gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', ico: 'image/x-icon', pdf: 'application/pdf',
  zip: 'application/zip', gz: 'application/gzip', tar: 'application/x-tar', '7z': 'application/x-7z-compressed',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', mp3: 'audio/mpeg', wav: 'audio/wav',
  m4a: 'audio/mp4', ogg: 'audio/ogg', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
};

function davMime(key) {
  const m = String(key).toLowerCase().match(/\.([a-z0-9]+)$/);
  return (m && DAV_MIME[m[1]]) || 'application/octet-stream';
}

// Basic 鉴权：admin 走密码/哈希，普通用户走 users 表；失败按主体 + IP 计数限速
async function davAuthenticate(request, env) {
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
    if (username === 'admin') {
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
async function davActiveLockFor(env, key) {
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

function davTokenFromIf(request) {
  const h = request.headers.get('If') || '';
  const m = h.match(/<(opaquelocktoken:[^>]+)>/) || h.match(/\(<([^>]+)>\)/);
  return m ? m[1] : '';
}

// 写操作前检查：有别人的锁且请求没带对应 token → 423
async function davLockGuard(env, key, request) {
  const lock = await davActiveLockFor(env, key);
  if (!lock) return null;
  const token = davTokenFromIf(request);
  if (token && token === lock.token) return null;
  return davEmpty(423);
}

// WebDAV 这一期只在一个源上工作（settings.viewSrc）：
// 挂载点里看不到别的源上的文件，写进去的文件也只落在 viewSrc。
// src 由 handleWebdav 解析后显式传下来，避免每个函数各查一次设置。
async function davStatFile(env, key, src) {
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

async function davExists(env, key, src) {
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

function davLockDiscovery(lock) {
  if (!lock) return '<D:lockdiscovery/>';
  return '<D:lockdiscovery><D:activelock>' +
    '<D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope>' +
    '<D:depth>infinity</D:depth>' +
    '<D:owner><D:href>' + xmlEscape(lock.owner || '') + '</D:href></D:owner>' +
    '<D:timeout>Second-' + Math.max(0, Math.floor((lock.expires - Date.now()) / 1000)) + '</D:timeout>' +
    '<D:locktoken><D:href>' + xmlEscape(lock.token) + '</D:href></D:locktoken>' +
    '<D:lockroot><D:href>' + xmlEscape(davHref(lock.path || '')) + '</D:href></D:lockroot>' +
    '</D:activelock></D:lockdiscovery>';
}

function davPropResponse(key, info, lock) {
  const isFolder = !key || key.endsWith('/');
  const name = key ? key.replace(/\/$/, '').split('/').pop() : '';
  let p = '<D:response><D:href>' + xmlEscape(davHref(key)) + '</D:href><D:propstat><D:prop>';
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
  p += davLockDiscovery(lock);
  p += '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
  return p;
}

function hashCode(str) {
  let h = 0;
  const s = String(str || '');
  for (let i = 0; i < s.length; i++) { h = ((h << 5) - h + s.charCodeAt(i)) | 0; }
  return h;
}

async function davListChildren(env, prefix, session, meta, src) {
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

async function davPropfind(request, env, key, session, src) {
  const depth = String(request.headers.get('Depth') || '1').toLowerCase();
  const meta = await loadFileMeta(env, src);
  let body = '<?xml version="1.0" encoding="utf-8"?>\n<D:multistatus xmlns:D="DAV:">';

  if (key && !key.endsWith('/')) {
    const info = await davStatFile(env, key, src);
    if (!info) return davEmpty(404);
    if (!canAccessFile(meta, key, session.username, session.role)) return davEmpty(403);
    body += davPropResponse(key, info, await davActiveLockFor(env, key));
  } else {
    if (!(await davExists(env, key, src))) return davEmpty(404);
    body += davPropResponse(key, null, await davActiveLockFor(env, key));
    if (depth !== '0') {
      const children = await davListChildren(env, key, session, meta, src);
      for (let i = 0; i < children.length; i++) {
        body += davPropResponse(children[i].key, children[i].info, await davActiveLockFor(env, children[i].key));
      }
    }
  }

  body += '</D:multistatus>';
  return davXmlResponse(body, 207);
}

async function davGet(request, env, key, session, headOnly, src) {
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

async function davPut(request, env, key, session, src) {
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

async function davDelete(env, key, session, src) {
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

async function davMkcol(env, key, session, src) {
  if (!key) return davEmpty(405);
  if (!key.endsWith('/')) key += '/';
  if (isInternalKey(key)) return davEmpty(403);
  if (await davExists(env, key, src)) return davEmpty(405);
  const bucket = await dataBucketFor(env, src);
  await bucket.put(key, new Uint8Array(0), { httpMetadata: { contentType: 'application/x-directory' } });
  return davEmpty(201);
}

async function davMoveCopy(request, env, key, session, isCopy, src) {
  if (!key) return davEmpty(403);
  if (isInternalKey(key)) return davEmpty(403);

  const destHeader = request.headers.get('Destination');
  if (!destHeader) return davEmpty(400);
  let destKey = null;
  try {
    destKey = davKeyOf(new URL(destHeader, request.url).pathname);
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

async function davLock(request, env, key, session) {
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
        davLockDiscovery({ token: token, path: row.path, owner: session.username, expires: expires }) + '</D:prop>', 200);
    }
  }

  const database = await db(env);
  const newToken = 'opaquelocktoken:' + (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()));
  await database.prepare('DELETE FROM dav_locks WHERE expires <= ?').bind(Date.now()).run();
  await database.prepare('DELETE FROM dav_locks WHERE path = ?').bind(key).run();
  await database.prepare('INSERT INTO dav_locks (token, path, owner, created, expires) VALUES (?, ?, ?, ?, ?)')
    .bind(newToken, key, session.username, new Date().toISOString(), expires).run();

  const lock = { token: newToken, path: key, owner: session.username, expires: expires };
  return new Response('<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:">' + davLockDiscovery(lock) + '</D:prop>', {
    status: 200,
    headers: davHeaders({ 'Content-Type': 'application/xml; charset=utf-8', 'Lock-Token': '<' + newToken + '>' })
  });
}

async function davUnlock(request, env, key) {
  const token = (String(request.headers.get('Lock-Token') || '').match(/<([^>]+)>/) || [])[1] || davTokenFromIf(request);
  if (!token) return davEmpty(400);
  const database = await db(env);
  const row = await database.prepare('SELECT token, path FROM dav_locks WHERE token = ?').bind(token).first();
  if (!row) return davEmpty(409);
  await database.prepare('DELETE FROM dav_locks WHERE token = ?').bind(token).run();
  return davEmpty(204);
}

async function davProppatch(env, key, request) {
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
    xmlEscape(davHref(key)) + '</D:href><D:propstat><D:prop>';
  for (let i = 0; i < props.length; i++) body += '<D:' + props[i] + '/>';
  body += '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>';
  return davXmlResponse(body, 207);
}

async function handleWebdav(request, env, path) {
  if (request.method === 'OPTIONS') {
    return davEmpty(200, { 'Allow': DAV_ALLOW, 'Content-Length': '0' });
  }

  const auth = await davAuthenticate(request, env);
  if (!auth) {
    return new Response('需要登录：请用网盘的账号密码做 Basic 认证', {
      status: 401,
      headers: davHeaders({ 'WWW-Authenticate': 'Basic realm="Fireank Drive", charset="UTF-8"' })
    });
  }
  if (auth.limited) return davEmpty(429);

  const key = davKeyOf(new URL(request.url).pathname);
  if (key === null) return davEmpty(400);
  if (key && isInternalKey(key)) return davEmpty(403);

  // WebDAV 只在一个源上工作：设置里的 viewSrc（见 AGENTS.md §13 的限制说明）
  const davSrc = (await loadStorageSettings(env)).viewSrc;

  const method = request.method;

  if (method === 'PROPFIND') return await davPropfind(request, env, key, auth, davSrc);
  if (method === 'PROPPATCH') return await davProppatch(env, key, request);
  if (method === 'GET') return await davGet(request, env, key, auth, false, davSrc);
  if (method === 'HEAD') return await davGet(request, env, key, auth, true, davSrc);
  if (method === 'PUT') return await davPut(request, env, key, auth, davSrc);
  if (method === 'DELETE') return await davDelete(env, key, auth, davSrc);
  if (method === 'MKCOL') return await davMkcol(env, key, auth, davSrc);
  if (method === 'MOVE') return await davMoveCopy(request, env, key, auth, false, davSrc);
  if (method === 'COPY') return await davMoveCopy(request, env, key, auth, true, davSrc);
  if (method === 'LOCK') return await davLock(request, env, key, auth);
  if (method === 'UNLOCK') return await davUnlock(request, env, key);

  return davEmpty(405, { 'Allow': DAV_ALLOW });
}

// ============ 会话管理 ============

async function getTokenSecret(env) {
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

async function createSessionToken(username, role, env) {
  const expiry = Math.floor(Date.now() / 1000) + 7 * 24 * 3600; // 7 天有效
  const payload = JSON.stringify({ u: username, r: role, e: expiry });
  const payloadB64 = base64urlEncode(encoder.encode(payload));
  const secret = await getTokenSecret(env);
  const signature = base64urlEncode(await hmacSign(secret, encoder.encode(payloadB64)));
  return payloadB64 + '.' + signature;
}

async function verifySessionToken(token, env) {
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

async function getSession(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const match = cookie.match(/r2_session=([^;]+)/);
  if (!match) return null;
  return await verifySessionToken(match[1], env);
}

// ============ 元数据层（D1） ============
// 用户 / 通行密钥 / 文件索引 / 分享 / 文件请求 / 失败计数 / 存储用量 / 设置 / 分片旁路全部存在 D1，
// 文件字节仍然在 R2 或 S3。首次请求自动建表（CREATE TABLE IF NOT EXISTS，幂等）。
//
// 为什么从 R2 的 JSON 换成 D1：
//   旧写法是「读整个 _files_meta.json → 改 → 写回」，每次上传都重写全表，并发下会丢更新；
//   D1 有事务（batch）和索引，单文件读写是 O(1)，并发靠 SQL 语义兜底。
//
// 兼容旧部署：如果 D1 是空的、而 R2 里还有旧版 JSON 元数据，会自动做一次性导入
// （INSERT OR IGNORE，可重试），完成后写 settings.legacy_imported 标记，之后不再扫。

const D1_SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  username TEXT PRIMARY KEY,
  password_hash TEXT NOT NULL,
  password_salt TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',
  created TEXT
);
CREATE TABLE IF NOT EXISTS passkeys (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL,
  pub_key TEXT NOT NULL,
  alg TEXT,
  label TEXT,
  created TEXT,
  last_used TEXT,
  counter INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_passkeys_user ON passkeys(username);
CREATE TABLE IF NOT EXISTS files (
  key TEXT NOT NULL,
  owner TEXT,
  published INTEGER NOT NULL DEFAULT 0,
  uploaded TEXT,
  src TEXT NOT NULL DEFAULT 'r2',
  size INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key, src)
);
CREATE INDEX IF NOT EXISTS idx_files_owner ON files(owner);
CREATE INDEX IF NOT EXISTS idx_files_src ON files(src);
CREATE TABLE IF NOT EXISTS shares (
  id TEXT PRIMARY KEY,
  file_key TEXT NOT NULL,
  file_name TEXT,
  file_size INTEGER,
  file_type TEXT,
  created_by TEXT,
  created TEXT,
  expires_at TEXT,
  expire_hours INTEGER NOT NULL DEFAULT 0,
  passcode_hash TEXT NOT NULL DEFAULT '',
  passcode_salt TEXT NOT NULL DEFAULT '',
  src TEXT NOT NULL DEFAULT 'r2'
);
CREATE INDEX IF NOT EXISTS idx_shares_creator ON shares(created_by);
CREATE TABLE IF NOT EXISTS requests (
  id TEXT PRIMARY KEY,
  title TEXT,
  target_prefix TEXT,
  created_by TEXT,
  created TEXT,
  expires_at TEXT,
  expire_hours INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  bytes_used INTEGER NOT NULL DEFAULT 0,
  src TEXT NOT NULL DEFAULT 'r2'
);
CREATE INDEX IF NOT EXISTS idx_requests_creator ON requests(created_by);
CREATE TABLE IF NOT EXISTS attempts (
  key TEXT PRIMARY KEY,
  fails INTEGER NOT NULL DEFAULT 0,
  locked_until INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS storage (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  total_bytes INTEGER NOT NULL DEFAULT 0,
  r2_bytes INTEGER NOT NULL DEFAULT 0,
  s3_bytes INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS mpu_parts (
  upload_id TEXT NOT NULL,
  part_number INTEGER NOT NULL,
  etag TEXT,
  size INTEGER NOT NULL DEFAULT 0,
  created TEXT,
  PRIMARY KEY (upload_id, part_number)
);
CREATE TABLE IF NOT EXISTS dav_locks (
  token TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  owner TEXT,
  created TEXT,
  expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_dav_locks_path ON dav_locks(path);
CREATE TABLE IF NOT EXISTS mpu (
  upload_id TEXT PRIMARY KEY,
  src TEXT NOT NULL,
  key TEXT NOT NULL,
  created TEXT
);
`;

// 按 DB 实例记录「建过表 / 查过旧数据 / 做过结构迁移」，而不是全局布尔：
// 同一个 isolate 里可能会拿到不同的 DB 绑定（测试、灰度切换），全局标记会误判。
const d1Ready = new WeakSet();
const d1LegacyChecked = new WeakSet();
const d1Migrated = new WeakSet();

// —— 结构迁移（多存储源） ——
// SQLite 不能改主键，所以 files 要从 (key) 升到 (key, src) 只能「建新表 → 搬数据 → drop → rename」。
// 判断依据是 sqlite_master 里的建表语句；整个流程可重入（中途失败下次接着跑，数据在中间表里）。
async function d1TableSql(database, name) {
  try {
    const r = await database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").bind(name).first();
    return r ? String(r.sql || '') : '';
  } catch (e) { return ''; }
}

async function d1ColumnNames(database, table) {
  try {
    const res = await database.prepare('PRAGMA table_info(' + table + ')').all();
    return (res.results || []).map(function(r) { return String(r.name); });
  } catch (e) { return []; }
}

const FILES_PK_UPGRADE_SQL =
  'CREATE TABLE IF NOT EXISTS files_pk_upgrade (' +
  'key TEXT NOT NULL, owner TEXT, published INTEGER NOT NULL DEFAULT 0, ' +
  'uploaded TEXT, src TEXT NOT NULL DEFAULT \'r2\', size INTEGER NOT NULL DEFAULT 0, ' +
  'PRIMARY KEY (key, src))';

async function migrateFilesPrimaryKey(database) {
  const sql = await d1TableSql(database, 'files');
  if (!sql) return;                                     // 表还没建（首次请求）→ D1_SCHEMA 已是新形状
  // 已经是复合主键就直接过。写法固定为 PRIMARY KEY (key, src)，这里宽松匹配空白与列序。
  if (/primary\s+key\s*\(\s*key\s*,\s*src\s*\)/i.test(sql)) return;

  await database.prepare(FILES_PK_UPGRADE_SQL).run();

  // 老库可能连 src 列都没有（更早的版本），按实际列拼 SELECT
  const cols = await d1ColumnNames(database, 'files');
  const has = function(c) { return cols.indexOf(c) >= 0; };
  const pick = function(c, fallback) { return has(c) ? c : (fallback + ' AS ' + c); };
  const select = [
    'key',
    pick('owner', 'NULL'),
    pick('published', '0'),
    pick('uploaded', 'NULL'),
    has('src') ? "COALESCE(NULLIF(src, ''), 'r2')" : "'r2'",
    pick('size', '0')
  ].join(', ');
  await database.prepare('INSERT OR IGNORE INTO files_pk_upgrade (key, owner, published, uploaded, src, size) ' +
    'SELECT ' + select + ' FROM files').run();

  await database.prepare('DROP TABLE files').run();
  await database.prepare('ALTER TABLE files_pk_upgrade RENAME TO files').run();
  await database.prepare('CREATE INDEX IF NOT EXISTS idx_files_owner ON files(owner)').run();
  await database.prepare('CREATE INDEX IF NOT EXISTS idx_files_src ON files(src)').run();
}

// 加一列（幂等）：先试 PRAGMA，不支持 PRAGMA 的实现退回「SELECT 该列」探测。
async function d1EnsureColumn(database, table, column, ddl) {
  const cols = await d1ColumnNames(database, table);
  if (cols.length) {
    if (cols.indexOf(column) >= 0) return false;
  } else {
    try {
      await database.prepare('SELECT ' + column + ' FROM ' + table + ' LIMIT 1').first();
      return false;                                     // 能查出来说明列已存在
    } catch (e) { /* 查不出来 → 认为缺列，往下加 */ }
  }
  try {
    await database.prepare('ALTER TABLE ' + table + ' ADD COLUMN ' + ddl).run();
    return true;
  } catch (e) {
    // 并发下另一个请求已经加过：再探测一次，已存在就当成功
    const again = await d1ColumnNames(database, table);
    if (again.indexOf(column) >= 0) return false;
    throw e;
  }
}

async function runSchemaMigrations(database) {
  await migrateFilesPrimaryKey(database);
  await d1EnsureColumn(database, 'shares', 'src', "src TEXT NOT NULL DEFAULT 'r2'");
  await d1EnsureColumn(database, 'requests', 'src', "src TEXT NOT NULL DEFAULT 'r2'");
}

// 所有元数据访问的唯一入口：确保有绑定、建好表、旧数据已导入
async function db(env) {
  if (!env || !env.DB) {
    throw new Error('未绑定 D1 数据库：请添加名为 DB 的 D1 绑定（Dashboard → 设置 → 绑定 → D1，或 wrangler.jsonc 里的 d1_databases）');
  }
  if (!d1Ready.has(env.DB)) {
    // 注意：D1 的 exec() 是**按行**切分执行，多行 CREATE TABLE 会报 incomplete input。
    // 所以这里拆成单条语句走 batch（prepare 支持多行 SQL，且整批在一个事务里）。
    const stmts = D1_SCHEMA.split(';').map(function(x) { return x.trim(); }).filter(function(x) { return x; })
      .map(function(sql) { return env.DB.prepare(sql); });
    await env.DB.batch(stmts);
    d1Ready.add(env.DB);
  }
  if (!d1Migrated.has(env.DB)) {
    // 先加标记再迁移：迁移抛错时本次请求会失败，但下一次请求不会再跑一遍
    // （迁移本身可重入，靠 files_pk_upgrade 中间表兜底）。
    d1Migrated.add(env.DB);
    try {
      await runSchemaMigrations(env.DB);
    } catch (e) {
      d1Migrated.delete(env.DB);                        // 失败就允许重试
      throw e;
    }
  }
  if (!d1LegacyChecked.has(env.DB)) {
    d1LegacyChecked.add(env.DB);
    try {
      const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'legacy_imported'").first();
      if (!row || !row.value) await importLegacyR2(env);
    } catch (e) {
      // 导入失败不阻塞服务：清掉标记，下次请求重试
      d1LegacyChecked.delete(env.DB);
    }
  }
  return env.DB;
}

// 把旧版存在 R2 的 JSON 元数据一次性搬进 D1
async function importLegacyR2(env) {
  const bucket = env.MY_BUCKET;
  const statements = [];
  const add = function(sql) {
    const args = Array.prototype.slice.call(arguments, 1);
    const stmt = env.DB.prepare(sql);
    statements.push(stmt.bind.apply(stmt, args));
  };
  const readJson = async function(key) {
    try {
      const o = await bucket.get(key);
      if (!o) return null;
      return JSON.parse(await o.text());
    } catch (e) { return null; }
  };
  const listPrefix = async function(prefix) {
    const out = [];
    let cursor = null;
    do {
      const opts = { prefix: prefix, limit: 1000 };
      if (cursor) opts.cursor = cursor;
      const page = await bucket.list(opts);
      out.push.apply(out, page.objects || []);
      cursor = page.truncated ? page.cursor : null;
    } while (cursor && out.length < 5000);
    return out;
  };

  const users = await readJson('_users/users.json');
  if (Array.isArray(users)) {
    for (const u of users) {
      if (!u || !u.username) continue;
      add('INSERT OR IGNORE INTO users (username, password_hash, password_salt, role, created) VALUES (?, ?, ?, ?, ?)',
        u.username, u.passwordHash || '', u.passwordSalt || '', u.role || 'user', u.created || '');
    }
  }

  const passkeys = await readJson('_users/passkeys.json');
  if (passkeys && typeof passkeys === 'object') {
    for (const username of Object.keys(passkeys)) {
      const list = passkeys[username];
      if (!Array.isArray(list)) continue;
      for (const p of list) {
        if (!p || !p.id) continue;
        add('INSERT OR IGNORE INTO passkeys (id, username, pub_key, alg, label, created, last_used, counter) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          p.id, username, p.pubKey || '', p.alg || 'ES256', p.label || '', p.created || '', p.lastUsed || null, Number(p.counter) || 0);
      }
    }
  }

  const fileMeta = await readJson('_files_meta.json');
  const files = (fileMeta && fileMeta.files) || {};
  for (const key of Object.keys(files)) {
    const f = files[key] || {};
    add('INSERT OR IGNORE INTO files (key, owner, published, uploaded, src, size) VALUES (?, ?, ?, ?, ?, ?)',
      key, f.owner || '', f.published ? 1 : 0, f.uploaded || '', f.src === 's3' ? 's3' : 'r2', 0);
  }

  const storageMeta = await readJson('_storage_meta.json');
  if (storageMeta) {
    const total = Number(storageMeta.totalBytes) || 0;
    add('INSERT OR IGNORE INTO storage (id, total_bytes, r2_bytes, s3_bytes) VALUES (1, ?, ?, ?)',
      total, Number(storageMeta.r2Bytes) || total, Number(storageMeta.s3Bytes) || 0);
  }

  for (const obj of await listPrefix('_shares/')) {
    const s = await readJson(obj.key).catch(function() { return null; });
    if (!s) continue;
    const id = String(obj.key).replace('_shares/', '').replace('.json', '');
    add('INSERT OR IGNORE INTO shares (id, file_key, file_name, file_size, file_type, created_by, created, expires_at, expire_hours, passcode_hash, passcode_salt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, s.fileKey || '', s.fileName || '', Number(s.fileSize) || 0, s.fileType || '', s.createdBy || '',
      s.created || '', s.expiresAt || null, Number(s.expireHours) || 0, s.passcodeHash || '', s.passcodeSalt || '');
  }

  for (const obj of await listPrefix('_requests/')) {
    const r = await readJson(obj.key).catch(function() { return null; });
    if (!r) continue;
    const id = String(obj.key).replace('_requests/', '').replace('.json', '');
    add('INSERT OR IGNORE INTO requests (id, title, target_prefix, created_by, created, expires_at, expire_hours, file_count, bytes_used) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      id, r.title || '', r.targetPrefix || '', r.createdBy || '', r.created || '',
      r.expiresAt || null, Number(r.expireHours) || 0, Number(r.fileCount) || 0, Number(r.bytesUsed) || 0);
  }

  for (const obj of await listPrefix('_attempts/')) {
    const a = await readJson(obj.key).catch(function() { return null; });
    if (!a) continue;
    const key = String(obj.key).replace('_attempts/', '').replace('.json', '');
    add('INSERT OR IGNORE INTO attempts (key, fails, locked_until) VALUES (?, ?, ?)',
      key, Number(a.fails) || 0, Number(a.lockedUntil) || 0);
  }

  const settingsRaw = await readJson('_settings/storage.json');
  if (settingsRaw) {
    add("INSERT OR IGNORE INTO settings (key, value) VALUES ('storage', ?)", JSON.stringify(settingsRaw));
  }

  for (const obj of await listPrefix('_settings/mpu/')) {
    const m = await readJson(obj.key).catch(function() { return null; });
    if (!m) continue;
    const id = String(obj.key).replace('_settings/mpu/', '').replace('.json', '');
    add('INSERT OR IGNORE INTO mpu (upload_id, src, key, created) VALUES (?, ?, ?, ?)',
      id, m.src === 's3' ? 's3' : 'r2', m.key || '', m.created || '');
  }

  statements.push(env.DB.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('legacy_imported', ?)")
    .bind(new Date().toISOString()));

  for (let i = 0; i < statements.length; i += 40) {
    await env.DB.batch(statements.slice(i, i + 40));
  }

  // 旧元数据里的 src 只有 'r2'|'s3' 两值。上面刚把旧的 storage 设置原样写进 settings，
  // 这里把它按新形状迁一次，拿到那个 S3 源的真实 id，再把 src='s3' 的记录改过去。
  // （没有 S3 源就保持原样：宁可读不出来报「源已被移除」，也不要猜一个错的后端去读。）
  try {
    const migrated = await loadStorageSettings(env);
    const s3Source = migrated.sources.filter(function(s) { return s.type === 's3'; })[0];
    if (s3Source) {
      await env.DB.prepare('UPDATE files SET src = ? WHERE src = ?').bind(s3Source.id, 's3').run();
      await env.DB.prepare('UPDATE mpu SET src = ? WHERE src = ?').bind(s3Source.id, 's3').run();
    }
  } catch (e) { /* 迁移失败不影响导入本身 */ }
}

// ============ 用户管理（D1 users） ============

async function loadUsers(env) {
  const database = await db(env);
  const res = await database.prepare('SELECT username, password_hash, password_salt, role, created FROM users ORDER BY created').all();
  return (res.results || []).map(function(r) {
    return {
      username: r.username,
      passwordHash: r.password_hash,
      passwordSalt: r.password_salt,
      role: r.role || 'user',
      created: r.created || ''
    };
  });
}

// 整表替换用事务（batch）完成：要么全成功，要么全不动
async function saveUsers(env, users) {
  const database = await db(env);
  const stmts = [database.prepare('DELETE FROM users')];
  for (const u of users || []) {
    stmts.push(database.prepare(
      'INSERT INTO users (username, password_hash, password_salt, role, created) VALUES (?, ?, ?, ?, ?)'
    ).bind(u.username, u.passwordHash || '', u.passwordSalt || '', u.role || 'user', u.created || ''));
  }
  await database.batch(stmts);
}

// ============ 文件元数据（所有权 & 公开状态 & 存储来源） ============
// 主键是 (key, src)：同一路径可以在多个源上各有一条记录，各自独立（大小、归属、公开状态）。
// src 现在存的是**存储源 id**（'r2' 或 's3-xxxxxxxx'），不再是老的 'r2'|'s3' 两值。

function fileRowToMeta(r) {
  return {
    owner: r.owner || '',
    published: !!r.published,
    uploaded: r.uploaded || '',
    size: Number(r.size) || 0,
    src: String(r.src || R2_SOURCE_ID)
  };
}

const FILE_META_COLS = 'key, owner, published, uploaded, src, size';

// 全量（列表 / 搜索 / 管理端需要）。带 src 只取该源；不带 src 取全部源。
// 不带 src 时同一个 key 会出现多条，后写的覆盖前面的 —— 只用于「存在性/权限」这类
// 与源无关的判断；要按源区分必须显式传 src。
async function loadFileMeta(env, src) {
  const database = await db(env);
  let res;
  if (src) {
    res = await database.prepare('SELECT ' + FILE_META_COLS + ' FROM files WHERE src = ?').bind(src).all();
  } else {
    res = await database.prepare('SELECT ' + FILE_META_COLS + ' FROM files').all();
  }
  const files = {};
  for (const r of (res.results || [])) files[r.key] = fileRowToMeta(r);
  return { files: files };
}

// 单个（下载 / 详情 / 分享 / 删除 / 移动等热路径，O(1)）。
// 带 src → 精确那一条；不带 src → 优先 viewSrc 那条，再退到任意一条（决定「裸 key 该读哪个源」）。
async function getFileMeta(env, key, src) {
  const database = await db(env);
  if (src) {
    const r = await database.prepare('SELECT ' + FILE_META_COLS + ' FROM files WHERE key = ? AND src = ?')
      .bind(key, src).first();
    return r ? fileRowToMeta(r) : null;
  }
  const settings = await loadStorageSettings(env);
  const preferred = await database.prepare('SELECT ' + FILE_META_COLS + ' FROM files WHERE key = ? AND src = ?')
    .bind(key, settings.viewSrc).first();
  if (preferred) return fileRowToMeta(preferred);
  const any = await database.prepare('SELECT ' + FILE_META_COLS + ' FROM files WHERE key = ? ' +
    'ORDER BY CASE WHEN src = \'' + R2_SOURCE_ID + '\' THEN 0 ELSE 1 END, src LIMIT 1').bind(key).first();
  return any ? fileRowToMeta(any) : null;
}

async function upsertFileMeta(env, key, entry, size) {
  const database = await db(env);
  const src = String((entry && entry.src) || R2_SOURCE_ID);
  await database.prepare(
    'INSERT INTO files (key, owner, published, uploaded, src, size) VALUES (?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT(key, src) DO UPDATE SET owner = excluded.owner, published = excluded.published, ' +
    'uploaded = excluded.uploaded, size = excluded.size'
  ).bind(key, (entry && entry.owner) || '', entry && entry.published ? 1 : 0,
    (entry && entry.uploaded) || '', src, Number(size) || 0).run();
}

// 带 src → 只删该源那份；不带 src → 把这个 key 在所有源上的记录都删掉
// （网页端「删文件不带 src」= 彻底删掉这个路径的全部副本，行为固定可预期）
async function deleteFileMeta(env, keys, src) {
  const database = await db(env);
  const list = Array.isArray(keys) ? keys : [keys];
  if (!list.length) return;
  const sql = src ? 'DELETE FROM files WHERE key = ? AND src = ?' : 'DELETE FROM files WHERE key = ?';
  const stmts = list.map(function(k) {
    return src ? database.prepare(sql).bind(k, src) : database.prepare(sql).bind(k);
  });
  for (let i = 0; i < stmts.length; i += 50) {
    await database.batch(stmts.slice(i, i + 50));
  }
}

// 带 src → 只改该源那条；不带 src → 改这个 key 的所有副本（重命名要一起动，否则副本会分叉）
async function renameFileMeta(env, oldKey, newKey, src) {
  const database = await db(env);
  if (src) {
    await database.prepare('UPDATE files SET key = ? WHERE key = ? AND src = ?').bind(newKey, oldKey, src).run();
  } else {
    await database.prepare('UPDATE files SET key = ? WHERE key = ?').bind(newKey, oldKey).run();
  }
}

async function setFilePublished(env, key, published) {
  const database = await db(env);
  await database.prepare('UPDATE files SET published = ? WHERE key = ?').bind(published ? 1 : 0, key).run();
}

// ============ 存储用量追踪（D1 storage 单行表） ============

async function loadStorageMeta(env) {
  const database = await db(env);
  const r = await database.prepare('SELECT total_bytes, r2_bytes, s3_bytes FROM storage WHERE id = 1').first();
  if (!r) return { totalBytes: 0, r2Bytes: 0, s3Bytes: 0 };
  return {
    totalBytes: Number(r.total_bytes) || 0,
    r2Bytes: Number(r.r2_bytes) || 0,
    s3Bytes: Number(r.s3_bytes) || 0
  };
}

// 按来源加减用量，并同步 totalBytes。
// 注意：storage 表只有 r2_bytes / s3_bytes 两列（历史形状，不改），所以**所有非 R2 源
// 都汇总进 s3Bytes**。这个本地计数只是 R2 的兜底（未配 CF 凭据时）与调试用；
// 每个 S3 源自己的真实用量由 computeS3Usage 现算，不依赖这张表。
function addStorageBytes(store, src, delta) {
  const field = String(src || R2_SOURCE_ID) === R2_SOURCE_ID ? 'r2Bytes' : 's3Bytes';
  store[field] = Math.max(0, (store[field] || 0) + delta);
  store.totalBytes = Math.max(0, (store.totalBytes || 0) + delta);
  return store;
}

async function saveStorageMeta(env, meta) {
  const database = await db(env);
  await database.prepare(
    'INSERT INTO storage (id, total_bytes, r2_bytes, s3_bytes) VALUES (1, ?, ?, ?) ' +
    'ON CONFLICT(id) DO UPDATE SET total_bytes = excluded.total_bytes, ' +
    'r2_bytes = excluded.r2_bytes, s3_bytes = excluded.s3_bytes'
  ).bind(Math.max(0, (meta && meta.totalBytes) || 0),
    Math.max(0, (meta && meta.r2Bytes) || 0),
    Math.max(0, (meta && meta.s3Bytes) || 0)).run();
}

// 单条权限判断（D1 单行查出来后用，避免为了一个文件扫全表）
function canAccessEntry(fm, username, role) {
  if (role === 'admin') return true;
  if (!fm) return false;
  if (fm.owner === username) return true;
  return !!fm.published;
}

// 检查用户是否有权访问某个文件（需要全量 meta 的场景：列表 / 搜索）
function canAccessFile(meta, key, username, role) {
  if (role === 'admin') return true;
  const fileMeta = (meta.files || {})[key];
  if (!fileMeta) return false;
  if (fileMeta.owner === username) return true;
  if (fileMeta.published) return true;
  return false;
}

// ============ 分享链接管理 ============

function generateShareId() {
  return crypto.randomUUID ? crypto.randomUUID().slice(0, 8) :
    Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 10);
}

// 自定义链接（/s/<id>、/r/<id> 里的那段）：
// 只允许 URL 安全字符，长度 3–64；返回 { id } 或 { error }。
// 不允许出现 "/"——客户端路由是按 pathname 前缀截取的，带斜杠会解析错。
const RESERVED_LINK_IDS = ['api', 's', 'r', 'dav', 'admin', 'login', 'logout', 'static', 'media', 'new', 'edit', 'delete'];

function normalizeCustomId(raw) {
  const s = String(raw || '').trim();
  if (!s) return { id: '' };
  if (!/^[A-Za-z0-9_-]{3,64}$/.test(s)) {
    return { error: '自定义链接只能用 3–64 位字母、数字、下划线或短横线' };
  }
  if (RESERVED_LINK_IDS.indexOf(s.toLowerCase()) >= 0) {
    return { error: '这个链接名是系统保留字，换一个' };
  }
  return { id: s };
}

// 读某个计数键的状态；过期自动视为清零
async function loadAttempt(env, key) {
  const database = await db(env);
  const r = await database.prepare('SELECT fails, locked_until FROM attempts WHERE key = ?').bind(key).first();
  if (!r) return { fails: 0, lockedUntil: 0 };
  const lockedUntil = Number(r.locked_until) || 0;
  if (lockedUntil && lockedUntil <= Date.now()) return { fails: 0, lockedUntil: 0 }; // 锁已到期，重置
  return { fails: Number(r.fails) || 0, lockedUntil: lockedUntil };
}

async function saveAttempt(env, key, state) {
  const database = await db(env);
  await database.prepare(
    'INSERT INTO attempts (key, fails, locked_until) VALUES (?, ?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET fails = excluded.fails, locked_until = excluded.locked_until'
  ).bind(key, Number(state.fails) || 0, Number(state.lockedUntil) || 0).run();
}

async function clearAttempt(env, key) {
  try {
    const database = await db(env);
    await database.prepare('DELETE FROM attempts WHERE key = ?').bind(key).run();
  } catch (e) { /* 忽略 */ }
}

// 检查一组计数键是否处于锁定期。返回 {locked, until, remaining}
async function checkLocked(env, keys) {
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
async function recordFail(env, keys, maxFails, lockMs) {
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
function formatLockRemaining(ms) {
  const mins = Math.ceil(ms / 60000);
  if (mins < 60) return mins + ' 分钟';
  const hours = Math.floor(mins / 60);
  const rest = mins % 60;
  return rest ? hours + ' 小时 ' + rest + ' 分钟' : hours + ' 小时';
}

// 取客户端 IP（Cloudflare 会填 CF-Connecting-IP）
function clientIp(request) {
  return request.headers.get('CF-Connecting-IP') || 'unknown';
}

// 生成 4 位随机数字提取码（0000-9999，含前导零，均匀分布）
// 刻意不用 Math.random：crypto 是密码学安全随机源，避免提取码可被预测
function generateNumericPasscode() {
  const buf = crypto.getRandomValues(new Uint32Array(1));
  return String(buf[0] % 10000).padStart(4, '0');
}

async function loadShare(env, shareId) {
  const database = await db(env);
  const r = await database.prepare('SELECT * FROM shares WHERE id = ?').bind(shareId).first();
  if (!r) return null;
  return {
    fileKey: r.file_key || '',
    createdBy: r.created_by || '',
    created: r.created || '',
    fileName: r.file_name || '',
    fileSize: Number(r.file_size) || 0,
    fileType: r.file_type || '',
    expireHours: Number(r.expire_hours) || 0,
    expiresAt: r.expires_at || null,
    passcodeHash: r.passcode_hash || '',
    passcodeSalt: r.passcode_salt || '',
    // 分享钉在创建时那个源上：同一个 key 可能在多个源各有一份，
    // 固定住才能保证分享链接长期稳定（不会因为切了 viewSrc 就指向另一份）。
    src: String(r.src || R2_SOURCE_ID)
  };
}

async function saveShare(env, shareId, data) {
  const database = await db(env);
  await database.prepare(
    'INSERT INTO shares (id, file_key, file_name, file_size, file_type, created_by, created, expires_at, expire_hours, passcode_hash, passcode_salt, src) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT(id) DO UPDATE SET file_key = excluded.file_key, file_name = excluded.file_name, ' +
    'file_size = excluded.file_size, file_type = excluded.file_type, created_by = excluded.created_by, ' +
    'created = excluded.created, expires_at = excluded.expires_at, expire_hours = excluded.expire_hours, ' +
    'passcode_hash = excluded.passcode_hash, passcode_salt = excluded.passcode_salt, src = excluded.src'
  ).bind(shareId, data.fileKey || '', data.fileName || '', Number(data.fileSize) || 0,
    data.fileType || '', data.createdBy || '', data.created || '', data.expiresAt || null,
    Number(data.expireHours) || 0, data.passcodeHash || '', data.passcodeSalt || '',
    String(data.src || R2_SOURCE_ID)).run();
}

async function deleteShare(env, shareId) {
  const database = await db(env);
  await database.prepare('DELETE FROM shares WHERE id = ?').bind(shareId).run();
}

// ============ Auth API ============

// ============ Turnstile 人机验证（仅用于账号密码登录） ============
// 未配置 TURNSTILE_SECRET 时自动跳过（向后兼容，不影响既有部署）
async function verifyTurnstile(env, token, ip) {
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

async function handleLogin(request, env) {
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

function handleLogout() {
  const resp = jsonResponse({ success: true });
  clearSessionCookie(resp);
  return resp;
}

async function handleAuthCheck(request, env) {
  const session = await getSession(request, env);
  if (!session) {
    return jsonResponse({ error: '未登录', code: 'AUTH_REQUIRED' }, 401);
  }
  const payload = { username: session.username, role: session.role };
  // 仅管理员返回安全配置状态（普通用户返回会让配置状态外泄）
  if (session.role === 'admin') payload.security = await adminSecurityInfo(env);
  return jsonResponse(payload);
}

// ============ 通行密钥（WebAuthn / Passkey） ============
// 仅支持 ES256（ECDSA P-256 + SHA-256）——Windows Hello / Android / iOS / macOS
// 平台认证器默认算法即为 ES256；其他算法在注册时明确拒绝并给出提示。
// 凭据存储：R2 `_users/passkeys.json` = { "<username>": [ {id, pubKey, alg, label, created, lastUsed, counter} ] }
// 挑战值不落库：HMAC 签名后交给客户端，回来验签 + 校验时效（无状态，不增加存储）

const CHALLENGE_TTL_MS = 5 * 60 * 1000;

// ============ 失败次数限速 ============
// 规则：连续输错 MAX_FAILS 次 → 锁定 LOCK_MS。计数按「用户名」和「IP」两个维度各记一份，
// 任一维度达到上限即拒绝。存 R2（项目无 Durable Objects，且 Workers 实例间不共享内存）。
const MAX_LOGIN_FAILS = 10;
const LOCK_MS = 24 * 60 * 60 * 1000;        // 登录锁 24 小时
const MAX_PASSCODE_FAILS = 10;
const PASSCODE_LOCK_MS = 24 * 60 * 60 * 1000; // 提取码同样规则

// 分享提取码通行证有效期（通过后 12 小时内免重复输入）
const SHARE_PASS_TTL_MS = 12 * 60 * 60 * 1000;

// P-256 公钥的 SPKI DER 前缀（'raw' 导入不被支持时的回退路径）
const P256_SPKI_PREFIX_B64 = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAA';

function newChallenge() {
  return base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

async function signChallengeToken(env, challenge, username, type) {
  const payload = JSON.stringify({ c: challenge, u: username, t: type, e: Date.now() + CHALLENGE_TTL_MS });
  const payloadB64 = base64urlEncode(encoder.encode(payload));
  const secret = await getTokenSecret(env);
  return payloadB64 + '.' + base64urlEncode(await hmacSign(secret, encoder.encode(payloadB64)));
}

async function verifyChallengeToken(env, token, type) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 2) return null;
    const secret = await getTokenSecret(env);
    const expected = base64urlEncode(await hmacSign(secret, encoder.encode(parts[0])));
    if (expected !== parts[1]) return null;
    const payload = JSON.parse(decoder.decode(base64urlDecode(parts[0])));
    if (payload.t !== type) return null;
    if (!payload.e || payload.e < Date.now()) return null;
    return payload;
  } catch (e) { return null; }
}

async function loadPasskeys(env) {
  const database = await db(env);
  const res = await database.prepare('SELECT id, username, pub_key, alg, label, created, last_used, counter FROM passkeys').all();
  const out = {};
  for (const r of (res.results || [])) {
    if (!out[r.username]) out[r.username] = [];
    out[r.username].push({
      id: r.id,
      pubKey: r.pub_key,
      alg: r.alg || 'ES256',
      label: r.label || '',
      created: r.created || '',
      lastUsed: r.last_used || null,
      counter: Number(r.counter) || 0
    });
  }
  return out;
}

// 整表替换（事务）：注册/删除凭据时调用；登录只更新时间戳，走 updatePasskeyUsage
async function savePasskeys(env, data) {
  const database = await db(env);
  const stmts = [database.prepare('DELETE FROM passkeys')];
  for (const username of Object.keys(data || {})) {
    for (const p of (data[username] || [])) {
      stmts.push(database.prepare(
        'INSERT INTO passkeys (id, username, pub_key, alg, label, created, last_used, counter) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'
      ).bind(p.id, username, p.pubKey || '', p.alg || 'ES256', p.label || '',
        p.created || '', p.lastUsed || null, Number(p.counter) || 0));
    }
  }
  await database.batch(stmts);
}

async function updatePasskeyUsage(env, id, lastUsed, counter) {
  const database = await db(env);
  await database.prepare('UPDATE passkeys SET last_used = ?, counter = ? WHERE id = ?')
    .bind(lastUsed, Number(counter) || 0, id).run();
}

// 最小 CBOR 解码器（仅覆盖 WebAuthn 用到的类型）
function cborDecode(data, off) {
  off = off || 0;
  const first = data[off++];
  const major = first >> 5;
  const info = first & 31;
  let len = info;
  if (info === 24) { len = data[off++]; }
  else if (info === 25) { len = (data[off] << 8) | data[off + 1]; off += 2; }
  else if (info === 26) { len = data[off] * 0x1000000 + (data[off + 1] << 16) + (data[off + 2] << 8) + data[off + 3]; off += 4; }
  else if (info === 27) { let v = 0; for (let i = 0; i < 8; i++) v = v * 256 + data[off++]; len = v; }
  if (major === 0) return [len, off];
  if (major === 1) return [-1 - len, off];
  if (major === 2) return [data.slice(off, off + len), off + len];
  if (major === 3) return [decoder.decode(data.slice(off, off + len)), off + len];
  if (major === 4) {
    const arr = [];
    for (let i = 0; i < len; i++) { const r = cborDecode(data, off); arr.push(r[0]); off = r[1]; }
    return [arr, off];
  }
  if (major === 5) {
    const map = {};
    for (let i = 0; i < len; i++) {
      const k = cborDecode(data, off); off = k[1];
      const v = cborDecode(data, off); off = v[1];
      map[String(k[0])] = v[0];
    }
    return [map, off];
  }
  if (major === 7) return [null, off];
  throw new Error('CBOR 解码失败: 不支持的 major type ' + major);
}

// COSE(ES256) → 未压缩点 0x04||x||y
function coseToRawP256(cose) {
  if (cose['1'] !== 2) throw new Error('该凭据不是 EC2 类型密钥');
  if (cose['3'] !== -7) throw new Error('该通行密钥使用非 ES256 算法，暂不支持（请在认证器设置中改用 ES256）');
  if (cose['-1'] !== 1) throw new Error('仅支持 P-256 曲线');
  const x = cose['-2'], y = cose['-3'];
  if (!x || !y || x.length !== 32 || y.length !== 32) throw new Error('公钥坐标长度异常');
  const raw = new Uint8Array(65);
  raw[0] = 4;
  raw.set(x, 1);
  raw.set(y, 33);
  return raw;
}

// WebAuthn 的 ES256 签名是 DER 编码（SEQUENCE{INTEGER r, INTEGER s}），
// WebCrypto 的 verify 需要 r||s 定长拼接，这里做转换（含去前导零 / 左侧补零）
function derToP1363(der, size) {
  let i = 0;
  if (der[i++] !== 0x30) throw new Error('签名 DER 结构异常');
  let total = der[i++];
  if (total & 0x80) {
    const n = total & 0x7f;
    total = 0;
    for (let k = 0; k < n; k++) total = total * 256 + der[i++];
  }
  if (der[i++] !== 0x02) throw new Error('签名 DER 缺少 r');
  const rlen = der[i++];
  const r = der.slice(i, i + rlen);
  i += rlen;
  if (der[i++] !== 0x02) throw new Error('签名 DER 缺少 s');
  const slen = der[i++];
  const s = der.slice(i, i + slen);
  function norm(b) {
    let out = b;
    while (out.length > size && out[0] === 0) out = out.slice(1);
    if (out.length === size) return out;
    const padded = new Uint8Array(size);
    padded.set(out, size - out.length);
    return padded;
  }
  const res = new Uint8Array(size * 2);
  res.set(norm(r), 0);
  res.set(norm(s), size);
  return res;
}

// 导入 P-256 公钥：优先 raw，失败则用 SPKI 包装
async function importP256PublicKey(rawPoint) {
  try {
    return await crypto.subtle.importKey('raw', rawPoint, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  } catch (e) {
    const prefix = base64urlDecode(P256_SPKI_PREFIX_B64);
    const spki = new Uint8Array(prefix.length + rawPoint.length);
    spki.set(prefix, 0);
    spki.set(rawPoint, prefix.length);
    return await crypto.subtle.importKey('spki', spki, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  }
}

function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

function rpIdFromRequest(request) {
  return new URL(request.url).hostname;
}

function originFromRequest(request) {
  const u = new URL(request.url);
  return u.protocol + '//' + u.host;
}

// POST /api/passkey/register/begin（需登录）
async function handlePasskeyRegisterBegin(request, env, session) {
  const challenge = newChallenge();
  const challengeToken = await signChallengeToken(env, challenge, session.username, 'register');
  return jsonResponse({
    success: true,
    challengeToken: challengeToken,
    publicKey: {
      challenge: challenge,
      rp: { id: rpIdFromRequest(request), name: 'R2 Cloud Drive' },
      user: {
        id: base64urlEncode(encoder.encode(session.username)),
        name: session.username,
        displayName: session.username
      },
      pubKeyCredParams: [{ type: 'public-key', alg: -7 }],
      timeout: 60000,
      attestation: 'none',
      // residentKey 必须为 required：免用户名登录依赖"可发现凭据"（常驻密钥）
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'preferred' }
    }
  });
}

// POST /api/passkey/register/finish（需登录）
async function handlePasskeyRegisterFinish(request, env, session) {
  const body = await request.json().catch(function() { return {}; });
  const payload = await verifyChallengeToken(env, body.challengeToken, 'register');
  if (!payload) return jsonResponse({ error: '注册会话已过期，请重试' }, 400);
  if (payload.u !== session.username) return jsonResponse({ error: '注册会话与当前用户不匹配' }, 403);

  const clientDataBytes = base64urlDecode(body.clientDataJSON || '');
  let clientData;
  try { clientData = JSON.parse(decoder.decode(clientDataBytes)); }
  catch (e) { return jsonResponse({ error: '客户端数据解析失败' }, 400); }
  if (clientData.type !== 'webauthn.create') return jsonResponse({ error: '客户端响应类型错误' }, 400);
  if (clientData.challenge !== payload.c) return jsonResponse({ error: '挑战值不匹配' }, 400);
  if (clientData.origin !== originFromRequest(request)) return jsonResponse({ error: '来源校验失败' }, 400);

  let authData;
  try {
    const attestation = cborDecode(base64urlDecode(body.attestationObject || ''))[0];
    authData = attestation && attestation.authData;
  } catch (e) {
    return jsonResponse({ error: '认证器数据解析失败' }, 400);
  }
  if (!authData || !authData.length || authData.length < 55) {
    return jsonResponse({ error: '缺少有效的认证器数据' }, 400);
  }

  const expectedRpIdHash = base64urlEncode(new Uint8Array(await sha256(encoder.encode(rpIdFromRequest(request)))));
  if (base64urlEncode(authData.slice(0, 32)) !== expectedRpIdHash) {
    return jsonResponse({ error: 'RP ID 校验失败（访问域名与注册域名不一致）' }, 400);
  }
  const flags = authData[32];
  if (!(flags & 0x01)) return jsonResponse({ error: '需要用户本机验证（触摸 / 生物识别）' }, 400);
  if (!(flags & 0x40)) return jsonResponse({ error: '认证器未返回凭据公钥' }, 400);

  const credIdLen = (authData[53] << 8) | authData[54];
  if (!credIdLen || authData.length < 55 + credIdLen) {
    return jsonResponse({ error: '凭据 ID 解析失败' }, 400);
  }
  const credId = authData.slice(55, 55 + credIdLen);

  let rawPoint;
  try {
    rawPoint = coseToRawP256(cborDecode(authData.slice(55 + credIdLen))[0]);
  } catch (e) {
    return jsonResponse({ error: e.message }, 400);
  }

  const signCount = (authData[33] << 24) | (authData[34] << 16) | (authData[35] << 8) | authData[36];
  const credIdB64 = base64urlEncode(credId);

  const all = await loadPasskeys(env);
  const mine = all[session.username] || [];
  if (mine.some(function(p) { return p.id === credIdB64; })) {
    return jsonResponse({ error: '该通行密钥已注册过' }, 409);
  }
  mine.push({
    id: credIdB64,
    pubKey: base64urlEncode(rawPoint),
    alg: 'ES256',
    label: (body.label || '').trim().slice(0, 40) || '通行密钥',
    created: new Date().toISOString(),
    lastUsed: null,
    counter: signCount || 0
  });
  all[session.username] = mine;
  await savePasskeys(env, all);

  return jsonResponse({ success: true, id: credIdB64 });
}

// POST /api/passkey/login/begin（公开）
// 用户名可选：不传则走"免用户名"流程（allowCredentials 为空，由系统弹出本机已注册的凭据选择器）
async function handlePasskeyLoginBegin(request, env) {
  const body = await request.json().catch(function() { return {}; });
  const username = (body.username || '').trim();

  let mine = [];
  if (username) {
    const all = await loadPasskeys(env);
    mine = all[username] || [];
    if (mine.length === 0) return jsonResponse({ error: '该账号尚未注册通行密钥' }, 404);
  }

  const challenge = newChallenge();
  const challengeToken = await signChallengeToken(env, challenge, username, 'login');
  const publicKey = {
    challenge: challenge,
    rpId: rpIdFromRequest(request),
    timeout: 60000,
    // 免用户名必须 required，否则部分浏览器不弹凭据选择器
    userVerification: username ? 'preferred' : 'required'
  };
  if (mine.length > 0) {
    publicKey.allowCredentials = mine.map(function(p) {
      return { type: 'public-key', id: p.id, transports: ['internal', 'hybrid', 'usb', 'nfc', 'ble'] };
    });
  }
  return jsonResponse({
    success: true,
    challengeToken: challengeToken,
    publicKey: publicKey
  });
}

// POST /api/passkey/login/finish（公开）
async function handlePasskeyLoginFinish(request, env) {
  const body = await request.json().catch(function() { return {}; });
  const payload = await verifyChallengeToken(env, body.challengeToken, 'login');
  if (!payload) return jsonResponse({ error: '登录会话已过期，请重试' }, 400);

  const all = await loadPasskeys(env);
  // 凭据定位：带了用户名就只查该用户；免用户名流程则全表搜索（凭据 ID 本身即唯一标识）
  let username = null;
  let cred = null;
  if (payload.u) {
    const found = (all[payload.u] || []).find(function(p) { return p.id === body.id; });
    if (found) { username = payload.u; cred = found; }
  } else {
    const unames = Object.keys(all);
    for (let i = 0; i < unames.length; i++) {
      const found = (all[unames[i]] || []).find(function(p) { return p.id === body.id; });
      if (found) { username = unames[i]; cred = found; break; }
    }
  }
  if (!cred) return jsonResponse({ error: '通行密钥未注册' }, 404);

  // 认证器返回的 userHandle 必须与凭据归属一致（防跨账号凭据混用）
  if (body.userHandle) {
    try {
      if (decoder.decode(base64urlDecode(body.userHandle)) !== username) {
        return jsonResponse({ error: '凭据归属校验失败' }, 401);
      }
    } catch (e) {
      return jsonResponse({ error: '凭据归属校验失败' }, 401);
    }
  }

  const clientDataBytes = base64urlDecode(body.clientDataJSON || '');
  let clientData;
  try { clientData = JSON.parse(decoder.decode(clientDataBytes)); }
  catch (e) { return jsonResponse({ error: '客户端数据解析失败' }, 400); }
  if (clientData.type !== 'webauthn.get') return jsonResponse({ error: '客户端响应类型错误' }, 400);
  if (clientData.challenge !== payload.c) return jsonResponse({ error: '挑战值不匹配' }, 400);
  if (clientData.origin !== originFromRequest(request)) return jsonResponse({ error: '来源校验失败' }, 400);

  const authData = base64urlDecode(body.authenticatorData || '');
  if (!authData || authData.length < 37) return jsonResponse({ error: '认证器数据无效' }, 400);
  const expectedRpIdHash = base64urlEncode(new Uint8Array(await sha256(encoder.encode(rpIdFromRequest(request)))));
  if (base64urlEncode(authData.slice(0, 32)) !== expectedRpIdHash) {
    return jsonResponse({ error: 'RP ID 校验失败' }, 400);
  }
  if (!(authData[32] & 0x01)) return jsonResponse({ error: '需要用户本机验证' }, 400);

  // 签名内容 = authenticatorData || SHA256(clientDataJSON 原始字节)
  const clientDataHash = new Uint8Array(await sha256(clientDataBytes));
  const signedData = concatBytes(authData, clientDataHash);

  let verified = false;
  try {
    const key = await importP256PublicKey(base64urlDecode(cred.pubKey));
    const rawSig = base64urlDecode(body.signature || '');
    const sig = rawSig.length === 64 ? rawSig : derToP1363(rawSig, 32);
    verified = await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, signedData);
  } catch (e) {
    verified = false;
  }
  if (!verified) return jsonResponse({ error: '通行密钥验证失败' }, 401);

  // 角色判定：admin 为虚拟账号；普通用户查用户表（被删则拒绝）
  let role = 'user';
  if (username === 'admin') {
    role = 'admin';
  } else {
    const users = await loadUsers(env);
    const user = users.find(function(u) { return u.username === username; });
    if (!user) return jsonResponse({ error: '账号不存在或已被删除' }, 401);
    role = user.role || 'user';
  }

  try {
    cred.lastUsed = new Date().toISOString();
    const sc = (authData[33] << 24) | (authData[34] << 16) | (authData[35] << 8) | authData[36];
    cred.counter = sc || cred.counter || 0;
    all[username] = (all[username] || []).map(function(p) { return p.id === cred.id ? cred : p; });
    await savePasskeys(env, all);
  } catch (e) {}

  const token = await createSessionToken(username, role, env);
  const resp = jsonResponse({ success: true, username: username, role: role });
  setSessionCookie(resp, token);
  return resp;
}

// GET /api/passkeys（需登录）
async function handleListPasskeys(env, session) {
  const all = await loadPasskeys(env);
  const mine = (all[session.username] || []).map(function(p) {
    return { id: p.id, label: p.label, alg: p.alg, created: p.created, lastUsed: p.lastUsed };
  });
  return jsonResponse({ passkeys: mine });
}

// DELETE /api/passkey/<id>（需登录，仅限本人）
async function handleDeletePasskey(env, path, session) {
  const id = path.replace('/api/passkey/', '').replace(/\/$/, '');
  if (!id) return jsonResponse({ error: '无效的凭据 ID' }, 400);
  const all = await loadPasskeys(env);
  const mine = all[session.username] || [];
  if (!mine.some(function(p) { return p.id === id; })) {
    return jsonResponse({ error: '凭据不存在' }, 404);
  }
  all[session.username] = mine.filter(function(p) { return p.id !== id; });
  await savePasskeys(env, all);
  return jsonResponse({ success: true });
}

// ============ Admin API ============

async function handleListUsers(env) {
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

async function handleAddUser(request, env) {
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

async function handleDeleteUser(request, env) {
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
async function handleAdminListFiles(env) {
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
async function handleAdminPublishFile(request, env) {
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
async function storageSourceStats(env) {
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

async function handleGetSettings(env) {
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
    security: await adminSecurityInfo(env)
  });
}

// 校验 + 合并一个 S3 源的字段。
// 成功 { ok:true, source, created }；失败 { ok:false, status, error }（调用方直接回这个错）。
async function buildS3SourceFromBody(env, settings, body) {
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
async function storageSaveSource(env, settings, body) {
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
async function storageDeleteSource(env, settings, body) {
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
async function storageSetTargets(env, settings, body) {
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
async function storageSetView(env, settings, body) {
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
async function storageLegacySave(env, settings, body) {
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

async function handleSaveStorage(request, env) {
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
async function buildTestS3Config(env, body) {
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

async function handleTestStorage(request, env) {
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

// ============ 分享链接 API ============

// 创建分享
async function handleCreateShare(request, env, session) {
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
async function handleListShares(env, session) {
  const database = await db(env);
  const sql = 'SELECT id, file_key, file_name, created_by, created FROM shares';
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
      url: '/s/' + r.id
    };
  });
  return jsonResponse({ shares: shares });
}

// 删除分享（管理员任意；普通用户仅能删自己创建的）
async function handleDeleteShareApi(request, env, path, session) {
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

// ============ 文件请求（OneDrive 风格 Request Files） ============
// 创建请求 → 生成链接 → 任何人在链接页免登录上传文件到创建者指定的目录。
// 请求 ID 用完整 UUID（128bit）：这是写操作端点，不能用分享链接那种 8 位短 ID。

function generateRequestId() {
  return crypto.randomUUID().replace(/-/g, '');
}

async function loadRequest(env, id) {
  const database = await db(env);
  const r = await database.prepare('SELECT * FROM requests WHERE id = ?').bind(id).first();
  if (!r) return null;
  return {
    id: r.id,
    title: r.title || '',
    targetPrefix: r.target_prefix || '',
    createdBy: r.created_by || '',
    created: r.created || '',
    expiresAt: r.expires_at || null,
    expireHours: Number(r.expire_hours) || 0,
    fileCount: Number(r.file_count) || 0,
    bytesUsed: Number(r.bytes_used) || 0,
    // 记下创建时的主写入源，便于排查「这个请求收的文件落在哪」。
    // 实际上传仍按当前 uploadTo 写所有目标（见 handleRequestUpload）。
    src: String(r.src || R2_SOURCE_ID)
  };
}

async function saveRequest(env, id, data) {
  const database = await db(env);
  await database.prepare(
    'INSERT INTO requests (id, title, target_prefix, created_by, created, expires_at, expire_hours, file_count, bytes_used, src) ' +
    'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
    'ON CONFLICT(id) DO UPDATE SET title = excluded.title, target_prefix = excluded.target_prefix, ' +
    'created_by = excluded.created_by, created = excluded.created, expires_at = excluded.expires_at, ' +
    'expire_hours = excluded.expire_hours, file_count = excluded.file_count, bytes_used = excluded.bytes_used, ' +
    'src = excluded.src'
  ).bind(id, data.title || '', data.targetPrefix || '', data.createdBy || '', data.created || '',
    data.expiresAt || null, Number(data.expireHours) || 0, Number(data.fileCount) || 0,
    Number(data.bytesUsed) || 0, String(data.src || R2_SOURCE_ID)).run();
}

async function deleteRequest(env, id) {
  const database = await db(env);
  await database.prepare('DELETE FROM requests WHERE id = ?').bind(id).run();
}

// 上传 / 新建目录落盘用的文件名清洗：
//   - 只清掉会闭合 HTML 属性 / 标签的 " < > 与控制字符
//   - **保留 / 与前导点**：/ 是现有约定（API 上传可以用 name 里的 / 直接建子目录，
//     测试也靠这个铺数据），前导点让 .env / .gitignore 这类文件名不被改名
// 为什么必须做：文件名会进 _files_meta.json，再被管理端表格拼进 title="..." 属性；
// 浏览器 FormData 把文件名里的 " 序列化成 %22，multipart 解析时又还原成 "，
// 所以「文件名含双引号」这条路真的走得通（测试见 test/test.mjs 的「文件名清洗」组）。
function sanitizeFileName(name) {
  const cleaned = String(name || '')
    .replace(/["<>]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  if (cleaned === '.' || cleaned === '..') return '';
  return cleaned;
}

// 清理用户输入为安全的单个路径段（防路径穿越/内部前缀）
function sanitizeSegment(s) {
  const cleaned = String(s || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 100);
  return cleaned || 'file';
}

function requestExpired(req) {
  return req.expiresAt && new Date(req.expiresAt) < new Date();
}

// POST /api/request（需登录）
async function handleCreateRequest(request, env, session) {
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
    // 记下创建时的主写入源（仅作记录；实际上传按当前 uploadTo）
    src: reqSettings.uploadTo[0] || R2_SOURCE_ID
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
async function handleListRequests(env, session) {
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
async function handleDeleteRequestApi(env, path, session) {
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
async function handleRequestInfo(request, env, path) {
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
async function handleRequestUpload(request, env, path) {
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
  // 和普通上传一致：写 uploadTo 里的每一个源
  const targets = await uploadTargets(env);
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

// 公开：获取分享文件信息
// ============ 分享提取码 ============
// 提取码只存哈希，且校验全程在服务端：/info 与 /file 在未通过校验时一律拒绝，
// 避免"提取码只是前端摆设、拿到 URL 就能直接下载"。

// 生成通行证：把 shareId 签进 HMAC 令牌，放 cookie。不用把提取码本身放进 URL/存储
async function signSharePass(env, shareId) {
  const payload = JSON.stringify({ s: shareId, e: Date.now() + SHARE_PASS_TTL_MS });
  const payloadB64 = base64urlEncode(encoder.encode(payload));
  const secret = await getTokenSecret(env);
  return payloadB64 + '.' + base64urlEncode(await hmacSign(secret, encoder.encode(payloadB64)));
}

async function verifySharePass(env, token, shareId) {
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

// 从 Cookie 头里取指定 cookie（分享通行证用）
function readCookie(request, name) {
  const raw = request.headers.get('Cookie') || '';
  const parts = raw.split(';');
  for (let i = 0; i < parts.length; i++) {
    const kv = parts[i].trim();
    if (kv.indexOf(name + '=') === 0) {
      return decodeURIComponent(kv.slice(name.length + 1));
    }
  }
  return '';
}

// 该请求是否已通过这个分享的提取码校验
async function hasSharePass(request, env, shareId) {
  return verifySharePass(env, readCookie(request, 'r2_share_pass'), shareId);
}

// 统一的提取码校验入口：返回 null 表示放行，否则返回该直接回给客户端的 Response
async function requireSharePass(request, env, shareId, share) {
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
async function handleShareUnlock(request, env, path) {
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

async function handleShareInfo(request, env, path) {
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

  return jsonResponse({
    fileName: share.fileName,
    fileKey: share.fileKey,
    fileSize: share.fileSize,
    fileType: share.fileType,
    createdBy: share.createdBy,
    created: share.created,
    expiresAt: share.expiresAt,
    expireHours: share.expireHours || 0,
    hasPasscode: !!share.passcodeHash
  });
}

// 公开：下载分享文件
async function handleShareDownload(request, env, path) {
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

  return serveR2Object(request, env, share.fileKey, {
    downloadName: share.fileName,
    src: share.src
  });
}

// ============ 公开文件 API（无需登录） ============

// 公开端点权限门禁：仅放行已公开(published)的文件，内部 key 一律拒绝
async function assertPublicAccess(env, key) {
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

async function handlePublicFileInfo(request, env) {
  const url = new URL(request.url);
  const key = url.searchParams.get('key') || '';
  if (!key) return jsonResponse({ error: 'Missing key parameter' }, 400);

  const denied = await assertPublicAccess(env, key);
  if (denied) return denied;

  const object = await bucketForKey(env, key).then(function(b) { return b.head(key); })
    .catch(function() { return null; });
  if (!object) return jsonResponse({ error: 'File not found' }, 404);

  return jsonResponse({
    key: key,
    fileName: key.split('/').pop(),
    size: object.size,
    type: object.httpMetadata ? object.httpMetadata.contentType : 'unknown',
    uploaded: object.uploaded
  });
}

async function handlePublicDownload(request, env, path) {
  const key = decodeURIComponent(path.replace('/api/public/file/', ''));
  if (!key) return jsonResponse({ error: 'Invalid path' }, 400);

  const denied = await assertPublicAccess(env, key);
  if (denied) return denied;

  return serveR2Object(request, env, key, {
    cacheControl: 'public, max-age=3600',
    downloadName: key.split('/').pop()
  });
}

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

const R2_SOURCE_ID = 'r2';

function defaultR2Source() {
  return { id: R2_SOURCE_ID, type: 'r2', name: 'R2（内置）' };
}

function defaultStorageSettings() {
  return { sources: [defaultR2Source()], uploadTo: [R2_SOURCE_ID], viewSrc: R2_SOURCE_ID };
}

function newS3SourceId() {
  const b = new Uint8Array(4);
  crypto.getRandomValues(b);
  const hex = Array.prototype.map.call(b, function(x) { return x.toString(16).padStart(2, '0'); }).join('');
  return 's3-' + hex;
}

// 老配置迁移用的稳定 id：同一份 {endpoint,bucket} 每次算出同一个 id，
// 这样并发读不会一人造一个源。（只用于迁移，新建源走 newS3SourceId。）
function legacyS3SourceId(cfg) {
  const seed = String((cfg && cfg.endpoint) || '') + '|' + String((cfg && cfg.bucket) || '');
  let h = 0;
  for (let i = 0; i < seed.length; i++) h = ((h << 5) - h + seed.charCodeAt(i)) | 0;
  return 's3-' + (Math.abs(h) >>> 0).toString(16).padStart(8, '0').slice(0, 8);
}

// 单个源对象 → 规范化。形状不对返回 null（宁可不认，也不要半残的源）。
function normalizeSource(raw) {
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
function normalizeStorageSettings(raw) {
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
function migrateLegacyStorageSettings(raw) {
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

async function loadStorageSettings(env) {
  const database = await db(env);
  const row = await database.prepare("SELECT value FROM settings WHERE key = 'storage'").first();
  if (!row || !row.value) return defaultStorageSettings();
  let raw = null;
  try { raw = JSON.parse(row.value); } catch (e) { return defaultStorageSettings(); }
  if (!raw || typeof raw !== 'object') return defaultStorageSettings();
  if (!Array.isArray(raw.sources)) {
    // 老形状：迁移成新形状并写回（幂等 —— 下次读到的就是新形状，不会反复迁）
    const migrated = migrateLegacyStorageSettings(raw);
    try { await saveStorageSettings(env, migrated); } catch (e) { /* 写不回去也先按迁移结果用 */ }
    return migrated;
  }
  return normalizeStorageSettings(raw);
}

async function saveStorageSettings(env, settings) {
  const database = await db(env);
  const normalized = normalizeStorageSettings(settings);
  await database.prepare(
    "INSERT INTO settings (key, value) VALUES ('storage', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(JSON.stringify(normalized)).run();
  return normalized;
}

// 按 id 取源。找不到返回 null —— 不静默回退 r2，否则「以为在写 A，结果写进 R2」更难查。
function pickSource(settings, id) {
  const want = String(id == null ? '' : id);
  const list = (settings && settings.sources) || [];
  for (let i = 0; i < list.length; i++) if (list[i].id === want) return list[i];
  return null;
}

// 这个源现在能不能用：面板用它打「不可用」，上传路径用它做前置校验
function sourceUsable(env, source) {
  if (!source) return false;
  if (source.type === 'r2') return !!env.MY_BUCKET;
  return !!(source.endpoint && source.bucket && source.accessKeyId && source.secret);
}

// 源 → 可直接用于发请求的形状（不含 secret）
function resolveSourceConfig(source) {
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
function publicSource(source, stats) {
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
async function settingsAesKey(env) {
  const material = env.TOKEN_SECRET || env.ADMIN_PASSWORD || '';
  if (!material) throw new Error('缺少 TOKEN_SECRET / ADMIN_PASSWORD，无法加密存储凭证');
  const raw = await sha256(encoder.encode('r2-drive/settings-enc/v1:' + material));
  return crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function sealSecret(env, plain) {
  const key = await settingsAesKey(env);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, encoder.encode(String(plain)));
  return { iv: base64urlEncode(iv), data: base64urlEncode(new Uint8Array(ct)) };
}

async function openSecret(env, sealed) {
  const key = await settingsAesKey(env);
  const iv = base64urlDecode(sealed.iv);
  const data = base64urlDecode(sealed.data);
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv }, key, data);
  return decoder.decode(pt);
}

function maskAccessKey(id) {
  const s = String(id || '');
  if (s.length <= 8) return s ? s.slice(0, 2) + '****' : '';
  return s.slice(0, 4) + '****' + s.slice(-4);
}

// ============ S3 兼容后端（手写 SigV4，无 SDK） ============
// 只用 Web Crypto 做 HMAC-SHA256 链；payload 一律 UNSIGNED-PAYLOAD（HTTPS 下 AWS/MinIO/B2 都接受），
// 这样上传可以流式直传，不用把整个文件读进内存。

function rfc3986(s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g, function(c) {
    return '%' + c.charCodeAt(0).toString(16).toUpperCase();
  });
}

function encodeS3Key(key) {
  return String(key).split('/').map(rfc3986).join('/');
}

function hexOf(buf) {
  const b = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < b.length; i++) out += b[i].toString(16).padStart(2, '0');
  return out;
}

async function hmacRaw(keyBytes, data) {
  const k = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, bytes));
}

async function sha256Hex(data) {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  return hexOf(await sha256(bytes));
}

function amzDateString(d) {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
}

function xmlUnescape(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function xmlTag(xml, tag) {
  const m = String(xml).match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>'));
  return m ? xmlUnescape(m[1]) : '';
}

function xmlBlocks(xml, tag) {
  const out = [];
  const re = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'g');
  let m;
  while ((m = re.exec(xml))) out.push(m[1]);
  return out;
}

function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 由一个 S3 存储源解析出可直接发请求的配置（含解密后的 secret）
async function resolveS3Config(env, source) {
  const c = source;
  if (!c || c.type !== 's3') throw new Error('尚未配置 S3 存储源');
  if (!c.endpoint || !c.bucket || !c.accessKeyId) throw new Error('S3 配置不完整');
  if (!c.secret) throw new Error('该 S3 存储源还没有保存 Secret Access Key');
  let secret = '';
  try {
    secret = await openSecret(env, c.secret);
  } catch (e) {
    throw new Error('S3 密钥解密失败（TOKEN_SECRET 可能已更换），请到设置面板重新填写 Secret Access Key');
  }
  return {
    endpoint: String(c.endpoint).replace(/\/+$/, ''),
    region: c.region || 'auto',
    bucket: c.bucket,
    accessKeyId: c.accessKeyId,
    secretAccessKey: secret,
    pathStyle: c.pathStyle !== false
  };
}

function s3BuildUrl(cfg, key, query) {
  const base = cfg.endpoint;
  let origin = base;
  let prefixPath = '';
  if (cfg.pathStyle) {
    prefixPath = '/' + rfc3986(cfg.bucket);
  } else {
    const u = new URL(base);
    u.host = cfg.bucket + '.' + u.host;
    origin = u.origin;
  }
  const path = (key === null || key === undefined) ? '' : '/' + encodeS3Key(key);
  const pairs = (query || []).map(function(p) { return [String(p[0]), String(p[1])]; })
    .sort(function(a, b) { return a[0] < b[0] ? -1 : (a[0] > b[0] ? 1 : 0); });
  const qs = pairs.map(function(p) { return rfc3986(p[0]) + '=' + rfc3986(p[1]); }).join('&');
  return {
    url: origin + prefixPath + path + (qs ? '?' + qs : ''),
    canonicalUri: prefixPath + path || '/',
    canonicalQuery: qs
  };
}

async function s3Send(cfg, spec) {
  const built = s3BuildUrl(cfg, spec.key, spec.query);
  const method = spec.method || 'GET';
  const payloadHash = spec.payloadHash || 'UNSIGNED-PAYLOAD';
  const now = new Date();
  const amz = amzDateString(now);
  const day = amz.slice(0, 8);

  const signed = {
    host: new URL(built.url).host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amz
  };
  const extra = spec.headers || {};
  Object.keys(extra).forEach(function(k) {
    if (extra[k] !== undefined && extra[k] !== null && extra[k] !== '') signed[k.toLowerCase()] = String(extra[k]);
  });
  const names = Object.keys(signed).sort();
  const canonicalHeaders = names.map(function(n) { return n + ':' + signed[n].trim() + '\n'; }).join('');
  const canonicalRequest = [
    method, built.canonicalUri, built.canonicalQuery, canonicalHeaders, names.join(';'), payloadHash
  ].join('\n');
  const scope = day + '/' + cfg.region + '/s3/aws4_request';
  const stringToSign = ['AWS4-HMAC-SHA256', amz, scope, await sha256Hex(canonicalRequest)].join('\n');

  const kDate = await hmacRaw(encoder.encode('AWS4' + cfg.secretAccessKey), day);
  const kRegion = await hmacRaw(kDate, cfg.region);
  const kService = await hmacRaw(kRegion, 's3');
  const kSigning = await hmacRaw(kService, 'aws4_request');
  const signature = hexOf(await hmacRaw(kSigning, stringToSign));

  const headers = new Headers();
  names.forEach(function(n) { if (n !== 'host') headers.set(n, signed[n]); });
  headers.set('Authorization',
    'AWS4-HMAC-SHA256 Credential=' + cfg.accessKeyId + '/' + scope +
    ', SignedHeaders=' + names.join(';') + ', Signature=' + signature);

  return fetch(built.url, { method: method, headers: headers, body: spec.body });
}

function s3Backend(cfg) {
  function contentMeta(headers) {
    const md = {};
    const ct = headers.get('content-type');
    if (ct) md.contentType = ct.split(';')[0].trim();
    return md;
  }

  function wrapObject(res) {
    const h = res.headers;
    let size = parseInt(h.get('content-length') || '0', 10) || 0;
    let range = null;
    const cr = h.get('content-range');
    if (cr) {
      const m = cr.match(/bytes\s+(\d+)-(\d+)\/(\d+)/);
      if (m) {
        range = { offset: Number(m[1]), length: Number(m[2]) - Number(m[1]) + 1 };
        size = Number(m[3]);
      }
    }
    return {
      body: res.body,
      size: size,
      range: range,
      httpEtag: (h.get('etag') || '').replace(/"/g, ''),
      uploaded: h.get('last-modified') ? new Date(h.get('last-modified')) : undefined,
      httpMetadata: contentMeta(h),
      writeHttpMetadata: function(target) {
        const md = contentMeta(h);
        if (md.contentType) target.set('content-type', md.contentType);
      }
    };
  }

  function rangeHeaderOf(options) {
    const r = options && options.range;
    if (!r) return '';
    if (typeof r.get === 'function') return r.get('range') || '';
    if (typeof r === 'object') {
      if (typeof r.offset === 'number') {
        const end = typeof r.length === 'number' ? r.offset + r.length - 1 : '';
        return 'bytes=' + r.offset + '-' + end;
      }
      if (typeof r.suffix === 'number') return 'bytes=-' + r.suffix;
    }
    return '';
  }

  async function head(key) {
    const res = await s3Send(cfg, { method: 'HEAD', key: key });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error('S3 HEAD 失败：HTTP ' + res.status);
    const h = res.headers;
    return {
      size: parseInt(h.get('content-length') || '0', 10) || 0,
      httpEtag: (h.get('etag') || '').replace(/"/g, ''),
      uploaded: h.get('last-modified') ? new Date(h.get('last-modified')) : undefined,
      httpMetadata: contentMeta(h),
      writeHttpMetadata: function(target) {
        const md = contentMeta(h);
        if (md.contentType) target.set('content-type', md.contentType);
      }
    };
  }

  async function get(key, options) {
    const headers = {};
    const rh = rangeHeaderOf(options);
    if (rh) headers.range = rh;
    const res = await s3Send(cfg, { method: 'GET', key: key, headers: headers });
    if (res.status === 404 || res.status === 416) return null;
    if (!res.ok && res.status !== 206) throw new Error('S3 GET 失败：HTTP ' + res.status);
    return wrapObject(res);
  }

  async function put(key, value, options) {
    const headers = {};
    const md = (options && options.httpMetadata) || {};
    if (md.contentType) headers['content-type'] = md.contentType;
    let body = value;
    if (typeof value === 'string') body = encoder.encode(value);
    const res = await s3Send(cfg, { method: 'PUT', key: key, headers: headers, body: body });
    if (!res.ok) {
      const text = await res.text().catch(function() { return ''; });
      throw new Error('S3 PUT 失败：HTTP ' + res.status + (text ? ' ' + text.slice(0, 200) : ''));
    }
    return { key: key };
  }

  async function del(keyOrKeys) {
    const keys = Array.isArray(keyOrKeys) ? keyOrKeys : [keyOrKeys];
    // S3 批量删除要 Content-MD5，而 Workers 的 SubtleCrypto 不提供 MD5；
    // 这里并发发单条 DELETE（每批 20，避免一次打满子请求额度）。
    for (let i = 0; i < keys.length; i += 20) {
      const chunk = keys.slice(i, i + 20);
      await Promise.all(chunk.map(async function(k) {
        const res = await s3Send(cfg, { method: 'DELETE', key: k });
        if (!res.ok && res.status !== 404) throw new Error('S3 DELETE 失败：HTTP ' + res.status);
      }));
    }
  }

  async function list(options) {
    options = options || {};
    const q = [['list-type', '2'], ['max-keys', String(Math.min(options.limit || 100, 1000))]];
    if (options.prefix) q.push(['prefix', options.prefix]);
    if (options.delimiter) q.push(['delimiter', options.delimiter]);
    if (options.cursor) q.push(['continuation-token', options.cursor]);
    const res = await s3Send(cfg, { method: 'GET', key: null, query: q });
    if (!res.ok) throw new Error('S3 LIST 失败：HTTP ' + res.status);
    const xml = await res.text();
    const objects = xmlBlocks(xml, 'Contents').map(function(block) {
      const etag = (xmlTag(block, 'ETag') || '').replace(/"/g, '');
      return {
        key: xmlTag(block, 'Key'),
        size: parseInt(xmlTag(block, 'Size') || '0', 10) || 0,
        etag: etag,
        httpEtag: etag,
        uploaded: xmlTag(block, 'LastModified') ? new Date(xmlTag(block, 'LastModified')) : undefined
      };
    }).filter(function(o) { return o.key; });
    const prefixes = xmlBlocks(xml, 'CommonPrefixes').map(function(b) { return xmlTag(b, 'Prefix'); }).filter(Boolean);
    const truncated = xmlTag(xml, 'IsTruncated') === 'true';
    return {
      objects: objects,
      delimitedPrefixes: prefixes,
      truncated: truncated,
      cursor: truncated ? (xmlTag(xml, 'NextContinuationToken') || null) : null
    };
  }

  function resumeMultipartUpload(key, uploadId) {
    return {
      uploadId: uploadId,
      async uploadPart(partNumber, body) {
        const res = await s3Send(cfg, {
          method: 'PUT', key: key, body: body,
          query: [['partNumber', String(partNumber)], ['uploadId', uploadId]]
        });
        if (!res.ok) throw new Error('S3 UploadPart 失败：HTTP ' + res.status);
        return { partNumber: partNumber, etag: res.headers.get('etag') || '' };
      },
      async complete(parts) {
        const inner = (parts || []).map(function(p) {
          return '<Part><PartNumber>' + Number(p.partNumber) + '</PartNumber><ETag>' +
            xmlEscape(p.etag) + '</ETag></Part>';
        }).join('');
        const body = '<CompleteMultipartUpload>' + inner + '</CompleteMultipartUpload>';
        const res = await s3Send(cfg, {
          method: 'POST', key: key, body: encoder.encode(body),
          headers: { 'content-type': 'application/xml' },
          query: [['uploadId', uploadId]]
        });
        if (!res.ok) {
          const text = await res.text().catch(function() { return ''; });
          throw new Error('S3 Complete 失败：HTTP ' + res.status + (text ? ' ' + text.slice(0, 200) : ''));
        }
        return { key: key };
      },
      async abort() {
        const res = await s3Send(cfg, { method: 'DELETE', key: key, query: [['uploadId', uploadId]] });
        if (!res.ok && res.status !== 404) throw new Error('S3 Abort 失败：HTTP ' + res.status);
      }
    };
  }

  async function createMultipartUpload(key, options) {
    const headers = {};
    const md = (options && options.httpMetadata) || {};
    if (md.contentType) headers['content-type'] = md.contentType;
    const res = await s3Send(cfg, { method: 'POST', key: key, headers: headers, query: [['uploads', '']] });
    if (!res.ok) throw new Error('S3 CreateMultipartUpload 失败：HTTP ' + res.status);
    const xml = await res.text();
    const uploadId = xmlTag(xml, 'UploadId');
    if (!uploadId) throw new Error('S3 未返回 UploadId');
    const handle = resumeMultipartUpload(key, uploadId);
    handle.uploadId = uploadId;
    return await handle;
  }

  return {
    kind: 's3',
    head: head,
    get: get,
    put: put,
    delete: del,
    list: list,
    createMultipartUpload: createMultipartUpload,
    resumeMultipartUpload: resumeMultipartUpload
  };
}

// 按源 id 取后端：'r2' 用绑定本身，其它 id 现场构造 S3 适配器。
// 源被删掉/配置不全时明确报错 —— 让调用方看到「文件所在源已不可用」，而不是静默读空。
async function dataBucketFor(env, src) {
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
async function bucketForKey(env, key, src) {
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
async function uploadTargets(env) {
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
async function listData(env, opts) {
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
async function saveMpuSidecar(env, uploadId, data) {
  const database = await db(env);
  await database.prepare(
    'INSERT INTO mpu (upload_id, src, key, created) VALUES (?, ?, ?, ?) ' +
    'ON CONFLICT(upload_id) DO UPDATE SET src = excluded.src, key = excluded.key, created = excluded.created'
  ).bind(uploadId, String((data && data.src) || R2_SOURCE_ID), data.key || '', data.created || '').run();
}

async function loadMpuSidecar(env, uploadId) {
  try {
    const database = await db(env);
    const r = await database.prepare('SELECT src, key, created FROM mpu WHERE upload_id = ?').bind(uploadId).first();
    if (!r) return null;
    return { src: String(r.src || R2_SOURCE_ID), key: r.key, created: r.created };
  } catch (e) { return null; }
}

// 已传分片自己记在 D1：R2 绑定的 resumeMultipartUpload 没有 listParts，S3 的 ListParts
// 也要额外解析 XML；统一记账让两个后端行为一致，断点续传只依赖我们自己的表。
async function saveMpuPart(env, uploadId, partNumber, etag, size) {
  const database = await db(env);
  await database.prepare(
    'INSERT INTO mpu_parts (upload_id, part_number, etag, size, created) VALUES (?, ?, ?, ?, ?) ' +
    'ON CONFLICT(upload_id, part_number) DO UPDATE SET etag = excluded.etag, size = excluded.size'
  ).bind(uploadId, Number(partNumber) || 0, etag || '', Number(size) || 0, new Date().toISOString()).run();
}

async function loadMpuParts(env, uploadId) {
  const database = await db(env);
  const res = await database.prepare(
    'SELECT part_number, etag, size FROM mpu_parts WHERE upload_id = ? ORDER BY part_number'
  ).bind(uploadId).all();
  return (res.results || []).map(function(r) {
    return { partNumber: Number(r.part_number) || 0, etag: r.etag || '', size: Number(r.size) || 0 };
  });
}

async function deleteMpuParts(env, uploadId) {
  const database = await db(env);
  await database.prepare('DELETE FROM mpu_parts WHERE upload_id = ?').bind(uploadId).run();
}

async function deleteMpuSidecar(env, uploadId) {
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
const CF_USAGE_CACHE_MS = 5 * 60 * 1000;
const CF_USAGE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_STORAGE_LIMIT = 10 * 1024 * 1024 * 1024; // 10 GiB（R2 免费额度）
let cfUsageCache = null; // { key, at, data }

const R2_USAGE_QUERY = [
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
async function fetchBucketUsageFromCloudflare(env) {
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
const s3UsageCaches = new Map(); // srcId → { at, bytes, objects, error, truncated }
const S3_USAGE_TTL = 5 * 60 * 1000;

async function computeS3Usage(env, srcId, force) {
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

async function handleStorageUsage(env, url) {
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

function formatBytes(bytes) {
  if (bytes === 0 || bytes === null || bytes === undefined) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
}

// 统一的文件下载响应（支持 HTTP Range：视频/音频拖动播放、下载断点续传）
// opts.src：显式指定从哪个存储源读（接口层带 ?src= 时用）；不传就按文件的记录自动选。
async function serveR2Object(request, env, key, opts) {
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
async function resolveRequestedSource(env, url) {
  const settings = await loadStorageSettings(env);
  const asked = url ? url.searchParams.get('src') : '';
  const id = (asked && pickSource(settings, asked)) ? asked : settings.viewSrc;
  return { id: id, source: pickSource(settings, id), settings: settings };
}

// 列出文件（单源：默认 viewSrc，?src= 可覆盖）
async function handleListFiles(request, env, session) {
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
async function handleSearchFiles(request, env, session) {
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

// 上传文件（写入 uploadTo 里的**每一个**源，各源各一条元数据记录）
async function handleUpload(request, env, session) {
  const formData = await request.formData();
  const files = formData.getAll('file');
  const prefix = formData.get('prefix') || '';

  if (!files || files.length === 0) {
    return jsonResponse({ error: 'No file provided' }, 400);
  }

  const targets = await uploadTargets(env);
  const store = await loadStorageMeta(env);
  const uploaded = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (!f || !f.name) continue;
    const fileName = sanitizeFileName(f.name);
    if (!fileName) continue;
    const key = prefix ? prefix.replace(/\/$/, '') + '/' + fileName : fileName;
    if (isInternalKey(key)) continue;

    // 多目标要写同一份字节：流只能消费一次，所以先整体读进内存再逐源 put。
    // 普通上传本来就受 100MB 请求体限制，单文件缓冲可接受（逐个文件处理，峰值不超过一个文件）。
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

// ============ 大文件分片上传（R2 multipart API） ============
// Workers 免费计划单次 POST 请求体上限 ~100MB，分片绕开此限制。
// R2 原生支持 multipart upload：init → part(×N) → complete。
// 每片 50MB，R2 最多 10000 片（理论 ~500GB 单文件）。
// R2 会在 7 天后自动清理未完成的 multipart upload。

async function handleMultipartInit(request, env, session) {
  const body = await request.json().catch(function() { return {}; });
  const prefix = (body.prefix || '').replace(/\/$/, '');
  const fileName = (body.fileName || '').trim();
  const contentType = body.contentType || 'application/octet-stream';

  if (!fileName) return jsonResponse({ error: '缺少文件名称' }, 400);
  if (/[\\:*?"<>|]/.test(fileName)) return jsonResponse({ error: '文件名包含非法字符' }, 400);

  const key = prefix ? prefix + '/' + fileName : fileName;
  if (isInternalKey(key)) return jsonResponse({ error: '不能上传到系统路径' }, 403);

  // 每个上传目标各建一个 multipart 会话，各自的 uploadId + 旁路记录（记 src）
  const targets = await uploadTargets(env);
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

async function handleMultipartPart(request, env, session) {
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
async function handleMultipartStatus(env, url) {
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
async function handleMultipartComplete(request, env, session) {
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

async function handleMultipartAbort(request, env, session) {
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
async function handleDownload(request, env, path, session) {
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
async function handleDelete(request, env, path, session) {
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
async function handleFileInfo(request, env, session) {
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

  return jsonResponse({
    key: key,
    src: src,
    size: object.size,
    type: object.httpMetadata ? object.httpMetadata.contentType : 'unknown',
    etag: object.httpEtag,
    uploaded: object.uploaded
  });
}

// 创建文件夹
async function handleMkdir(request, env) {
  const body = await request.json().catch(function() { return {}; });
  const rawName = body.name || '';
  const prefix = body.prefix || '';

  if (!rawName) return jsonResponse({ error: 'Folder name required' }, 400);

  const name = sanitizeFileName(rawName);
  if (!name) return jsonResponse({ error: '文件夹名包含非法字符' }, 400);

  const key = prefix ? prefix.replace(/\/$/, '') + '/' + name + '/' : name + '/';
  if (isInternalKey(key)) {
    return jsonResponse({ error: '不能在此路径创建文件夹' }, 403);
  }
  // 目录占位对象写到每个上传目标：这样每个源的视图里都能看到这个空目录
  // （列表里的目录来自 delimitedPrefixes，空目录只能靠占位对象）
  const mkTargets = await uploadTargets(env);
  for (let i = 0; i < mkTargets.length; i++) {
    await mkTargets[i].bucket.put(key, new Uint8Array(0), {
      httpMetadata: { contentType: 'application/x-directory' }
    });
  }

  return jsonResponse({ success: true, key: key });
}

// ============ 重命名 / 移动 ============

// 移动后修复指向旧 key 的分享链接（扫描上限 20 条，失败不影响主流程）
async function fixupSharesForMove(env, oldKey, newKey, isFolder) {
  try {
    const database = await db(env);
    if (isFolder) {
      // 前缀匹配：substr(file_key, 1, n) = oldKey
      const rows = await database.prepare('SELECT id, file_key FROM shares WHERE substr(file_key, 1, ?) = ?')
        .bind(oldKey.length, oldKey).all();
      for (const r of (rows.results || [])) {
        const next = newKey + String(r.file_key).slice(oldKey.length);
        await database.prepare('UPDATE shares SET file_key = ?, file_name = ? WHERE id = ?')
          .bind(next, next.split('/').pop(), r.id).run();
      }
    } else {
      await database.prepare('UPDATE shares SET file_key = ?, file_name = ? WHERE file_key = ?')
        .bind(newKey, newKey.split('/').pop(), oldKey).run();
    }
  } catch (e) { /* 修不上不影响主流程 */ }
}

// 重命名 / 移动（R2 无原生 rename，实现为 copy + delete）
// 文件：管理员或所有者；文件夹：仅管理员。
// 文件夹分批处理（每次 8 个对象，规避免费版 50 子请求/请求上限），
// 未完成时返回 done:false，前端带 cont:true 续调直到 done:true。
//
// 多源语义：每个副本**在自己的源内**搬（R2 的还留 R2、每个 S3 源各自原样），
// 这样移动不会悄悄改变数据的落点。body.src 可以只搬某一个源上的那份。
async function handleMove(request, env, session) {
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

// ============ 前端页面 ============

// 生成前端代码时用的模板包装器。前端源码不再写成一行行 'js += \'...\'，
// 而是一整块 String.raw：
//
//   js += block(String.raw`
// function foo() {
//   bar();
// }
// `);
//
// 约定：**块内代码从第 0 列开始写**（不要缩进），这样源码里看到的就是生成出来的东西；
// block 只做两件事——去掉紧跟开引号的换行、去掉闭引号前的换行+缩进，再补一个尾换行。
// 只有「连续 ≥4 行纯字面量」才折成块；带变量插值的行和 1–3 行的短片段继续用 js += '...'，
// 免得为了 1 行内容包 3 行壳。
// 为什么不用 dedent 按最小缩进裁剪：块内代码本身可能整段有基准缩进（例如 HTML 片段），
// 按最小缩进裁会把那层基准缩进也吃掉，生成结果就不一致了。
// 约束：块内不能出现反引号和 ${（模板字面量语法），这类片段继续用普通拼接。
function block(text) {
  const s = String(text).replace(/^\r?\n/, '').replace(/\r?\n[ \t]*$/, '');
  return s + '\n';
}

// ===== 外观（主题色 / 标题）：存 D1 settings 的 appearance 行 =====
// 这些值要出现在未登录的登录页上，所以直接烘进服务端渲染的 HTML；
// 缓存按外观内容做 key，改了外观自然失效，不用手工清缓存。
const DEFAULT_APPEARANCE = { accent: '#f5923e', title: 'Fireank Drive', subtitle: 'powered by Fireank', icon: '' };

// 没上传自定义图标时用的默认 logo（顶栏 / 登录页 / favicon 共用同一个形状）
const DEFAULT_LOGO_SVG = '<svg viewBox="0 0 24 24"><path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2z"/></svg>';

// 默认 favicon：跟主题色走。accent 已经过 /^#[0-9a-f]{6}$/ 校验，直接拼进 fill 是安全的
function defaultFaviconSvg(accent) {
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="64" height="64">' +
    '<rect width="24" height="24" rx="5" fill="#121212"/>' +
    '<path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2z" fill="' + accent + '"/>' +
    '</svg>';
}

// 服务端转义：外观标题会嵌进 <title> 与文本节点，转 & < > 就够
function escapeHtmlServer(str) {
  return String(str == null ? '' : str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function normalizeAccent(v) {
  const s = String(v || '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : '';
}

// 提亮主色（hover / 上传态用），自己算比 color-mix 兼容性好
function lightenHex(hex, pct) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (c) => Math.round(c + (255 - c) * pct);
  return '#' + [mix((n >> 16) & 255), mix((n >> 8) & 255), mix(n & 255)]
    .map((x) => x.toString(16).padStart(2, '0')).join('');
}

// 压暗一档（主按钮 hover / active 用）
function darkenHex(hex, pct) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (c) => Math.round(c * (1 - pct));
  return '#' + [mix((n >> 16) & 255), mix((n >> 8) & 255), mix(n & 255)]
    .map((x) => x.toString(16).padStart(2, '0')).join('');
}

function accentRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].join(',');
}

async function loadAppearance(env) {
  const def = Object.assign({}, DEFAULT_APPEARANCE);
  try {
    const database = await db(env);
    const row = await database.prepare("SELECT value FROM settings WHERE key = 'appearance'").first();
    if (!row || !row.value) return def;
    const raw = JSON.parse(row.value) || {};
    const title = typeof raw.title === 'string' ? raw.title.trim().slice(0, 40) : '';
    const subtitle = typeof raw.subtitle === 'string' ? raw.subtitle.trim().slice(0, 80) : null;
    return {
      accent: normalizeAccent(raw.accent) || def.accent,
      title: title || def.title,
      subtitle: subtitle === null ? def.subtitle : subtitle,
      // 站点图标：存的是版本号（每上传一次换一个），空 = 用默认 SVG；
      // 图片字节本身在 R2 的 _settings/site-icon，/favicon 路由负责吐出来
      icon: typeof raw.icon === 'string' ? raw.icon.slice(0, 40) : ''
    };
  } catch (e) {
    return def;
  }
}

async function saveAppearance(env, next) {
  const database = await db(env);
  await database.prepare(
    "INSERT INTO settings (key, value) VALUES ('appearance', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(JSON.stringify(next)).run();
}

let cachedPage = { key: '', html: '' };

async function servePage(env) {
  const site = await loadAppearance(env);
  const iconUrl = '/favicon' + (site.icon ? '?v=' + encodeURIComponent(site.icon) : '');
  const logoHtml = site.icon
    ? '<img class="site-icon" src="' + iconUrl + '" alt="">'
    : DEFAULT_LOGO_SVG;
  const key = [site.accent, site.title, site.subtitle, site.icon].join('\u0000');
  if (!cachedPage.html || cachedPage.key !== key) {
    cachedPage = { key: key, html: buildHtml() };
  }
  // 外观变量在响应时注入（和 Turnstile 同一个套路），这样 HTML 本身仍可缓存
  let html = cachedPage.html
    .split('__SITE_ACCENT_2__').join(lightenHex(site.accent, 0.18))
    .split('__SITE_ACCENT_DARK__').join(darkenHex(site.accent, 0.14))
    .split('__SITE_ACCENT_RGB__').join(accentRgb(site.accent))
    .split('__SITE_ACCENT__').join(site.accent)
    .split('__SITE_ICON_URL__').join(iconUrl)
    .split('__SITE_LOGO__').join(logoHtml)
    .split('__SITE_TITLE__').join(escapeHtmlServer(site.title))
    .split('__SITE_SUBTITLE__').join(escapeHtmlServer(site.subtitle));
  const siteKey = (env && env.TURNSTILE_SITE_KEY) || '';
  if (siteKey) {
    html = html.split('__TURNSTILE_SITE_KEY__').join(siteKey);
  } else {
    html = html.replace(/<!--TSBEGIN-->[\s\S]*?<!--TSEND-->/, '');
  }
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      // no-cache：浏览器每次都向服务器确认，部署新版后立即生效（此前 max-age=3600 导致手机端最长 1 小时跑旧前端）
      'Cache-Control': 'no-cache'
    }
  });
}

function buildHtml() {
  let h = '';
  h += '<!DOCTYPE html>\n';
  h += '<!-- build: ' + BUILD + ' -->\n';
  h += '<html lang="zh-CN">\n';
  h += '<head>\n';
  h += '<meta charset="UTF-8">\n';
  h += '<meta name="viewport" content="width=device-width, initial-scale=1.0">\n';
  h += '<title>__SITE_TITLE__</title>\n';
  h += '<link rel="icon" href="__SITE_ICON_URL__">\n';
  h += '<style>\n';
  h += buildCss();
  h += '</style>\n';
  h += '</head>\n';
  h += '<body>\n';
  h += buildBodyHtml();
  h += '<script>\n';
  h += buildClientJs();
  h += '</script>\n';
  h += '</body>\n';
  h += '</html>';
  return h;
}

function buildCss() {
  let c = '';

  // Reset & Base — Dark + Orange
  c += block(String.raw`
*{margin:0;padding:0;box-sizing:border-box;-webkit-tap-highlight-color:transparent;}
body{font-family:system-ui,-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;background:#131313;color:#e6e6e6;min-height:100vh;}
a{color:var(--accent);text-decoration:none;}
a:hover{color:var(--accent-2);text-decoration:underline;}
  `);
  // 交互控件禁用文本选中与系统长按菜单（-webkit-touch-callout），保证长按不选中文字
  c += '.file-row,.context-menu,.action-menu,.breadcrumb,.btn,.admin-tab{-webkit-user-select:none;-moz-user-select:none;user-select:none;-webkit-touch-callout:none;}\n';

  // Login page
  c += '.login-page{display:flex;align-items:center;justify-content:center;min-height:100vh;background:#131313;}\n';
  c += '.login-card{background:#1c1c1c;border:1px solid #2a2a2a;border-radius:8px;padding:48px 44px;width:400px;text-align:center;box-shadow:0 2px 6px rgba(0,0,0,.4),0 8px 32px rgba(0,0,0,.3);position:relative;}\n';
  // 登录成功态：铺满卡片、盖住表单，淡入 + 图标弹一下
  c += block(String.raw`
.login-success{position:absolute;inset:0;display:none;flex-direction:column;align-items:center;justify-content:center;background:#1c1c1c;border-radius:8px;gap:14px;padding:24px;}
.login-success.show{display:flex;animation:lsFade .22s ease-out;}
.login-success .ls-icon{color:#3fb950;animation:lsPop .35s cubic-bezier(.2,.9,.3,1.4);}
.login-success .ls-icon svg{display:block;}
.login-success .ls-text{font-size:16px;font-weight:600;color:#e6e6e6;}
.login-success .ls-countdown{font-size:13px;color:#8c8c8c;}
@keyframes lsFade{from{opacity:0;}to{opacity:1;}}
@keyframes lsPop{0%{transform:scale(.5);opacity:0;}60%{transform:scale(1.08);}100%{transform:scale(1);opacity:1;}}
.login-card .logo{font-size:22px;font-weight:600;color:#e6e6e6;margin-bottom:6px;display:flex;align-items:center;justify-content:center;gap:10px;}
.login-card .logo svg{width:28px;height:28px;fill:var(--accent);}
.login-card .logo .site-icon{width:28px;height:28px;border-radius:6px;object-fit:cover;flex:none;}
.login-card .subtitle{color:#8c8c8c;font-size:14px;margin-bottom:32px;}
.login-card input{width:100%;padding:10px 12px;background:#1c1c1c;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:14px;margin-bottom:16px;outline:none;transition:border-color .1s,box-shadow .1s;}
.login-card input::placeholder{color:#666;}
.login-card input:focus{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent);}
.login-card .btn{width:100%;padding:10px;font-size:15px;margin-top:8px;border-radius:4px;justify-content:center;}
.login-error{color:#f85149;font-size:13px;margin-top:14px;min-height:20px;}
  `);

  // Header
  c += block(String.raw`
.header{background:#181818;border-bottom:1px solid #2a2a2a;padding:0 24px;height:48px;display:flex;align-items:center;justify-content:space-between;position:sticky;top:0;z-index:100;box-shadow:0 1px 2px rgba(0,0,0,.2);}
.header-logo{font-size:16px;font-weight:600;color:#e6e6e6;display:flex;align-items:center;gap:10px;}
.header-logo svg{width:22px;height:22px;fill:var(--accent);}
.header-logo .site-icon{width:22px;height:22px;border-radius:5px;object-fit:cover;flex:none;}
.header-actions{display:flex;align-items:center;gap:12px;}
.header-user{font-size:13px;color:#8c8c8c;display:flex;align-items:center;gap:6px;}
.header-user .badge{display:inline-block;padding:1px 8px;border-radius:10px;font-size:11px;font-weight:600;white-space:nowrap;}
.badge-admin{background:var(--accent);color:#fff;}
.badge-user{background:#2a2a2a;color:#8c8c8c;}
  `);

  // Breadcrumb
  c += block(String.raw`
.breadcrumb{display:flex;align-items:center;gap:4px;flex-wrap:wrap;font-size:14px;}
.breadcrumb a{display:inline-flex;align-items:center;gap:5px;}
.breadcrumb a{color:var(--accent);padding:2px 6px;border-radius:4px;transition:all .1s;}
.breadcrumb a:hover{color:var(--accent-2);background:#252525;text-decoration:none;}
.breadcrumb .sep{color:#555;user-select:none;}
.breadcrumb .current{color:#e6e6e6;font-weight:600;}
  `);

  // Toolbar
  c += '.toolbar{display:flex;align-items:center;gap:10px;padding:12px 24px;border-bottom:1px solid #2a2a2a;flex-wrap:wrap;background:#181818;}\n';
  c += '.toolbar-left{display:flex;align-items:center;gap:10px;flex:1;}\n';
  c += '.toolbar-right{display:flex;align-items:center;gap:10px;}\n';
  // 吸顶区：header(48px) 之下的面包屑 + 操作栏一起固定
  c += block(String.raw`
.topstack{position:sticky;top:48px;z-index:90;background:#181818;border-bottom:1px solid #2a2a2a;box-shadow:0 1px 2px rgba(0,0,0,.2);}
.topstack .toolbar{border-bottom:none;}
.storage-bar{padding:8px 24px 10px;background:#181818;border-top:1px solid #2a2a2a;}
.storage-row{display:flex;align-items:center;gap:10px;font-size:12px;color:#8c8c8c;}
.storage-track{flex:1;min-width:0;background:#2a2a2a;border-radius:3px;height:6px;overflow:hidden;}
#storageBarFill{background:var(--accent);height:100%;width:0;border-radius:3px;transition:width 420ms var(--ease-out),background-color var(--dur-2);}
.storage-bar.uploading #storageBarFill{background:var(--accent-2);}
.storage-bar.downloading #storageBarFill{background:var(--accent-2);}
/* 存储源选择器（只有接了 S3 才出现） */
.storage-src-wrap{flex:none;display:inline-flex;align-items:center;}
.storage-src-wrap .nsel{min-width:0;}
.storage-src-wrap .nsel-btn{padding:1px 7px;font-size:11px;line-height:1.6;border-radius:5px;gap:6px;background:#141414;}
.storage-src-wrap .nsel-chev{width:10px;height:10px;}
.storage-src-wrap .nsel-list{left:auto;right:0;min-width:110px;font-size:12px;}
.rolltext{display:inline-block;position:relative;overflow:hidden;height:1.5em;line-height:1.5em;vertical-align:middle;white-space:nowrap;}
/* 上传百分比：数字滚动，百分号固定在外面不参与动画 */
/* 数字和 % 包在同一个 flex 容器里，否则父级的 gap:10px 会在两者之间留一道缝 */
.storage-value{display:inline-flex;align-items:baseline;flex:none;}
.pct-sign{display:inline-block;margin-left:1px;vertical-align:middle;font-variant-numeric:tabular-nums;}
.rolltext .rt-cur,.rolltext .rt-next{display:block;white-space:nowrap;transition:transform 260ms var(--ease-out);}
.rolltext .rt-next{position:absolute;left:0;top:100%;}
.search-box{display:flex;align-items:center;gap:6px;background:#131313;border:1px solid #3a3a3a;border-radius:6px;padding:5px 8px;width:210px;transition:border-color .15s;}
.search-box:focus-within{border-color:var(--accent);}
.search-box>svg{flex-shrink:0;color:#8c8c8c;}
.search-box input{flex:1;min-width:0;background:transparent;border:none;outline:none;color:#e6e6e6;font-size:13px;padding:0;}
.search-box input::placeholder{color:#5f5f5f;}
.search-clear{background:none;border:none;color:#8c8c8c;cursor:pointer;font-size:16px;line-height:1;padding:0 1px;}
.search-clear:hover{color:#e6e6e6;}
.search-head{display:flex;align-items:center;gap:8px;padding:10px 12px;font-size:13px;color:#8c8c8c;border-bottom:1px solid #1e1e1e;}
.search-head strong{color:#e6e6e6;font-weight:600;}
.search-head .btn{margin-left:auto;}
.row-parent{font-size:11px;color:#5a6169;margin-left:6px;}
  `);

  // Buttons
  c += block(String.raw`
.btn{display:inline-flex;align-items:center;gap:6px;padding:6px 14px;border-radius:4px;font-size:14px;font-weight:400;cursor:pointer;border:1px solid transparent;transition:all .1s;white-space:nowrap;line-height:1.5;}
.btn:disabled{opacity:.5;cursor:not-allowed;}
.btn-primary{background:var(--accent);color:#fff;border-color:var(--accent);}
.btn-primary:hover:not(:disabled){background:var(--accent-dark);border-color:var(--accent-dark);}
.btn-danger{background:#da3633;color:#fff;border-color:#da3633;}
.btn-danger:hover:not(:disabled){background:#c53030;}
.btn-outline{background:transparent;color:#c9c9c9;border-color:#4a4a4a;}
.btn-outline:hover:not(:disabled){background:#252525;color:#e6e6e6;border-color:#666;}
.btn-sm{padding:3px 10px;font-size:12px;}
.btn-icon{padding:4px;min-width:28px;justify-content:center;}
  `);

  // File input wrapper
  c += '.upload-label{cursor:pointer;}\n';
  c += '.upload-label input[type=file]{display:none;}\n';

  // Drag & drop zone
  c += block(String.raw`
.drop-zone{border:2px dashed #4a4a4a;border-radius:8px;padding:32px;text-align:center;margin:0 24px 16px;transition:all .2s;display:none;background:#1c1c1c;position:relative;z-index:95;}
.drop-zone.active{border-color:var(--accent);background:rgba(var(--accent-rgb),.04);display:block;}
.drop-zone.dragover{border-color:var(--accent-2);background:rgba(var(--accent-rgb),.08);}
.drop-zone-text{color:#8c8c8c;font-size:14px;}
.drop-zone-text strong{color:var(--accent);}
  `);

  // Progress bar
  c += '.progress-bar{background:#2a2a2a;border-radius:2px;height:4px;margin-top:8px;overflow:hidden;}\n';
  c += '.progress-bar-fill{background:var(--accent);height:100%;width:0;transition:width .3s;border-radius:2px;}\n';
  c += '.upload-status{padding:12px 24px;font-size:13px;color:#8c8c8c;}\n';

  // File list
  c += block(String.raw`
.file-list{padding:0 24px 24px;}
.file-list-header{display:grid;grid-template-columns:1fr 120px 90px 150px 110px;gap:12px;padding:8px 12px;font-size:11px;font-weight:600;color:#8c8c8c;border-bottom:1px solid #2a2a2a;position:sticky;top:calc(48px + var(--topstack-h,120px));background:#131313;z-index:80;}
.file-list-header>div:last-child{text-align:right;}
.file-list-header .file-size{font-size:inherit;}
.file-list-header .file-type{font-size:inherit;}
.file-row{display:grid;grid-template-columns:1fr 120px 90px 150px 110px;gap:12px;padding:8px 12px;align-items:center;border-bottom:1px solid #1e1e1e;transition:background .08s;border-radius:4px;}
.file-row:hover{background:#1c1c1c;}
.file-row.selected{background:#1f1a14;}
.file-name{display:flex;align-items:center;gap:10px;font-size:14px;overflow:hidden;}
.file-name .icon{flex-shrink:0;width:20px;height:20px;display:flex;align-items:center;justify-content:center;color:#7d8590;transition:color .1s;}
.file-row:hover .file-name .icon{color:#c9d1d9;}
.file-name .name-text{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.file-name a.name-text{color:#e6e6e6;cursor:pointer;}
.file-name a.name-text:hover{color:var(--accent);text-decoration:none;}
.file-size{font-size:13px;color:#8c8c8c;text-align:right;}
.file-type{font-size:12px;color:#8c8c8c;}
.file-date{font-size:13px;color:#8c8c8c;}
.file-actions{display:flex;gap:4px;justify-content:flex-end;position:relative;}
.file-actions .action-toggle{display:none;}
.file-actions .action-menu{display:flex;gap:4px;}
.file-actions .action-menu .m-only{display:none;}
  `);

  // Empty state
  c += block(String.raw`
.empty-state{text-align:center;padding:60px 20px;color:#555;}
.empty-state .empty-icon{margin-bottom:16px;color:#30363d;line-height:0;}
.empty-state p{font-size:16px;color:#e6e6e6;margin-bottom:8px;}
.empty-state .sub{font-size:13px;color:#555;}
  `);

  // Loading
  c += '.loading{text-align:center;padding:60px 20px;color:#8c8c8c;}\n';
  c += '.spinner{display:inline-block;width:28px;height:28px;border:2px solid #2a2a2a;border-top-color:var(--accent);border-radius:50%;animation:spin .7s linear infinite;}\n';
  c += '@keyframes spin{to{transform:rotate(360deg);}}\n';

  // Toast
  c += block(String.raw`
.toast-container{position:fixed;top:20px;right:20px;z-index:9999;display:flex;flex-direction:column;gap:8px;}
.toast{padding:12px 20px;border-radius:4px;font-size:14px;color:#fff;animation:slideIn .3s ease;box-shadow:0 4px 12px rgba(0,0,0,.3);max-width:380px;word-break:break-word;}
.toast.success{background:#2ea043;}
.toast.error{background:#da3633;}
.toast.info{background:var(--accent);}
@keyframes slideIn{from{transform:translateX(100%);opacity:0;}to{transform:translateX(0);opacity:1;}}
  `);

  // ===== 自定义下拉（统一替掉原生 select，见 buildClientJs 里的 upgradeSelect） =====
  c += block(String.raw`
.nsel{position:relative;display:inline-block;min-width:120px;max-width:100%;vertical-align:middle;}
.nsel-btn{width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:7px 10px;background:#131313;border:1px solid #4a4a4a;border-radius:6px;color:#e6e6e6;font-size:13px;font-family:inherit;line-height:1.4;cursor:pointer;text-align:left;transition:border-color var(--dur-2) var(--ease-out),background var(--dur-1),box-shadow var(--dur-2);}
.nsel-btn:hover{border-color:#5d5d5d;background:#161616;}
.nsel.open .nsel-btn{border-color:var(--accent);box-shadow:0 0 0 2px rgba(var(--accent-rgb),.16);}
.nsel-text{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.nsel-chev{width:13px;height:13px;flex:none;color:#8b949e;transition:transform var(--dur-2) var(--ease-out);}
.nsel.open .nsel-chev{transform:rotate(180deg);}
.nsel-list{position:absolute;z-index:950;left:0;right:0;top:calc(100% + 6px);margin:0;padding:4px;list-style:none;background:#1c1c1c;border:1px solid #30363d;border-radius:8px;box-shadow:0 14px 34px rgba(0,0,0,.55);max-height:240px;overflow-y:auto;opacity:0;visibility:hidden;transform:translateY(-6px) scale(.985);transform-origin:top center;transition:opacity .14s var(--ease-out),transform .14s var(--ease-out),visibility .14s;}
.nsel.open .nsel-list{opacity:1;visibility:visible;transform:none;}
.nsel-list.drop-up{top:auto;bottom:calc(100% + 6px);transform-origin:bottom center;transform:translateY(6px) scale(.985);}
.nsel.open .nsel-list.drop-up{transform:none;}
.nsel-item{display:flex;align-items:center;gap:8px;padding:7px 9px;border-radius:6px;font-size:13px;color:#c9c9c9;cursor:pointer;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.nsel-item:hover,.nsel-item.hl{background:#262626;color:#e6e6e6;}
.nsel-item[aria-selected="true"]{color:#e6e6e6;font-weight:500;}
.nsel-item[aria-selected="true"]::after{content:"✓";margin-left:auto;color:var(--accent);font-size:12px;flex:none;}
.field .nsel{width:100%;}
.nsel-native{position:absolute !important;width:1px !important;height:1px !important;opacity:0 !important;pointer-events:none !important;margin:0 !important;}
  `);

  // Modal
  c += '.modal-overlay{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:500;display:flex;align-items:center;justify-content:center;}\n';
  c += '.modal{background:#1c1c1c;border:1px solid #2a2a2a;border-radius:8px;padding:24px;min-width:360px;max-width:520px;box-shadow:0 8px 24px rgba(0,0,0,.4),0 2px 6px rgba(0,0,0,.3);max-height:80vh;overflow-y:auto;font-family:inherit;}\n';
  // 移动端：min-width:360px 会把弹窗撑出窄屏（表现为两侧贴边、内容被裁）。
  // 用 width:100% + max-width 让它在窄屏自适应，并给 overlay 留出边距。
  c += block(String.raw`
@media (max-width:600px){.modal-overlay{padding:16px;align-items:flex-start;}.modal{min-width:0;width:100%;max-width:100%;padding:18px;margin:auto 0;max-height:calc(100vh - 32px);box-sizing:border-box;}}
.modal h3{font-size:18px;font-weight:600;margin-bottom:12px;color:#e6e6e6;}
.modal p{font-size:14px;color:#8c8c8c;margin-bottom:20px;}
.modal-actions{display:flex;justify-content:flex-end;gap:8px;margin-top:20px;}
.modal input{width:100%;padding:8px 10px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:14px;outline:none;}
.modal input::placeholder{color:#555;}
.modal input:focus{border-color:var(--accent);box-shadow:0 0 0 1px var(--accent);}
  `);

  // Admin user table
  c += block(String.raw`
.user-table{width:100%;border-collapse:collapse;margin-bottom:16px;}
.user-table th,.user-table td{padding:8px 10px;text-align:left;font-size:13px;border-bottom:1px solid #2a2a2a;white-space:nowrap;}
.user-table th{color:#8c8c8c;font-weight:600;font-size:12px;text-transform:uppercase;}
.user-table td{color:#e6e6e6;}
.user-table .empty-row{text-align:center;color:#555;padding:24px;}
  `);

  // Responsive
  c += block(String.raw`
@media(max-width:768px){
.file-list-header,.file-row{grid-template-columns:1fr 70px 55px 36px;gap:6px;}
.file-date-header,.file-date{display:none;}
.header{padding:0 12px;}
.header-logo{font-size:13px;gap:4px;white-space:nowrap;overflow:hidden;}
.header-actions{gap:6px;}
.header-user{font-size:12px;}
.pk-btn-text{display:none;}
.toolbar{padding:10px 12px;gap:6px;}
.toolbar-right{flex-wrap:wrap;justify-content:flex-end;}
.search-box{width:auto;flex:1;min-width:104px;}
.storage-bar{padding:6px 12px 8px;}
.toolbar-left{gap:6px;}
.file-list{padding:0 12px 12px;}
.login-card{width:90%;padding:32px 24px;}
.btn{padding:5px 10px;font-size:13px;}
.btn-icon{padding:7px;min-width:36px;}
.btn-icon svg{width:18px !important;height:18px !important;}
.file-actions .action-toggle{display:inline-flex;}
.file-actions .action-menu{display:flex;position:absolute;right:0;top:100%;margin-top:4px;background:#1c1c1c;border:1px solid #2a2a2a;border-radius:6px;padding:4px;z-index:100;box-shadow:0 4px 12px rgba(0,0,0,.4);flex-direction:column;gap:2px;min-width:90px;opacity:0;pointer-events:none;transform:translateY(-8px);transform-origin:top center;transition:opacity .15s,transform .15s;}
.file-actions .action-menu.open{opacity:1;pointer-events:auto;transform:translateY(0);}
  `);
  // 展开方向决定动画方向：
  //   向下展开 → 从上往下滑入（起始 -8px，即偏上）
  //   向上展开 → 从下往上滑入（起始 +8px，即偏下）
  // 收起时回到同一侧的起始值，动画方向与展开一致，不会闪出反向
  c += block(String.raw`
.file-actions .action-menu.drop-up{top:auto;bottom:100%;margin-top:0;margin-bottom:4px;transform:translateY(8px);transform-origin:bottom center;}
.file-actions .action-menu.open{transform:translateY(0);}
.file-actions .action-menu.drop-up.open{transform:translateY(0);}
.file-actions .action-menu .btn{justify-content:flex-start;width:100%;white-space:nowrap;gap:8px;}
.file-actions .action-menu .m-only{display:inline-flex;}
}
  `);

  // Context menu
  c += '.context-menu{position:fixed;background:#1c1c1c;border:1px solid #2a2a2a;border-radius:6px;padding:4px;z-index:1000;min-width:160px;box-shadow:0 4px 12px rgba(0,0,0,.4);display:none;}\n';
  c += '.context-menu .menu-item{padding:8px 12px;font-size:13px;color:#c9c9c9;cursor:pointer;border-radius:4px;display:flex;align-items:center;gap:8px;}\n';
  // 菜单项也可能是 <button>（预览用按钮以免开新标签），必须重置浏览器默认外观，
  // 否则会带上浅色底 + 立体边框 + 系统字体，在深色菜单上就是一块白影
  c += block(String.raw`
.context-menu button.menu-item{background:none;border:none;font-family:inherit;text-align:left;width:100%;}
.mi-icon{width:16px;height:16px;flex-shrink:0;display:inline-flex;align-items:center;justify-content:center;}
.mi-icon svg{width:15px;height:15px;display:block;}
.context-menu .menu-item:hover{background:#252525;color:#e6e6e6;}
.context-menu .menu-item.danger:hover{background:#3a1c1c;color:#f85149;}
.context-menu .divider{height:1px;background:#2a2a2a;margin:4px 0;}
  `);

  // Admin tabs
  c += '.admin-tab{background:transparent;border:none;color:#8c8c8c;padding:8px 16px;font-size:14px;cursor:pointer;border-bottom:2px solid transparent;transition:all .1s;font-weight:400;}\n';
  c += '.admin-tab:hover{color:#e6e6e6;}\n';
  c += '.admin-tab.active{color:var(--accent);border-bottom-color:var(--accent);font-weight:600;}\n';

  // 设置面板（左分栏 + 卡片）
  c += block(String.raw`
.settings-panel{max-width:860px;width:94vw;max-height:88vh;padding:0;overflow:hidden;display:flex;flex-direction:column;}
.settings-head{display:flex;align-items:center;justify-content:space-between;padding:14px 18px;border-bottom:1px solid #21262d;flex:none;}
.settings-head h3{margin:0;font-size:15px;}
.settings-head-right{display:flex;align-items:center;gap:10px;}
.settings-close{width:28px;height:28px;display:inline-flex;align-items:center;justify-content:center;background:none;border:none;border-radius:6px;color:#8b949e;font-size:15px;line-height:1;cursor:pointer;font-family:inherit;transition:background var(--dur-1) var(--ease-out),color var(--dur-1);}
.settings-close:hover{background:#262626;color:#e6e6e6;}
.settings-body{display:flex;flex:1;min-height:0;}
.settings-nav{width:122px;flex:none;border-right:1px solid #21262d;background:#141414;padding:10px 8px;display:flex;flex-direction:column;gap:2px;}
.settings-nav-btn{text-align:left;background:none;border:none;color:#9d9d9d;font-size:13px;padding:8px 10px;border-radius:6px;cursor:pointer;font-family:inherit;transition:background .1s,color .1s;}
.settings-nav-btn:hover{background:#1e1e1e;color:#e6e6e6;}
.settings-nav-btn.active{background:#262626;color:#e6e6e6;font-weight:500;}
.settings-content{flex:1;overflow-y:auto;padding:16px 18px;}
.card{border:1px solid #21262d;border-radius:8px;background:#161616;padding:14px 16px;margin-bottom:12px;}
.card:last-child{margin-bottom:0;}
.card h4{margin:0 0 6px;font-size:13px;color:#e6e6e6;}
.card .hint{font-size:12px;color:#8b949e;line-height:1.7;margin:0 0 12px;}
.field{display:flex;flex-direction:column;gap:4px;margin-bottom:10px;flex:1;min-width:0;}
.field label{font-size:12px;color:#8b949e;}
.field-row{display:flex;gap:10px;}
.check-row{display:flex;align-items:center;gap:6px;font-size:12px;color:#9d9d9d;margin:4px 0 12px;cursor:pointer;}
.check-row input[type="checkbox"]{width:auto;flex:none;margin:0;padding:0;accent-color:var(--accent);}
.field select{width:100%;padding:8px 10px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:14px;outline:none;box-sizing:border-box;}
.btn-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;}
.form-msg{font-size:12px;color:#8b949e;line-height:1.6;}
.form-msg.ok{color:#3fb950;}
.form-msg.bad{color:#f85149;}
.form-error{color:#f85149;font-size:12px;margin-left:8px;}
.kv-row{font-size:12px;color:#9d9d9d;line-height:1.9;}
.kv-row b{color:#e6e6e6;font-weight:500;}
.settings-scroll{max-height:420px;overflow-y:auto;}
@media (max-width:600px){.settings-body{flex-direction:column;}.settings-nav{width:auto;flex-direction:row;border-right:none;border-bottom:1px solid #21262d;overflow-x:auto;padding:8px;}.settings-nav-btn{white-space:nowrap;padding:6px 12px;}.field-row{flex-direction:column;gap:0;}.settings-content{padding:14px;}}
  `);

  // hidden utility
  c += '.hidden{display:none !important;}\n';
  c += '\n';
  // Detail view
  c += block(String.raw`
.detail-card{background:#1c1c1c;border:1px solid #2a2a2a;border-radius:8px;padding:24px;}
.detail-preview{text-align:center;margin-bottom:20px;max-height:400px;overflow:hidden;border-radius:6px;}
.detail-preview img,.detail-preview video{max-width:100%;max-height:400px;border-radius:6px;}
.doc-preview{max-height:520px;overflow-y:auto;background:#131313;border:1px solid #2a2a2a;border-radius:6px;}
.doc-preview h1,.doc-preview h2,.doc-preview h3,.doc-preview h4{color:#e6e6e6;margin:14px 0 8px;line-height:1.35;}
.doc-preview h1{font-size:20px;border-bottom:1px solid #2a2a2a;padding-bottom:6px;}
.doc-preview h2{font-size:17px;}
.doc-preview h3{font-size:15px;}
.doc-preview p{color:#c9d1d9;line-height:1.75;margin:8px 0;}
.doc-preview ul,.doc-preview ol{color:#c9d1d9;line-height:1.75;margin:8px 0 8px 22px;padding:0;}
.doc-preview li{margin:3px 0;}
.doc-preview code{background:#21262d;color:#e6e6e6;padding:1px 5px;border-radius:3px;font-family:ui-monospace,Consolas,monospace;font-size:12px;}
.doc-preview pre{background:#0d1117;border:1px solid #2a2a2a;border-radius:4px;padding:10px;overflow-x:auto;}
.doc-preview pre code{background:none;padding:0;}
.doc-preview blockquote{border-left:3px solid #30363d;margin:8px 0;padding:2px 12px;color:#8b949e;}
.doc-preview table{border-collapse:collapse;margin:10px 0;width:100%;font-size:13px;}
.doc-preview th,.doc-preview td{border:1px solid #30363d;padding:5px 9px;color:#c9d1d9;text-align:left;}
.doc-preview th{background:#1c2128;color:#e6e6e6;}
.doc-preview a{color:#58a6ff;text-decoration:none;}
.doc-preview a:hover{text-decoration:underline;}
.doc-preview hr{border:none;border-top:1px solid #2a2a2a;margin:14px 0;}
.doc-preview img{max-width:100%;border-radius:4px;}
  `);
  // HTML 预览：模式单选 + 源码块 + 运行沙箱
  c += block(String.raw`
.html-preview-modes{display:flex;gap:16px;margin-bottom:10px;font-size:13px;color:#c9c9c9;}
.html-preview-modes .pv-opt{display:inline-flex;align-items:center;gap:6px;cursor:pointer;user-select:none;}
.html-preview-modes input[type=radio]{accent-color:var(--accent);cursor:pointer;margin:0;}
.html-src{margin:0;padding:12px 14px;background:#0d1117;color:#c9d1d9;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;line-height:1.6;white-space:pre;overflow:auto;border-radius:4px;}
.html-run-frame{width:100%;height:480px;border:0;background:#fff;border-radius:4px;}
.pdf-bar{display:flex;align-items:center;gap:8px;padding:6px 2px 10px;position:sticky;top:0;background:#131313;z-index:2;}
.pdf-btn{background:#21262d;border:1px solid #30363d;color:#e6e6e6;border-radius:4px;cursor:pointer;font-size:15px;line-height:1;padding:5px 10px;}
.pdf-btn:hover:not(:disabled){border-color:var(--accent);color:var(--accent);}
.pdf-btn:disabled{opacity:.35;cursor:default;}
.pdf-info{font-size:13px;color:#c9d1d9;display:inline-flex;align-items:center;gap:6px;}
.pdf-page-input{width:56px;padding:4px 6px;background:#0d1117;border:1px solid #30363d;border-radius:4px;color:#e6e6e6;font-size:13px;text-align:center;}
.pdf-spacer{flex:1;}
.pdf-zoom{font-size:12px;color:#8c8c8c;min-width:42px;text-align:center;}
.pdf-stage{display:flex;justify-content:center;padding:2px 0 6px;}
.pdf-canvas{display:block;border-radius:4px;background:#fff;max-width:none;}
.text-preview{max-height:520px;overflow:auto;background:#131313;border:1px solid #2a2a2a;border-radius:6px;padding:0;}
.text-src{margin:0;padding:12px 14px;background:#0d1117;color:#c9d1d9;font-family:ui-monospace,Consolas,monospace;font-size:12.5px;line-height:1.6;white-space:pre;overflow:auto;max-height:520px;tab-size:4;}
.text-src code{background:none;padding:0;color:inherit;font-family:inherit;font-size:inherit;}
.lightbox{position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,.94);display:flex;align-items:center;justify-content:center;flex-direction:column;overflow:hidden;}
.lightbox.hidden{display:none;}
.lightbox-top{position:absolute;top:0;left:0;right:0;display:flex;align-items:center;justify-content:space-between;padding:12px 16px;color:#e6e6e6;font-size:14px;z-index:2;pointer-events:none;}
.lightbox-top .lightbox-btn{pointer-events:auto;}
.lightbox-bar{position:absolute;bottom:16px;left:50%;transform:translateX(-50%);display:flex;align-items:center;gap:10px;background:rgba(20,20,20,.85);padding:8px 14px;border-radius:24px;z-index:2;color:#e6e6e6;font-size:13px;white-space:nowrap;}
.lightbox-btn{background:none;border:none;color:#e6e6e6;font-size:16px;cursor:pointer;padding:4px 10px;border-radius:6px;}
.lightbox-btn:hover{background:rgba(255,255,255,.12);}
.lightbox-nav{position:absolute;top:50%;transform:translateY(-50%);background:none;border:none;color:#fff;font-size:42px;cursor:pointer;padding:10px 18px;z-index:2;opacity:.75;line-height:1;}
.lightbox-nav:hover{opacity:1;}
.lightbox-prev{left:8px;}
.lightbox-next{right:8px;}
#lightboxImg{max-width:86vw;max-height:78vh;transition:transform .15s ease;cursor:zoom-in;border-radius:4px;user-select:none;}
.detail-info{display:grid;grid-template-columns:auto 1fr;gap:8px 20px;font-size:14px;margin-bottom:20px;}
.detail-info .label{color:#8c8c8c;}
.detail-info .value{color:#e6e6e6;word-break:break-all;}
.share-section{border-top:1px solid #2a2a2a;padding-top:16px;margin-top:8px;}
.share-link-box{display:flex;gap:8px;align-items:center;margin-top:8px;}
.share-link-box input{flex:1;padding:8px 10px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:13px;outline:none;}
.share-link-box input:focus{border-color:var(--accent);}
  `);

  // 移动文件：文件夹选择器
  c += block(String.raw`
.move-modal{max-width:520px;width:92vw;}
.move-path{display:flex;align-items:center;flex-wrap:wrap;gap:2px;font-size:12px;color:#8b949e;background:#131313;border:1px solid #2a2a2a;border-radius:6px;padding:7px 10px;margin-bottom:10px;max-height:76px;overflow-y:auto;}
.move-path a{color:var(--accent);text-decoration:none;padding:1px 3px;border-radius:3px;cursor:pointer;}
.move-path a:hover{background:#242424;}
.move-path a.current{color:#e6e6e6;pointer-events:none;}
.move-path .sep{color:#4a4a4a;}
.move-list{max-height:300px;min-height:120px;overflow-y:auto;border:1px solid #2a2a2a;border-radius:6px;background:#131313;}
.move-folder{display:flex;align-items:center;gap:8px;width:100%;padding:9px 12px;background:none;border:none;border-bottom:1px solid #1e1e1e;color:#c9c9c9;font-size:13px;font-family:inherit;text-align:left;cursor:pointer;transition:background var(--dur-1);}
.move-folder:last-child{border-bottom:none;}
.move-folder:hover{background:#1c1c1c;color:#e6e6e6;}
.move-folder:disabled{opacity:.4;cursor:not-allowed;}
.move-folder .icon{width:18px;height:18px;flex:none;color:#7d8590;display:inline-flex;align-items:center;justify-content:center;}
.move-folder .icon svg{width:18px;height:18px;}
.move-empty{padding:28px 12px;text-align:center;font-size:12px;color:#6e7681;}
.move-error{font-size:12px;color:#f85149;min-height:18px;margin-top:8px;}
  `);

  // ===== 动效系统 =====
  // 原则（HIG motion.md）：动效只用来表达「状态变了 / 层级变了 / 谁引起的」，
  // 时长 120–340ms，只动 transform 与 opacity，并且整段尊重 prefers-reduced-motion。
  c += block(String.raw`
:root{--accent:__SITE_ACCENT__;--accent-2:__SITE_ACCENT_2__;--accent-dark:__SITE_ACCENT_DARK__;--accent-rgb:__SITE_ACCENT_RGB__;}
:root{--ease-out:cubic-bezier(.22,1,.36,1);--ease-spring:cubic-bezier(.34,1.28,.64,1);--dur-1:120ms;--dur-2:200ms;--dur-3:340ms;}
@keyframes fadeIn{from{opacity:0;}to{opacity:1;}}
@keyframes fadeOut{to{opacity:0;}}
@keyframes popIn{from{opacity:0;transform:translateY(10px) scale(.97);}to{opacity:1;transform:none;}}
@keyframes popOut{to{opacity:0;transform:translateY(4px) scale(.99);}}
@keyframes fadeUp{from{opacity:0;transform:translateY(7px);}to{opacity:1;transform:none;}}
@keyframes rowIn{from{opacity:0;}to{opacity:1;}}
@keyframes toastIn{from{opacity:0;transform:translateY(-10px) scale(.96);}to{opacity:1;transform:none;}}
@keyframes toastOut{to{opacity:0;transform:translateY(-6px) scale(.98);}}
@keyframes shimmer{from{transform:translateX(-100%);}to{transform:translateX(100%);}}
@keyframes dropPulse{0%,100%{box-shadow:0 0 0 0 rgba(var(--accent-rgb),.30);}50%{box-shadow:0 0 0 7px rgba(var(--accent-rgb),0);}}

/* 弹窗：遮罩淡入 + 面板带回弹的升起 */
.modal-overlay{animation:fadeIn var(--dur-2) var(--ease-out) both;}
.modal,.settings-panel{animation:popIn var(--dur-3) var(--ease-spring) both;}
.modal-overlay.closing{animation:fadeOut 160ms var(--ease-out) both;pointer-events:none;}
.modal-overlay.closing .modal,.modal-overlay.closing .settings-panel{animation:popOut 160ms var(--ease-out) both;}

/* 设置面板：分栏切换 + 卡片依次入场 */
.pane-in{animation:fadeUp 260ms var(--ease-out) both;}
.card{animation:fadeUp 320ms var(--ease-out) both;animation-delay:calc(var(--i,0) * 45ms);}
.settings-nav-btn{transition:background var(--dur-2) var(--ease-out),color var(--dur-2),box-shadow var(--dur-2) var(--ease-out),transform var(--dur-1);}
.settings-nav-btn:active{transform:scale(.98);}
.settings-nav-btn.active{box-shadow:inset 2px 0 0 var(--accent);}

/* 文件列表：错峰淡入（只做透明度，不做位移——文件名/状态那一列不跟着滑动） */
.file-row{animation:rowIn 280ms var(--ease-out) both;animation-delay:calc(var(--i,0) * 16ms);transition:background-color 160ms var(--ease-out);position:relative;}
/* 行入场动画（fill:both）会给每行建立层叠上下文，⋯ 菜单展开时会被下一行盖住
   （手机上看起来是菜单半透明、行里的文字透出来）。展开时把当前行抬到兄弟行之上。 */
.file-row.menu-open{z-index:5;}

/* 弹窗遮罩带一点背景模糊，把后面的列表压下去一层（HIG materials：模糊只用在浮层） */
.modal-overlay{backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);}

/* 按钮：按下有回弹，主按钮悬停浮起一点阴影 */
.btn{transition:transform var(--dur-1) var(--ease-out),background var(--dur-1),border-color var(--dur-1),color var(--dur-1),box-shadow var(--dur-2);}
.btn:active:not(:disabled){transform:scale(.97);}
.btn-primary:hover:not(:disabled){box-shadow:0 4px 14px rgba(var(--accent-rgb),.28);}
.btn-outline:hover:not(:disabled){box-shadow:0 2px 10px rgba(0,0,0,.35);}

/* 上传进度：条本身的宽度补间 + 一道流动高光 */
.progress-bar-fill{transition:width 320ms var(--ease-out);position:relative;overflow:hidden;}
.progress-bar-fill::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgba(255,255,255,.42),transparent);animation:shimmer 1.3s linear infinite;}

/* 右键菜单 / 下拉菜单：从触发点缩放出现 */
.context-menu{animation:popIn 140ms var(--ease-out) both;transform-origin:top right;}
/* 只给展开态加动画：给未展开的菜单加 animation 时，fill-mode:both 的终态会盖掉
   .action-menu{opacity:0}，手机上整个菜单会一直显示（桌面是行内按钮，所以看不出来） */
.file-actions .action-menu.open{animation:popIn 140ms var(--ease-out);}

/* Toast：滑入，消失前先滑出 */
.toast{animation:toastIn 260ms var(--ease-spring) both;}
.toast.leaving{animation:toastOut 180ms var(--ease-out) both;}

/* 拖拽上传：边框呼吸提示 */
.drop-zone.dragover{animation:dropPulse 1.2s ease-in-out infinite;}

/* 文件夹切换：整页离场 → 换内容 → 入场 */
@keyframes pageOut{to{opacity:0;transform:translateY(-6px);}}
@keyframes pageIn{from{opacity:0;transform:translateY(8px);}to{opacity:1;transform:none;}}
.page-leave{animation:pageOut 120ms var(--ease-out) both;pointer-events:none;}
.page-enter{animation:pageIn 260ms var(--ease-out) both;}

/* 拖拽落点：全窗口遮罩，告诉用户「松手会落在哪个目录」 */
.drop-hint{position:fixed;inset:0;z-index:900;display:flex;align-items:center;justify-content:center;
  background:rgba(0,0,0,.55);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px);
  opacity:0;visibility:hidden;transition:opacity var(--dur-2) var(--ease-out);pointer-events:none;}
.drop-hint.show{opacity:1;visibility:visible;}
.drop-hint-inner{min-width:340px;max-width:80vw;padding:28px 32px;border:2px dashed var(--accent);border-radius:14px;
  background:rgba(28,28,28,.92);text-align:center;box-shadow:0 18px 60px rgba(0,0,0,.55);
  animation:dropSnap 320ms var(--ease-spring) both;}
@keyframes dropSnap{from{transform:scale(.94);}60%{transform:scale(1.015);}to{transform:scale(1);}}
.drop-hint-icon{color:var(--accent);margin-bottom:10px;}
.drop-hint-title{font-size:15px;color:#e6e6e6;font-weight:600;}
.drop-hint-path{margin-top:6px;font-size:12px;color:#8b949e;font-family:ui-monospace,Consolas,monospace;word-break:break-all;}
.drop-hint-path b{color:var(--accent);font-weight:500;}

/* 登录成功后扩张的边框：跟着首页的裁剪窗口一起长大 */
.reveal-frame{position:fixed;z-index:3;pointer-events:none;display:none;box-sizing:border-box;
  border:1.5px solid rgba(var(--accent-rgb),.9);border-radius:10px;
  box-shadow:0 0 0 1px rgba(var(--accent-rgb),.25),0 0 28px rgba(var(--accent-rgb),.28);}

/* 设置面板：分栏内容高度不同时，面板高度过渡而不是跳变 */
.settings-panel{transition:height 280ms var(--ease-out);}
/* 把重排/重绘限制在各自的滚动容器里：切分栏时不让整块面板连带重排一遍 */
.settings-content,.settings-nav{contain:layout paint;}
/* 外观：主题色色块 */
.accent-swatches{display:flex;flex-wrap:wrap;gap:10px;}
.accent-dot{width:30px;height:30px;border-radius:50%;border:2px solid transparent;background:var(--dot);cursor:pointer;padding:0;
  transition:transform var(--dur-1) var(--ease-out),box-shadow var(--dur-2) var(--ease-out),border-color var(--dur-2);}
.accent-dot:hover{transform:scale(1.1);}
.accent-dot:active{transform:scale(.94);}
.accent-dot.on{border-color:#e6e6e6;box-shadow:0 0 0 2px rgba(255,255,255,.16);}
/* 高度动画期间临时关掉遮罩的 backdrop-filter：模糊底图会随面板尺寸每帧重新栅格化，
   在手机 GPU 上很贵。只在桌面（有高度动画时）生效，动画结束自动恢复磨砂。 */
@media (min-width:601px){.modal-overlay.resizing{backdrop-filter:none;-webkit-backdrop-filter:none;}}
/* 手机上不跑高度动画：屏小、GPU 弱，直接换高度反而更跟手；内容仍有淡入 */
@media (max-width:600px){.settings-panel{transition:none;}}

/* 键盘焦点：统一可见的焦点环（鼠标点击不显示） */
:focus-visible{outline:2px solid var(--accent);outline-offset:2px;}

/* 存储源列表（设置 → 存储）：flex-wrap 自适应窄屏，不需要额外的媒体查询 */
.src-list{display:flex;flex-direction:column;gap:8px;margin-top:10px;}
.src-item{display:flex;align-items:center;gap:10px;flex-wrap:wrap;padding:10px 12px;border:1px solid #2a2a2a;border-radius:6px;background:#141414;}
.src-item .src-main{flex:1;min-width:170px;}
.src-item .src-name{font-weight:600;color:#e6e6e6;display:flex;align-items:center;flex-wrap:wrap;gap:6px;}
.src-item .src-meta{font-size:12px;color:#8b949e;margin-top:3px;word-break:break-all;}
.src-item .src-actions{display:flex;gap:6px;flex-wrap:wrap;}
.src-badge{font-size:11px;font-weight:500;padding:1px 6px;border-radius:3px;background:#21262d;color:#8b949e;border:1px solid #30363d;}
.src-badge.on{background:var(--accent);color:#1a1a1a;border-color:var(--accent);}
.src-badge.bad{background:#3d1f1f;color:#f85149;border-color:#5a2a2a;}
.src-check{display:flex;align-items:center;gap:6px;font-size:12px;color:#c9d1d9;white-space:nowrap;}
.src-check input{width:15px;height:15px;accent-color:var(--accent);cursor:pointer;}
.src-check input:disabled{cursor:not-allowed;opacity:.5;}
.src-empty{font-size:12px;color:#8b949e;padding:10px 0;}

/* 对比度微调：原先的 #555 / #5f5f5f 在深色底上低于 4.5:1 */
.modal input::placeholder{color:#808080;}
.search-box input::placeholder{color:#8a8a8a;}

@media (prefers-reduced-motion:reduce){
  *,*::before,*::after{animation-duration:.001ms !important;animation-delay:0ms !important;animation-iteration-count:1 !important;transition-duration:.001ms !important;}
}
  `);

  return c;
}

function buildBodyHtml() {
  let b = '';

  // Toast container
  b += '<div class="toast-container" id="toastContainer"></div>\n';

  // 拖拽落点提示（全窗口，平时不可见）
  b += block(String.raw`
<div class="drop-hint" id="dropHint" aria-hidden="true">
  <div class="drop-hint-inner">
    <div class="drop-hint-icon">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></svg>
    </div>
    <div class="drop-hint-title">松开即可上传</div>
    <div class="drop-hint-path">上传到 <b id="dropHintPath">根目录</b></div>
  </div>
</div>
  `);

  // Context menu (hidden)
  b += '<div class="context-menu" id="contextMenu"></div>\n';

  // ===== Login page =====
  b += block(String.raw`
<div class="login-page" id="loginPage">
  <div class="login-card">
    <div class="logo">
      __SITE_LOGO__
      __SITE_TITLE__
    </div>
    <div class="subtitle">__SITE_SUBTITLE__</div>
    <input type="text" id="loginUsername" placeholder="用户名" autocomplete="username">
    <input type="password" id="loginPassword" placeholder="密码" autocomplete="current-password">
    <!--TSBEGIN-->
    <div id="turnstileWrap" data-sitekey="__TURNSTILE_SITE_KEY__" style="margin-bottom:14px;display:none;justify-content:center;">
      <div id="turnstileWidget"></div>
    </div>
    <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
    <!--TSEND-->
    <button class="btn btn-primary" id="loginBtn">登录</button>
    <button class="btn btn-outline" id="passkeyLoginBtn" style="width:100%;margin-top:8px;justify-content:center;">
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 2l-2 2"/><circle cx="7.5" cy="15.5" r="5.5"/><path d="M11.5 11.5L19 4l3 3-3 3-2-2-2 2-2-2"/></svg>
      通行密钥登录
    </button>
    <div class="login-error" id="loginError"></div>
  `);
  // 登录成功态：盖住表单区，显示对勾 + 方式 + 倒计时，2 秒后进首页
  b += block(String.raw`
    <div class="login-success" id="loginSuccess">
      <div class="ls-icon">
        <svg viewBox="0 0 52 52" width="52" height="52" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><circle cx="26" cy="26" r="23"/><path d="M15 27l7 7 15-16"/></svg>
      </div>
      <div class="ls-text" id="loginSuccessText"></div>
      <div class="ls-countdown" id="loginCountdown"></div>
    </div>
  </div>
</div>

  `);
  // ===== Main app page (initially hidden) =====
  b += '<div id="appPage" class="hidden">\n';
  b += '\n';
  // Header
  b += block(String.raw`
<div class="header">
  <div class="header-logo">
    __SITE_LOGO__
    <span id="headerTitle">__SITE_TITLE__</span>
  </div>
  <div class="header-actions">
    <span class="header-user" id="headerUser"></span>
    <button class="btn btn-outline btn-sm" id="adminBtn" style="display:none;">⚙ 设置</button>
    <button class="btn btn-outline btn-sm" id="headerLoginBtn" style="display:none;" title="登录">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 3h4a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2h-4"/><polyline points="10 17 15 12 10 7"/><line x1="15" y1="12" x2="3" y2="12"/></svg>
      登录
    </button>
    <button class="btn btn-outline btn-sm" id="logoutBtn">登出</button>
  </div>
</div>
  `);

  // 吸顶区：面包屑 + 操作栏 + 存储用量条（整块固定，长列表滚动时操作与用量始终可见）
  b += '<div class="topstack">\n';

  // Breadcrumb
  b += '<div class="toolbar" style="padding-bottom:8px;">\n';
  b += '  <div class="breadcrumb" id="breadcrumb"></div>\n';
  b += '</div>\n';

  // Toolbar
  b += block(String.raw`
<div class="toolbar" style="padding-top:8px;">
  <div class="toolbar-left">
    <label class="btn btn-primary upload-label" id="uploadBtn">
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
      上传文件
      <input type="file" id="fileInput" multiple>
    </label>
    <button class="btn btn-outline btn-sm" id="newFolderBtn" title="新建文件夹">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/><line x1="12" y1="11" x2="12" y2="17"/><line x1="9" y1="14" x2="15" y2="14"/></svg>
      新建文件夹
    </button>
  </div>
  <div class="toolbar-right">
    <div class="search-box" id="searchBox">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
      <input type="text" id="searchInput" placeholder="搜索文件名" autocomplete="off" spellcheck="false">
      <button type="button" class="search-clear" id="searchClearBtn" style="display:none;" title="清除">×</button>
    </div>
    <button class="btn btn-outline btn-sm" id="requestBtn" title="文件请求">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>
      文件请求
    </button>
    <button class="btn btn-outline btn-sm" id="refreshBtn" title="刷新">
      <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 11-2.12-9.36L23 10"/></svg>
      刷新
    </button>
  </div>
</div>

  `);
  // Storage bar（并入吸顶区：滚动时用量条常驻）
  b += block(String.raw`
<div class="storage-bar" id="storageBar">
  <div class="storage-row">
    <span class="rolltext" id="storageLabel"><span class="rt-cur">存储</span><span class="rt-next"></span></span>
    <div class="storage-track"><div id="storageBarFill"></div></div>
    <span class="storage-value"><span class="rolltext" id="storageText" title="正在读取存储用量"><span class="rt-cur">—</span><span class="rt-next"></span></span><span class="pct-sign hidden" id="storagePct">%</span></span>
    <span id="storageSrcWrap" class="storage-src-wrap hidden">
      <select id="storageSrcSel" aria-label="存储源"></select>
    </span>
  </div>
</div>
  `);
  b += '</div>\n';  // end topstack

  // Drop zone
  b += '<div class="drop-zone" id="dropZone">\n';
  b += '  <div class="drop-zone-text">\u5c06\u6587\u4ef6\u62d6\u653e\u5230\u6b64\u5904 <strong>\u4e0a\u4f20</strong></div>\n';
  b += '</div>\n';

  // Upload status

  // Main area
  b += block(String.raw`
<div id="mainContent" style="min-height:300px;">
  <div class="loading"><div class="spinner"></div><p style="margin-top:16px;">加载中...</p></div>
</div>

  `);
  // File detail view (hidden by default)
  b += block(String.raw`
<div id="detailView" class="hidden" style="padding:24px;max-width:800px;margin:0 auto;">
  <div style="margin-bottom:8px;">
    <button class="btn btn-outline btn-sm" id="detailBackBtn">← 返回</button>
  </div>
  <p id="detailPageTitle" style="font-size:18px;font-weight:600;color:#e6e6e6;margin-bottom:16px;">文件预览页</p>
  <div id="detailContent"></div>
</div>
  `);

  b += '</div>\n';  // end appPage

  // Delete confirmation modal
  b += block(String.raw`
<div class="modal-overlay" id="deleteModal" style="display:none;">
  <div class="modal">
    <h3>确认删除</h3>
    <p id="deleteModalMsg">确定要删除这个文件吗？此操作不可撤销。</p>
    <div class="modal-actions">
      <button class="btn btn-outline" id="deleteCancelBtn">取消</button>
      <button class="btn btn-danger" id="deleteConfirmBtn">删除</button>
    </div>
  </div>
</div>
  `);

  // Move modal（文件夹选择器，替代原来的手输路径）
  b += block(String.raw`
<div class="modal-overlay" id="moveModal" style="display:none;">
  <div class="modal move-modal">
    <h3>移动到</h3>
    <div class="move-path" id="movePath"></div>
    <div class="move-list" id="moveFolderList"></div>
    <div class="move-error" id="moveError"></div>
    <div class="modal-actions">
      <button class="btn btn-outline" id="moveCancelBtn">取消</button>
      <button class="btn btn-primary" id="moveConfirmBtn">移动到此处</button>
    </div>
  </div>
</div>
  `);

  // New folder modal
  b += block(String.raw`
<div class="modal-overlay" id="newFolderModal" style="display:none;">
  <div class="modal">
    <h3>新建文件夹</h3>
    <input type="text" id="newFolderInput" placeholder="输入文件夹名称..." maxlength="200">
    <div class="modal-actions" style="margin-top:16px;">
      <button class="btn btn-outline" id="newFolderCancelBtn">取消</button>
      <button class="btn btn-primary" id="newFolderConfirmBtn">创建</button>
    </div>
  </div>
</div>
  `);

  // Rename / Move modal
  b += block(String.raw`
<div class="modal-overlay" id="renameModal" style="display:none;">
  <div class="modal">
    <h3 id="renameModalTitle">重命名</h3>
    <p id="renameModalHint" style="margin-bottom:8px;word-break:break-all;font-size:12px;"></p>
    <input type="text" id="renameInput" maxlength="500">
    <div class="modal-actions" style="margin-top:16px;">
      <button class="btn btn-outline" id="renameCancelBtn">取消</button>
      <button class="btn btn-primary" id="renameConfirmBtn">确定</button>
    </div>
  </div>
</div>
  `);

  // 设置面板（用户 / 文件 / 存储 / 安全）
  b += block(String.raw`
<div class="modal-overlay" id="adminModal" style="display:none;">
  <div class="modal settings-panel">
    <div class="settings-head">
      <h3>设置</h3>
      <div class="settings-head-right">
        <button class="settings-close" id="adminCloseBtn" aria-label="关闭设置" title="关闭（Esc）">✕</button>
      </div>
    </div>
    <div class="settings-body">
      <nav class="settings-nav">
        <button class="settings-nav-btn active" data-pane="users" onclick="switchSettingsPane('users')">用户</button>
        <button class="settings-nav-btn" data-pane="files" onclick="switchSettingsPane('files')">文件</button>
        <button class="settings-nav-btn" data-pane="storage" onclick="switchSettingsPane('storage')">存储</button>
        <button class="settings-nav-btn" data-pane="appearance" onclick="switchSettingsPane('appearance')">外观</button>
        <button class="settings-nav-btn" data-pane="security" onclick="switchSettingsPane('security')">安全</button>
        <button class="settings-nav-btn" data-pane="passkeys" onclick="switchSettingsPane('passkeys')">通行密钥</button>
      </nav>
      <div class="settings-content">
  `);

  // —— 用户 ——
  b += block(String.raw`
        <section class="settings-pane" id="paneUsers">
          <div class="card">
            <h4>用户</h4>
            <p class="hint">admin 是虚拟账号（凭据在环境变量里），不在这张表里。</p>
            <div id="adminUserTable"></div>
          </div>
          <div class="card">
            <h4>添加用户</h4>
            <div class="field"><label>用户名</label><input type="text" id="newUsername" maxlength="50" placeholder="1–50 个字符"></div>
            <div class="field"><label>密码</label><input type="password" id="newUserPassword" placeholder="至少 4 位"></div>
            <div class="btn-row">
              <button class="btn btn-primary btn-sm" id="addUserBtn">添加用户</button>
              <span id="adminError" class="form-error"></span>
            </div>
          </div>
        </section>
  `);

  // —— 文件 ——
  b += block(String.raw`
        <section class="settings-pane hidden" id="paneFiles">
          <div class="card">
            <h4>全部文件</h4>
            <p class="hint">管理员视角：所有用户上传的文件、归属与公开状态。点「设为公开/私有」即时生效。</p>
            <div id="adminFileTable" class="settings-scroll"></div>
          </div>
        </section>
  `);

  // —— 存储 ——
  b += block(String.raw`
        <section class="settings-pane hidden" id="paneStorage">
          <div class="card">
            <h4>存储源</h4>
            <p class="hint">用户、分享、文件索引这些「控制面」永远在 D1；这里管的是<b>文件字节</b>放在哪些源上。勾选「写入」的源会在每次上传时各写一份；已有文件按各自记录的源读取，改这里不会让旧文件失联。</p>
            <div id="storageSourceList" class="src-list"></div>
            <p class="hint" style="margin-top:10px;">勾选框改的是<b>上传目标</b>（立刻保存）。右上角进度条旁边的选择器改的是<b>当前显示哪个源</b>。</p>
          </div>
          <div class="card" id="s3Card">
            <h4 id="s3FormTitle">添加 S3 存储源</h4>
            <p class="hint">支持 AWS S3、R2 的 S3 端点、MinIO、Backblaze B2 等。密钥用 AES-GCM 加密后存进 D1，页面只回显打码后的 Access Key。<b>保存配置不会自动切换上传目标</b>，要生效请在上面勾选它。</p>
            <div class="field"><label>名字（用于区分多个源）</label><input type="text" id="s3Name" maxlength="40" placeholder="例如：备份桶" autocomplete="off"></div>
            <div class="field"><label>Endpoint</label><input type="text" id="s3Endpoint" placeholder="https://xxx.r2.cloudflarestorage.com" autocomplete="off"></div>
            <div class="field-row">
              <div class="field"><label>Region</label><input type="text" id="s3Region" placeholder="auto / us-east-1"></div>
              <div class="field"><label>桶名</label><input type="text" id="s3Bucket" placeholder="my-bucket"></div>
            </div>
            <div class="field"><label>Access Key ID</label><input type="text" id="s3AccessKey" autocomplete="off"></div>
            <div class="field"><label>Secret Access Key</label><input type="password" id="s3SecretKey" autocomplete="new-password" placeholder="留空 = 沿用已保存的密钥"></div>
            <label class="check-row"><input type="checkbox" id="s3PathStyle" checked> 使用 path-style 寻址（R2 / MinIO / B2 需要；AWS 可取消）</label>
            <div class="btn-row">
              <button class="btn btn-primary btn-sm" id="storageSaveBtn">保存存储源</button>
              <button class="btn btn-outline btn-sm" id="storageTestBtn">测试连接</button>
              <button class="btn btn-outline btn-sm hidden" id="storageCancelBtn">取消编辑</button>
              <span id="storageMsg" class="form-msg"></span>
            </div>
          </div>
        </section>
  `);

  // —— 安全 ——
  b += block(String.raw`
        <section class="settings-pane hidden" id="paneAppearance">
          <div class="card">
            <h4>主题色</h4>
            <p class="hint">影响按钮、链接、选中态、进度条等所有强调色。</p>
            <div class="accent-swatches" id="accentSwatches">
              <button class="accent-dot" type="button" data-color="#f5923e" style="--dot:#f5923e" title="默认橙"></button>
              <button class="accent-dot" type="button" data-color="#3b82f6" style="--dot:#3b82f6" title="蓝"></button>
              <button class="accent-dot" type="button" data-color="#2ea043" style="--dot:#2ea043" title="绿"></button>
              <button class="accent-dot" type="button" data-color="#a371f7" style="--dot:#a371f7" title="紫"></button>
              <button class="accent-dot" type="button" data-color="#e5534b" style="--dot:#e5534b" title="红"></button>
              <button class="accent-dot" type="button" data-color="#1db4a3" style="--dot:#1db4a3" title="青"></button>
            </div>
            <div class="field" style="margin-top:14px;">
              <label>自定义（#RRGGBB）</label>
              <input type="text" id="accentHex" maxlength="7" spellcheck="false" placeholder="#f5923e">
            </div>
          </div>
          <div class="card">
            <h4>标题</h4>
            <p class="hint">站点标题同时用于浏览器标签、顶栏与登录页；副标题只出现在登录页，可留空。</p>
            <div class="field"><label>站点标题</label><input type="text" id="siteTitle" maxlength="40" placeholder="Fireank Drive"></div>
            <div class="field"><label>副标题（可留空）</label><input type="text" id="siteSubtitle" maxlength="80" placeholder="powered by Fireank"></div>
          </div>
          <div class="card">
            <h4>站点图标</h4>
            <p class="hint">显示在左上角和浏览器标签（favicon）上。PNG / JPG / WebP / SVG / ICO 都行，上限 1 MB。</p>
            <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap;">
              <img id="siteIconPreview" alt="站点图标" src="/favicon" style="width:44px;height:44px;border-radius:8px;object-fit:cover;background:#131313;border:1px solid #30363d;">
              <input type="file" id="siteIconFile" accept="image/*" style="display:none;">
              <button class="btn btn-outline btn-sm" id="siteIconPickBtn">选择图片</button>
              <button class="btn btn-primary btn-sm" id="siteIconSaveBtn" style="display:none;">上传并应用</button>
              <button class="btn btn-outline btn-sm" id="siteIconResetBtn">恢复默认图标</button>
              <span id="siteIconMsg" class="form-msg"></span>
            </div>
          </div>
          <div class="card">
            <div class="btn-row">
              <button class="btn btn-primary btn-sm" id="appearanceSaveBtn">保存</button>
              <button class="btn btn-outline btn-sm" id="appearanceResetBtn">恢复默认</button>
              <span id="appearanceMsg" class="form-msg"></span>
            </div>
            <p class="hint" style="margin-top:10px;">保存后当前页面立即生效；其它已打开的标签页刷新后同步。</p>
          </div>
        </section>

        <section class="settings-pane hidden" id="paneSecurity">
          <div class="card">
            <h4>安全状态</h4>
            <div id="securityStatus" class="kv-row"></div>
          </div>
  `);
  // 管理员密码哈希生成器：仅在「未设置 ADMIN_PASSWORD_HASH」时显示（后端回传 security 状态决定）
  b += block(String.raw`
          <div id="hashGenSection" class="card hidden">
            <h4>管理员密码哈希</h4>
            <p class="hint">
              当前 admin 密码是<b>明文</b>存放在环境变量 <code>ADMIN_PASSWORD</code> 里、并由明文比对的。点下面的一键按钮，服务器会读出<b>该变量的当前值</b>算出哈希，<b>直接启用</b>（存进 D1，立即生效，不用再去后台填变量）。
            </p>
            <div class="btn-row">
              <button class="btn btn-primary btn-sm" id="hashGenBtn">生成并启用</button>
              <button class="btn btn-outline btn-sm hidden" id="hashRevertBtn">回退为明文校验</button>
              <span id="hashGenError" class="form-error"></span>
            </div>
            <div id="hashGenApplied" class="hidden" style="margin-top:10px;font-size:12px;color:#3fb950;line-height:1.8;">
              ✓ 已启用哈希校验（存在 D1，环境变量 <code>ADMIN_PASSWORD_HASH</code> 仍优先于这里）
            </div>
            <div id="hashGenResult" class="hidden" style="margin-top:12px;">
              <p style="font-size:12px;color:#8b949e;margin-bottom:6px;">备份用（已经生效，一般不用再填到别处）：</p>
              <textarea id="hashGenValue" readonly rows="3" style="width:100%;font-family:ui-monospace,Consolas,monospace;font-size:11px;line-height:1.5;background:#0d1117;border:1px solid #30363d;border-radius:4px;color:#e6e6e6;padding:8px;resize:vertical;box-sizing:border-box;"></textarea>
              <button class="btn btn-outline btn-sm" id="hashGenCopyBtn" style="margin-top:6px;">复制</button>
              <p style="font-size:12px;color:#d29922;line-height:1.7;margin-top:10px;">
                ⚠ 这串对应的是<b>当前 <code>ADMIN_PASSWORD</code> 的值</b>——要换成别的密码，请先改 <code>ADMIN_PASSWORD</code>、重新部署后再回来生成（面板生成会覆盖上一次的）。<br>
                请只在自己的设备上操作：该哈希会经网络返回到本页面（不能直接用于登录，但理论上可被离线穷举）。想完全不经网络，用命令行 <code>node tools/hash-admin-password.mjs</code>。
              </p>
              <p style="font-size:12px;color:#8b949e;line-height:1.8;margin-top:8px;">
                想把哈希存进环境变量（更严格：env 优先，删除 D1 记录也不影响）？可以复制上面这串，去 Cloudflare 后台 → 本 Worker → <b>设置</b> → <b>变量</b> → 添加 <code>ADMIN_PASSWORD_HASH</code>（类型选「加密」）。<br>
                <b>先别删 <code>ADMIN_PASSWORD</code></b>：没配 <code>TOKEN_SECRET</code> 时它还是会话签名密钥的来源。
              </p>
            </div>
          </div>
        </section>

        <section class="settings-pane hidden" id="panePasskeys">
          <div class="card">
            <h4>已注册的设备</h4>
            <p class="hint">用手机指纹 / 面容、Windows Hello 等本机验证方式登录，免输密码。凭据只保存在设备上，服务器只保存公钥。</p>
            <div id="passkeyList"></div>
          </div>
          <div class="card">
            <h4>注册新设备</h4>
            <div class="field"><label>名称（可选）</label><input type="text" id="passkeyLabel" maxlength="40" placeholder="如：我的小米手机"></div>
            <div class="btn-row">
              <button class="btn btn-primary btn-sm" id="passkeyRegisterBtn">注册此设备</button>
              <span id="passkeyError" class="form-error"></span>
            </div>
          </div>
        </section>
      </div>
    </div>
  </div>
</div>
  `);

  // File request modal
  b += block(String.raw`
<div class="modal-overlay" id="requestModal" style="display:none;">
  <div class="modal" style="max-width:600px;max-height:85vh;">
    <h3>文件请求</h3>
    <p style="margin-bottom:12px;">生成一个链接，任何人打开后无需登录即可向你指定的目录提交文件。</p>
    <div style="border-top:1px solid #21262d;padding-top:14px;margin-bottom:14px;">
      <p style="font-size:13px;color:#8b949e;margin-bottom:10px;">新建请求</p>
      <input type="text" id="reqTitle" placeholder="标题（可选，如：收集班级照片）" maxlength="100" style="margin-bottom:8px;">
      <input type="text" id="reqFolder" placeholder="目标目录（留空 = 根目录）" maxlength="200" style="margin-bottom:8px;">
      <input type="text" id="reqCustomId" placeholder="自定义链接（可选，如 collect-2026）" maxlength="64" spellcheck="false" style="margin-bottom:8px;">
      <select id="reqExpiry" style="width:100%;padding:8px 10px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:14px;margin-bottom:8px;outline:none;">
        <option value="24">1 天</option>
        <option value="168" selected>7 天</option>
        <option value="720">30 天</option>
        <option value="0">永久有效</option>
      </select>
      <button class="btn btn-primary btn-sm" id="reqCreateBtn">生成请求链接</button>
      <span id="reqError" style="color:#f85149;font-size:13px;margin-left:8px;"></span>
    </div>
    <div id="reqResult" style="margin-top:4px;"></div>
    <div id="reqList" style="max-height:300px;overflow-y:auto;"></div>
    <div class="modal-actions">
      <button class="btn btn-outline" id="reqCloseBtn">关闭</button>
    </div>
  </div>
</div>
  `);

  // Passkey 已并入设置面板的「通行密钥」分栏，不再单独开弹窗

  return b;
}

function buildClientJs() {
  let js = '';

  // ===== State =====
  js += block(String.raw`
var currentUser = null;
var currentRole = null;
var adminSecurity = null;
var loginLocked = false;
  `);
  // 登录成功倒计时的句柄：登出时要能取消，否则会把用户又踢回首页
  js += block(String.raw`
var loginSuccessTimer = null;
var reqQuota = null;
var currentPrefix = "";
var currentFiles = [];
var loadSeq = 0;
var storageShownBytes = -1;
var nselOpen = null;
var selectedFile = null;
var renameTarget = null;
var ctxTarget = null;
var appSetupDone = false;
  `);

  // 统一的菜单图标（内联 SVG + 等宽容器，保证各项文字对齐）
  js += block(String.raw`
var MI_ICONS = {
  open: '<path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/>',
  download: '<path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>',
  preview: '<path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/>',
  rename: '<path d="M17 3a2.828 2.828 0 114 4L7.5 20.5 2 22l1.5-5.5L17 3z"/>',
  move: '<polyline points="15 14 20 9 15 4"/><path d="M4 20v-7a4 4 0 014-4h12"/>',
  del: '<polyline points="3 6 5 6 21 6"/><path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>'
};
function menuIcon(name) {
  return '<span class="mi-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + (MI_ICONS[name] || "") + '</svg></span>';
}
  `);

  // ===== Init =====
  js += 'document.addEventListener("DOMContentLoaded", function() {\n';
  js += '  console.log("R2 Drive build: ' + BUILD + '");\n';
  js += block(String.raw`
  setupLoginListeners();
  enhanceSelects(document);
  syncStickyOffset();
  // Handle share link: /s/<id> -> #share/<id>
  if (window.location.pathname.startsWith("/s/")) {
    var sid = window.location.pathname.replace("/s/", "").replace(/\/$/, "");
    if (sid) window.location.hash = "#share/" + sid;
  }
  // Handle file request link: /r/<id> -> #request/<id>
  if (window.location.pathname.startsWith("/r/")) {
    var rid = window.location.pathname.replace("/r/", "").replace(/\/$/, "");
    if (rid) window.location.hash = "#request/" + rid;
  }
  checkAuth();
  window.addEventListener("hashchange", handleHashChange);
});
  `);

  // ===== Auth =====
  js += block(String.raw`
function checkAuth() {
  fetch("/api/auth/check", { credentials: "same-origin" })
    .then(function(r) {
      if (r.status === 401) {
        // If viewing a detail page, allow without login; otherwise show login
        if (window.location.hash.startsWith("#file/") || window.location.hash.startsWith("#share/") || window.location.hash.startsWith("#request/")) {
          currentUser = null; currentRole = null;
          showApp();
        } else {
          showLogin();
        }
        return null;
      }
      return r.json();
    })
    .then(function(data) {
      if (!data) return;
      currentUser = data.username;
      currentRole = data.role;
      if (data.security) adminSecurity = data.security;
      showApp();
    })
    .catch(function() { showLogin(); });
}
  `);

  js += 'function showLogin() {\n';
  js += '  document.getElementById("loginPage").classList.remove("hidden");\n';
  js += '  document.getElementById("appPage").classList.add("hidden");\n';
  // 清掉登录成功过渡层：否则登出后会一直显示「X 登录成功」盖住表单
  js += '  var lsBox = document.getElementById("loginSuccess");\n';
  js += '  if (lsBox) lsBox.classList.remove("show");\n';
  // 同时取消可能在跑的倒计时，避免登录后 2 秒内登出又被踢进首页
  js += '  if (loginSuccessTimer) { clearTimeout(loginSuccessTimer); loginSuccessTimer = null; }\n';
  js += '}\n';

  js += block(String.raw`
// 登录成功过渡：显示对勾 + 「X 登录成功」+ 2 秒倒计时，然后进首页
// method 为登录方式文案（如「密码」「通行密钥」）
function showLoginSuccess(method) {
  var box = document.getElementById("loginSuccess");
  var textEl = document.getElementById("loginSuccessText");
  var cdEl = document.getElementById("loginCountdown");
  if (!box) { showApp(); return; }   // 兜底：结构异常时直接进首页，别把人卡住
  if (textEl) textEl.textContent = method + "登录成功";
  box.classList.add("show");
  var left = 2;
  var tick = function() {
    if (cdEl) cdEl.textContent = left + " 秒后进入首页";
    if (left <= 0) { loginSuccessTimer = null; enterAppWithReveal(); return; }
    left--;
  `);
  // 记录句柄：登出时（showLogin）要能取消掉，否则会把人踢进首页
  js += block(String.raw`
    loginSuccessTimer = setTimeout(tick, 1000);
  };
  tick();
}

// 倒计时结束后：把「登录成功」那张卡片从原位撑满整个屏幕，边撑边露出首页。
// 做法不是缩放卡片（文字会变形），而是把渲染好的首页用 clip-path 裁成卡片大小，
// 再放开到全屏——扩张过程中看到的始终是真实的首页内容。
function enterAppWithReveal() {
  var login = document.getElementById("loginPage");
  var app = document.getElementById("appPage");
  var card = login ? login.querySelector(".login-card") : null;
  var rect = card ? card.getBoundingClientRect() : null;
  if (!app || !rect || rect.width < 40 || reducedMotion()) { showApp(); return; }
  var vw = window.innerWidth;
  var vh = window.innerHeight;
  var inset = Math.max(0, rect.top) + "px " + Math.max(0, vw - rect.right) + "px " +
              Math.max(0, vh - rect.bottom) + "px " + Math.max(0, rect.left) + "px";
  var finished = false;
  var onEnd = function(ev) {
    // transitionend 会从子元素冒泡上来（按钮、行都有自己的过渡），必须只认自己的 clip-path
    if (ev && (ev.target !== app || ev.propertyName !== "clip-path")) return;
    done();
  };
  var done = function() {
    if (finished) return;
    finished = true;
    app.style.transition = "";
    app.style.clipPath = "";
    app.style.willChange = "";
    app.style.position = "";
    app.style.zIndex = "";
    app.style.backgroundColor = "";
    app.style.minHeight = "";
    if (login) {
      login.classList.add("hidden");
      login.style.pointerEvents = "";
      login.style.position = "";
      login.style.inset = "";
      login.style.zIndex = "";
      login.style.background = "";
      card.style.transition = "";
      card.style.opacity = "";
    }
    app.removeEventListener("transitionend", onEnd);
    var f = document.getElementById("revealFrame");
    if (f) { f.style.display = "none"; f.style.transition = ""; f.style.opacity = ""; }
  };
  // 先隐藏首页再切过去，避免一帧全屏闪烁；登录页留着当背景，扩张边缘不会穿帮
  app.style.visibility = "hidden";
  showApp();
  if (login) {
    login.classList.remove("hidden");
    login.style.pointerEvents = "none";
    // 必须脱流：否则它仍占着整屏高度，会把首页整体顶到视口下方，扩张就发生在屏幕外
    login.style.position = "fixed";
    login.style.inset = "0";
    login.style.zIndex = "3";
    // 只留卡片在上层淡出，背景透明才能看见下面正在扩张的首页
    login.style.background = "transparent";
    card.style.transition = "opacity 380ms cubic-bezier(.4,0,.2,1)";
    card.style.opacity = "0";
  }
  // 关键：扩张的是首页本身，必须盖在登录页之上，否则被卡片挡住看不到。
  // 首页平时是透明的（露出 body 底色），扩张时要补上同色底，否则卡片会透出来。
  app.style.position = "relative";
  app.style.zIndex = "2";
  app.style.backgroundColor = "#131313";
  app.style.minHeight = "100vh";
  // 边框：和裁剪窗口同步长大，最后淡出（单纯给 appPage 加 border 会被 clip-path 裁掉）
  var frame = document.getElementById("revealFrame");
  if (!frame) {
    frame = document.createElement("div");
    frame.id = "revealFrame";
    frame.className = "reveal-frame";
    document.body.appendChild(frame);
  }
  frame.style.transition = "none";
  frame.style.display = "block";
  frame.style.opacity = "1";
  frame.style.top = rect.top + "px";
  frame.style.left = rect.left + "px";
  frame.style.width = rect.width + "px";
  frame.style.height = rect.height + "px";
  frame.style.borderRadius = "10px";
  void frame.offsetWidth;
  var ease = "cubic-bezier(.4,0,.2,1)";
  frame.style.transition = "top 620ms " + ease + ",left 620ms " + ease + ",width 620ms " + ease +
    ",height 620ms " + ease + ",border-radius 620ms " + ease + ",opacity 260ms linear 380ms";
  frame.style.top = "0px";
  frame.style.left = "0px";
  frame.style.width = vw + "px";
  frame.style.height = vh + "px";
  frame.style.borderRadius = "0px";
  frame.style.opacity = "0";

  app.style.clipPath = "inset(" + inset + " round 10px)";
  app.style.willChange = "clip-path";
  app.style.visibility = "";
  void app.offsetWidth;
  app.style.transition = "clip-path 620ms cubic-bezier(.4,0,.2,1)";
  app.style.clipPath = "inset(0px 0px 0px 0px round 0px)";
  app.addEventListener("transitionend", onEnd);
  setTimeout(done, 900); // 兜底：transitionend 没触发也不能把登录页一直盖在上面
}

function showApp() {
  document.getElementById("loginPage").classList.add("hidden");
  document.getElementById("appPage").classList.remove("hidden");
  updateHeaderUser();
  if (!appSetupDone) {
    appSetupDone = true;
    setupEventListeners();
    setupDragDrop();
    setupGlobalClicks();
    setupDelegatedActions();
    setupContextMenuDismiss();
  }
  // Only load file list & storage if not viewing a detail/share page
  var hash = window.location.hash;
  if (!hash.startsWith("#file/") && !hash.startsWith("#share/") && !hash.startsWith("#request/")) {
    loadStorage();
    loadFiles("");
  }
  handleHashChange();
}
  `);

  js += block(String.raw`
function updateHeaderUser() {
  var el = document.getElementById("headerUser");
  if (!currentUser) return;
  var badgeClass = currentRole === "admin" ? "badge-admin" : "badge-user";
  var roleLabel = currentRole === "admin" ? "管理员" : "用户";
  el.innerHTML = '<span class="badge ' + badgeClass + '">' + roleLabel + '</span> ' + escapeHtml(currentUser);
  if (currentRole === "admin") {
    document.getElementById("adminBtn").style.display = "inline-flex";
  }
}
  `);

  js += block(String.raw`
var tsWidgetId = null;
var tsRenderTries = 0;
function getTurnstileToken() {
  var el = document.querySelector('[name="cf-turnstile-response"]');
  return el ? el.value : "";
}
  `);
  // 人机验证卡片延迟到"输入用户名后"再显示并渲染（通行密钥登录完全不需要它）
  js += block(String.raw`
function revealTurnstile() {
  var wrap = document.getElementById("turnstileWrap");
  if (!wrap) return;
  if (wrap.getAttribute("data-rendered") === "1") { wrap.style.display = "flex"; return; }
  if (!window.turnstile || !window.turnstile.render) {
    tsRenderTries++;
    if (tsRenderTries > 25) return;
    setTimeout(revealTurnstile, 200);
    return;
  }
  wrap.style.display = "flex";
  wrap.setAttribute("data-rendered", "1");
  try {
    tsWidgetId = window.turnstile.render(document.getElementById("turnstileWidget"), {
      sitekey: wrap.getAttribute("data-sitekey"),
      theme: "dark",
      size: "flexible",
      callback: function() {},
      "error-callback": function() { return true; }
    });
  } catch (e) {}
}
function onUsernameInput() {
  var v = document.getElementById("loginUsername").value.trim();
  if (v) revealTurnstile();
}
function resetTurnstile() {
  try {
    if (window.turnstile && tsWidgetId !== null) window.turnstile.reset(tsWidgetId);
    else if (window.turnstile) window.turnstile.reset();
  } catch (e) {}
}

function handleLogin() {
  var username = document.getElementById("loginUsername").value.trim();
  var password = document.getElementById("loginPassword").value;
  var errEl = document.getElementById("loginError");
  var btn = document.getElementById("loginBtn");
  if (!username || !password) { errEl.textContent = "请输入用户名和密码"; return; }
  var wrap = document.getElementById("turnstileWrap");
  var tsToken = "";
  if (wrap) {
    if (wrap.getAttribute("data-rendered") !== "1") { revealTurnstile(); errEl.textContent = "请完成人机验证"; return; }
    tsToken = getTurnstileToken();
    if (!tsToken) { errEl.textContent = "请完成人机验证"; return; }
  }
  btn.disabled = true;
  btn.textContent = "登录中...";
  errEl.textContent = "";
  fetch("/api/auth/login", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: username, password: password, turnstileToken: tsToken }),
    credentials: "same-origin"
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        currentUser = data.username;
        currentRole = data.role;
        if (data.security) adminSecurity = data.security;
        document.getElementById("loginPassword").value = "";
        showLoginSuccess("密码");
      } else {
        errEl.textContent = data.error || "登录失败";
        resetTurnstile();
  `);
  // 被限速时禁用按钮，避免用户反复点击
  js += block(String.raw`
        if (data.code === "TOO_MANY_ATTEMPTS") { btn.disabled = true; btn.textContent = "已限制登录"; loginLocked = true; }
      }
    })
    .catch(function(err) {
      errEl.textContent = "网络错误: " + err.message;
      resetTurnstile();
    })
    .finally(function() {
      if (loginLocked) { btn.disabled = true; btn.textContent = "已限制登录"; } else { btn.disabled = false; btn.textContent = '登录'; }
    });
}
  `);

  js += block(String.raw`
function handleLogout() {
  fetch("/api/auth/logout", { method: "POST", credentials: "same-origin" })
    .finally(function() {
      currentUser = null;
      currentRole = null;
      currentPrefix = "";
      currentFiles = [];
      document.getElementById("adminBtn").style.display = "none";
      showLogin();
    });
}

  `);
  // ===== 通行密钥（Passkey） =====
  js += block(String.raw`
function b64urlToBuf(s) {
  s = String(s).replace(/-/g, "+").replace(/_/g, "/");
  while (s.length % 4) s += "=";
  var bin = atob(s);
  var buf = new Uint8Array(bin.length);
  for (var i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
  return buf;
}
function bufToB64url(buf) {
  var bytes = new Uint8Array(buf);
  var bin = "";
  for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}

function passkeySupported() {
  return !!(window.PublicKeyCredential && navigator.credentials && navigator.credentials.get);
}

function passkeyLogin() {
  var errEl = document.getElementById("loginError");
  if (!passkeySupported()) { errEl.textContent = "当前浏览器不支持通行密钥"; return; }
  errEl.textContent = "";
  `);
  // 免用户名：不传 username，由系统弹出本机已注册的通行密钥供选择
  js += block(String.raw`
  fetch("/api/passkey/login/begin", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({}),
    credentials: "same-origin"
  }).then(function(r) { return r.json(); }).then(function(data) {
    if (!data.success) { errEl.textContent = data.error || "无法发起通行密钥登录"; return; }
    var pk = data.publicKey;
    pk.challenge = b64urlToBuf(pk.challenge);
    if (pk.allowCredentials && pk.allowCredentials.length) {
      pk.allowCredentials = pk.allowCredentials.map(function(c) {
        return { type: c.type, id: b64urlToBuf(c.id), transports: c.transports };
      });
    } else {
      delete pk.allowCredentials;
    }
    return navigator.credentials.get({ publicKey: pk }).then(function(cred) {
      if (!cred) { errEl.textContent = "未选择通行密钥"; return; }
      var resp = cred.response;
      return fetch("/api/passkey/login/finish", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          challengeToken: data.challengeToken,
          id: cred.id,
          userHandle: resp.userHandle ? bufToB64url(resp.userHandle) : null,
          clientDataJSON: bufToB64url(resp.clientDataJSON),
          authenticatorData: bufToB64url(resp.authenticatorData),
          signature: bufToB64url(resp.signature)
        })
      }).then(function(r) { return r.json(); }).then(function(res) {
        if (res.success) {
          currentUser = res.username;
          currentRole = res.role;
          showLoginSuccess("通行密钥");
        } else {
          errEl.textContent = res.error || "通行密钥登录失败";
        }
      });
    });
  }).catch(function(err) {
    var m = err && err.name === "NotAllowedError" ? "已取消或无可用凭据（请先登录并注册本设备的通行密钥）" : (err && err.message ? err.message : err);
    errEl.textContent = "通行密钥登录失败: " + m;
  });
}

function loadPasskeyList() {
  apiFetch("/api/passkeys")
    .then(function(r) { return r.json(); })
    .then(function(data) { renderPasskeyList(data.passkeys || []); })
    .catch(function(err) { document.getElementById("passkeyList").innerHTML = '<p style="color:#f85149;">加载失败: ' + escapeHtml(err.message) + '</p>'; });
}
function renderPasskeyList(list) {
  var el = document.getElementById("passkeyList");
  if (list.length === 0) {
    el.innerHTML = '<p style="color:#484f58;text-align:center;padding:16px;">尚未注册通行密钥</p>';
    return;
  }
  var html = '<table class="user-table"><thead><tr><th>名称</th><th>算法</th><th>注册时间</th><th>最近使用</th><th>操作</th></tr></thead><tbody>';
  for (var i = 0; i < list.length; i++) {
    var p = list[i];
    html += '<tr>';
    html += '<td>' + escapeHtml(p.label || "通行密钥") + '</td>';
    html += '<td>' + escapeHtml(p.alg || "ES256") + '</td>';
    html += '<td style="font-size:12px;color:#8b949e;">' + (p.created ? formatDate(p.created) : "--") + '</td>';
    html += '<td style="font-size:12px;color:#8b949e;">' + (p.lastUsed ? formatDate(p.lastUsed) : "从未") + '</td>';
    html += '<td><button class="btn btn-danger btn-sm" data-pkdel="' + escapeAttr(p.id) + '">删除</button></td>';
    html += '</tr>';
  }
  html += '</tbody></table>';
  el.innerHTML = html;
}

function registerPasskey() {
  var errEl = document.getElementById("passkeyError");
  var label = document.getElementById("passkeyLabel").value.trim();
  errEl.textContent = "";
  if (!passkeySupported()) { errEl.textContent = "当前浏览器不支持通行密钥"; return; }
  apiFetch("/api/passkey/register/begin", { method: "POST" })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (!data.success) { errEl.textContent = data.error || "无法开始注册"; return; }
      var pk = data.publicKey;
      pk.challenge = b64urlToBuf(pk.challenge);
      pk.user.id = b64urlToBuf(pk.user.id);
      return navigator.credentials.create({ publicKey: pk }).then(function(cred) {
        if (!cred) { errEl.textContent = "注册被取消"; return; }
        return fetch("/api/passkey/register/finish", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          credentials: "same-origin",
          body: JSON.stringify({
            challengeToken: data.challengeToken,
            label: label,
            id: cred.id,
            clientDataJSON: bufToB64url(cred.response.clientDataJSON),
            attestationObject: bufToB64url(cred.response.attestationObject)
          })
        }).then(function(r) { return r.json(); }).then(function(res) {
          if (res.success) {
            showToast("通行密钥注册成功", "success");
            document.getElementById("passkeyLabel").value = "";
            loadPasskeyList();
          } else {
            errEl.textContent = res.error || "注册失败";
          }
        });
      });
    })
    .catch(function(err) {
      errEl.textContent = "注册失败: " + (err && err.message ? err.message : err);
    });
}

function deletePasskey(id) {
  if (!confirm("确定要删除这个通行密钥吗？该设备将无法再用它登录。")) return;
  apiFetch("/api/passkey/" + encodeURIComponent(id), { method: "DELETE" })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) { showToast("已删除", "success"); loadPasskeyList(); }
      else { showToast("删除失败: " + (data.error || "未知错误"), "error"); }
    });
}

// ===== Hash Routing & Detail View =====
function handleHashChange() {
  var hash = window.location.hash;
  if (hash.startsWith("#file/")) {
    var key = decodeURIComponent(hash.slice(6));
    showDetailView(key, false);
  } else if (hash.startsWith("#share/")) {
    var sid = hash.slice(7);
    showShareDetailView(sid);
  } else if (hash.startsWith("#request/")) {
    var rid = hash.slice(9);
    showRequestView(rid);
  } else {
    hideDetailView();
  }
}

function showDetailView(fileKey, isShared) {
  setPublicPageChrome(false);
  var dpt = document.getElementById("detailPageTitle"); if (dpt) dpt.style.display = "block";
  document.getElementById("loginPage").classList.add("hidden");
  document.getElementById("appPage").classList.remove("hidden");
  document.getElementById("mainContent").classList.add("hidden");
  document.getElementById("detailView").classList.remove("hidden");
  // Hide toolbar buttons in detail view
  document.querySelectorAll(".toolbar").forEach(function(el) { el.style.display = "none"; });
  // 用 class 而非内联 style：内联 display:none 会永久生效，之后即使回到列表页拖拽也再不会显示
  var dz = document.getElementById("dropZone"); if (dz) dz.classList.remove("active", "dragover");
  // 分享页/公开页由服务端按分享记录取源；登录用户带上当前显示源
  var apiUrl = isShared
    ? "/api/share/" + fileKey + "/info"
    : (currentUser ? withSrc("/api/info?key=" + encodeURIComponent(fileKey))
                    : "/api/public/info?key=" + encodeURIComponent(fileKey));
  var fetchOpts = (isShared || !currentUser) ? {} : { credentials: "same-origin" };
  fetch(apiUrl, fetchOpts)
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.error) {
        document.getElementById("detailContent").innerHTML = '<div class="detail-card" style="text-align:center;padding:60px 20px;"><div style="font-size:48px;margin-bottom:16px;">⚠️</div><h3 style="color:#e6e6e6;">' + escapeHtml(data.error) + '</h3></div>';
        return;
      }
      renderDetailView(data, fileKey, isShared);
    })
    .catch(function(err) { document.getElementById("detailContent").innerHTML = '<div class="detail-card" style="text-align:center;padding:60px 20px;"><div style="font-size:48px;margin-bottom:16px;">⚠️</div><h3 style="color:#e6e6e6;">加载失败</h3><p style="color:#8c8c8c;">' + escapeHtml(err.message) + '</p></div>'; });
}

function showShareDetailView(shareId) {
  `);
  // 分享页是公开页：访客右上角显示「登录」，已登录用户显示「登出」（storage 条保留给已登录用户）
  js += block(String.raw`
  setPublicPageChrome(true);
  var dpt = document.getElementById("detailPageTitle"); if (dpt) dpt.style.display = "block";
  document.getElementById("loginPage").classList.add("hidden");
  document.getElementById("appPage").classList.remove("hidden");
  document.getElementById("mainContent").classList.add("hidden");
  document.getElementById("detailView").classList.remove("hidden");
  // Hide toolbar buttons in detail view
  document.querySelectorAll(".toolbar").forEach(function(el) { el.style.display = "none"; });
  // 用 class 而非内联 style：内联 display:none 会永久生效，之后即使回到列表页拖拽也再不会显示
  var dz = document.getElementById("dropZone"); if (dz) dz.classList.remove("active", "dragover");
  loadShareInfo(shareId);
}

function loadShareInfo(shareId) {
  fetch("/api/share/" + shareId + "/info")
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.needPasscode) { renderPasscodeForm(shareId, data); return; }
      if (data.error) {
        document.getElementById("detailContent").innerHTML = '<div class="detail-card" style="text-align:center;padding:60px 20px;"><div style="font-size:48px;margin-bottom:16px;">X</div><h3 style="color:#e6e6e6;">' + escapeHtml(data.error) + '</h3></div>';
        return;
      }
      renderDetailView(data, shareId, true);
    })
    .catch(function(err) { document.getElementById("detailContent").innerHTML = '<div class="detail-card" style="text-align:center;padding:60px 20px;"><h3 style="color:#e6e6e6;">加载失败</h3><p style="color:#8c8c8c;">' + escapeHtml(err.message) + '</p></div>'; });
}


// 提取码输入页：分享页在服务端返回 needPasscode 时渲染
function renderPasscodeForm(shareId, data) {
  var err = (data && data.error) || "";
  var html = '<div class="detail-card" style="max-width:420px;margin:0 auto;text-align:center;padding:32px 24px;">';
  html += getFileIcon("", 44);
  html += '<h3 style="color:#e6e6e6;margin:14px 0 6px;">此分享需要提取码</h3>';
  html += '<p style="font-size:13px;color:#8c8c8c;margin-bottom:16px;">请输入分享者提供的提取码</p>';
  html += '<input type="text" id="sharePasscodeInput" maxlength="64" autocomplete="off" placeholder="提取码" style="width:100%;padding:10px 12px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:15px;text-align:center;letter-spacing:2px;margin-bottom:12px;outline:none;">';
  html += '<button class="btn btn-primary" id="shareUnlockBtn" style="width:100%;justify-content:center;">打开分享</button>';
  html += '<div id="sharePasscodeErr" style="color:#f85149;font-size:13px;margin-top:10px;min-height:18px;">' + (err ? escapeHtml(err) : "") + '</div>';
  html += '</div>';
  document.getElementById("detailContent").innerHTML = html;
  var input = document.getElementById("sharePasscodeInput");
  var btn = document.getElementById("shareUnlockBtn");
  var errEl = document.getElementById("sharePasscodeErr");
  function submit() {
    var code = input.value.trim();
    if (!code) { errEl.textContent = "请输入提取码"; return; }
    btn.disabled = true; btn.textContent = "验证中...";
    fetch("/api/share/" + shareId + "/unlock", { method: "POST", headers: { "Content-Type": "application/json" }, credentials: "same-origin", body: JSON.stringify({ passcode: code }) })
      .then(function(r) { return r.json(); })
      .then(function(res) {
        if (res.success) { loadShareInfo(shareId); return; }
        errEl.textContent = res.error || "提取码错误";
  `);
  // 被限速时禁用按钮（res.lockedUntil 存在即为锁定）
  js += block(String.raw`
        if (res.code === "TOO_MANY_ATTEMPTS") { btn.disabled = true; btn.textContent = "已限制"; return; }
        btn.disabled = false; btn.textContent = "打开分享";
        input.select();
      })
      .catch(function() { errEl.textContent = "网络错误，请重试"; btn.disabled = false; btn.textContent = "打开分享"; });
  }
  btn.addEventListener("click", submit);
  input.addEventListener("keydown", function(e) { if (e.key === "Enter") submit(); });
  input.focus();
}
  `);
  // 公开页（分享 / 文件请求）的头部处理：隐藏仅登录后才有意义的控件，右上角按登录态二选一
  // ——访客给「登录」入口，已登录用户给「登出」。存储条只对已登录用户显示（访客看它既无意义又泄露容量）
  js += block(String.raw`
function setPublicPageChrome(on) {
  var loggedIn = !!currentUser;
  var sb = document.querySelector(".storage-bar");
  if (sb) sb.style.display = (on && !loggedIn) ? "none" : (on || loggedIn ? "" : "none");
  var lb = document.getElementById("logoutBtn");
  if (lb) lb.style.display = (on && !loggedIn) ? "none" : (loggedIn ? "" : "none");
  var gb = document.getElementById("headerLoginBtn");
  if (gb) gb.style.display = (on && !loggedIn) ? "inline-flex" : "none";
}

function showRequestView(rid) {
  setPublicPageChrome(true);
  var dpt = document.getElementById("detailPageTitle"); if (dpt) dpt.style.display = "none";
  document.getElementById("loginPage").classList.add("hidden");
  document.getElementById("appPage").classList.remove("hidden");
  document.getElementById("mainContent").classList.add("hidden");
  document.getElementById("detailView").classList.remove("hidden");
  document.querySelectorAll(".toolbar").forEach(function(el) { el.style.display = "none"; });
  // 用 class 而非内联 style：内联 display:none 会永久生效，之后即使回到列表页拖拽也再不会显示
  var dz = document.getElementById("dropZone"); if (dz) dz.classList.remove("active", "dragover");
  fetch("/api/request/" + rid + "/info")
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.error) {
        document.getElementById("detailContent").innerHTML = '<div class="detail-card" style="text-align:center;padding:60px 20px;"><div style="font-size:48px;margin-bottom:16px;">⏰</div><h3 style="color:#e6e6e6;">' + escapeHtml(data.error) + '</h3></div>';
        return;
      }
      var title = data.title || "文件请求";
      var expiryText = "";
      if (data.expiresAt) {
        var d = new Date(data.expiresAt);
        expiryText = "（有效期至 " + d.getFullYear() + "-" + pad(d.getMonth()+1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + "）";
      }
      var html = '<div class="detail-card" style="max-width:560px;margin:0 auto;">';
      html += '<h2 style="margin-bottom:8px;color:#e6e6e6;word-break:break-all;">' + escapeHtml(title) + '</h2>';
      html += '<p style="font-size:13px;color:#8c8c8c;margin-bottom:8px;">来自 ' + escapeHtml(data.createdBy) + ' 的文件请求' + expiryText + '</p>';
      html += '<div id="reqQuota" style="font-size:12px;color:#8c8c8c;margin-bottom:18px;"></div>';
      html += '<input type="text" id="reqUploaderName" placeholder="你的姓名（可不填，留空则保持原文件名）" maxlength="50" style="width:100%;padding:8px 10px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:14px;margin-bottom:14px;outline:none;">';
      html += '<label class="btn btn-primary upload-label" style="width:100%;justify-content:center;">';
      html += '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 15v4a2 2 0 01-2 2H5a2 2 0 01-2-2v-4"/><polyline points="17 8 12 3 7 8"/><line x1="12" y1="3" x2="12" y2="15"/></svg>';
      html += '选择要提交的文件';
      html += '<input type="file" id="reqFileInput" multiple>';
      html += '</label>';
      html += '<div id="reqUploadStatus" style="margin-top:14px;font-size:13px;color:#8c8c8c;"></div>';
      html += '</div>';
      document.getElementById("detailContent").innerHTML = html;
      reqQuota = { used: data.usedBytes || 0, limit: data.limitBytes || 0 };
      renderReqQuota();
      document.getElementById("reqFileInput").addEventListener("change", function(e) {
        if (e.target.files.length > 0) { uploadRequestFiles(rid, e.target.files); e.target.value = ""; }
      });
    })
    .catch(function(err) { document.getElementById("detailContent").innerHTML = '<div class="detail-card" style="text-align:center;padding:60px 20px;"><div style="font-size:48px;margin-bottom:16px;">⚠️</div><h3 style="color:#e6e6e6;">加载失败</h3><p style="color:#8c8c8c;">' + escapeHtml(err.message) + '</p></div>'; });
}

function renderReqQuota() {
  var el = document.getElementById("reqQuota");
  if (!el || !reqQuota || !reqQuota.limit) return;
  var remain = Math.max(0, reqQuota.limit - reqQuota.used);
  el.innerHTML = "已上传 " + formatSize(reqQuota.used) + " / " + formatSize(reqQuota.limit) + " · 剩余 " + formatSize(remain) + (remain <= 0 ? "（额度已用完）" : "");
}
function uploadRequestFiles(rid, fileList) {
  var nameInput = document.getElementById("reqUploaderName");
  var uploaderName = nameInput ? nameInput.value.trim() : "";
  var statusEl = document.getElementById("reqUploadStatus");
  `);
  // 取文件名的安全兜底（File.name 理论上可为空，此时 sanitizeSegment(null) 会抛错导致 500）
  js += '  var safeName = function(f) { return (f && f.name) ? f.name : "未命名文件"; };\n';
  // 本地预检：超额度就直接不发请求（省一次白跑的上传，服务端仍会独立把关）
  js += block(String.raw`
  var totalBytes = 0;
  for (var t = 0; t < fileList.length; t++) totalBytes += (fileList[t].size || 0);
  if (reqQuota && reqQuota.limit && (reqQuota.used + totalBytes > reqQuota.limit)) {
    statusEl.innerHTML = '<span style="color:#f85149;">超出剩余额度：本次 ' + formatSize(totalBytes) + '，剩余 ' + formatSize(Math.max(0, reqQuota.limit - reqQuota.used)) + '（上限 ' + formatSize(reqQuota.limit) + '）</span>';
    return;
  }
  var formData = new FormData();
  formData.append("name", uploaderName);
  for (var i = 0; i < fileList.length; i++) formData.append("file", fileList[i], safeName(fileList[i]));
  statusEl.innerHTML = '上传中... <div class="progress-bar"><div class="progress-bar-fill" id="reqUploadBar" style="width:0;"></div></div>';
  var xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/request/" + rid + "/upload");
  xhr.withCredentials = true;
  xhr.upload.addEventListener("progress", function(e) {
    if (e.lengthComputable) {
      var pct = Math.round(e.loaded / e.total * 100);
      var bar = document.getElementById("reqUploadBar");
      if (bar) bar.style.width = pct + "%";
    }
  });
  xhr.addEventListener("load", function() {
    try {
      var data = JSON.parse(xhr.responseText);
      if (data.success) {
        statusEl.innerHTML = '<span style="color:#2ea043;">已提交 ' + data.uploaded.length + ' 个文件</span>';
        showToast("已提交 " + data.uploaded.length + " 个文件", "success");
        if (typeof data.usedBytes === "number") { reqQuota = { used: data.usedBytes, limit: data.limitBytes || (reqQuota && reqQuota.limit) || 0 }; renderReqQuota(); }
      } else {
        if (typeof data.usedBytes === "number") { reqQuota = { used: data.usedBytes, limit: data.limitBytes || (reqQuota && reqQuota.limit) || 0 }; renderReqQuota(); }
        statusEl.innerHTML = "";
        showToast("上传失败: " + (data.error || "未知错误"), "error");
      }
    } catch(err) {
      statusEl.innerHTML = "";
      showToast("上传失败: " + err.message, "error");
    }
  });
  xhr.addEventListener("error", function() {
    statusEl.innerHTML = "";
    showToast("上传失败: 网络错误", "error");
  });
  xhr.send(formData);
}

  `);
  // ===== 文档预览（PDF / Markdown / docx）=====
  // 外部库按需懒加载：单文件部署不引入第三方 <script>，只有真的打开文档预览时才去 CDN 取
  js += block(String.raw`
var PREVIEW_LIBS = {
  pdf: ["https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"],
  md: ["https://cdn.jsdelivr.net/npm/marked@12.0.2/marked.min.js"],
  docx: ["https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js", "https://cdn.jsdelivr.net/npm/mammoth@1.7.0/mammoth.browser.min.js"],
  text: ["https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/highlight.min.js"]
};
var previewLibCache = {};
function loadScriptOnce(url) {
  if (previewLibCache[url]) return previewLibCache[url];
  previewLibCache[url] = new Promise(function(resolve, reject) {
    var s = document.createElement("script");
    s.src = url; s.async = true;
    s.onload = function() { resolve(); };
    s.onerror = function() { previewLibCache[url] = null; reject(new Error("资源加载失败：" + url.split("/").pop())); };
    document.head.appendChild(s);
  });
  return previewLibCache[url];
}
function prefetchPreviewLib(kind) {
  var urls = PREVIEW_LIBS[kind] || [];
  if (kind === "text" && !document.getElementById("hljs-theme")) {
    // highlight.js 的暗色主题样式，跟脚本一起懒加载（加载失败也不影响纯文本预览）
    var lk = document.createElement("link");
    lk.id = "hljs-theme"; lk.rel = "stylesheet";
    lk.href = "https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.9.0/styles/github-dark.min.css";
    document.head.appendChild(lk);
  }
  return urls.reduce(function(p, u) { return p.then(function() { return loadScriptOnce(u); }); }, Promise.resolve());
}
// 取原始字节：走已经带好权限的预览 URL，不再单独开后门接口
function fetchPreviewBytes(url) {
  return fetch(url, { credentials: "same-origin" }).then(function(r) {
    if (!r.ok) throw new Error("读取文件失败（HTTP " + r.status + "）");
    return r.arrayBuffer();
  });
}
function renderPreviewFallback(el, err) {
  el.innerHTML = "";
  var msg = document.createElement("p");
  msg.style.cssText = "font-size:13px;color:#8c8c8c;margin:0;";
  msg.textContent = "无法预览：" + ((err && err.message) || "未知错误") + "（可下载后用本地应用打开）";
  el.appendChild(msg);
}
function renderDocPreview(el, kind, url, fileName) {
  el.innerHTML = "解析中…";
  var job = kind === "pdf" ? renderPdfPreview(el, url) : (kind === "md" ? renderMarkdownPreview(el, url) : renderDocxPreview(el, url));
  job.catch(function(e) { renderPreviewFallback(el, e); });
}
function renderPdfPreview(el, url) {
  var mod = window["pdfjs-dist/build/pdf"] || window.pdfjsLib;
  if (!mod) throw new Error("PDF 组件未就绪");
  mod.GlobalWorkerOptions.workerSrc = "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  return mod.getDocument({ url: url, withCredentials: true }).promise.then(function(pdf) {
    var total = pdf.numPages;
    var st = { page: 1, zoom: 1, rendering: false, again: false };
    el.innerHTML = "";
    el.style.textAlign = "left";

    var bar = document.createElement("div");
    bar.className = "pdf-bar";
    bar.innerHTML = '<button type="button" class="pdf-btn" data-pdf="prev" aria-label="上一页">‹</button>' +
      '<span class="pdf-info"><input type="number" class="pdf-page-input" id="pdfPageInput" min="1" max="' + total + '" value="1" aria-label="页码"> / <span id="pdfPageTotal">' + total + '</span></span>' +
      '<button type="button" class="pdf-btn" data-pdf="next" aria-label="下一页">›</button>' +
      '<span class="pdf-spacer"></span>' +
      '<button type="button" class="pdf-btn" data-pdf="out" aria-label="缩小">−</button>' +
      '<span class="pdf-zoom" id="pdfZoomLabel">100%</span>' +
      '<button type="button" class="pdf-btn" data-pdf="in" aria-label="放大">＋</button>';
    el.appendChild(bar);

    var stage = document.createElement("div");
    stage.className = "pdf-stage";
    var canvas = document.createElement("canvas");
    canvas.className = "pdf-canvas";
    stage.appendChild(canvas);
    el.appendChild(stage);

    var pageInput = bar.querySelector(".pdf-page-input");
    var zoomLabel = bar.querySelector("#pdfZoomLabel");
    var btnPrev = bar.querySelector('[data-pdf="prev"]');
    var btnNext = bar.querySelector('[data-pdf="next"]');

    function syncBar() {
      pageInput.value = st.page;
      zoomLabel.textContent = Math.round(st.zoom * 100) + "%";
      btnPrev.disabled = st.page <= 1;
      btnNext.disabled = st.page >= total;
    }

    function paint() {
      if (st.rendering) { st.again = true; return; }
      st.rendering = true;
      syncBar();
      pdf.getPage(st.page).then(function(page) {
        var base = page.getViewport({ scale: 1 });
        var avail = Math.min(el.clientWidth ? el.clientWidth - 32 : 640, 760);
        var fit = Math.max(0.2, avail / base.width);
        var vp = page.getViewport({ scale: fit * st.zoom });
        var dpr = Math.min(window.devicePixelRatio || 1, 2);
        canvas.width = Math.floor(vp.width * dpr);
        canvas.height = Math.floor(vp.height * dpr);
        canvas.style.width = Math.floor(vp.width) + "px";
        canvas.style.height = Math.floor(vp.height) + "px";
        return page.render({ canvasContext: canvas.getContext("2d"), viewport: vp, transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null }).promise;
      }).then(function() {
        st.rendering = false;
        if (st.again) { st.again = false; paint(); }
      }).catch(function(e) {
        st.rendering = false;
        renderPreviewFallback(el, e);
      });
    }

    function go(n) {
      n = Math.max(1, Math.min(total, n | 0));
      if (n === st.page) { syncBar(); return; }
      st.page = n;
      paint();
    }

    bar.addEventListener("click", function(e) {
      var b = e.target && e.target.closest ? e.target.closest("[data-pdf]") : null;
      if (!b) return;
      var act = b.getAttribute("data-pdf");
      if (act === "prev") go(st.page - 1);
      else if (act === "next") go(st.page + 1);
      else if (act === "in") { st.zoom = Math.min(3, st.zoom + 0.25); paint(); }
      else if (act === "out") { st.zoom = Math.max(0.5, st.zoom - 0.25); paint(); }
    });
    pageInput.addEventListener("change", function() {
      var n = parseInt(pageInput.value, 10);
      if (!n || n < 1) n = 1;
      if (n > total) n = total;
      go(n);
    });

    paint();
  });
}
function renderMarkdownPreview(el, url) {
  if (typeof window.marked === "undefined") throw new Error("Markdown 组件未就绪");
  return fetchPreviewBytes(url).then(function(buf) {
    var text = new TextDecoder("utf-8").decode(new Uint8Array(buf));
    var renderer = new window.marked.Renderer();
    // 不渲染原始 HTML：markdown 里夹带的 <script>/<img onerror> 一律当纯文本显示
    renderer.html = function(t) { var d = document.createElement("div"); d.textContent = (t && t.text) || ""; return d.innerHTML; };
    var raw = window.marked.parse(text, { renderer: renderer, gfm: true, breaks: false });
    el.innerHTML = raw;
    el.querySelectorAll("a").forEach(function(a) { a.setAttribute("rel", "noopener noreferrer"); a.setAttribute("target", "_blank"); });
  });
}
  `);
  // HTML 预览：两种模式
  //   源码模式 —— 取回源码后转义显示在 <pre> 里，绝不执行
  //   运行模式 —— 塞进 sandbox iframe 内执行。sandbox 只给 allow-scripts，不给 allow-same-origin，
  //              于是 iframe 变成独立源：拿不到父页面 cookie/DOM，也不能跳转顶层页面
  js += block(String.raw`
function renderHtmlPreview(el, url, fileName, mode) {
  if (!el) return;
  el.innerHTML = "<span style=\"color:#8c8c8c\">加载中…</span>";
  fetchPreviewBytes(url).then(function(buf) {
    var src = new TextDecoder("utf-8").decode(buf);
    if (mode === "run") {
      // 运行模式：iframe 用 srcDoc 注入，sandbox 隔离
      el.innerHTML = "";
      var frame = document.createElement("iframe");
      frame.className = "html-run-frame";
  `);
  js += '      frame.setAttribute("sandbox", "allow-scripts");\n';   // 刻意不给 allow-same-origin / allow-top-navigation
  js += block(String.raw`
      frame.setAttribute("referrerpolicy", "no-referrer");
      frame.srcdoc = src;
      el.appendChild(frame);
    } else {
      // 源码模式：整体转义后放进 <pre>，只做展示
      var pre = document.createElement("pre");
      pre.className = "html-src";
      pre.textContent = src;   // textContent 天然不解析标签
      el.innerHTML = "";
      el.appendChild(pre);
    }
  }).catch(function(e) { renderPreviewFallback(el, e); });
}

function renderDocxPreview(el, url) {
  if (typeof window.mammoth === "undefined") throw new Error("Word 组件未就绪");
  return fetchPreviewBytes(url).then(function(buf) {
    return window.mammoth.convertToHtml({ arrayBuffer: buf });
  }).then(function(res) {
    // mammoth 会把文档里的超链接等转成 HTML；这里只保留一个安全的子集
    var tpl = document.createElement("div");
    tpl.innerHTML = res.value || "";
    var allowed = { P:1, BR:1, STRONG:1, B:1, EM:1, I:1, U:1, H1:1, H2:1, H3:1, H4:1, H5:1, H6:1, UL:1, OL:1, LI:1, TABLE:1, THEAD:1, TBODY:1, TR:1, TD:1, TH:1, BLOCKQUOTE:1, CODE:1, PRE:1, SPAN:1, DIV:1, A:1, IMG:1, HR:1, SUP:1, SUB:1 };
    (function strip(node) {
      var kids = Array.prototype.slice.call(node.children || []);
      kids.forEach(function(c) {
        if (!allowed[c.tagName]) { c.replaceWith(document.createTextNode(c.textContent || "")); return; }
        Array.prototype.slice.call(c.attributes || []).forEach(function(at) {
          var n = at.name.toLowerCase();
          var safe = (c.tagName === "A" && n === "href" && /^https?:/i.test(at.value)) || n === "colspan" || n === "rowspan" || n === "class";
          if (!safe) c.removeAttribute(at.name);
        });
        strip(c);
      });
    })(tpl);
    el.innerHTML = tpl.innerHTML;
    el.querySelectorAll("a").forEach(function(a) { a.setAttribute("rel", "noopener noreferrer"); a.setAttribute("target", "_blank"); });
  });
}

// ===== 纯文本 / 代码预览 =====
var TEXT_PREVIEW_MAX = 1024 * 1024;
var TEXT_HL_MAX = 200 * 1024;
var TEXT_EXTS = ["txt","text","log","json","jsonc","js","mjs","cjs","jsx","ts","tsx","css","scss","less","xml","yaml","yml","toml","ini","conf","cfg","env","sh","bash","zsh","ps1","bat","cmd","py","rb","go","rs","java","kt","c","h","cpp","hpp","cc","cs","php","sql","csv","tsv","lock","vue","svelte","graphql","proto","gitignore","dockerfile","makefile"];
function isTextLikeFile(fileName, fileType) {
  if (/^text\//.test(fileType) && !/text\/(html|markdown)/.test(fileType)) return true;
  var ext = (String(fileName || "").split(".").pop() || "").toLowerCase();
  return TEXT_EXTS.indexOf(ext) >= 0;
}
function renderTextPreview(el, url, fileName) {
  return fetchPreviewBytes(url).then(function(buf) {
    var bytes = new Uint8Array(buf);
    var text = "";
    try { text = new TextDecoder("utf-8", { fatal: true }).decode(bytes); }
    catch (eUtf8) {
      try { text = new TextDecoder("gb18030").decode(bytes); }
      catch (eGb) { text = new TextDecoder("utf-8").decode(bytes); }
    }
    if (text.charCodeAt(0) === 0xFEFF) text = text.slice(1);
    var pre = document.createElement("pre");
    pre.className = "text-src";
    var code = document.createElement("code");
    code.textContent = text;
    pre.appendChild(code);
    el.innerHTML = "";
    el.appendChild(pre);
    if (window.hljs && buf.byteLength <= TEXT_HL_MAX) {
      try {
        var ext = (String(fileName || "").split(".").pop() || "").toLowerCase();
        if (ext && window.hljs.getLanguage(ext)) code.className = "language-" + ext;
        window.hljs.highlightElement(code);
      } catch (eHl) { /* 高亮失败就保持纯文本 */ }
    }
  }).catch(function(e) { renderPreviewFallback(el, e); });
}

// ===== 图片灯箱（点击放大 / 滚轮缩放 / 左右切换 / 旋转 / Esc 关闭）=====
var lightboxState = { items: [], index: 0, scale: 1, rot: 0 };

function lightboxImageItems() {
  var out = [];
  if (typeof currentFiles !== "undefined" && currentFiles && currentFiles.length) {
    for (var i = 0; i < currentFiles.length; i++) {
      var f = currentFiles[i];
      if (!f || f.type === "folder") continue;
      var nm = f.name || f.key || "";
      if (/\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$/i.test(nm)) {
        var u = withSrc("/api/file/" + encodeURIComponent(f.key));
        out.push({ name: nm, url: u + (u.indexOf("?") >= 0 ? "&" : "?") + "inline=1" });
      }
    }
  }
  return out;
}

function ensureLightboxDom() {
  if (document.getElementById("lightbox")) return;
  var d = document.createElement("div");
  d.id = "lightbox";
  d.className = "lightbox hidden";
  d.innerHTML = '<div class="lightbox-top"><span id="lightboxName"></span><button type="button" class="lightbox-btn" id="lightboxClose" aria-label="关闭">✕</button></div>' +
    '<img id="lightboxImg" alt="">' +
    '<button type="button" class="lightbox-nav lightbox-prev" id="lightboxPrev" aria-label="上一张">‹</button>' +
    '<button type="button" class="lightbox-nav lightbox-next" id="lightboxNext" aria-label="下一张">›</button>' +
    '<div class="lightbox-bar"><button type="button" class="lightbox-btn" id="lightboxZoomOut" aria-label="缩小">−</button>' +
    '<span id="lightboxZoomLabel">100%</span>' +
    '<button type="button" class="lightbox-btn" id="lightboxZoomIn" aria-label="放大">＋</button>' +
    '<button type="button" class="lightbox-btn" id="lightboxRotate">⟳ 旋转</button>' +
    '<span id="lightboxCount"></span></div>';
  document.body.appendChild(d);
  var img = document.getElementById("lightboxImg");
  document.getElementById("lightboxClose").addEventListener("click", closeLightbox);
  document.getElementById("lightboxPrev").addEventListener("click", function() { lightboxStep(-1); });
  document.getElementById("lightboxNext").addEventListener("click", function() { lightboxStep(1); });
  document.getElementById("lightboxZoomIn").addEventListener("click", function() { lightboxZoom(1.2); });
  document.getElementById("lightboxZoomOut").addEventListener("click", function() { lightboxZoom(1 / 1.2); });
  document.getElementById("lightboxRotate").addEventListener("click", function() { lightboxState.rot = (lightboxState.rot + 90) % 360; lightboxApply(); });
  d.addEventListener("click", function(e) { if (e.target === d) closeLightbox(); });
  img.addEventListener("wheel", function(e) { e.preventDefault(); lightboxZoom(e.deltaY < 0 ? 1.15 : 1 / 1.15); }, { passive: false });
  img.addEventListener("dblclick", function() { lightboxZoom(lightboxState.scale < 2 ? 2 : 0.5); });
}

function lightboxApply() {
  var img = document.getElementById("lightboxImg");
  if (!img) return;
  img.style.transform = "scale(" + lightboxState.scale + ") rotate(" + lightboxState.rot + "deg)";
  document.getElementById("lightboxZoomLabel").textContent = Math.round(lightboxState.scale * 100) + "%";
  var it = lightboxState.items[lightboxState.index] || {};
  document.getElementById("lightboxName").textContent = it.name || "";
  var multi = lightboxState.items.length > 1;
  document.getElementById("lightboxPrev").style.display = multi ? "" : "none";
  document.getElementById("lightboxNext").style.display = multi ? "" : "none";
  document.getElementById("lightboxCount").textContent = multi ? (lightboxState.index + 1) + " / " + lightboxState.items.length : "";
}

function lightboxShow(i) {
  var it = lightboxState.items[i];
  if (!it) return;
  lightboxState.index = i;
  lightboxState.scale = 1;
  lightboxState.rot = 0;
  var img = document.getElementById("lightboxImg");
  img.src = it.url;
  img.alt = it.name || "";
  img.style.transform = "";
  lightboxApply();
}

function lightboxZoom(f) {
  lightboxState.scale = Math.max(0.2, Math.min(8, lightboxState.scale * f));
  lightboxApply();
}

function lightboxStep(d) {
  var n = lightboxState.items.length;
  if (n < 2) return;
  lightboxShow((lightboxState.index + d + n) % n);
}

function openLightbox(srcUrl, fileName, allowList) {
  ensureLightboxDom();
  var items = allowList ? lightboxImageItems() : [];
  var idx = -1;
  for (var i = 0; i < items.length; i++) { if (items[i].name === fileName) { idx = i; break; } }
  if (idx < 0) { items = [{ name: fileName || "", url: srcUrl }]; idx = 0; }
  lightboxState.items = items;
  document.getElementById("lightbox").classList.remove("hidden");
  document.body.style.overflow = "hidden";
  lightboxShow(idx);
}

function closeLightbox() {
  var d = document.getElementById("lightbox");
  if (!d) return;
  d.classList.add("hidden");
  document.body.style.overflow = "";
  var img = document.getElementById("lightboxImg");
  if (img) { img.src = ""; img.style.transform = ""; }
}

document.addEventListener("keydown", function(e) {
  var d = document.getElementById("lightbox");
  if (!d || d.classList.contains("hidden")) return;
  if (e.key === "Escape") { e.preventDefault(); closeLightbox(); }
  else if (e.key === "ArrowLeft") { e.preventDefault(); lightboxStep(-1); }
  else if (e.key === "ArrowRight") { e.preventDefault(); lightboxStep(1); }
  else if (e.key === "+" || e.key === "=") { e.preventDefault(); lightboxZoom(1.25); }
  else if (e.key === "-") { e.preventDefault(); lightboxZoom(1 / 1.25); }
  else if (e.key === "0") { e.preventDefault(); lightboxState.scale = 1; lightboxState.rot = 0; lightboxApply(); }
});

function renderDetailView(info, key, isShared) {
  var fileName = info.fileName || info.key.split("/").pop();
  var fileSize = info.fileSize || info.size || 0;
  var fileType = info.fileType || info.type || "unknown";
  var isImage = /^image\//.test(fileType);
  var isVideo = /^video\//.test(fileType);
  var isAudio = /^audio\//.test(fileType) || /\.(mp3|wav|flac|aac|ogg|m4a|opus)$/i.test(fileName);
  var fileKey = info.fileKey || key;
  var downloadUrl;
  if (isShared) {
    downloadUrl = "/api/share/" + key + "/file";
  } else if (currentUser) {
    // 带上当前显示源：同一路径可能在多个源各有一份，用户看到的是哪个源就下哪个
    downloadUrl = withSrc("/api/file/" + encodeURIComponent(fileKey));
  } else {
    downloadUrl = "/api/public/file/" + encodeURIComponent(fileKey);
  }
  // 预览用 URL：登录态走 inline，避免 attachment 头
  var previewUrl = (!isShared && currentUser)
    ? downloadUrl + (downloadUrl.indexOf("?") >= 0 ? "&" : "?") + "inline=1"
    : downloadUrl;
  var isPdf = /\.pdf$/i.test(fileName) || fileType === "application/pdf";
  var isMarkdown = /\.(md|markdown)$/i.test(fileName) || /markdown/.test(fileType);
  var isDocx = /\.docx$/i.test(fileName) || /wordprocessingml\.document/.test(fileType);
  var isHtml = /\.(html?|xhtml)$/i.test(fileName) || /text\/html/.test(fileType);
  var isText = isTextLikeFile(fileName, fileType);
  // 文档太大就不自动预览（避免卡住浏览器），仍可下载
  var DOC_PREVIEW_MAX = 10 * 1024 * 1024;
  var DOCX_PREVIEW_MAX = 5 * 1024 * 1024;
  var hasDocPreview = ((isPdf || isMarkdown) && fileSize <= DOC_PREVIEW_MAX) || (isDocx && fileSize <= DOCX_PREVIEW_MAX);

  var html = '<div class="detail-card">';
  html += '<h2 style="margin-bottom:16px;color:#e6e6e6;word-break:break-all;">' + escapeHtml(fileName) + '</h2>';

  // Preview
  if (isImage) {
    html += '<div class="detail-preview"><img id="detailImage" src="' + previewUrl + '" alt="preview" style="cursor:zoom-in;" title="点击放大" onerror="this.parentElement.innerHTML=\'<p style=color:#8c8c8c>无法预览</p>\'"></div>';
  } else if (isVideo) {
    html += '<div class="detail-preview"><video controls src="' + previewUrl + '" style="max-width:100%;max-height:400px;"></video></div>';
  } else if (isAudio) {
    html += '<div class="detail-preview" style="padding:32px 16px;">';
    html += '<div style="margin-bottom:14px;color:#8c8c8c;">' + getFileIcon(fileName, 52) + '</div>';
    html += '<audio controls preload="metadata" src="' + previewUrl + '" style="width:100%;max-width:480px;outline:none;"></audio>';
    html += '</div>';
  } else if (hasDocPreview && isPdf) {
    html += '<div id="docPreview" class="detail-preview doc-preview" style="text-align:left;padding:12px 16px;color:#8c8c8c;font-size:13px;">加载预览中…</div>';
  } else if (hasDocPreview && isMarkdown) {
    html += '<div id="docPreview" class="detail-preview doc-preview" style="text-align:left;padding:12px 16px;color:#8c8c8c;font-size:13px;">加载预览中…</div>';
  } else if (hasDocPreview && isDocx) {
    html += '<div id="docPreview" class="detail-preview doc-preview" style="text-align:left;padding:12px 16px;color:#8c8c8c;font-size:13px;">加载预览中…</div>';
  } else if (isHtml) {
  `);
  // HTML 预览：两种模式 —— 源码（转义后展示）/ 运行（沙箱 iframe 内执行）
  js += block(String.raw`
    html += '<div class="html-preview-modes">';
    html += '<label class="pv-opt"><input type="radio" name="htmlPreviewMode" value="source" id="pvModeSource">源码模式</label>';
    html += '<label class="pv-opt"><input type="radio" name="htmlPreviewMode" value="run" id="pvModeRun">运行模式</label>';
    html += '</div>';
    html += '<div id="htmlPreview" class="detail-preview doc-preview" style="text-align:left;padding:12px 16px;color:#8c8c8c;font-size:13px;">加载中…</div>';
  } else if (isText) {
    if (fileSize > TEXT_PREVIEW_MAX) {
      html += '<div class="detail-preview" style="padding:32px 16px;color:#8c8c8c;">' + getFileIcon(fileName, 64);
      html += '<p style="margin-top:12px;font-size:13px;">文本较大（' + formatSize(fileSize) + '，预览上限 1 MB），可直接下载查看</p></div>';
    } else {
      html += '<div id="textPreview" class="detail-preview text-preview" style="text-align:left;color:#8c8c8c;font-size:13px;">加载中…</div>';
    }
  } else if ((isPdf || isMarkdown || isDocx) && !hasDocPreview) {
    // 超出预览体积上限：给出明确说明，而不是静默退化成图标
    html += '<div class="detail-preview" style="padding:32px 16px;color:#8c8c8c;">' + getFileIcon(fileName, 64);
    html += '<p style="margin-top:12px;font-size:13px;">文件较大（' + formatSize(fileSize) + '），为免浏览器卡顿不自动预览，可直接下载查看</p></div>';
  } else {
    html += '<div class="detail-preview" style="padding:40px;color:#8c8c8c;">' + getFileIcon(fileName, 64) + '</div>';
  }

  // Info
  html += '<div class="detail-info">';
  html += '<span class="label">类型</span><span class="value">' + escapeHtml(getFileTypeLabel(fileName)) + '</span>';
  html += '<span class="label">大小</span><span class="value">' + formatSize(fileSize) + '</span>';
  if (info.uploaded || info.created) { html += '<span class="label">时间</span><span class="value">' + formatDate(info.uploaded || info.created) + '</span>'; }
  if (info.createdBy) { html += '<span class="label">分享者</span><span class="value">' + escapeHtml(info.createdBy) + '</span>'; }
  html += '</div>';

  // Download button
  html += '<a class="btn btn-primary" href="' + downloadUrl + '" download data-size="' + (Number(fileSize) || 0) + '" data-name="' + escapeAttr(fileName) + '" style="margin-bottom:16px;">' + menuIcon("download") + '下载</a>';

  // Share section (only for logged-in users viewing their own files)
  if (!isShared && currentUser && fileKey) {
    html += '<div class="share-section">';
    html += '<p style="font-size:14px;color:#8c8c8c;margin-bottom:8px;">分享此文件</p>';
    html += '<div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">';
    html += '<select id="shareExpiry" aria-label="分享有效期">';
    html += '<option value="1">1 小时</option><option value="24" selected>1 天</option>';
    html += '<option value="168">7 天</option><option value="720">30 天</option><option value="0">永久有效</option>';
    html += '</select>';
    html += '<label style="display:inline-flex;align-items:center;gap:5px;font-size:13px;color:#c9c9c9;cursor:pointer;white-space:nowrap;user-select:none;"><input type="checkbox" id="sharePasscodeChk" style="width:14px;height:14px;accent-color:var(--accent);cursor:pointer;margin:0;">需提取码</label>';
    html += '<input type="text" id="shareCustomId" placeholder="自定义链接（可选，如 my-report）" maxlength="64" spellcheck="false" style="padding:6px 8px;background:#131313;border:1px solid #4a4a4a;border-radius:4px;color:#e6e6e6;font-size:13px;width:220px;">';
    html += '<button class="btn btn-outline btn-sm" id="genShareBtn" data-key="' + escapeAttr(fileKey) + '">生成分享链接</button>';
    html += '</div>';
    html += '<div id="shareResult" style="margin-top:8px;"></div>';
    html += '</div>';
  }

  html += '</div>';
  document.getElementById("detailContent").innerHTML = html;
  enhanceSelects(document.getElementById("detailContent"));
  // 文档预览（PDF / Markdown / docx）：按需加载外部库，单文件部署无需第三方脚本引入
  if (hasDocPreview) {
    var dp = document.getElementById("docPreview");
    var docKind = isPdf ? "pdf" : (isMarkdown ? "md" : "docx");
    if (dp) { prefetchPreviewLib(docKind).then(function() { renderDocPreview(dp, docKind, previewUrl, fileName); }).catch(function(e) { renderPreviewFallback(dp, e); }); }
  }
  // 纯文本 / 代码预览：highlight.js 尽力而为，加载失败也照样显示纯文本
  if (isText) {
    var tp = document.getElementById("textPreview");
    if (tp) prefetchPreviewLib("text").catch(function() { return null; }).then(function() { return renderTextPreview(tp, previewUrl, fileName); });
  }
  var detailImg = document.getElementById("detailImage");
  if (detailImg) detailImg.addEventListener("click", function() { openLightbox(previewUrl, fileName, !isShared && !!currentUser); });
  `);
  // HTML 预览：默认源码模式；切换单选按钮时重渲染
  js += block(String.raw`
  if (isHtml) {
    var hp = document.getElementById("htmlPreview");
    var modeRadios = document.querySelectorAll('input[name="htmlPreviewMode"]');
    var setMode = function(mode) { renderHtmlPreview(hp, previewUrl, fileName, mode); };
    if (hp) {
      var srcRadio = document.getElementById("pvModeSource");
      srcRadio.checked = true;   // 源码模式为默认（不执行任何脚本）
      setMode("source");
      modeRadios.forEach(function(r) {
        r.addEventListener("change", function() { if (r.checked) setMode(r.value); });
      });
    }
  }
  var gsb = document.getElementById("genShareBtn");
  if (gsb) gsb.addEventListener("click", function() { createShareLink(gsb.getAttribute("data-key")); });
}

var selectedExpiryHours = 24;

function createShareLink(fileKey) {
  var sel = document.getElementById("shareExpiry");
  var expireHours = sel ? parseInt(sel.value, 10) || 0 : selectedExpiryHours;
  if (sel && sel.value === "0") expireHours = 0;
  var btn = document.getElementById("genShareBtn");
  btn.disabled = true;
  btn.textContent = "生成中...";
  apiFetch("/api/share", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ key: fileKey, expireHours: selectedExpiryHours, autoPasscode: document.getElementById("sharePasscodeChk").checked, customId: (document.getElementById("shareCustomId") || {}).value || "" }) })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        var fullUrl = window.location.origin + data.url;
        var expiryText = "";
        if (data.expiresAt) {
          var d = new Date(data.expiresAt);
          expiryText = "（有效期至 " + d.getFullYear() + "-" + pad(d.getMonth()+1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes()) + "）";
        } else {
          expiryText = "（永久有效）";
        }
        var pcText = data.hasPasscode ? '<div style="font-size:12px;color:var(--accent);margin-top:4px;">提取码：<b>' + escapeHtml(data.passcode) + '</b>（请一并告知对方）</div>' : "";
        document.getElementById("shareResult").innerHTML = '<div class="share-link-box"><input type="text" value="' + fullUrl + '" readonly id="shareLinkInput"><button class="btn btn-primary btn-sm" onclick="copyShareLink()">复制</button></div><div style="font-size:12px;color:#8c8c8c;margin-top:4px;">' + expiryText + '</div>' + pcText;
        var ci = document.getElementById("shareCustomId");
    if (ci) ci.value = "";
    showToast("分享链接已生成", "success");
      } else {
        showToast("生成失败: " + (data.error || "未知错误"), "error");
      }
    })
    .finally(function() { btn.disabled = false; btn.textContent = "生成分享链接"; });
}

function copyShareLink() {
  var input = document.getElementById("shareLinkInput");
  if (!input) return;
  input.select();
  document.execCommand("copy");
  showToast("已复制到剪贴板", "success");
}

function hideDetailView() {
  setPublicPageChrome(false);
  document.getElementById("detailView").classList.add("hidden");
  document.getElementById("mainContent").classList.remove("hidden");
  // Restore toolbar
  document.querySelectorAll(".toolbar").forEach(function(el) { el.style.display = ""; });
  if (currentUser && !window.location.hash.startsWith("#file/") && !window.location.hash.startsWith("#share/")) {
    loadFiles(currentPrefix);
  }
}

  `);
  // Back button for detail view
  js += block(String.raw`
document.getElementById("detailBackBtn").addEventListener("click", function() {
  // 只改 hash，交给 handleHashChange 统一路由。这里若再调一次 hideDetailView，
  // 会连跑两次 loadFiles，列表就播两遍入场动画（看起来"跳两下"）。
  if (!currentUser) {
    window.location.hash = "";
    showLogin();
  } else if (window.location.hash) {
    window.location.hash = "";
  } else {
    hideDetailView();
  }
});

  `);
  // ===== Event Listeners =====
  js += block(String.raw`
function setupLoginListeners() {
  document.getElementById("loginBtn").addEventListener("click", handleLogin);
  document.getElementById("loginPassword").addEventListener("keydown", function(e) {
    if (e.key === "Enter") handleLogin();
  });
  document.getElementById("loginUsername").addEventListener("keydown", function(e) {
    if (e.key === "Enter") document.getElementById("loginPassword").focus();
  });
  document.getElementById("passkeyLoginBtn").addEventListener("click", passkeyLogin);
  document.getElementById("loginUsername").addEventListener("input", onUsernameInput);
}

function setupEventListeners() {
  `);
  // Logout
  js += '  document.getElementById("logoutBtn").addEventListener("click", handleLogout);\n';
  // 文件请求页右上角的「登录」入口：清掉 #request/ hash 后进登录页（登录成功后落回文件列表）
  js += block(String.raw`
  document.getElementById("headerLoginBtn").addEventListener("click", function() {
    window.location.hash = "";
    showLogin();
  });
  `);

  // Admin
  js += block(String.raw`
  document.getElementById("adminBtn").addEventListener("click", showAdminModal);
  document.getElementById("hashGenBtn").addEventListener("click", onGenerateAdminHash);
  document.getElementById("hashRevertBtn").addEventListener("click", revertAdminHash);
  document.getElementById("appearanceSaveBtn").addEventListener("click", saveAppearanceSettings);
  document.getElementById("appearanceResetBtn").addEventListener("click", resetAppearanceSettings);
  document.getElementById("siteIconPickBtn").addEventListener("click", function() {
    document.getElementById("siteIconFile").click();
  });
  document.getElementById("siteIconFile").addEventListener("change", function() {
    var f = this.files && this.files[0];
    if (!f) return;
    var img = document.getElementById("siteIconPreview");
    if (img) img.src = URL.createObjectURL(f);
    document.getElementById("siteIconSaveBtn").style.display = "";
    document.getElementById("siteIconMsg").textContent = "";
  });
  document.getElementById("siteIconSaveBtn").addEventListener("click", uploadSiteIcon);
  document.getElementById("siteIconResetBtn").addEventListener("click", resetSiteIcon);
  document.getElementById("accentSwatches").addEventListener("click", function(e) {
    var dot = e.target.closest(".accent-dot");
    if (!dot) return;
    var hexEl = document.getElementById("accentHex");
    if (hexEl) hexEl.value = dot.getAttribute("data-color");
    applyAppearance({ accent: dot.getAttribute("data-color") });
  });
  document.getElementById("accentHex").addEventListener("input", function() {
    var v = (this.value || "").trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(v)) return;
    applyAppearance({ accent: v });
  });
  document.getElementById("hashGenCopyBtn").addEventListener("click", copyGeneratedHash);
  document.getElementById("adminCloseBtn").addEventListener("click", hideAdminModal);
  document.addEventListener("keydown", function(e) {
    if (e.key !== "Escape") return;
    var overlay = document.getElementById("adminModal");
    if (overlay && overlay.style.display !== "none") hideAdminModal();
  });
  document.getElementById("addUserBtn").addEventListener("click", handleAddUser);
  `);

  // File request modal
  js += '  document.getElementById("requestBtn").addEventListener("click", showRequestModal);\n';
  js += '  document.getElementById("reqCloseBtn").addEventListener("click", hideRequestModal);\n';
  js += '  document.getElementById("reqCreateBtn").addEventListener("click", createRequestLink);\n';

  // 搜索
  js += block(String.raw`
  document.getElementById("searchInput").addEventListener("input", onSearchInput);
  document.getElementById("searchInput").addEventListener("keydown", function(e) {
    if (e.key === "Escape") { clearSearch(); this.blur(); }
  });
  document.getElementById("searchClearBtn").addEventListener("click", clearSearch);
  `);

  // 通行密钥已并入设置面板
  js += '  document.getElementById("passkeyRegisterBtn").addEventListener("click", registerPasskey);\n';

  // File operations
  js += block(String.raw`
  var fileInput = document.getElementById("fileInput");
  fileInput.addEventListener("change", function(e) {
    if (e.target.files.length > 0) {
      uploadFiles(e.target.files);
      e.target.value = "";
    }
  });

  `);

  js += block(String.raw`
  document.getElementById("refreshBtn").addEventListener("click", function() {
    loadFiles(currentPrefix);
    // fresh：绕过服务端 5 分钟缓存；restart：数字从 0 再滚一遍
    loadStorage({ fresh: true, restart: true });
  });
  `);

  js += '  document.getElementById("newFolderBtn").addEventListener("click", function() {\n';
  js += '    showNewFolderModal();\n';
  js += '  });\n';

  // Delete modal
  js += '  document.getElementById("deleteCancelBtn").addEventListener("click", hideDeleteModal);\n';
  js += '  document.getElementById("deleteConfirmBtn").addEventListener("click", confirmDelete);\n';

  // New folder modal
  js += block(String.raw`
  document.getElementById("newFolderCancelBtn").addEventListener("click", hideNewFolderModal);
  document.getElementById("newFolderConfirmBtn").addEventListener("click", createFolder);
  document.getElementById("newFolderInput").addEventListener("keydown", function(e) {
    if (e.key === "Enter") createFolder();
  });
  `);

  // Rename / Move modal
  js += block(String.raw`
  document.getElementById("renameCancelBtn").addEventListener("click", hideRenameModal);
  document.getElementById("renameConfirmBtn").addEventListener("click", confirmRename);
  document.getElementById("moveCancelBtn").addEventListener("click", hideMoveDialog);
  document.getElementById("moveConfirmBtn").addEventListener("click", confirmMove);
  document.getElementById("movePath").addEventListener("click", function(e) {
    var a = e.target.closest("a[data-jump]");
    if (!a) return;
    e.preventDefault();
    movePickerPath = a.getAttribute("data-jump");
    loadMoveFolders();
  });
  document.getElementById("moveFolderList").addEventListener("click", function(e) {
    var b = e.target.closest(".move-folder");
    if (!b || b.disabled) return;
    movePickerPath = b.getAttribute("data-path");
    loadMoveFolders();
  });
  document.getElementById("renameInput").addEventListener("keydown", function(e) {
    if (e.key === "Enter") confirmRename();
  });
  `);

  js += '}\n';

  // ===== Admin functions =====
  js += block(String.raw`
function showAdminModal() {
  var overlay = document.getElementById("adminModal");
  overlay.classList.remove("closing");
  overlay.style.display = "flex";
  var last = "users";
  try { last = localStorage.getItem("settingsPane") || "users"; } catch (e) {}
  switchSettingsPane(last);
  loadSettings();
}
  `);

  js += block(String.raw`
// 统一的弹层开/关：关的时候先播 160ms 退场（fadeOut + popOut），播完再真正 display:none。
// 所有 *Modal 都走这两个函数，避免某个"取消"按钮把窗口瞬间抹掉、和别的弹层观感不一致。
function openModalOverlay(el) {
  if (!el) return;
  clearTimeout(el._closeTimer);
  el.classList.remove("closing");
  el.style.display = "flex";
}

function closeModalOverlay(el, after) {
  if (!el) return;
  clearTimeout(el._closeTimer);
  if (reducedMotion()) {          // 减弱动态效果下不延时，直接关
    el.style.display = "none";
    if (after) after();
    return;
  }
  el.classList.add("closing");
  el._closeTimer = setTimeout(function() {
    el.classList.remove("closing");
    el.style.display = "none";
    if (after) after();
  }, 170);
}

function hideAdminModal() {
  closeModalOverlay(document.getElementById("adminModal"));
}

  `);
  // ===== 设置面板：分栏切换 =====
  js += block(String.raw`
function switchSettingsPane(name) {
  var panes = { users: "paneUsers", files: "paneFiles", storage: "paneStorage", appearance: "paneAppearance", security: "paneSecurity", passkeys: "panePasskeys" };
  // 不同分栏内容高度不同：先量旧高度、换完再补给目标高度，让面板平滑长/缩而不是跳
  var panel = document.querySelector(".settings-panel");
  var fromH = 0;
  if (panel && panel.offsetParent !== null) {
    fromH = panel.getBoundingClientRect().height;
    if (fromH > 0) panel.style.height = fromH + "px";
  }
  Object.keys(panes).forEach(function(k) {
    var el = document.getElementById(panes[k]);
    if (el) el.classList.toggle("hidden", k !== name);
  });
  var btns = document.querySelectorAll(".settings-nav-btn");
  for (var i = 0; i < btns.length; i++) {
    btns[i].classList.toggle("active", btns[i].getAttribute("data-pane") === name);
  }
  // 分栏切换的入场动画：先摘掉再触发一次，卡片按顺序错峰
  var pane = document.getElementById(panes[name]);
  if (pane) {
    pane.classList.remove("pane-in");
    void pane.offsetWidth;
    pane.classList.add("pane-in");
    var cards = pane.querySelectorAll(".card");
    for (var j = 0; j < cards.length; j++) cards[j].style.setProperty("--i", String(j));
  }
  try { localStorage.setItem("settingsPane", name); } catch (e) {}
  if (fromH > 0) {
    var overlay = panel.closest(".modal-overlay");
    if (overlay) overlay.classList.add("resizing");
    panel.style.height = "auto";
    var toH = panel.getBoundingClientRect().height;
    panel.style.height = fromH + "px";
    void panel.offsetHeight;
    panel.style.height = toH + "px";
    setTimeout(function() {
      panel.style.height = "";
      if (overlay) overlay.classList.remove("resizing");
    }, 320);
  }
  if (name === "users") loadUserList();
  if (name === "files") loadAdminFileList();
  if (name === "security") renderHashGenerator();
  if (name === "passkeys") loadPasskeyList();
  if (name === "appearance") renderAppearancePane();
}

  `);
  // ===== 设置面板：拉取 /api/admin/settings =====
  js += block(String.raw`
var settingsCache = null;
function loadSettings() {
  fetch("/api/admin/settings", { credentials: "same-origin", cache: "no-store" })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      settingsCache = data;
      renderStoragePane(data.storage || {});
      renderSecurityStatus(data.security || {});
      renderHashGenerator();
    })
    .catch(function() {});
}
function renderStoragePane(st) {
  storageSettings = st || { sources: [], uploadTo: [], viewSrc: "r2" };
  renderStorageSourceList();
  if (!editingSourceId) resetS3Form();
}

var storageSettings = null;
var editingSourceId = "";   // "" = 正在「添加」；否则是正在编辑的源 id

function renderStorageSourceList() {
  var box = document.getElementById("storageSourceList");
  if (!box) return;
  var st = storageSettings || {};
  var srcs = st.sources || [];
  var targets = st.uploadTo || [];
  if (!srcs.length) {
    box.innerHTML = '<div class="src-empty">正在读取…</div>';
    return;
  }
  var html = "";
  for (var i = 0; i < srcs.length; i++) {
    var s = srcs[i];
    var isTarget = targets.indexOf(s.id) >= 0;
    var usable = s.usable !== false;
    var bits = [];
    bits.push((s.files || 0) + " 个文件");
    bits.push(formatSize(s.bytes || 0));
    if (s.type === "s3") {
      if (s.bucket) bits.push(s.bucket);
      if (s.endpoint) bits.push(s.endpoint);
    }
    html += '<div class="src-item">' +
      '<label class="src-check" title="勾选后新上传会写入这个源">' +
        '<input type="checkbox" class="src-target-cb" data-src="' + escapeAttr(s.id) + '"' +
          (isTarget ? " checked" : "") + (usable ? "" : " disabled") + '>' +
        '写入' +
      '</label>' +
      '<div class="src-main">' +
        '<div class="src-name">' + escapeHtml(s.name || s.id) +
          '<span class="src-badge">' + (s.type === "r2" ? "内置 R2" : "S3") + '</span>' +
          (usable ? "" : '<span class="src-badge bad">不可用</span>') +
          (st.viewSrc === s.id ? '<span class="src-badge on">当前显示</span>' : '') +
        '</div>' +
        '<div class="src-meta">' + escapeHtml(bits.join(" · ")) + '</div>' +
      '</div>' +
      '<div class="src-actions">' +
        (s.builtin
          ? ''
          : '<button class="btn btn-outline btn-sm src-edit" data-src="' + escapeAttr(s.id) + '">编辑</button>' +
            '<button class="btn btn-outline btn-sm src-del" data-src="' + escapeAttr(s.id) + '">删除</button>') +
      '</div>' +
    '</div>';
  }
  box.innerHTML = html;
}

function storageSourceById(id) {
  var srcs = (storageSettings && storageSettings.sources) || [];
  for (var i = 0; i < srcs.length; i++) if (srcs[i].id === id) return srcs[i];
  return null;
}

function settingsMsg(text, cls) {
  var el = document.getElementById("storageMsg");
  if (!el) return;
  el.textContent = text;
  el.className = "form-msg " + (cls || "");
}

function resetS3Form() {
  editingSourceId = "";
  var ids = ["s3Name", "s3Endpoint", "s3Region", "s3Bucket", "s3AccessKey", "s3SecretKey"];
  for (var i = 0; i < ids.length; i++) {
    var el = document.getElementById(ids[i]);
    if (el) el.value = "";
  }
  var ak = document.getElementById("s3AccessKey");
  if (ak) ak.placeholder = "";
  var ps = document.getElementById("s3PathStyle");
  if (ps) ps.checked = true;
  var title = document.getElementById("s3FormTitle");
  if (title) title.textContent = "添加 S3 存储源";
  var save = document.getElementById("storageSaveBtn");
  if (save) save.textContent = "保存存储源";
  var cancel = document.getElementById("storageCancelBtn");
  if (cancel) cancel.classList.add("hidden");
}

function editStorageSource(id) {
  var s = storageSourceById(id);
  if (!s || s.type !== "s3") return;
  editingSourceId = id;
  var set = function(elId, v) {
    var el = document.getElementById(elId);
    if (el) el.value = v == null ? "" : String(v);
  };
  set("s3Name", s.name || "");
  set("s3Endpoint", s.endpoint || "");
  set("s3Region", s.region || "");
  set("s3Bucket", s.bucket || "");
  set("s3AccessKey", "");
  set("s3SecretKey", "");
  var ak = document.getElementById("s3AccessKey");
  if (ak) ak.placeholder = s.accessKeyId ? ("已保存：" + s.accessKeyId + "（留空沿用）") : "";
  var ps = document.getElementById("s3PathStyle");
  if (ps) ps.checked = s.pathStyle !== false;
  var title = document.getElementById("s3FormTitle");
  if (title) title.textContent = "编辑存储源：" + (s.name || s.id);
  var save = document.getElementById("storageSaveBtn");
  if (save) save.textContent = "保存修改";
  var cancel = document.getElementById("storageCancelBtn");
  if (cancel) cancel.classList.remove("hidden");
  settingsMsg("正在编辑「" + (s.name || s.id) + "」，Secret 留空表示沿用已保存的密钥", "");
}

function postStorageSetting(payload) {
  return fetch("/api/admin/settings/storage", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  }).then(function(r) { return r.json().then(function(d) { return { status: r.status, data: d }; }); });
}

function saveStorageSettings() {
  var payload = {
    action: "save-source",
    name: document.getElementById("s3Name").value.trim(),
    endpoint: document.getElementById("s3Endpoint").value.trim(),
    region: document.getElementById("s3Region").value.trim(),
    bucket: document.getElementById("s3Bucket").value.trim(),
    accessKeyId: document.getElementById("s3AccessKey").value.trim(),
    secretAccessKey: document.getElementById("s3SecretKey").value,
    pathStyle: document.getElementById("s3PathStyle").checked
  };
  if (editingSourceId) payload.id = editingSourceId;
  settingsMsg("保存中…");
  postStorageSetting(payload)
    .then(function(res) {
      if (res.status !== 200) throw new Error(res.data.error || "保存失败");
      var nm = (res.data.source && res.data.source.name) || "存储源";
      // 「保存配置」和「切写入源」是两件事，提示必须分清楚
      settingsMsg("已保存配置：" + nm + "。它是上传目标：" +
        ((res.data.uploadTo || []).indexOf(res.data.source.id) >= 0 ? "是" : "否（要生效请勾上左侧「写入」）"), "ok");
      resetS3Form();
      loadSettings();
      loadStorage({ fresh: true, restart: true });
    })
    .catch(function(e) { settingsMsg(e.message || "保存失败", "bad"); });
}

function deleteStorageSource(id) {
  var s = storageSourceById(id);
  if (!s) return;
  var okToGo = window.confirm("删除存储源「" + (s.name || id) + "」？\n\n" +
    "已存在这个源上的文件不会被删除（桶里的字节和 D1 记录都保留），只是界面不再列出它们。\n" +
    "如果之后想再访问，请用同样的 Endpoint / 桶名重新添加（id 会变，无法自动认回旧记录）。");
  if (!okToGo) return;
  settingsMsg("删除中…");
  postStorageSetting({ action: "delete-source", id: id })
    .then(function(res) {
      if (res.status !== 200) throw new Error(res.data.error || "删除失败");
      settingsMsg("已删除存储源。它在列表里不再可见" +
        (res.data.orphanFiles ? "；该源上还有 " + res.data.orphanFiles + " 条文件记录（已保留，未删除）" : ""), "ok");
      if (editingSourceId === id) resetS3Form();
      loadSettings();
      loadStorage({ fresh: true, restart: true });
    })
    .catch(function(e) { settingsMsg(e.message || "删除失败", "bad"); });
}

// 勾选/取消「写入」：立刻保存上传目标
function toggleStorageTarget(id, on) {
  var targets = ((storageSettings && storageSettings.uploadTo) || []).slice();
  var i = targets.indexOf(id);
  if (on && i < 0) targets.push(id);
  if (!on && i >= 0) targets.splice(i, 1);
  if (!targets.length) {
    settingsMsg("至少要留一个上传目标", "bad");
    renderStorageSourceList();   // 把复选框状态还原
    return;
  }
  settingsMsg("切换写入源…");
  postStorageSetting({ action: "set-targets", uploadTo: targets })
    .then(function(res) {
      if (res.status !== 200) throw new Error(res.data.error || "保存失败");
      var names = (res.data.uploadTo || []).map(function(x) {
        var s = storageSourceById(x);
        return s ? (s.name || x) : x;
      });
      settingsMsg("已切换写入源：" + names.join("、") + "（新上传会同时写入这些源）", "ok");
      loadSettings();
      loadStorage({ fresh: true, restart: true });
    })
    .catch(function(e) {
      settingsMsg(e.message || "保存失败", "bad");
      renderStorageSourceList();
    });
}

function testStorageConnection() {
  var payload = {
    endpoint: document.getElementById("s3Endpoint").value.trim(),
    region: document.getElementById("s3Region").value.trim(),
    bucket: document.getElementById("s3Bucket").value.trim(),
    accessKeyId: document.getElementById("s3AccessKey").value.trim(),
    secretAccessKey: document.getElementById("s3SecretKey").value,
    pathStyle: document.getElementById("s3PathStyle").checked
  };
  if (editingSourceId) payload.id = editingSourceId;   // 让服务端回退到已保存的密钥
  settingsMsg("测试中…");
  fetch("/api/admin/settings/storage/test", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload)
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data && data.ok) settingsMsg(data.message + "（" + data.latencyMs + "ms）", "ok");
      else settingsMsg("连接失败：" + ((data && data.error) || "未知错误"), "bad");
    })
    .catch(function(e) { settingsMsg("连接失败：" + (e.message || "网络错误"), "bad"); });
}

// 存储面板里的事件：全部走委托，避免把源名拼进 onclick 属性
(function bindStoragePane() {
  var list = document.getElementById("storageSourceList");
  if (!list) return;
  list.addEventListener("click", function(ev) {
    var t = ev.target;
    if (!t || !t.getAttribute) return;
    var edit = t.getAttribute("data-src");
    if (!edit) return;
    if (t.classList.contains("src-edit")) { editStorageSource(edit); return; }
    if (t.classList.contains("src-del")) { deleteStorageSource(edit); return; }
  });
  list.addEventListener("change", function(ev) {
    var t = ev.target;
    if (!t || !t.classList || !t.classList.contains("src-target-cb")) return;
    toggleStorageTarget(t.getAttribute("data-src"), t.checked);
  });
  var saveBtn = document.getElementById("storageSaveBtn");
  if (saveBtn) saveBtn.addEventListener("click", saveStorageSettings);
  var testBtn = document.getElementById("storageTestBtn");
  if (testBtn) testBtn.addEventListener("click", testStorageConnection);
  var cancelBtn = document.getElementById("storageCancelBtn");
  if (cancelBtn) cancelBtn.addEventListener("click", function() {
    resetS3Form();
    settingsMsg("已取消编辑", "");
  });
})();
function renderSecurityStatus(sec) {
  var el = document.getElementById("securityStatus");
  if (!el) return;
  var signing = sec.tokenSecretSet ? "TOKEN_SECRET" : "ADMIN_PASSWORD 派生";
  el.innerHTML =
    "会话签名材料：<b>" + signing + "</b><br>" +
    "管理员密码哈希：<b>" + (!sec.adminPasswordHashed
      ? "未设置（走明文比对）"
      : (sec.adminHashSource === "env" ? "已设置（环境变量 ADMIN_PASSWORD_HASH）" : "已设置（面板内，存在 D1）")) + "</b><br>" +
    "Turnstile 人机验证：<b>" + (sec.turnstileOn ? "已启用" : "未配置（登录时跳过）") + "</b>";
}

// ===== 外观：主题色 + 标题 =====
// 服务端已经把值烘进 HTML（登录页要能显示），这里只负责改完即时预览与保存
var APPEARANCE_DEFAULT = { accent: "#f5923e", title: "Fireank Drive", subtitle: "powered by Fireank" };

function lightenHex(hex, pct) {
  var n = parseInt(hex.slice(1), 16);
  function mix(c) { return Math.round(c + (255 - c) * pct); }
  return "#" + [mix((n >> 16) & 255), mix((n >> 8) & 255), mix(n & 255)]
    .map(function(x) { return x.toString(16).padStart(2, "0"); }).join("");
}

function darkenHex(hex, pct) {
  var n = parseInt(hex.slice(1), 16);
  function mix(c) { return Math.round(c * (1 - pct)); }
  return "#" + [mix((n >> 16) & 255), mix((n >> 8) & 255), mix(n & 255)]
    .map(function(x) { return x.toString(16).padStart(2, "0"); }).join("");
}

// 选中圈跟着当前颜色走（否则换了蓝色，圈还留在橙色上）
function markAccentDots(accent) {
  var want = String(accent || "").toLowerCase();
  var dots = document.querySelectorAll("#accentSwatches .accent-dot");
  for (var i = 0; i < dots.length; i++) {
    dots[i].classList.toggle("on", (dots[i].getAttribute("data-color") || "").toLowerCase() === want);
  }
}

function applyAppearance(a) {
  var root = document.documentElement;
  if (a.accent) {
    var rgb = [1, 3, 5].map(function(i) { return parseInt(a.accent.slice(i, i + 2), 16); }).join(",");
    root.style.setProperty("--accent", a.accent);
    root.style.setProperty("--accent-2", lightenHex(a.accent, 0.18));
    root.style.setProperty("--accent-dark", darkenHex(a.accent, 0.14));
    root.style.setProperty("--accent-rgb", rgb);
    markAccentDots(a.accent);
  }
  if (typeof a.title === "string") {
    document.title = a.title;
    var ht = document.getElementById("headerTitle"); if (ht) ht.textContent = a.title;
    var lt = document.querySelector("#loginPage .login-card .logo");
    if (lt) {
      // logo 里第一个节点是 svg，文字是后面的 text 节点
      var svg = lt.querySelector("svg");
      lt.textContent = "";
      if (svg) lt.appendChild(svg);
      lt.appendChild(document.createTextNode(a.title));
    }
  }
  if (typeof a.subtitle === "string") {
    var sub = document.querySelector("#loginPage .login-card .subtitle");
    if (sub) sub.textContent = a.subtitle;
  }
}

function renderAppearancePane() {
  var a = (settingsCache && settingsCache.appearance) || APPEARANCE_DEFAULT;
  var hex = document.getElementById("accentHex");
  if (hex) hex.value = a.accent || APPEARANCE_DEFAULT.accent;
  var t = document.getElementById("siteTitle");
  if (t) t.value = a.title || APPEARANCE_DEFAULT.title;
  var sub = document.getElementById("siteSubtitle");
  if (sub) sub.value = a.subtitle == null ? "" : a.subtitle;
  markAccentDots(a.accent);
  var msg = document.getElementById("appearanceMsg");
  if (msg) msg.textContent = "";
  // 站点图标：有自定义就带版本号，没有就取默认（带时间戳，避免被浏览器缓存住旧图）
  var iconVer = a.icon || "";
  var pv = document.getElementById("siteIconPreview");
  if (pv) pv.src = "/favicon?t=" + Date.now() + (iconVer ? "&v=" + encodeURIComponent(iconVer) : "");
  var iconSave = document.getElementById("siteIconSaveBtn");
  if (iconSave) iconSave.style.display = "none";
  var iconMsg = document.getElementById("siteIconMsg");
  if (iconMsg) { iconMsg.textContent = ""; iconMsg.className = "form-msg"; }
}

function uploadSiteIcon() {
  var input = document.getElementById("siteIconFile");
  var file = input && input.files && input.files[0];
  var msg = document.getElementById("siteIconMsg");
  var btn = document.getElementById("siteIconSaveBtn");
  if (!file) return;
  if (msg) { msg.textContent = "上传中…"; msg.className = "form-msg"; }
  if (btn) btn.disabled = true;
  fetch("/api/admin/appearance/icon", {
    method: "POST", credentials: "same-origin",
    headers: { "Content-Type": file.type || "application/octet-stream" },
    body: file
  })
    .then(function(r) { return r.json().then(function(d) { return { status: r.status, data: d }; }); })
    .then(function(res) {
      if (res.status !== 200) throw new Error(res.data.error || "上传失败");
      // 图标是服务端拼进 HTML 的，刷新一次最省事
      location.reload();
    })
    .catch(function(e) {
      if (msg) { msg.textContent = e.message || "上传失败"; msg.className = "form-msg bad"; }
      if (btn) btn.disabled = false;
    });
}

function resetSiteIcon() {
  if (!confirm("恢复默认图标？")) return;
  var msg = document.getElementById("siteIconMsg");
  fetch("/api/admin/appearance/icon", { method: "DELETE", credentials: "same-origin" })
    .then(function(r) { return r.json(); })
    .then(function(d) {
      if (d.success) location.reload();
      else if (msg) { msg.textContent = d.error || "操作失败"; msg.className = "form-msg bad"; }
    })
    .catch(function(e) {
      if (msg) { msg.textContent = "网络错误：" + e.message; msg.className = "form-msg bad"; }
    });
}

function readAppearanceInputs() {
  var hex = (document.getElementById("accentHex").value || "").trim().toLowerCase();
  return {
    accent: hex,
    title: (document.getElementById("siteTitle").value || "").trim(),
    subtitle: (document.getElementById("siteSubtitle").value || "").trim()
  };
}

function saveAppearanceSettings() {
  var msg = document.getElementById("appearanceMsg");
  var btn = document.getElementById("appearanceSaveBtn");
  var body = readAppearanceInputs();
  if (!/^#[0-9a-f]{6}$/.test(body.accent)) { msg.textContent = "颜色要写成 #RRGGBB"; return; }
  if (!body.title) { msg.textContent = "标题不能为空"; return; }
  msg.textContent = "";
  btn.disabled = true; btn.textContent = "保存中...";
  fetch("/api/admin/appearance", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (!data.success) throw new Error(data.error || "保存失败");
      if (!settingsCache) settingsCache = {};
      settingsCache.appearance = data.appearance;
      applyAppearance(data.appearance);
      showToast("外观已保存", "success");
    })
    .catch(function(err) { msg.textContent = err.message || "保存失败"; })
    .then(function() { btn.disabled = false; btn.textContent = "保存"; });
}

function resetAppearanceSettings() {
  var hex = document.getElementById("accentHex");
  var t = document.getElementById("siteTitle");
  var sub = document.getElementById("siteSubtitle");
  if (hex) hex.value = APPEARANCE_DEFAULT.accent;
  if (t) t.value = APPEARANCE_DEFAULT.title;
  if (sub) sub.value = APPEARANCE_DEFAULT.subtitle;
  saveAppearanceSettings();
}

  `);
  // ===== 管理员密码哈希生成器 =====
  // 一键：请求后端读出 env.ADMIN_PASSWORD 的当前值算哈希（后端会用校验函数自检后才返回）
  // 前端不含任何哈希算法，避免"两处实现漂移"——算法只有 worker 里那一份
  // 仅在「当前是 admin 且未设置 ADMIN_PASSWORD_HASH」时显示这张卡片
  js += block(String.raw`
function renderHashGenerator() {
  var sec = document.getElementById("hashGenSection");
  if (!sec) return;
  var src = adminSecurity ? adminSecurity.adminHashSource : null;
  // 环境变量里已经有了就整张卡片隐藏（那是运维在后台管的，面板不该插手）
  var show = (currentRole === "admin") && src !== "env";
  sec.classList.toggle("hidden", !show);
  if (!show) return;
  var applied = src === "d1";
  document.getElementById("hashGenBtn").classList.toggle("hidden", applied);
  document.getElementById("hashRevertBtn").classList.toggle("hidden", !applied);
  document.getElementById("hashGenApplied").classList.toggle("hidden", !applied);
}
function applyAdminHashState(source) {
  if (!adminSecurity) adminSecurity = {};
  adminSecurity.adminHashSource = source;
  adminSecurity.adminPasswordHashed = !!source;
  renderHashGenerator();
  renderSecurityStatus(adminSecurity);
}
function onGenerateAdminHash() {
  var errEl = document.getElementById("hashGenError");
  var btn = document.getElementById("hashGenBtn");
  errEl.textContent = "";
  btn.disabled = true; btn.textContent = "生成中...";
  fetch("/api/admin/hash-password", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ apply: true })
  })
    .then(function(r) { return r.json().then(function(d) { return { status: r.status, data: d }; }); })
    .then(function(res) {
      if (res.status !== 200 || !res.data.hash) throw new Error(res.data.error || "生成失败");
      document.getElementById("hashGenValue").value = res.data.hash;
      document.getElementById("hashGenResult").classList.remove("hidden");
      if (res.data.applied) {
        applyAdminHashState("d1");
        showToast("已启用哈希校验（立即生效）", "success");
      }
    })
    .catch(function(err) { errEl.textContent = err.message || "生成失败"; })
    .then(function() { btn.disabled = false; btn.textContent = "生成并启用"; });
}
function revertAdminHash() {
  var errEl = document.getElementById("hashGenError");
  errEl.textContent = "";
  fetch("/api/admin/hash-password", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ clear: true })
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (!data.success) throw new Error(data.error || "回退失败");
      applyAdminHashState(null);
      document.getElementById("hashGenResult").classList.add("hidden");
      showToast("已回退为明文校验", "success");
    })
    .catch(function(err) { errEl.textContent = err.message || "回退失败"; });
}
function copyGeneratedHash() {
  var el = document.getElementById("hashGenValue");
  if (!el || !el.value) return;
  el.select();
  document.execCommand("copy");
  showToast("已复制到剪贴板", "success");
}

  `);
  // ===== File request management =====
  js += block(String.raw`
function showRequestModal() {
  openModalOverlay(document.getElementById("requestModal"));
  document.getElementById("reqFolder").value = currentPrefix || "";
  var rr = document.getElementById("reqResult");
  if (rr) rr.innerHTML = "";
  loadRequestList();
}

function hideRequestModal() {
  closeModalOverlay(document.getElementById("requestModal"));
}

function loadRequestList() {
  apiFetch("/api/requests")
    .then(function(r) { return r.json(); })
    .then(function(data) { renderRequestList(data.requests || []); })
    .catch(function(err) { document.getElementById("reqList").innerHTML = '<p style="color:#f85149;">加载失败: ' + escapeHtml(err.message) + '</p>'; });
}

function renderRequestList(requests) {
  var el = document.getElementById("reqList");
  if (requests.length === 0) {
    el.innerHTML = '<p style="color:#484f58;text-align:center;padding:16px;">暂无文件请求</p>';
    return;
  }
  var html = '<table class="user-table"><thead><tr><th>标题</th><th>目录</th><th>已收</th><th>过期</th><th>操作</th></tr></thead><tbody>';
  for (var i = 0; i < requests.length; i++) {
    var rq = requests[i];
    var expireStr = rq.expiresAt ? formatDate(rq.expiresAt) : "永久";
    html += '<tr>';
    html += '<td>' + escapeHtml(rq.title || "(无标题)") + '</td>';
    html += '<td style="max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + escapeAttr(rq.targetPrefix || "/") + '">' + escapeHtml(rq.targetPrefix || "/") + '</td>';
    html += '<td>' + (rq.fileCount || 0) + '</td>';
    html += '<td style="font-size:12px;color:#8b949e;">' + expireStr + '</td>';
    html += '<td><button class="btn btn-outline btn-sm" data-reqcopy="' + escapeAttr(rq.id) + '">复制链接</button> <button class="btn btn-danger btn-sm" data-reqdel="' + escapeAttr(rq.id) + '">删除</button></td>';
    html += '</tr>';
  }
  html += '</tbody></table>';
  el.innerHTML = html;
}

function createRequestLink() {
  var title = document.getElementById("reqTitle").value.trim();
  var folder = document.getElementById("reqFolder").value.trim();
  var expiry = document.getElementById("reqExpiry").value;
  var errEl = document.getElementById("reqError");
  errEl.textContent = "";
  apiFetch("/api/request", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ title: title, targetPrefix: folder, expireHours: parseInt(expiry) || 0, customId: (document.getElementById("reqCustomId") || {}).value || "" })
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        var fullUrl = window.location.origin + data.url;
        document.getElementById("reqTitle").value = "";
    var rci = document.getElementById("reqCustomId");
    if (rci) rci.value = "";
        // 链接放在独立的 #reqResult 里：随后 loadRequestList() 会重绘 #reqList，
        // 以前把链接插进 #reqList 顶部，会被这次重绘立刻冲掉（闪一下就没了）
        document.getElementById("reqResult").innerHTML = '<div class="share-link-box" style="margin:8px 0 14px;"><input type="text" value="' + escapeAttr(fullUrl) + '" readonly id="newReqLink"><button class="btn btn-primary btn-sm" onclick="copyRequestLink(\'newReqLink\')">复制</button></div>';
        showToast("请求链接已生成", "success");
        loadRequestList();
      } else {
        errEl.textContent = data.error || "创建失败";
      }
    })
    .catch(function(err) { errEl.textContent = "网络错误: " + err.message; });
}

function copyRequestLink(inputId) {
  var input = document.getElementById(inputId);
  if (!input) return;
  input.select();
  document.execCommand("copy");
  showToast("已复制到剪贴板", "success");
}

function loadUserList() {
  fetch("/api/admin/users", { credentials: "same-origin" })
    .then(function(r) {
      if (r.status === 401) { handleLogout(); return []; }
      return r.json();
    })
    .then(function(data) {
      renderUserTable(data.users || []);
    })
    .catch(function(err) {
      document.getElementById("adminError").textContent = "加载失败: " + err.message;
    });
}
  `);

  js += block(String.raw`
function renderUserTable(users) {
  var html = '<table class="user-table"><thead><tr><th>用户名</th><th>角色</th><th>创建时间</th><th>操作</th></tr></thead><tbody>';
  if (users.length === 0) {
    html += '<tr><td colspan="4" class="empty-row">暂无普通用户，请在下方添加</td></tr>';
  } else {
    for (var i = 0; i < users.length; i++) {
      var u = users[i];
      var roleLabel = u.role === "admin" ? "管理员" : "用户";
      var createdStr = u.created ? formatDate(u.created) : "--";
      html += '<tr>';
      html += '<td>' + escapeHtml(u.username) + '</td>';
      html += '<td>' + roleLabel + '</td>';
      html += '<td style="font-size:12px;color:#8b949e;">' + createdStr + '</td>';
      html += '<td><button class="btn btn-danger btn-sm" data-user="' + escapeAttr(u.username) + '">删除</button></td>';
      html += '</tr>';
    }
  }
  html += '</tbody></table>';
  document.getElementById("adminUserTable").innerHTML = html;
}
  `);

  js += block(String.raw`
function handleAddUser() {
  var username = document.getElementById("newUsername").value.trim();
  var password = document.getElementById("newUserPassword").value;
  var errEl = document.getElementById("adminError");
  errEl.textContent = "";
  if (!username || !password) { errEl.textContent = "请填写用户名和密码"; return; }
  if (password.length < 4) { errEl.textContent = "密码至少4位"; return; }
  fetch("/api/admin/users", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: username, password: password }),
    credentials: "same-origin"
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        showToast("用户 " + data.username + " 已添加", "success");
        document.getElementById("newUsername").value = "";
        document.getElementById("newUserPassword").value = "";
        loadUserList();
      } else {
        errEl.textContent = data.error || "添加失败";
      }
    })
    .catch(function(err) {
      errEl.textContent = "网络错误: " + err.message;
    });
}
  `);

  js += block(String.raw`
function handleDeleteUser(username) {
  if (!confirm("确定要删除用户 “" + username + "” 吗？")) return;
  fetch("/api/admin/users", {
    method: "DELETE",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: username }),
    credentials: "same-origin"
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        showToast("用户 " + data.username + " 已删除", "success");
        loadUserList();
      } else {
        showToast("删除失败: " + (data.error || "未知错误"), "error");
      }
    });
}

// ===== Admin: File Management =====

function loadAdminFileList() {
  fetch("/api/admin/files", { credentials: "same-origin" })
    .then(function(r) { return r.json(); })
    .then(function(data) { renderAdminFileTable(data.files || []); })
    .catch(function(err) { document.getElementById("adminFileTable").innerHTML = '<p style="color:#f85149;">加载失败: ' + escapeHtml(err.message) + '</p>'; });
}

function renderAdminFileTable(files) {
  var html = "";
  if (files.length === 0) {
    html += '<p style="color:#484f58;text-align:center;padding:20px;">暂无文件记录（可能是旧文件未被元数据系统追踪，请重新上传）</p>';
  } else {
    html += '<table class="user-table"><thead><tr><th>文件路径</th><th>上传者</th><th>状态</th><th>操作</th></tr></thead><tbody>';
    for (var i = 0; i < files.length; i++) {
      var f = files[i];
      var statusLabel = f.published ? '<span style="color:#2ea043;">公开</span>' : '<span style="color:#8b949e;">私有</span>';
      var btnLabel = f.published ? "设为私有" : "设为公开";
      html += '<tr>';
      html += '<td style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;" title="' + escapeAttr(f.key) + '">' + escapeHtml(f.key) + '</td>';
      html += '<td>' + escapeHtml(f.owner) + '</td>';
      html += '<td>' + statusLabel + '</td>';
      html += '<td><button class="btn btn-outline btn-sm" data-pubkey="' + escapeAttr(f.key) + '" data-pub="' + (!f.published) + '">' + btnLabel + '</button></td>';
      html += '</tr>';
    }
    html += '</tbody></table>';
  }
  document.getElementById("adminFileTable").innerHTML = html;
}

function togglePublish(key, publish) {
  fetch("/api/admin/files/publish", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ key: key, published: publish }),
    credentials: "same-origin"
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        showToast(publish ? key + " 已设为公开" : key + " 已设为私有", "success");
        loadAdminFileList();
      } else {
        showToast("操作失败: " + (data.error || "未知错误"), "error");
      }
    });
}

  `);
  // ===== Global clicks =====
  js += block(String.raw`
function setupGlobalClicks() {
  document.addEventListener("click", function(e) {
    var menu = document.getElementById("contextMenu");
    if (!e.target.closest(".context-menu") && !e.target.closest(".file-row")) {
      menu.style.display = "none";
    }
    // Close action menus
    if (!e.target.closest(".action-menu") && !e.target.closest(".action-toggle")) {
      closeAllActionMenus();
    }
  });
}

function toggleActionMenu(event, btn) {
  event.stopPropagation();
  var menu = btn.nextElementSibling;
  var row = btn.closest(".file-row");
  if (row) row.classList.add("menu-open");
  // Close all other open menus
  document.querySelectorAll(".action-menu.open").forEach(function(m) { if (m !== menu) closeActionMenu(m); });
  if (menu.classList.contains("open")) { closeActionMenu(menu); return; }
  `);
  // 展开方向判定：先按"向下展开"试算，再量真实高度决定是否翻转。
  // 关键：menuH 必须在菜单处于「展开态」下测量才准确（收起态的 transform/opacity 会让某些浏览器
  // 报出不完整的高度），所以先摘 drop-up 归位、量完再决定，避免"偶尔不翻转"的随机表现。
  js += block(String.raw`
  menu.classList.remove("drop-up");
  menu.classList.add("open");
  var rect = btn.getBoundingClientRect();
  var menuH = menu.offsetHeight;
  var spaceBelow = window.innerHeight - rect.bottom;
  `);
  // 只有下方不够、且上方够，才翻转
  js += block(String.raw`
  if (spaceBelow < menuH + 16 && rect.top > menuH + 16) {
    menu.classList.add("drop-up");
  }
}

  `);
  // 关闭菜单：先摘 open 触发收起动画，动画结束后再摘 drop-up。
  // 若同一帧摘掉 drop-up，锚点会立刻从 bottom:100% 跳回 top:100%，表现为"闪一下向下再消失"
  js += block(String.raw`
function closeActionMenu(menu) {
  var row = menu.closest(".file-row");
  if (row) row.classList.remove("menu-open");
  menu.classList.remove("open");
  if (menu.classList.contains("drop-up")) {
    clearTimeout(menu._dropUpTimer);
    menu._dropUpTimer = setTimeout(function() { menu.classList.remove("drop-up"); }, 200);
  }
}
function closeAllActionMenus() {
  document.querySelectorAll(".action-menu.open").forEach(closeActionMenu);
}
  `);

  // ===== Delegated actions（避免在 HTML 属性里内联拼接用户数据，防文件名 XSS） =====
  js += block(String.raw`
  // ===== 自定义下拉：把原生 <select> 换成自己的组件 =====
  // 原生 select 的弹层由系统绘制，样式、动画、方向都无法控制，手机上是系统滚轮/半屏列表。
  // 这里保留原 <select> 作为值的来源（.value 读法不变、change 事件照常派发），
  // 只在它前面插一个可访问的 combobox 负责外观与交互。
function enhanceSelects(root) {
  var scope = root || document;
  var list = scope.querySelectorAll("select");
  for (var i = 0; i < list.length; i++) {
    if (!list[i]._nsel) upgradeSelect(list[i]);
  }
}

function upgradeSelect(sel) {
  var wrap = document.createElement("div");
  wrap.className = "nsel";
  wrap.innerHTML = '<button type="button" class="nsel-btn" aria-haspopup="listbox" aria-expanded="false">' +
      '<span class="nsel-text"></span>' +
      '<svg class="nsel-chev" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>' +
    '</button><ul class="nsel-list" role="listbox"></ul>';
  var btn = wrap.querySelector(".nsel-btn");
  var ul = wrap.querySelector(".nsel-list");
  var text = wrap.querySelector(".nsel-text");
  for (var i = 0; i < sel.options.length; i++) {
    var li = document.createElement("li");
    li.className = "nsel-item";
    li.setAttribute("role", "option");
    li.setAttribute("data-value", sel.options[i].value);
    li.textContent = sel.options[i].textContent;
    ul.appendChild(li);
  }
  sel.classList.add("nsel-native");
  sel.parentNode.insertBefore(wrap, sel.nextSibling);
  sel._nsel = { wrap: wrap, btn: btn, list: ul, text: text, hl: -1 };
  btn.addEventListener("click", function(e) {
    e.stopPropagation();
    if (wrap.classList.contains("open")) closeNsel(); else openNsel(sel);
  });
  btn.addEventListener("keydown", function(e) {
    var open = wrap.classList.contains("open");
    if (e.key === "Escape") { if (open) { e.preventDefault(); closeNsel(); btn.focus(); } return; }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      if (!open) { openNsel(sel); return; }
      moveNsel(sel, e.key === "ArrowDown" ? 1 : -1);
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (!open) { openNsel(sel); }
      else { var idx = sel._nsel.hl >= 0 ? sel._nsel.hl : sel.selectedIndex; pickNsel(sel, idx); }
    } else if (e.key === "Tab") {
      if (open) closeNsel();
    }
  });
  ul.addEventListener("click", function(e) {
    var li = e.target.closest(".nsel-item");
    if (!li) return;
    e.stopPropagation();
    pickNsel(sel, Array.prototype.indexOf.call(ul.children, li));
  });
  syncNsel(sel);
}

function openNsel(sel) {
  closeNsel();
  var inst = sel._nsel;
  inst.wrap.classList.add("open");
  inst.btn.setAttribute("aria-expanded", "true");
  // 展开方向：下方空间不够且上方够，就往上弹（与 ⋯ 菜单同一套判断）
  inst.list.classList.remove("drop-up");
  var r = inst.btn.getBoundingClientRect();
  var h = inst.list.offsetHeight;
  if (window.innerHeight - r.bottom < h + 16 && r.top > h + 16) inst.list.classList.add("drop-up");
  inst.hl = sel.selectedIndex;
  highlightNsel(sel);
  nselOpen = sel;
}

function closeNsel() {
  if (!nselOpen) return;
  var inst = nselOpen._nsel;
  if (inst) {
    inst.wrap.classList.remove("open");
    inst.btn.setAttribute("aria-expanded", "false");
    for (var i = 0; i < inst.list.children.length; i++) inst.list.children[i].classList.remove("hl");
  }
  nselOpen = null;
}

function highlightNsel(sel) {
  var inst = sel._nsel;
  for (var i = 0; i < inst.list.children.length; i++) {
    inst.list.children[i].classList.toggle("hl", i === inst.hl);
  }
  var el = inst.list.children[inst.hl];
  if (el && el.scrollIntoView) el.scrollIntoView({ block: "nearest" });
}

function moveNsel(sel, delta) {
  var inst = sel._nsel;
  var n = inst.list.children.length;
  if (!n) return;
  inst.hl = (inst.hl + delta + n) % n;
  highlightNsel(sel);
}

function pickNsel(sel, idx) {
  var li = sel._nsel.list.children[idx];
  if (!li) { closeNsel(); return; }
  sel.value = li.getAttribute("data-value");
  syncNsel(sel);
  closeNsel();
  sel.dispatchEvent(new Event("change", { bubbles: true }));
  sel._nsel.btn.focus();
}

function syncNsel(sel) {
  var inst = sel._nsel;
  if (!inst) return;
  var idx = sel.selectedIndex;
  inst.text.textContent = idx >= 0 ? sel.options[idx].textContent : "";
  for (var i = 0; i < inst.list.children.length; i++) {
    inst.list.children[i].setAttribute("aria-selected", i === idx ? "true" : "false");
  }
}

document.addEventListener("click", function(e) {
  if (!nselOpen) return;
  if (!e.target.closest(".nsel")) closeNsel();
});

function setupDelegatedActions() {
  var main = document.getElementById("mainContent");
  main.addEventListener("click", function(e) {
    var link = e.target.closest(".js-open");
    if (link) {
      e.preventDefault();
      var row = link.closest(".file-row");
      if (!row) return;
      if (row.getAttribute("data-type") === "folder") loadFiles(row.getAttribute("data-key"));
      else showDetailView(row.getAttribute("data-key"), false);
      return;
    }
    var menuLink = e.target.closest(".action-menu a");
    if (menuLink) { setTimeout(closeAllActionMenus, 50); return; }
    var btn = e.target.closest("[data-action]");
    if (!btn) return;
    var row2 = btn.closest(".file-row");
    if (!row2) return;
    var key = row2.getAttribute("data-key");
    var isFolder = row2.getAttribute("data-type") === "folder";
    var act = btn.getAttribute("data-action");
    if (act === "toggle-menu") { toggleActionMenu(e, btn); return; }
    closeAllActionMenus();
    if (act === "open") { loadFiles(key); }
    else if (act === "rename") { showRenameModal(key, isFolder, "rename"); }
    else if (act === "move") { openMoveDialog(key, isFolder); }
    else if (act === "delete") { deleteFile(key, isFolder); }
    else if (act === "preview") showDetailView(key, false);
  });
  `);
  // 触屏设备不弹自定义右键菜单（长按交给系统，操作统一走行内 ⋯ 菜单）；桌面右键正常打开
  js += block(String.raw`
  var lastTouchTs = 0;
  document.addEventListener("touchstart", function() { lastTouchTs = Date.now(); }, { passive: true, capture: true });
  main.addEventListener("contextmenu", function(e) {
    var row = e.target.closest(".file-row");
    if (!row) return;
    e.preventDefault();
    if (Date.now() - lastTouchTs < 1000) return;
    showContextMenu(e, row.getAttribute("data-key"), row.getAttribute("data-type") === "folder");
  });
  document.getElementById("contextMenu").addEventListener("click", function(e) {
    var el = e.target.closest("[data-ctx]");
    if (!el || !ctxTarget) {
      if (e.target.closest("a.menu-item")) setTimeout(hideContextMenu, 50); // 下载/预览由全局 a[download] 接管或默认行为处理
      return;
    }
    var act = el.getAttribute("data-ctx");
    var t = ctxTarget;
    hideContextMenu();
    if (act === "open") loadFiles(t.key);
    else if (act === "rename") showRenameModal(t.key, t.isFolder, "rename");
    else if (act === "move") openMoveDialog(t.key, t.isFolder);
    else if (act === "delete") deleteFile(t.key, t.isFolder);
    else if (act === "preview") showDetailView(t.key, false);
  });
  document.getElementById("breadcrumb").addEventListener("click", function(e) {
    var a = e.target.closest(".bc-link");
    if (!a) return;
    e.preventDefault();
    loadFiles(a.getAttribute("data-prefix") || "");
  });
  document.getElementById("adminUserTable").addEventListener("click", function(e) {
    var b = e.target.closest("[data-user]");
    if (b) handleDeleteUser(b.getAttribute("data-user"));
  });
  document.getElementById("adminFileTable").addEventListener("click", function(e) {
    var b = e.target.closest("[data-pubkey]");
    if (b) togglePublish(b.getAttribute("data-pubkey"), b.getAttribute("data-pub") === "true");
  });
  document.getElementById("reqList").addEventListener("click", function(e) {
    var cp = e.target.closest("[data-reqcopy]");
    if (cp) {
      var input = document.createElement("input");
      input.value = window.location.origin + "/r/" + cp.getAttribute("data-reqcopy");
      document.body.appendChild(input);
      input.select();
      document.execCommand("copy");
      input.remove();
      showToast("已复制到剪贴板", "success");
      return;
    }
    var del = e.target.closest("[data-reqdel]");
    if (del) {
      var rid = del.getAttribute("data-reqdel");
      if (!confirm("确定要删除这个文件请求吗？链接将立即失效。")) return;
      apiFetch("/api/request/" + rid, { method: "DELETE" })
        .then(function(r) { return r.json(); })
        .then(function(data) {
          if (data.success) { showToast("已删除", "success"); loadRequestList(); }
          else { showToast("删除失败: " + (data.error || "未知错误"), "error"); }
        });
    }
  });
  document.getElementById("passkeyList").addEventListener("click", function(e) {
    var b = e.target.closest("[data-pkdel]");
    if (b) deletePasskey(b.getAttribute("data-pkdel"));
  });
  // 站内下载统一接管：走隐藏 iframe，主页面不发生导航（杜绝白屏）
  document.addEventListener("click", function(e) {
    var a = e.target.closest("a[download]");
    if (!a) return;
    var href = a.getAttribute("href") || "";
    if (href.charAt(0) !== "/") return;
    e.preventDefault();
    triggerDownload(href);
    showToast("已发起下载", "info");
  });
}
  `);

  js += block(String.raw`
function triggerDownload(url) {
  var f = document.getElementById("dlFrame");
  if (!f) {
    f = document.createElement("iframe");
    f.id = "dlFrame";
    f.style.display = "none";
    document.body.appendChild(f);
  }
  f.src = url;
}
  `);

  // ===== Drag & Drop =====
  js += block(String.raw`
function setupDragDrop() {
  var dropZone = document.getElementById("dropZone");
  if (!dropZone) return;
  var dragCounter = 0;
  `);
  // 只有在「文件列表页」才响应拖拽：预览页/分享页/文件请求页里 appPage 是隐藏的，
  // 拖拽框也在 appPage 内，若继续响应就会出现「有拖拽提示但看不见框」或拖进来误上传
  js += block(String.raw`
  function canDrop() {
    var app = document.getElementById("appPage");
    if (!app || app.classList.contains("hidden")) return false;
    var h = window.location.hash || "";
    return !(h.indexOf("#file/") === 0 || h.indexOf("#share/") === 0 || h.indexOf("#request/") === 0);
  }
  function clearZone() {
    dragCounter = 0;
    dropZone.classList.remove("active");
    dropZone.classList.remove("dragover");
    hideDropHint();
  }
  // 落点提示：告诉用户「松手会传到哪个目录」
  function showDropHint() {
    var el = document.getElementById("dropHint");
    var path = document.getElementById("dropHintPath");
    if (!el) return;
    if (path) path.textContent = currentPrefix ? currentPrefix.replace(/\/$/, "") : "根目录";
    el.classList.add("show");
  }
  function hideDropHint() {
    var el = document.getElementById("dropHint");
    if (el) el.classList.remove("show");
  }
  `);

  js += block(String.raw`
  document.addEventListener("dragenter", function(e) {
    e.preventDefault();
    if (!canDrop()) { clearZone(); return; }
    dragCounter++;
    dropZone.classList.add("active");
    showDropHint();
  });
  `);

  js += block(String.raw`
  document.addEventListener("dragleave", function(e) {
    e.preventDefault();
    dragCounter--;
    if (dragCounter <= 0) clearZone();
  });
  `);

  js += block(String.raw`
  document.addEventListener("dragover", function(e) {
    e.preventDefault();
    if (!canDrop()) return;
    dropZone.classList.add("dragover");
  });
  `);

  js += block(String.raw`
  document.addEventListener("drop", function(e) {
    e.preventDefault();
    var ok = canDrop();
    clearZone();
    if (!ok) return;
    if (e.dataTransfer && e.dataTransfer.files.length > 0) {
      uploadFiles(e.dataTransfer.files);
    }
  });
  // 切换页面时清掉可能残留的高亮
  window.addEventListener("hashchange", clearZone);
}
  `);

  // ===== API Calls =====
  js += block(String.raw`
function apiFetch(url, options) {
  options = options || {};
  options.credentials = "same-origin";
  return fetch(url, options).then(function(r) {
    if (r.status === 401) { handleLogout(); throw new Error("未登录"); }
    if (r.status === 403) { throw new Error("无操作权限"); }
    return r;
  });
}
  `);

  js += block(String.raw`
function loadFiles(prefix) {
  currentPrefix = prefix;
  selectedFile = null;
  exitSearchMode();
  var main = document.getElementById("mainContent");
  var seq = ++loadSeq;
  // 已有内容时不清空：等数据回来做「淡出 → 换内容 → 淡入」，避免闪一下 spinner
  var hasContent = !!main.querySelector(".file-list, .empty-state");
  if (!hasContent) {
    main.innerHTML = '<div class="loading"><div class="spinner"></div><p style="margin-top:16px;">加载中...</p></div>';
  }
  `);

  js += '  var params = new URLSearchParams();\n';
  js += '  if (prefix) params.set("prefix", prefix);\n';
  js += '  params.set("limit", "500");\n';
  js += '  params.set("src", storageSrc);   // 列表跟着进度条右边选的那个源走\n';

  js += block(String.raw`
  apiFetch("/api/files?" + params.toString())
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (seq !== loadSeq) return;
      // 存储源读不出来时别让人以为是「空目录」
      if (data && data.warning) showToast(data.warning, "bad");
      var swap = function() {
        currentFiles = data.folders.concat(data.files);
        renderBreadcrumb(prefix);
        if (currentFiles.length === 0) {
          renderEmpty();
        } else {
          renderFileList(currentFiles);
        }
      };
      if (hasContent) {
        // 先摘掉入场类，否则两条 animation 同时存在时后定义的 page-enter 会盖住离场动画
        main.classList.remove("page-enter");
        main.classList.add("page-leave");
        setTimeout(function() {
          if (seq !== loadSeq) return;
          main.classList.remove("page-leave");
          swap();
        }, 110);
      } else {
        swap();
      }
    })
    .catch(function(err) {
      main.classList.remove("page-leave");
      main.innerHTML = '<div class="empty-state"><div class="empty-icon">⚠</div><p>加载失败</p><div class="sub">' + escapeHtml(err.message) + '</div><button class="btn btn-outline btn-sm" style="margin-top:12px;" onclick="loadFiles(currentPrefix)">重试</button></div>';
    });
}
  `);

  js += block(String.raw`
function loadStorage(opts) {
  if (opts === true) opts = { fromUpload: true };   // 兼容旧调用 loadStorage(true)
  opts = opts || {};
  var url = "/api/storage?src=" + encodeURIComponent(storageSrc) + (opts.fresh ? "&fresh=1" : "");
  apiFetch(url)
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.sources) renderStorageSources(data.sources, data.current || storageSrc);
      // 上传期间进度条归上传用，这里不抢
      if (barMode !== "storage") return;
      var pct = typeof data.percent === "number" ? data.percent : 0;
      var txt = document.getElementById("storageText");
      document.getElementById("storageBarFill").style.width = Math.min(100, pct) + "%";
      if (opts.fromUpload) {
        // 从「42%」滚回存储用量（整块滑一次，不做数字滚动）
        var used = typeof data.usedBytes === "number" ? data.usedBytes : null;
        storageShownBytes = used === null ? 0 : used;
        rollText(txt, used === null ? (data.usedFormatted + " / " + data.limitFormatted)
                                    : (formatSize(used) + " / " + data.limitFormatted));
      } else if (typeof data.usedBytes === "number") {
        // restart=1：手动刷新/切源时从 0 重新滚一遍，看得见「变了」
        animateStorageCount(data.usedBytes, data.limitFormatted, !!opts.restart);
      } else {
        rollText(txt, data.usedFormatted + " / " + data.limitFormatted);
      }
      // title 说明这个数字的来源
      if (data.currentType === "s3") {
        var s3Tip = "S3 用量（" + (data.currentName || data.current) + "）：按对象列表累加" +
          (data.s3Objects ? "（" + data.s3Objects + " 个对象）" : "");
        if (data.cached) s3Tip += "；5 分钟内缓存";
        if (data.truncated) s3Tip += "；对象过多，统计已截断";
        if (data.warning) s3Tip += "；" + data.warning;
        txt.title = s3Tip;
      } else if (data.source === "cloudflare") {
        var tip = "Cloudflare R2 存储统计" + (data.asOf ? "（截至 " + formatDate(data.asOf) + "）" : "");
        tip += "；按小时聚合，可能与刚传入的文件有出入";
        if (data.objectCount) tip += "；对象 " + data.objectCount + " 个";
        if (data.cached) tip += "；5 分钟内缓存";
        txt.title = tip;
      } else if (data.warning) {
        txt.title = data.warning;
        console.warn("[storage] " + data.warning);
      } else {
        txt.title = "本地累计计数（未配置 CF_ACCOUNT_ID / CF_API_TOKEN / R2_BUCKET_NAME）";
      }
    })
    .catch(function() {});
}

// 存储源切换：源多于一个时显示；选择记在 localStorage。
// storageSrc 是「当前显示哪个源」——列表、搜索、详情、下载都带它。
var storageSrc = "r2";
try {
  var savedSrc = localStorage.getItem("storageSrc");
  if (savedSrc) storageSrc = String(savedSrc);
} catch (e) {}

// 给 URL 补上当前源（分享页/公开页由服务端按分享记录取源，不用带）
function withSrc(url) {
  if (!url) return url;
  var sep = url.indexOf("?") >= 0 ? "&" : "?";
  return url + sep + "src=" + encodeURIComponent(storageSrc);
}

function setStorageSource(id) {
  storageSrc = String(id || "r2");
  try { localStorage.setItem("storageSrc", storageSrc); } catch (e) {}
}

// 切「显示源」：客户端立刻生效（后续请求都带 ?src=），管理员再顺手把 viewSrc 持久化，
// 这样刷新页面 / WebDAV 也跟着同一个源。
function switchStorageSource(id) {
  setStorageSource(id);
  loadStorage({ restart: true });
  loadFiles(currentPrefix);
  fetch("/api/admin/settings/storage", {
    method: "POST", credentials: "same-origin", cache: "no-store",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "set-view", id: id })
  }).then(function(r) {
    // 普通用户没有管理员权限：忽略即可，客户端状态已经切过了
    if (r.status === 200 && settingsCache) loadSettings();
  }).catch(function() {});
}

function renderStorageSources(sources, current) {
  var wrap = document.getElementById("storageSrcWrap");
  var sel = document.getElementById("storageSrcSel");
  if (!wrap || !sel) return;
  var list = sources || [];
  var multi = list.length > 1;
  wrap.classList.toggle("hidden", !multi);
  if (!multi) return;
  var sig = list.map(function(s) { return s.id + ":" + s.label + ":" + (s.usable === false ? "0" : "1"); }).join("|");
  if (sel.dataset.sig !== sig) {
    // 选项变了才重建；重建前把旧的自定义下拉壳摘掉，避免叠两层
    if (sel._nsel && sel._nsel.wrap && sel._nsel.wrap.parentNode) sel._nsel.wrap.parentNode.removeChild(sel._nsel.wrap);
    sel._nsel = null;
    sel.removeAttribute("data-nsel");
    sel.classList.remove("nsel-native");
    sel.innerHTML = "";
    for (var i = 0; i < list.length; i++) {
      var o = document.createElement("option");
      o.value = list[i].id;
      o.textContent = list[i].label + (list[i].usable === false ? "（不可用）" : "");
      sel.appendChild(o);
    }
    sel.dataset.sig = sig;
    if (!sel._srcBound) {
      sel._srcBound = true;
      // 自定义下拉选完会派发 change，这里统一收口
      sel.addEventListener("change", function() {
        switchStorageSource(this.value);
      });
    }
    enhanceSelects(wrap);
  }
  var want = current;
  var known = list.some(function(s) { return s.id === want; });
  if (!known) want = list[0].id;
  if (sel.value !== want) sel.value = want;
  syncNsel(sel);
}

// ===== 用量条：平时显示存储，上传时切成进度，结束后滚回去 =====
var barMode = "storage";
var uploadBatches = 0;

// 两行滚动换字：旧的一行上移淡出、新的一行从下面顶上来。
// 逻辑值存在 el._rollText：滚动中途再次调用（比如上传秒完，存储→上传→存储）时，
// 先把上一次没播完的动画落定再开始新的，否则会卡在中间那行字上。
function rollText(el, text) {
  if (!el) return;
  var cur = el.querySelector(".rt-cur");
  var next = el.querySelector(".rt-next");
  if (!cur || !next) { el.textContent = text; return; }
  var current = el._rollText === undefined ? cur.textContent : el._rollText;
  if (current === text) return;
  if (el._rollTimer) { clearTimeout(el._rollTimer); el._rollTimer = null; }
  // 归位：把可能残留的半个动画收掉
  cur.style.transition = "none";
  next.style.transition = "none";
  cur.style.transform = "";
  next.style.transform = "";
  next.textContent = "";
  el.style.width = "";
  cur.textContent = current;
  void el.offsetWidth;
  cur.style.transition = "";
  next.style.transition = "";
  el._rollText = text;
  if (reducedMotion()) { cur.textContent = text; return; }
  var w1 = cur.offsetWidth;
  next.textContent = text;
  var w2 = next.offsetWidth;
  el.style.width = Math.max(w1, w2) + "px";
  next.style.transform = "translateY(-100%)";
  cur.style.transform = "translateY(-100%)";
  el._rollTimer = setTimeout(function() {
    el._rollTimer = null;
    cur.textContent = text;
    cur.style.transition = "none";
    next.style.transition = "none";
    cur.style.transform = "";
    next.style.transform = "";
    next.textContent = "";
    el.style.width = "";
    void el.offsetWidth;
    cur.style.transition = "";
    next.style.transition = "";
  }, 270);
}

function setUploadBarTitle(t) {
  var bar = document.getElementById("storageBar");
  if (bar) bar.title = t || "";
}

function setUploadPercent(pct) {
  if (barMode !== "upload") return;
  var fill = document.getElementById("storageBarFill");
  if (fill) fill.style.width = Math.max(0, Math.min(100, pct)) + "%";
  // 只滚数字：百分号是独立的固定元素，不跟着上下滑动
  rollText(document.getElementById("storageText"), String(Math.round(pct)));
}

function beginUploadBar() {
  uploadBatches++;
  var bar = document.getElementById("storageBar");
  if (bar) bar.classList.add("uploading");
  barMode = "upload";
  rollText(document.getElementById("storageLabel"), "上传");
  // 从「102.9 MB / 1.0 GB」直接切到「0」：先硬切掉旧文案，免得上传百分比被撑成存储用量那么宽
  var txt = document.getElementById("storageText");
  if (txt) {
    var cur = txt.querySelector(".rt-cur");
    var next = txt.querySelector(".rt-next");
    if (cur && next) {
      cur.style.transition = "none";
      next.style.transition = "none";
      cur.style.transform = "";
      next.style.transform = "";
      next.textContent = "";
      cur.textContent = "0";
      txt.style.width = "";
      txt._rollText = "0";
      void txt.offsetWidth;
      cur.style.transition = "";
      next.style.transition = "";
    }
  }
  var pct = document.getElementById("storagePct");
  if (pct) pct.classList.remove("hidden");
  setUploadPercent(0);
}

function endUploadBar() {
  uploadBatches = Math.max(0, uploadBatches - 1);
  if (uploadBatches > 0) return;
  var bar = document.getElementById("storageBar");
  if (bar) { bar.classList.remove("uploading"); bar.title = ""; }
  barMode = "storage";
  var pctEl = document.getElementById("storagePct");
  if (pctEl) pctEl.classList.add("hidden");
  rollText(document.getElementById("storageLabel"), "存储");
  loadStorage(true);   // 重新取用量：数字滚回去、条也重新跑到用量占比
}

// ===== 下载进度条（复用顶部存储条：同一套 rollText 滚字 + fill 过渡动画）=====
var downloadCount = 0;
// 超过这个大小不做内存缓冲（fetch 流式读完再存 Blob 会把标签页撑爆），交回浏览器原生下载
var DOWNLOAD_STREAM_MAX = 256 * 1024 * 1024;

function beginDownloadBar() {
  downloadCount++;
  var bar = document.getElementById("storageBar");
  if (bar) bar.classList.add("downloading");
  barMode = "download";
  rollText(document.getElementById("storageLabel"), "下载");
  // 从「102.9 MB / 1.0 GB」直接切到「0」：先硬切掉旧文案（同 beginUploadBar）
  var txt = document.getElementById("storageText");
  if (txt) {
    var cur = txt.querySelector(".rt-cur");
    var next = txt.querySelector(".rt-next");
    if (cur && next) {
      cur.style.transition = "none";
      next.style.transition = "none";
      cur.style.transform = "";
      next.style.transform = "";
      next.textContent = "";
      cur.textContent = "0";
      txt.style.width = "";
      txt._rollText = "0";
      void txt.offsetWidth;
      cur.style.transition = "";
      next.style.transition = "";
    }
  }
  var pct = document.getElementById("storagePct");
  if (pct) pct.classList.remove("hidden");
  setDownloadPercent(0);
}

function setDownloadPercent(pct) {
  if (barMode !== "download") return;
  var fill = document.getElementById("storageBarFill");
  if (fill) fill.style.width = Math.max(0, Math.min(100, pct)) + "%";
  rollText(document.getElementById("storageText"), String(Math.round(pct)));
}

function endDownloadBar() {
  downloadCount = Math.max(0, downloadCount - 1);
  if (downloadCount > 0) return;
  var bar = document.getElementById("storageBar");
  if (bar) { bar.classList.remove("downloading"); bar.title = ""; }
  barMode = "storage";
  var pctEl = document.getElementById("storagePct");
  if (pctEl) pctEl.classList.add("hidden");
  rollText(document.getElementById("storageLabel"), "存储");
  loadStorage(true);
}

function saveDownloadBlob(blob, filename) {
  var u = URL.createObjectURL(blob);
  var a = document.createElement("a");
  a.href = u;
  a.download = filename || "download";
  a.style.display = "none";
  document.body.appendChild(a);
  a.click();
  setTimeout(function() {
    try { URL.revokeObjectURL(u); } catch (e) {}
    if (a.parentNode) a.parentNode.removeChild(a);
  }, 4000);
}

// File System Access API（Chrome / Edge）：边下边写盘，大文件不进内存、没有 256MB 上限
// 注意：showSaveFilePicker 必须在用户手势的同步调用栈里发起 → 由 downloadWithProgress 同步转进来
function downloadViaFilePicker(url, filename, total) {
  var picker;
  try { picker = window.showSaveFilePicker({ suggestedName: filename || "download" }); }
  catch (e) {
    if (e && e.name === "AbortError") return;
    showToast("无法打开保存对话框：" + ((e && e.message) || e), "error");
    return;
  }
  picker.then(function(fileHandle) {
    beginDownloadBar();
    var writable = null;
    var received = 0;
    var totalBytes = total > 0 ? total : 0;
    return fetch(url, { credentials: "same-origin" }).then(function(resp) {
      if (resp.status === 401) { handleLogout(); throw new Error("登录已过期"); }
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      if (!totalBytes) {
        var len = parseInt(resp.headers.get("Content-Length") || "0", 10);
        if (len > 0) totalBytes = len;
      }
      return fileHandle.createWritable().then(function(w) {
        writable = w;
        if (!resp.body || !resp.body.getReader) {
          return resp.arrayBuffer().then(function(buf) { received = buf.byteLength; return w.write(buf); });
        }
        var reader = resp.body.getReader();
        function pump() {
          return reader.read().then(function(r) {
            if (r.done) return;
            received += r.value.length;
            if (totalBytes > 0) setDownloadPercent(Math.min(100, received / totalBytes * 100));
            return w.write(r.value).then(pump);
          });
        }
        return pump();
      });
    }).then(function() {
      return writable ? writable.close() : null;
    }).then(function() {
      if (totalBytes > 0) setDownloadPercent(100);
      showToast("下载完成：" + filename, "success");
      endDownloadBar();
    }).catch(function(e) {
      if (writable) { try { writable.abort(); } catch (e2) {} }
      showToast("下载失败：" + ((e && e.message) || "网络错误"), "error");
      endDownloadBar();
    });
  }).catch(function(e) {
    if (e && e.name === "AbortError") return;   // 用户取消保存
    showToast("下载失败：" + ((e && e.message) || "无法保存文件"), "error");
  });
}

function downloadWithProgress(url, filename, total) {
  if (!window.fetch || !window.ReadableStream) { window.location.href = url; return; }
  if (typeof window.showSaveFilePicker === "function") { downloadViaFilePicker(url, filename, total); return; }
  beginDownloadBar();
  var chunks = [];
  var received = 0;
  var totalBytes = total > 0 ? total : 0;
  fetch(url, { credentials: "same-origin" })
    .then(function(resp) {
      if (resp.status === 401) { handleLogout(); throw new Error("登录已过期"); }
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      if (!totalBytes) {
        var len = parseInt(resp.headers.get("Content-Length") || "0", 10);
        if (len > 0) totalBytes = len;
      }
      if (!resp.body || !resp.body.getReader) return resp.blob();
      var reader = resp.body.getReader();
      function pump() {
        return reader.read().then(function(r) {
          if (r.done) return new Blob(chunks);
          chunks.push(r.value);
          received += r.value.length;
          if (totalBytes > 0) setDownloadPercent(Math.min(100, received / totalBytes * 100));
          return pump();
        });
      }
      return pump();
    })
    .then(function(blob) {
      if (totalBytes > 0) setDownloadPercent(100);
      saveDownloadBlob(blob, filename);
      showToast("下载完成：" + filename, "success");
      endDownloadBar();
    })
    .catch(function(e) {
      showToast("下载失败：" + (e && e.message ? e.message : "网络错误"), "error");
      endDownloadBar();
    });
}

// 全局捕获阶段拦截所有指向 /api/ 的 <a download>：改成 fetch 流式读 + 进度条
document.addEventListener("click", function(e) {
  if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  var a = e.target && e.target.closest ? e.target.closest("a[download]") : null;
  if (!a) return;
  var href = a.getAttribute("href") || "";
  if (href.indexOf("/api/") !== 0) return;
  var size = parseInt(a.getAttribute("data-size") || "0", 10) || 0;
  var canPicker = typeof window.showSaveFilePicker === "function";
  // 没有 File System Access API 的浏览器：超过 256MB 不拦，交回原生下载（避免内存缓冲）
  if (size > DOWNLOAD_STREAM_MAX && !canPicker) return;
  e.preventDefault();
  e.stopPropagation();
  var name = a.getAttribute("download") || a.getAttribute("data-name") || "";
  if (!name) {
    try { name = decodeURIComponent(href.split("?")[0].split("/").pop()); } catch (e2) { name = "download"; }
  }
  downloadWithProgress(href, name, size);
}, true);

function uploadFiles(fileList) {
  var THRESHOLD = 95 * 1024 * 1024;
  var small = [], large = [];
  for (var i = 0; i < fileList.length; i++) {
    if (fileList[i].size >= THRESHOLD) large.push(fileList[i]);
    else small.push(fileList[i]);
  }
  if (small.length > 0) uploadSmallFiles(small);
  if (large.length > 0) uploadLargeFiles(large, 0);
}

function uploadSmallFiles(fileList) {
  var formData = new FormData();
  for (var i = 0; i < fileList.length; i++) {
    formData.append("file", fileList[i]);
  }
  if (currentPrefix) formData.append("prefix", currentPrefix);

  beginUploadBar();
  setUploadBarTitle("正在上传 " + fileList.length + " 个文件");

  var xhr = new XMLHttpRequest();
  xhr.open("POST", "/api/upload");
  xhr.withCredentials = true;

  xhr.upload.addEventListener("progress", function(e) {
    if (e.lengthComputable) {
      setUploadPercent(Math.round(e.loaded / e.total * 100));
    }
  });

  xhr.addEventListener("load", function() {
    try {
      if (xhr.status === 401) { handleLogout(); return; }
      var data = JSON.parse(xhr.responseText);
      if (data.success) {
        showToast("成功上传 " + data.uploaded.length + " 个文件", "success");
        loadFiles(currentPrefix);
        loadStorage();
      } else {
        showToast("上传失败: " + (data.error || "未知错误"), "error");
      }
    } catch(err) {
      showToast("上传失败: " + err.message, "error");
    }
    endUploadBar();
  });

  xhr.addEventListener("error", function() {
    showToast("上传失败: 网络错误", "error");
    endUploadBar();
  });

  xhr.send(formData);
}
  `);

  // 大文件分片上传（≥25MB）：每片 50MB，绕过 Workers 100MB 请求体限制
  js += block(String.raw`
function uploadLargeFiles(list, idx) {
  if (idx === 0) beginUploadBar();
  if (idx >= list.length) { endUploadBar(); return; }
  var file = list[idx];
  setUploadBarTitle("正在上传 " + file.name + "（" + (idx + 1) + "/" + list.length + "）");
  setUploadPercent(0);
  uploadFileMultipart(file, currentPrefix).then(function() {
    loadFiles(currentPrefix);
    uploadLargeFiles(list, idx + 1);
  }).catch(function() {
    // 失败原因由 uploadFileMultipart 统一提示（那里知道是不是网络问题、能不能续传）
    endUploadBar();
  });
}

// ===== 断点续传 =====
// 分片记录（uploadId + 已传片号）存在 localStorage，键里带 name/size/lastModified，
// 所以「重新选择同一个文件」就能接着传；命中时先问服务端已经收下哪些片。
var MPU_PREFIX = "mpu:";

function mpuKeyOf(file, prefix) {
  return MPU_PREFIX + (prefix || "") + "|" + file.name + "|" + file.size + "|" + (file.lastModified || 0);
}
function mpuRead(k) { try { return JSON.parse(localStorage.getItem(k) || "null"); } catch (e) { return null; } }
function mpuWrite(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
function mpuClear(k) { try { localStorage.removeItem(k); } catch (e) {} }

function pendingMpuRecords() {
  var out = [];
  try {
    for (var i = 0; i < localStorage.length; i++) {
      var k = localStorage.key(i);
      if (k && k.indexOf(MPU_PREFIX) === 0) out.push(k);
    }
  } catch (e) {}
  return out;
}

// 单片失败自动重试：300ms → 900ms → 2.7s
function retryAsync(fn, times) {
  var attempt = 0;
  function run() {
    return fn().catch(function (err) {
      attempt++;
      if (attempt >= times) throw err;
      return new Promise(function (r) { setTimeout(r, 300 * Math.pow(3, attempt - 1)); }).then(run);
    });
  }
  return run();
}

function uploadFileMultipart(file, prefix) {
  var CHUNK = 50 * 1024 * 1024;
  var total = Math.ceil(file.size / CHUNK);
  var recKey = mpuKeyOf(file, prefix);
  var state = null;

  function startFresh() {
    return apiFetch("/api/upload/multipart/init", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fileName: file.name, prefix: prefix || "", contentType: file.type || "application/octet-stream" })
    }).then(function (r) { return r.json(); }).then(function (data) {
      if (!data.success) throw new Error(data.error || "初始化失败");
      state = { key: data.key, uploadId: data.uploadId, done: {} };
      mpuWrite(recKey, { key: state.key, uploadId: state.uploadId, size: file.size, at: Date.now() });
    });
  }

  function resumeExisting() {
    var rec = mpuRead(recKey);
    if (!rec || !rec.uploadId) return Promise.resolve(false);
    return apiFetch("/api/upload/multipart/status?uploadId=" + encodeURIComponent(rec.uploadId))
      .then(function (r) { return r.json().then(function (d) { return { ok: r.ok, d: d }; }); })
      .then(function (res) {
        if (!res.ok || !res.d.success) throw new Error("gone");
        state = { key: res.d.key || rec.key, uploadId: rec.uploadId, done: {} };
        (res.d.parts || []).forEach(function (p) { state.done[p.partNumber] = p.etag; });
        var have = Object.keys(state.done).length;
        if (have > 0) showToast("继续上传 " + file.name + "：已传 " + have + "/" + total + " 片", "info");
        return have > 0;
      })
      .catch(function () { mpuClear(recKey); return false; });
  }

  function sendPart(n) {
    var start = (n - 1) * CHUNK;
    var end = Math.min(start + CHUNK, file.size);
    var chunk = file.slice(start, end);
    var chunkUrl = "/api/upload/multipart/part?key=" + encodeURIComponent(state.key) + "&uploadId=" + encodeURIComponent(state.uploadId) + "&partNumber=" + n;
    setUploadBarTitle("正在上传 " + file.name + "（第 " + n + "/" + total + " 片）");
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open("POST", chunkUrl);
      xhr.withCredentials = true;
      xhr.upload.addEventListener("progress", function (e) {
        if (!e.lengthComputable) return;
        setUploadPercent((((n - 1) + e.loaded / e.total) / total) * 100);
      });
      xhr.onload = function () {
        try {
          if (xhr.status === 401) { handleLogout(); reject(new Error("未登录")); return; }
          var partData = JSON.parse(xhr.responseText);
          if (!partData.success) { reject(new Error(partData.error || "分片上传失败")); return; }
          state.done[partData.partNumber] = partData.etag;
          resolve();
        } catch (e) { reject(e); }
      };
      xhr.onerror = function () { reject(new Error("网络错误")); };
      xhr.send(chunk);
    });
  }

  function uploadMissing() {
    var order = [];
    for (var i = 1; i <= total; i++) if (!state.done[i]) order.push(i);
    var idx = 0;
    function next() {
      if (idx >= order.length) return Promise.resolve();
      var n = order[idx++];
      return retryAsync(function () { return sendPart(n); }, 3).then(next);
    }
    return next();
  }

  function finish() {
    var parts = [];
    for (var i = 1; i <= total; i++) if (state.done[i]) parts.push({ partNumber: i, etag: state.done[i] });
    return apiFetch("/api/upload/multipart/complete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ key: state.key, uploadId: state.uploadId, parts: parts })
    }).then(function (r) { return r.json(); }).then(function (data) {
      if (!data.success) throw new Error(data.error || "完成失败");
      mpuClear(recKey);
    });
  }

  return resumeExisting().then(function (resumed) {
    if (!resumed) return startFresh();
  }).then(uploadMissing).then(finish).catch(function (err) {
    // 中断时保留 localStorage 记录，下次选同一个文件能接着传
    var msg = (err && err.message) || "上传失败";
    showToast("上传中断：" + escapeHtml(msg) + "，重新选择同一文件可续传", "error");
    throw err;
  });
}

// 页面加载后提醒还有未完成的上传（File 对象拿不到，只能等用户重新选同一个文件）
setTimeout(function () {
  try {
    if (typeof currentUser === "undefined" || !currentUser) return;
    var pend = pendingMpuRecords();
    if (pend.length) showToast("有 " + pend.length + " 个未完成的上传，重新选择同一文件即可续传", "info");
  } catch (e) {}
}, 2500);

  `);

  js += block(String.raw`
function deleteFile(key, isFolder) {
  if (!canDelete(findItem(key), isFolder)) { showToast("没有删除权限", "error"); return; }
  var msg = isFolder
    ? "确定要删除整个文件夹及其所有内容吗？此操作不可撤销。"
    : "确定要删除 “" + key.split("/").pop() + "” 吗？此操作不可撤销。";
  document.getElementById("deleteModalMsg").textContent = msg;
  openModalOverlay(document.getElementById("deleteModal"));
  document.getElementById("deleteConfirmBtn").onclick = function() {
    hideDeleteModal();
    apiFetch("/api/file/" + encodeURIComponent(key), { method: "DELETE" })
      .then(function(r) { return r.json(); })
      .then(function(data) {
        if (data.success) {
          showToast("已删除", "success");
          loadFiles(currentPrefix);
          loadStorage();
        } else {
          showToast("删除失败: " + (data.error || "未知错误"), "error");
        }
      })
      .catch(function(err) {
        showToast("删除失败: " + err.message, "error");
      });
  };
}
  `);

  js += block(String.raw`
function createFolder() {
  var input = document.getElementById("newFolderInput");
  var name = input.value.trim();
  if (!name) { showToast("请输入文件夹名称", "error"); return; }
  if (/[\\/\\\\:*?"<>|]/.test(name)) { showToast("文件夹名称包含非法字符", "error"); return; }
  `);

  js += block(String.raw`
  hideNewFolderModal();
  apiFetch("/api/mkdir", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ name: name, prefix: currentPrefix })
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (data.success) {
        showToast("文件夹已创建", "success");
        loadFiles(currentPrefix);
      } else {
        showToast("创建失败: " + (data.error || "未知错误"), "error");
      }
    })
    .catch(function(err) {
      showToast("创建失败: " + err.message, "error");
    });
}
  `);

  // ===== Rename / Move =====
  js += block(String.raw`
function findItem(key) {
  for (var i = 0; i < currentFiles.length; i++) { if (currentFiles[i].key === key) return currentFiles[i]; }
  return null;
}
  `);

  js += block(String.raw`
function canModify(item) {
  if (!item) return false;
  if (currentRole === "admin") return true;
  return item.type === "file" && item.owner === currentUser;
}
  `);

  js += block(String.raw`
function canDelete(item, isFolder) {
  if (currentRole === "admin") return true;
  return !isFolder && item && item.owner === currentUser;
}
  `);

  js += block(String.raw`
function baseNameOf(key, isFolder) {
  var k = isFolder ? key.replace(/\/$/, "") : key;
  return k.split("/").pop();
}
  `);

  js += block(String.raw`
function parentOf(key, isFolder) {
  var k = isFolder ? key.replace(/\/$/, "") : key;
  var idx = k.lastIndexOf("/");
  return idx === -1 ? "" : k.slice(0, idx + 1);
}
  `);

  js += block(String.raw`
function showRenameModal(key, isFolder, mode) {
  renameTarget = { key: key, isFolder: isFolder, mode: mode };
  var title = document.getElementById("renameModalTitle");
  var hint = document.getElementById("renameModalHint");
  var input = document.getElementById("renameInput");
  if (mode === "rename") {
    title.textContent = isFolder ? "重命名文件夹" : "重命名文件";
    hint.textContent = key;
    input.value = baseNameOf(key, isFolder);
    input.placeholder = "新名称";
  } else {
    title.textContent = isFolder ? "移动文件夹" : "移动文件";
    hint.textContent = key + " → 输入目标目录（留空 = 根目录）";
    input.value = parentOf(key, isFolder);
    input.placeholder = "例如 docs/2026/ 或留空";
  }
  openModalOverlay(document.getElementById("renameModal"));
  setTimeout(function() { input.focus(); input.select(); }, 100);
}
  `);

  js += block(String.raw`
function hideRenameModal() {
  renameTarget = null;
  closeModalOverlay(document.getElementById("renameModal"));
}

var moveTarget = null;
var movePickerPath = "";

function openMoveDialog(key, isFolder) {
  moveTarget = { key: key, isFolder: isFolder };
  movePickerPath = currentPrefix || "";
  document.getElementById("moveError").textContent = "";
  openModalOverlay(document.getElementById("moveModal"));
  loadMoveFolders();
}

function hideMoveDialog() {
  moveTarget = null;
  closeModalOverlay(document.getElementById("moveModal"));
}

// 文件夹不能移进自己或自己的子目录
function movePathBlocked(path) {
  if (!moveTarget || !moveTarget.isFolder) return false;
  var src = moveTarget.key;
  return path === src || path.indexOf(src) === 0;
}

function renderMovePath() {
  var parts = movePickerPath.split("/").filter(function(x) { return x; });
  var html = '<a href="#" data-jump="">我的文件</a>';
  var acc = "";
  for (var i = 0; i < parts.length; i++) {
    acc += parts[i] + "/";
    html += '<span class="sep">/</span><a href="#" data-jump="' + escapeAttr(acc) + '"' +
      (i === parts.length - 1 ? ' class="current"' : "") + '>' + escapeHtml(parts[i]) + '</a>';
  }
  document.getElementById("movePath").innerHTML = html;
}

function loadMoveFolders() {
  renderMovePath();
  var list = document.getElementById("moveFolderList");
  var err = document.getElementById("moveError");
  err.textContent = movePathBlocked(movePickerPath) ? "不能移动到自身或其内部" : "";
  list.innerHTML = '<div class="move-empty">加载中…</div>';
  var prefix = movePickerPath;
  apiFetch("/api/files?prefix=" + encodeURIComponent(prefix) + "&limit=500")
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (prefix !== movePickerPath) return;
      var folders = data.folders || [];
      if (!folders.length) {
        list.innerHTML = '<div class="move-empty">这里没有子文件夹</div>';
        return;
      }
      var html = "";
      for (var i = 0; i < folders.length; i++) {
        var f = folders[i];
        var blocked = movePathBlocked(f.key);
        html += '<button class="move-folder" data-path="' + escapeAttr(f.key) + '"' +
          (blocked ? ' disabled title="不能移动到自身内部"' : '') + '>' +
          '<span class="icon">' + getFolderIcon(18) + '</span>' +
          '<span>' + escapeHtml(f.name) + '</span></button>';
      }
      list.innerHTML = html;
    })
    .catch(function(e) {
      list.innerHTML = '<div class="move-empty">加载失败：' + escapeHtml(e.message) + '</div>';
    });
}

function confirmMove() {
  if (!moveTarget) return;
  var err = document.getElementById("moveError");
  if (movePathBlocked(movePickerPath)) { err.textContent = "不能移动到自身或其内部"; return; }
  var t = moveTarget;
  var newKey = movePickerPath + baseNameOf(t.key, t.isFolder) + (t.isFolder ? "/" : "");
  if (newKey === t.key) { err.textContent = "已经在这个目录里了"; return; }
  hideMoveDialog();
  callMove(t.key, newKey, t.isFolder, 0);
}
  `);

  js += block(String.raw`
function confirmRename() {
  if (!renameTarget) return;
  var t = renameTarget;
  var val = document.getElementById("renameInput").value.trim();
  var newKey;
  if (t.mode === "rename") {
    if (!val) { showToast("请输入新名称", "error"); return; }
    if (/[\\/:*?"<>|]/.test(val)) { showToast("名称包含非法字符", "error"); return; }
    newKey = parentOf(t.key, t.isFolder) + val + (t.isFolder ? "/" : "");
  } else {
    var dest = val.replace(/^\/+/, "");
    if (/[\\:*?"<>|]/.test(dest)) { showToast("路径包含非法字符", "error"); return; }
    if (dest && !/\/$/.test(dest)) dest += "/";
    newKey = dest + baseNameOf(t.key, t.isFolder) + (t.isFolder ? "/" : "");
  }
  if (newKey === t.key) { hideRenameModal(); return; }
  var oldKey = t.key; var isFolder = t.isFolder;
  hideRenameModal();
  callMove(oldKey, newKey, isFolder, 0);
}
  `);

  js += block(String.raw`
function callMove(oldKey, newKey, isFolder, movedCount) {
  apiFetch("/api/move", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ oldKey: oldKey, newKey: newKey, cont: movedCount > 0 })
  })
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (!data.success) { showToast("操作失败: " + (data.error || "未知错误"), "error"); return; }
      var total = movedCount + (data.moved || 0);
      if (data.done === false) {
        showToast("移动中... 已完成 " + total + " 个对象", "info");
        callMove(oldKey, newKey, isFolder, total);
      } else {
        showToast(isFolder ? "文件夹已移动（" + total + " 个对象）" : "完成", "success");
        loadFiles(currentPrefix);
      }
    })
    .catch(function(err) { showToast("操作失败: " + err.message, "error"); });
}
  `);

  // ===== Rendering =====
  js += block(String.raw`
function renderBreadcrumb(prefix) {
  var bc = document.getElementById("breadcrumb");
  var html = '<a href="#" class="bc-link" data-prefix="">' + getFolderIcon(14) + '根目录</a>';
  if (prefix) {
    var parts = prefix.replace(/\/$/, "").split("/");
    var built = "";
    for (var i = 0; i < parts.length; i++) {
      built += parts[i] + "/";
      html += ' <span class="sep">/</span> ';
      if (i === parts.length - 1) {
        html += '<span class="current">' + escapeHtml(parts[i]) + '</span>';
      } else {
        html += '<a href="#" class="bc-link" data-prefix="' + escapeAttr(built) + '">' + escapeHtml(parts[i]) + '</a>';
      }
    }
  }
  bc.innerHTML = html;
}
  `);

  js += block(String.raw`
// 表头吸顶：位置要落在「面包屑 + 工具栏 + 用量条」这条 sticky 区域的下方，
// 而这块高度会随窗口宽度换行、用量条出现与否变化，所以运行时量出来写进 CSS 变量。
function syncStickyOffset() {
  var ts = document.querySelector(".topstack");
  var h = ts ? ts.offsetHeight : 0;
  document.documentElement.style.setProperty("--topstack-h", h + "px");
}
window.addEventListener("resize", syncStickyOffset);
if (window.ResizeObserver) {
  var _tsObs = new ResizeObserver(syncStickyOffset);
  window.addEventListener("load", function() {
    var ts = document.querySelector(".topstack");
    if (ts) _tsObs.observe(ts);
    syncStickyOffset();
  });
}

function renderFileList(items, headHtml) {
  var main = document.getElementById("mainContent");
  var html = "";
  if (headHtml) html += headHtml;
  `);

  // Header
  js += block(String.raw`
  html += '<div class="file-list">';
  html += '<div class="file-list-header">';
  html += '<div>文件名</div>';
  html += '<div class="file-type">文件类型</div>';
  html += '<div class="file-size">大小</div>';
  html += '<div class="file-date">修改时间</div>';
  html += '<div>操作</div>';
  html += '</div>';
  `);

  // Rows
  js += block(String.raw`
  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    var isFolder = item.type === "folder";
    html += renderFileRow(item, isFolder, i);
  }
  `);

  js += '  html += \'</div>\';\n';
  js += '  main.innerHTML = html;\n';
  js += '  syncStickyOffset();\n';
  js += '}\n';

  js += block(String.raw`
function renderFileRow(item, isFolder, idx) {
  var icon = isFolder ? getFolderIcon(18) : getFileIcon(item.name, 18);
  var typeStr = isFolder ? "文件夹" : getFileTypeLabel(item.name);
  var sizeStr = isFolder ? "--" : formatSize(item.size);
  var dateStr = item.updated ? formatDate(item.updated) : "--";
  var name = escapeHtml(item.name);
  // 错峰入场序号：超过 12 行就都算第 12 行，避免大目录一行一行慢慢冒出来
  var wave = typeof idx === "number" ? Math.min(idx, 12) : 0;
  var ownerTag = (currentRole === "admin" && item.owner) ? ' <span style="font-size:11px;color:#484f58;">(' + escapeHtml(item.owner) + ')</span>' : "";
  var parentTag = item.parent ? ' <span class="row-parent">' + escapeHtml(item.parent === "/" ? "根目录" : item.parent) + '</span>' : "";
  `);

  // 行内不再内联 onclick/oncontextmenu：统一 data-key + 事件委托（防文件名 XSS）
  js += block(String.raw`
  var row = '<div class="file-row" data-key="' + escapeAttr(item.key) + '" data-type="' + (isFolder ? "folder" : "file") + '" style="--i:' + wave + '">';
  row += '<div class="file-name"><span class="icon">' + icon + '</span><a class="name-text js-open" href="#">' + name + '</a>' + ownerTag + parentTag + '</div>';
  row += '<div class="file-type">' + escapeHtml(typeStr) + '</div>';
  row += '<div class="file-size">' + sizeStr + '</div>';
  row += '<div class="file-date">' + dateStr + '</div>';
  row += renderActions(item, isFolder);
  row += '</div>';
  return row;
}
  `);

  js += 'function renderActions(item, isFolder) {\n';
  js += '  var encoded = encodeURIComponent(item.key);\n';
  js += '  var actions = \'<div class="file-actions">\';\n';
  // Mobile toggle
  js += '  actions += \'<button class="btn btn-outline btn-sm action-toggle" data-action="toggle-menu" title="更多">⋯</button>\';\n';
  js += '  actions += \'<div class="action-menu">\';\n';
  // 移动端行内 ⋯ 菜单聚合全部操作（桌面端行内仅露 下载/删除，其余走右键菜单）
  js += block(String.raw`
  if (isFolder) {
    actions += '<button class="btn btn-outline btn-sm m-only" data-action="open">' + menuIcon("open") + '打开</button>';
  } else {
    actions += '<a class="btn btn-outline btn-sm" href="' + withSrc("/api/file/" + encoded) + '" download data-size="' + (Number(item.size) || 0) + '" data-name="' + escapeAttr(item.name) + '">' + menuIcon("download") + '下载</a>';
    actions += '<button class="btn btn-outline btn-sm m-only" data-action="preview">' + menuIcon("preview") + '预览</button>';
  }
  `);
  // 重命名 / 移动（移动端 ⋯ 菜单内显示；桌面端走右键菜单）
  js += block(String.raw`
  if (canModify(item)) {
    actions += '<button class="btn btn-outline btn-sm m-only" data-action="rename">' + menuIcon("rename") + '重命名</button>';
    actions += '<button class="btn btn-outline btn-sm m-only" data-action="move">' + menuIcon("move") + '移动</button>';
  }
  `);
  // 删除：管理员可删全部；普通用户可删自己的文件
  js += block(String.raw`
  if (canDelete(item, isFolder)) {
    actions += '<button class="btn btn-outline btn-sm" data-action="delete" style="color:#f85149;border-color:#4a3030;">' + menuIcon("del") + '删除</button>';
  }
  actions += '</div>';
  actions += '</div>';
  return actions;
}
  `);

  js += block(String.raw`
function renderEmpty() {
  var main = document.getElementById("mainContent");
  main.innerHTML = '<div class="empty-state"><div class="empty-icon">' + getFolderIcon(48) + '</div><p>此目录为空</p><div class="sub">上传文件或创建文件夹开始使用</div></div>';
  playPageEnter(main);
}
  `);

  // ===== 搜索 =====
  js += block(String.raw`
var searchTimer = null;
var searchActive = false;
function getSearchQuery() {
  var el = document.getElementById("searchInput");
  return el ? el.value.trim() : "";
}
  `);
  // 只重置搜索 UI（不重新加载列表）：供 loadFiles 在导航时调用，避免递归
  js += block(String.raw`
function exitSearchMode() {
  searchActive = false;
  var el = document.getElementById("searchInput");
  if (el && el.value) el.value = "";
  var btn = document.getElementById("searchClearBtn");
  if (btn) btn.style.display = "none";
}
function clearSearch() {
  if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
  loadFiles(currentPrefix);
}
function onSearchInput() {
  var q = getSearchQuery();
  var btn = document.getElementById("searchClearBtn");
  if (btn) btn.style.display = q ? "block" : "none";
  if (searchTimer) clearTimeout(searchTimer);
  if (!q) { clearSearch(); return; }
  searchTimer = setTimeout(function() { runSearch(q); }, 300);
}
function runSearch(q) {
  searchActive = true;
  var main = document.getElementById("mainContent");
  main.innerHTML = '<div class="loading"><div class="spinner"></div><p style="margin-top:16px;">正在搜索...</p></div>';
  var bc = document.getElementById("breadcrumb");
  if (bc) bc.innerHTML = "搜索结果";
  apiFetch("/api/search?q=" + encodeURIComponent(q))
    .then(function(r) { return r.json(); })
    .then(function(data) {
      if (getSearchQuery() !== q) return;
      if (data.error) { main.innerHTML = '<div class="search-head">' + escapeHtml(data.error) + '</div>'; return; }
      renderSearchResults(data);
    })
    .catch(function(err) {
      main.innerHTML = '<div class="search-head">搜索失败：' + escapeHtml(err.message) + '</div>';
    });
}
function renderSearchResults(data) {
  var n = data.results.length;
  var head = '<div class="search-head"><span>「<strong>' + escapeHtml(data.query) + '</strong>」找到 ' + n + ' 个结果' + (data.truncated ? '（结果过多，已截断）' : '') + '</span><button class="btn btn-outline btn-sm" id="searchExitBtn">退出搜索</button></div>';
  if (n === 0) {
    document.getElementById("mainContent").innerHTML = head + '<div class="empty-state"><p>没有匹配的文件</p><div class="sub">试试只搜文件名的一部分，或用空格分隔多个关键词</div></div>';
  } else {
    renderFileList(data.results, head);
  }
  var exit = document.getElementById("searchExitBtn");
  if (exit) exit.addEventListener("click", clearSearch);
}

  `);

  // ===== Context Menu =====
  js += block(String.raw`
function showContextMenu(e, key, isFolder) {
  e.preventDefault();
  e.stopPropagation();
  var menu = document.getElementById("contextMenu");
  var encoded = encodeURIComponent(key);
  var item = findItem(key);
  ctxTarget = { key: key, isFolder: isFolder };
  var html = "";
  if (isFolder) {
    html += '<div class="menu-item" data-ctx="open">' + menuIcon("open") + '打开</div>';
  } else {
    html += '<a class="menu-item" href="' + withSrc("/api/file/" + encoded) + '" download data-size="' + (Number(item && item.size) || 0) + '" data-name="' + escapeAttr((item && item.name) || key) + '">' + menuIcon("download") + '下载</a>';
    html += '<button class="menu-item" data-ctx="preview">' + menuIcon("preview") + '预览</button>';
  }
  `);
  // 重命名 / 移动（管理员或文件所有者）
  js += block(String.raw`
  if (canModify(item)) {
    html += '<div class="divider"></div>';
    html += '<div class="menu-item" data-ctx="rename">' + menuIcon("rename") + '重命名</div>';
    html += '<div class="menu-item" data-ctx="move">' + menuIcon("move") + '移动到...</div>';
  }
  `);
  // 删除：管理员或文件所有者
  js += block(String.raw`
  if (canDelete(item, isFolder)) {
    html += '<div class="divider"></div>';
    html += '<div class="menu-item danger" data-ctx="delete">' + menuIcon("del") + '删除</div>';
  }
  `);

  js += '  menu.innerHTML = html;\n';
  js += '  menu.style.display = "block";\n';

  // Position menu
  js += block(String.raw`
  var mw = menu.offsetWidth || 180;
  var mh = menu.offsetHeight || 200;
  var x = e.clientX + 6;
  var y = e.clientY + 10;
  if (x + mw > window.innerWidth) x = Math.max(8, window.innerWidth - mw - 8);
  if (y + mh > window.innerHeight) y = Math.max(8, window.innerHeight - mh - 8);
  menu.style.left = x + "px";
  menu.style.top = y + "px";
}
  `);

  js += block(String.raw`
function hideContextMenu() {
  document.getElementById("contextMenu").style.display = "none";
}

  `);
  // 全局关闭右键菜单：点击/右键别处、按 Esc、滚动、窗口尺寸变化都应关闭。
  // 之前只在菜单自身被点击时关闭，导致"点文件区菜单不消失"（吸顶区能关是因为它会触发重渲染）。
  js += block(String.raw`
function setupContextMenuDismiss() {
  var menu = document.getElementById("contextMenu");
  document.addEventListener("click", function(e) {
    if (menu.style.display !== "block") return;
  `);
  js += '    if (e.target.closest("#contextMenu")) return;\n';   // 菜单内部点击由菜单自己的处理器负责
  js += '    hideContextMenu();\n';
  js += '  }, true);\n';                                            // 捕获阶段：先于其它委托处理器执行
  js += block(String.raw`
  document.addEventListener("contextmenu", function(e) {
    if (!e.target.closest(".file-row")) hideContextMenu();
  }, true);
  document.addEventListener("keydown", function(e) {
    if (e.key === "Escape") hideContextMenu();
  });
  // 滚动或尺寸变化后菜单位置会失效，直接关闭
  window.addEventListener("scroll", function() { hideContextMenu(); }, true);
  window.addEventListener("resize", function() { hideContextMenu(); });
}
  `);

  // ===== Modals =====
  js += block(String.raw`
function showNewFolderModal() {
  openModalOverlay(document.getElementById("newFolderModal"));
  document.getElementById("newFolderInput").value = "";
  setTimeout(function() { document.getElementById("newFolderInput").focus(); }, 100);
}
  `);

  js += 'function hideNewFolderModal() {\n';
  js += '  closeModalOverlay(document.getElementById("newFolderModal"));\n';
  js += '}\n';

  js += 'function hideDeleteModal() {\n';
  js += '  closeModalOverlay(document.getElementById("deleteModal"));\n';
  js += '}\n';

  js += 'function confirmDelete() {\n';
  js += '  hideDeleteModal();\n';
  js += '}\n';

  // ===== Toast =====
  js += block(String.raw`
function showToast(msg, type) {
  type = type || "info";
  var container = document.getElementById("toastContainer");
  var toast = document.createElement("div");
  toast.className = "toast " + type;
  toast.textContent = msg;
  container.appendChild(toast);
  setTimeout(function() {
    toast.classList.add("leaving");
    setTimeout(function() { toast.remove(); }, 200);
  }, 3500);
}
  `);

  // ===== Utilities =====
  js += block(String.raw`
function escapeHtml(str) {
  var div = document.createElement("div");
  div.textContent = str;
  return div.innerHTML;
}
  `);

  js += 'function escapeJs(str) {\n';
  js += '  return str.replace(/\\\\/g, \'\\\\\\\\\').replace(/\'/g, "\\\\\'").replace(/"/g, \'\\\\\"\');\n';
  js += '}\n';

  js += 'function escapeAttr(str) {\n';
  js += '  return str.replace(/&/g, \'&amp;\').replace(/"/g, \'&quot;\').replace(/</g, \'&lt;\').replace(/>/g, \'&gt;\');\n';
  js += '}\n';

  js += block(String.raw`
function reducedMotion() {
  return !!(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
}

// 换内容后播一次入场动画（先摘类再触发，保证每次都能重播）
function playPageEnter(el) {
  if (!el) return;
  el.classList.remove("page-enter");
  void el.offsetWidth;
  el.classList.add("page-enter");
}

// 存储用量的数字滚动：0 → 4.9 KB，或上次值 → 新值
function animateStorageCount(toBytes, limitText, restart) {
  var txt = document.getElementById("storageText");
  if (!txt || barMode !== "storage") return;
  var cur = txt.querySelector(".rt-cur") || txt;
  var to = Number(toBytes) || 0;
  // restart：手动刷新 / 切换存储源时从 0 重新滚一遍（否则数值没变就一动不动）
  var from = restart ? 0 : (storageShownBytes < 0 ? 0 : storageShownBytes);
  var label = function(v) { return formatSize(v) + " / " + limitText; };
  if (reducedMotion() || (from === to && !restart)) {
    storageShownBytes = to;
    cur.textContent = label(to);
    txt._rollText = label(to);
    return;
  }
  var start = performance.now();
  var dur = 700;
  function step(now) {
    var t = Math.min(1, (now - start) / dur);
    var e = 1 - Math.pow(1 - t, 3); // easeOutCubic
    cur.textContent = label(from + (to - from) * e);
    txt._rollText = cur.textContent;
    if (t < 1) {
      requestAnimationFrame(step);
    } else {
      storageShownBytes = to;
      cur.textContent = label(to);
      txt._rollText = label(to);
    }
  }
  requestAnimationFrame(step);
}

function formatSize(bytes) {
  if (bytes === 0 || bytes === null || bytes === undefined) return "0 B";
  var units = ["B", "KB", "MB", "GB", "TB"];
  var i = Math.floor(Math.log(bytes) / Math.log(1024));
  i = Math.min(i, units.length - 1);
  return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + " " + units[i];
}
  `);

  js += block(String.raw`
function formatDate(dateStr) {
  if (!dateStr) return "--";
  var d = new Date(dateStr);
  var now = new Date();
  var diff = now - d;
  if (diff < 60000) return "刚刚";
  if (diff < 3600000) return Math.floor(diff / 60000) + " 分钟前";
  if (diff < 86400000) return Math.floor(diff / 3600000) + " 小时前";
  if (diff < 604800000) return Math.floor(diff / 86400000) + " 天前";
  return d.getFullYear() + "-" + pad(d.getMonth()+1) + "-" + pad(d.getDate()) + " " + pad(d.getHours()) + ":" + pad(d.getMinutes());
}
  `);

  js += 'function pad(n) { return n < 10 ? "0" + n : n; }\n';

  // 统一的 feather 线条图标集（24 视图框 / stroke=currentColor / 描边 2）
  // 全部单色描边，保证同一列表里多种类型混排时视觉重量一致
  // 图标名 -> 路径，file / fileText 用于文档类，sheet / slides 区分表格与演示文稿
  js += block(String.raw`
var FILE_ICON_PATHS = {
  folder: "<path d=\"M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z\"/>",
  file: "<path d=\"M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z\"/><polyline points=\"13 2 13 9 20 9\"/>",
  fileText: "<path d=\"M13 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9z\"/><polyline points=\"13 2 13 9 20 9\"/><line x1=\"16\" y1=\"13\" x2=\"8\" y2=\"13\"/><line x1=\"16\" y1=\"17\" x2=\"8\" y2=\"17\"/>",
  sheet: "<rect x=\"3\" y=\"3\" width=\"18\" height=\"18\" rx=\"2\"/><line x1=\"3\" y1=\"9\" x2=\"21\" y2=\"9\"/><line x1=\"3\" y1=\"15\" x2=\"21\" y2=\"15\"/><line x1=\"9\" y1=\"3\" x2=\"9\" y2=\"21\"/><line x1=\"15\" y1=\"3\" x2=\"15\" y2=\"21\"/>",
  slides: "<rect x=\"2\" y=\"3\" width=\"20\" height=\"14\" rx=\"2\" ry=\"2\"/><line x1=\"8\" y1=\"21\" x2=\"16\" y2=\"21\"/><line x1=\"12\" y1=\"17\" x2=\"12\" y2=\"21\"/>",
  image: "<rect x=\"3\" y=\"3\" width=\"18\" height=\"18\" rx=\"2\" ry=\"2\"/><circle cx=\"8.5\" cy=\"8.5\" r=\"1.5\"/><polyline points=\"21 15 16 10 5 21\"/>",
  video: "<polygon points=\"23 7 16 12 23 17 23 7\"/><rect x=\"1\" y=\"5\" width=\"15\" height=\"14\" rx=\"2\" ry=\"2\"/>",
  audio: "<path d=\"M9 18V5l12-2v13\"/><circle cx=\"6\" cy=\"18\" r=\"3\"/><circle cx=\"18\" cy=\"16\" r=\"3\"/>",
  archive: "<polyline points=\"21 8 21 21 3 21 3 8\"/><rect x=\"1\" y=\"3\" width=\"22\" height=\"5\"/><line x1=\"10\" y1=\"12\" x2=\"14\" y2=\"12\"/>",
  code: "<polyline points=\"16 18 22 12 16 6\"/><polyline points=\"8 6 2 12 8 18\"/>"
};

function fileIconSvg(iconName, size) {
  var paths = FILE_ICON_PATHS[iconName] || FILE_ICON_PATHS.file;
  var s = size || 18;
  return '<svg width="' + s + '" height="' + s + '" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + paths + '</svg>';
}

var FILE_EXT_ICONS = {
  pdf: "file",
  doc: "fileText", docx: "fileText", rtf: "fileText", odt: "fileText", md: "fileText", txt: "fileText", log: "fileText",
  xls: "sheet", xlsx: "sheet", csv: "sheet",
  ppt: "slides", pptx: "slides",
  jpg: "image", jpeg: "image", png: "image", gif: "image", svg: "image", webp: "image", bmp: "image", ico: "image", tiff: "image", heic: "image",
  mp4: "video", mov: "video", avi: "video", mkv: "video", webm: "video", flv: "video", m4v: "video",
  mp3: "audio", wav: "audio", flac: "audio", aac: "audio", ogg: "audio", m4a: "audio", opus: "audio",
  zip: "archive", rar: "archive", tar: "archive", gz: "archive", "7z": "archive", bz2: "archive", xz: "archive",
  js: "code", mjs: "code", ts: "code", py: "code", html: "code", css: "code", json: "code", xml: "code", yml: "code", yaml: "code", toml: "code", java: "code", c: "code", cpp: "code", go: "code", rs: "code", sh: "code", sql: "code"
};

function getFileIcon(name, size) {
  var ext = (String(name).split(".").pop() || "").toLowerCase();
  return fileIconSvg(FILE_EXT_ICONS[ext] || "file", size || 18);
}
function getFolderIcon(size) {
  return fileIconSvg("folder", size || 18);
}

function getFileTypeLabel(name) {
  var ext = (name.split(".").pop() || "").toLowerCase();
  var labels = {
    pdf: "PDF文档", doc: "Word文档", docx: "Word文档",
    xls: "Excel表格", xlsx: "Excel表格",
    ppt: "PPT演示文稿", pptx: "PPT演示文稿",
    jpg: "JPEG图片", jpeg: "JPEG图片", png: "PNG图片", gif: "GIF动图", svg: "SVG矢量图", webp: "WebP图片", bmp: "BMP图片",
    mp4: "MP4视频", mov: "MOV视频", avi: "AVI视频", mkv: "MKV视频", webm: "WebM视频",
    mp3: "MP3音频", wav: "WAV音频", flac: "FLAC无损", aac: "AAC音频", ogg: "OGG音频",
    zip: "ZIP压缩包", rar: "RAR压缩包", tar: "TAR归档", gz: "GZ压缩", "7z": "7Z压缩包",
    js: "JavaScript", ts: "TypeScript", py: "Python脚本", html: "HTML网页", css: "CSS样式", json: "JSON数据", xml: "XML数据",
    txt: "文本文件", md: "Markdown", log: "日志文件"
  };
  return labels[ext] || ext.toUpperCase() + "文件";
}
  `);

  return js;
}
