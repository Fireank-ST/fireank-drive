// Fireank Drive — 通用工具：BUILD / 内部 key 过滤 / HTTP 响应与 cookie / 文件名清洗 / 格式化 / 自定义链接 id
// 模块约定见 AGENTS.md；入口是 src/index.js。

// ============ 内部前缀过滤 ============
export const INTERNAL_PREFIXES = ['_users/', '_shares/', '_requests/', '_attempts/', '_settings/', '_files_meta.json', '_storage_meta.json'];

// 单个文件请求链接的累计上传总量上限（1024 进制，与项目其它阈值口径一致）
export const REQUEST_MAX_BYTES = 750 * 1024 * 1024;

// 构建标识：每次改动 src/ 后更新，用于确认浏览器加载的是哪个版本
export const BUILD = '2026-12-13.27';

export function isInternalKey(key) {
  for (let i = 0; i < INTERNAL_PREFIXES.length; i++) {
    if (key.startsWith(INTERNAL_PREFIXES[i])) return true;
  }
  return false;
}

// ============ CORS / 响应工具 ============
export function corsResponse(body, status) {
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

export function jsonResponse(data, status, extraHeaders) {
  return new Response(JSON.stringify(data), {
    status: status || 200,
    headers: Object.assign({
      'Content-Type': 'application/json; charset=utf-8',
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Credentials': 'true'
    }, extraHeaders || {})
  });
}

export function setSessionCookie(response, token) {
  response.headers.set('Set-Cookie',
    'r2_session=' + token +
    '; HttpOnly; SameSite=Lax; Path=/; Max-Age=604800'  // 7 days
  );
}

export function clearSessionCookie(response) {
  response.headers.set('Set-Cookie',
    'r2_session=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0'
  );
}

// 自定义链接（/s/<id>、/r/<id> 里的那段）：
// 只允许 URL 安全字符，长度 3–64；返回 { id } 或 { error }。
// 不允许出现 "/"——客户端路由是按 pathname 前缀截取的，带斜杠会解析错。
export const RESERVED_LINK_IDS = ['api', 's', 'r', 'dav', 'admin', 'login', 'logout', 'static', 'media', 'new', 'edit', 'delete'];

export function normalizeCustomId(raw) {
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

// 上传 / 新建目录落盘用的文件名清洗：
//   - 只清掉会闭合 HTML 属性 / 标签的 " < > 与控制字符
//   - **保留 / 与前导点**：/ 是现有约定（API 上传可以用 name 里的 / 直接建子目录，
//     测试也靠这个铺数据），前导点让 .env / .gitignore 这类文件名不被改名
// 为什么必须做：文件名会进 _files_meta.json，再被管理端表格拼进 title="..." 属性；
// 浏览器 FormData 把文件名里的 " 序列化成 %22，multipart 解析时又还原成 "，
// 所以「文件名含双引号」这条路真的走得通（测试见 test/test.mjs 的「文件名清洗」组）。
export function sanitizeFileName(name) {
  const cleaned = String(name || '')
    .replace(/["<>]/g, '_')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();
  if (cleaned === '.' || cleaned === '..') return '';
  return cleaned;
}

// 清理用户输入为安全的单个路径段（防路径穿越/内部前缀）
export function sanitizeSegment(s) {
  const cleaned = String(s || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 100);
  return cleaned || 'file';
}

// 从 Cookie 头里取指定 cookie（分享通行证用）
export function readCookie(request, name) {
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

export function formatBytes(bytes) {
  if (bytes === 0 || bytes === null || bytes === undefined) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
  return (bytes / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1) + ' ' + units[i];
}
