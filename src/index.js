// Fireank Drive — 应用入口：export default { fetch } 与顺序敏感的路由分发
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { corsResponse, jsonResponse } from './util.js';
import { handleGenerateAdminHash, getSession, handleLogin, handleLogout, handleAuthCheck } from './auth.js';
import { handlePasskeyRegisterBegin, handlePasskeyRegisterFinish, handlePasskeyLoginBegin, handlePasskeyLoginFinish, handleListPasskeys, handleDeletePasskey } from './passkey.js';
import { handleStorageUsage } from './storage.js';
import { handlePublicFileInfo, handlePublicDownload, handleListFiles, handleSearchFiles, handleUpload, handleMultipartInit, handleMultipartPart, handleMultipartStatus, handleMultipartComplete, handleMultipartAbort, handleDownload, handleDelete, handleFileInfo, handleMkdir, handleMove, handleDeliverFile } from './files.js';
import { handleCreateShare, handleListShares, handleDeleteShareApi, handleShareUnlock, handleShareInfo, handleShareDownload } from './shares.js';
import { handleCreateRequest, handleListRequests, handleDeleteRequestApi, handleRequestInfo, handleRequestUpload } from './requests.js';
import { handleListUsers, handleAddUser, handleDeleteUser, handleAdminListFiles, handleAdminPublishFile, handleGetSettings, handleSaveStorage, handleTestStorage } from './admin.js';
import { handleSaveAppearance, handleSaveAppearancePrefs, handleUploadSiteIcon, handleDeleteSiteIcon, serveFavicon } from './appearance.js';
import { handleWebdav, resolveWebdavRoute, handleSaveWebdav } from './webdav.js';
import { handleTransferCreate, handleTransferJoin, handleTransferSignal, handleTransferPoll, handleTransferWs, handleTransferPresence, handleTransferInvite } from './transfer.js';
import { servePage } from './pages.js';

// Durable Object 类必须从入口模块导出（wrangler.jsonc 里用 durable_objects.bindings 绑定；不绑定也能跑，会退回 D1 信令）
export { TransferRoom } from './transfer.js';

/**
 * R2 Cloud Drive — Cloudflare Workers + R2 网盘（带登录鉴权）
 * 
 * 部署方式：wrangler deploy（wrangler.jsonc 的 main 指向 src/index.js）；
 *           或在 Cloudflare Dashboard 的 Worker 编辑器上传 src/ 下所有 .js（入口 src/index.js）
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

    try {
      // === WebDAV：路径在「设置 → WebDAV」里可自定义且需手动启用 ===
      // 先解析设置才知道 OPTIONS 是不是 WebDAV 的（它要回 DAV / Allow 头，不能被 CORS 预检吞掉）。
      // 首页与 /api 不查设置（不可能是 WebDAV 路径），避免给每个 API 请求多加一次 D1。
      const davRoute = (path !== '/' && !path.startsWith('/api/')) ? await resolveWebdavRoute(env, path) : null;

      // CORS 预检请求（WebDAV 路径除外）
      if (method === 'OPTIONS' && !davRoute) {
        return corsResponse(null);
      }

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

      // 设备互传（P2P）信令：公开接口，凭房间码 + 房间令牌鉴权（不要求登录）。
      // 绑了 Durable Object 用 DO WebSocket 实时转发；没绑就走 D1 轮询（transfer_signals 表）。
      if (path === '/api/transfer/room' && method === 'POST') {
        return await handleTransferCreate(request, env);
      }
      if (path.startsWith('/api/transfer/room/') && path.endsWith('/join') && method === 'POST') {
        return await handleTransferJoin(request, env, path);
      }
      if (path.startsWith('/api/transfer/room/') && path.endsWith('/signal') && method === 'POST') {
        return await handleTransferSignal(request, env, path);
      }
      if (path.startsWith('/api/transfer/room/') && path.endsWith('/poll') && method === 'GET') {
        return await handleTransferPoll(request, env, path);
      }
      if (path === '/api/transfer/ws' && method === 'GET') {
        return await handleTransferWs(request, env);
      }
      // 附近设备自动发现：互传落地页心跳 + 点「连接」时投递邀请（都只限同一网络组）
      if (path === '/api/transfer/presence' && method === 'POST') {
        return await handleTransferPresence(request, env);
      }
      if (path === '/api/transfer/presence/invite' && method === 'POST') {
        return await handleTransferInvite(request, env);
      }

      // === WebDAV：自带 Basic 鉴权，必须排在页面兜底之前 ===
      if (davRoute) return await handleWebdav(request, env, path, davRoute);
      // 未启用（或链接已被改走）时，旧的默认 /dav 给明确 404，而不是 SPA 页面
      if (path === '/dav' || path.startsWith('/dav/')) {
        return new Response('WebDAV 未启用：请在网盘的「设置 → WebDAV」里开启。', {
          status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' }
        });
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
      if (path === '/api/admin/appearance/prefs' && method === 'POST') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleSaveAppearancePrefs(request, env);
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
      if (path === '/api/admin/settings/webdav' && method === 'POST') {
        if (session.role !== 'admin') return jsonResponse({ error: '需要管理员权限' }, 403);
        return await handleSaveWebdav(request, env);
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

      // 跨源投递（管理员）：服务端直接把文件复制/移动到另一个存储源，不经过用户设备
      if (path === '/api/file/deliver' && method === 'POST') {
        return await handleDeliverFile(request, env, session);
      }

      // === 默认：返回前端页面 ===
      return await servePage(env);
    } catch (err) {
      return jsonResponse({ error: err.message || 'Internal error' }, 500);
    }
  }
};
