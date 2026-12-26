// Fireank Drive — 外观：主题色 / 标题 / 站点图标 / favicon
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { jsonResponse } from './util.js';
import { db } from './db.js';

// 保存外观（主题色 / 标题）：只接受合法的 #rrggbb 与受控长度的文本
export async function handleSaveAppearance(request, env) {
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
  // 显示模式：default = 现状深色主题；glass = 全局毛玻璃。老调用没带这个字段时保持当前值。
  let displayMode = cur.displayMode || 'default';
  if (body.displayMode !== undefined && body.displayMode !== null && body.displayMode !== '') {
    if (body.displayMode !== 'default' && body.displayMode !== 'glass') return jsonResponse({ error: '显示模式无效' }, 400);
    displayMode = body.displayMode;
  }
  // 玻璃厚度（0–100，整数，越大越厚实）：缺省保留当前值；旧数据没有这个字段时回退默认 50
  let glassThickness = normalizeGlassThickness(cur.glassThickness);
  if (glassThickness === null) glassThickness = DEFAULT_APPEARANCE.glassThickness;
  if (body.glassThickness !== undefined && body.glassThickness !== null && body.glassThickness !== '') {
    const gt = Number(body.glassThickness);
    if (!Number.isInteger(gt) || gt < 0 || gt > 100) return jsonResponse({ error: '玻璃厚度必须是 0–100 的整数' }, 400);
    glassThickness = gt;
  }
  // 通知样式：default = 原来的右上角 Toast；island = 顶部居中的岛型通知。老调用没带字段时保持当前值。
  let notificationStyle = cur.notificationStyle === 'island' ? 'island' : 'default';
  if (body.notificationStyle !== undefined && body.notificationStyle !== null && body.notificationStyle !== '') {
    if (body.notificationStyle !== 'default' && body.notificationStyle !== 'island') return jsonResponse({ error: '通知样式无效' }, 400);
    notificationStyle = body.notificationStyle;
  }
  const next = { accent: accent, title: title, subtitle: subtitle, icon: cur.icon || '', displayMode: displayMode, glassThickness: glassThickness, notificationStyle: notificationStyle };
  await saveAppearance(env, next);
  return jsonResponse({ success: true, appearance: next }, 200, { 'Cache-Control': 'no-store' });
}

// 显示模式 / 玻璃厚度 / 通知样式的即时保存（设置里点一下、拖一下就生效，不用再点「保存」）。
// 只改这几个字段，其它外观（主题色 / 标题 / 图标）原样保留，所以不会覆盖正在编辑但还没保存的内容。
export async function handleSaveAppearancePrefs(request, env) {
  let body = {};
  try { body = (await request.json()) || {}; } catch (e) {
    return jsonResponse({ error: '请求格式错误' }, 400);
  }
  if (body.displayMode === undefined && body.glassThickness === undefined && body.notificationStyle === undefined) {
    return jsonResponse({ error: '没有需要保存的显示设置' }, 400);
  }
  const cur = await loadAppearance(env);
  let displayMode = cur.displayMode || 'default';
  if (body.displayMode !== undefined) {
    if (body.displayMode !== 'default' && body.displayMode !== 'glass') return jsonResponse({ error: '显示模式无效' }, 400);
    displayMode = body.displayMode;
  }
  let glassThickness = normalizeGlassThickness(cur.glassThickness);
  if (glassThickness === null) glassThickness = DEFAULT_APPEARANCE.glassThickness;
  if (body.glassThickness !== undefined) {
    const gt = Number(body.glassThickness);
    if (!Number.isInteger(gt) || gt < 0 || gt > 100) return jsonResponse({ error: '玻璃厚度必须是 0–100 的整数' }, 400);
    glassThickness = gt;
  }
  let notificationStyle = cur.notificationStyle === 'island' ? 'island' : 'default';
  if (body.notificationStyle !== undefined) {
    if (body.notificationStyle !== 'default' && body.notificationStyle !== 'island') return jsonResponse({ error: '通知样式无效' }, 400);
    notificationStyle = body.notificationStyle;
  }
  const next = { accent: cur.accent, title: cur.title, subtitle: cur.subtitle, icon: cur.icon || '', displayMode: displayMode, glassThickness: glassThickness, notificationStyle: notificationStyle };
  await saveAppearance(env, next);
  return jsonResponse({ success: true, appearance: next }, 200, { 'Cache-Control': 'no-store' });
}

// ============ 站点图标（外观的一部分）============
// 图片字节存 R2 的 _settings/site-icon；appearance.icon 只存一个版本号，用来拼 ?v= 做缓存失效。
export const SITE_ICON_KEY = '_settings/site-icon';

export const SITE_ICON_MAX_BYTES = 1024 * 1024;

export async function handleUploadSiteIcon(request, env) {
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
  await saveAppearance(env, { accent: cur.accent, title: cur.title, subtitle: cur.subtitle, icon: version, displayMode: cur.displayMode || 'default', glassThickness: cur.glassThickness, notificationStyle: cur.notificationStyle === 'island' ? 'island' : 'default' });
  return jsonResponse({ success: true, icon: version, iconUrl: '/favicon?v=' + encodeURIComponent(version) }, 200, { 'Cache-Control': 'no-store' });
}

export async function handleDeleteSiteIcon(env) {
  try {
    if (env.MY_BUCKET) await env.MY_BUCKET.delete(SITE_ICON_KEY);
  } catch (e) { /* 桶里本来就没有也无所谓 */ }
  const cur = await loadAppearance(env);
  await saveAppearance(env, { accent: cur.accent, title: cur.title, subtitle: cur.subtitle, icon: '', displayMode: cur.displayMode || 'default', glassThickness: cur.glassThickness, notificationStyle: cur.notificationStyle === 'island' ? 'island' : 'default' });
  return jsonResponse({ success: true, iconUrl: '/favicon' }, 200, { 'Cache-Control': 'no-store' });
}

// 公开路由：没上传过就吐跟随主题色的默认 SVG；上传过就直接吐 R2 里的字节
export async function serveFavicon(request, env) {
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

// ===== 外观（主题色 / 标题）：存 D1 settings 的 appearance 行 =====
// 这些值要出现在未登录的登录页上，所以直接烘进服务端渲染的 HTML；
// 缓存按外观内容做 key，改了外观自然失效，不用手工清缓存。
export const DEFAULT_APPEARANCE = { accent: '#f5923e', title: 'Fireank Drive', subtitle: 'powered by Fireank', icon: '', displayMode: 'default', glassThickness: 50, notificationStyle: 'default' };

// 没上传自定义图标时用的默认 logo（顶栏 / 登录页 / favicon 共用同一个形状）
export const DEFAULT_LOGO_SVG = '<svg viewBox="0 0 24 24"><path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2z"/></svg>';

// 默认 favicon：跟主题色走。accent 已经过 /^#[0-9a-f]{6}$/ 校验，直接拼进 fill 是安全的
export function defaultFaviconSvg(accent) {
  return '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" width="64" height="64">' +
    '<rect width="24" height="24" rx="5" fill="#121212"/>' +
    '<path d="M20 6h-8l-2-2H4c-1.1 0-2 .9-2 2v12c0 1.1.9 2 2 2h16c1.1 0 2-.9 2-2V8c0-1.1-.9-2-2-2z" fill="' + accent + '"/>' +
    '</svg>';
}

// 服务端转义：外观标题会嵌进 <title> 与文本节点，转 & < > 就够
export function escapeHtmlServer(str) {
  return String(str == null ? '' : str).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function normalizeAccent(v) {
  const s = String(v || '').trim();
  return /^#[0-9a-fA-F]{6}$/.test(s) ? s.toLowerCase() : '';
}

// 玻璃厚度：0–100 的整数；非法/缺失返回 null，由调用方决定回退默认还是 400。
export function normalizeGlassThickness(v) {
  if (v === undefined || v === null || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0 || n > 100) return null;
  return n;
}

// 提亮主色（hover / 上传态用），自己算比 color-mix 兼容性好
export function lightenHex(hex, pct) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (c) => Math.round(c + (255 - c) * pct);
  return '#' + [mix((n >> 16) & 255), mix((n >> 8) & 255), mix(n & 255)]
    .map((x) => x.toString(16).padStart(2, '0')).join('');
}

// 压暗一档（主按钮 hover / active 用）
export function darkenHex(hex, pct) {
  const n = parseInt(hex.slice(1), 16);
  const mix = (c) => Math.round(c * (1 - pct));
  return '#' + [mix((n >> 16) & 255), mix((n >> 8) & 255), mix(n & 255)]
    .map((x) => x.toString(16).padStart(2, '0')).join('');
}

export function accentRgb(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255].join(',');
}

export async function loadAppearance(env) {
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
      icon: typeof raw.icon === 'string' ? raw.icon.slice(0, 40) : '',
      // 显示模式：default = 原有深色主题；glass = 全局毛玻璃模式
      displayMode: raw.displayMode === 'glass' ? 'glass' : 'default',
      // 通知样式：default = 原来的右上角 Toast；island = 顶部居中的岛型通知
      notificationStyle: raw.notificationStyle === 'island' ? 'island' : 'default',
      // 玻璃厚度（0–100）：越大越厚实；旧数据没有就默认 50
      glassThickness: (function() {
        const gt = normalizeGlassThickness(raw.glassThickness);
        return gt === null ? def.glassThickness : gt;
      })()
    };
  } catch (e) {
    return def;
  }
}

export async function saveAppearance(env, next) {
  const database = await db(env);
  await database.prepare(
    "INSERT INTO settings (key, value) VALUES ('appearance', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(JSON.stringify(next)).run();
}
