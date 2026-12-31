// Fireank Drive — 设备互传（P2P）信令：房间管理 / WebRTC 握手消息转发
// 传输本身走 WebRTC DataChannel（浏览器到浏览器直连，文件字节不经过 Worker）；
// 这里只负责“找房间”和交换 SDP / ICE 候选：
//   - 绑定了 Durable Object（env.TRANSFER_ROOM，class TransferRoom）→ 用 DO WebSocket 实时中继；
//   - 没绑定（或 WebSocket 建立失败）→ 退回 D1 轮询（transfer_signals 表）。
// 房间与信令数据都在 D1（transfer_rooms / transfer_signals），与是否绑定 DO 无关。
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { db } from './db.js';
import { jsonResponse } from './util.js';
import { timingSafeEqualStr } from './crypto.js';
import { checkLocked, recordFail, clientIp } from './auth.js';

// 房间有效期（从创建开始算）：够完成一次「出示传输码 → 另一台设备加入 → 建立连接」
export const TRANSFER_ROOM_TTL_MS = 10 * 60 * 1000;
// 6 位传输码，去掉容易看混的 I / L / O / 0 / 1
export const TRANSFER_CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
export const TRANSFER_CODE_LEN = 6;
// 同时存在的房间上限（防滥用；正常自建网盘远用不到）
export const TRANSFER_MAX_ROOMS = 200;
// 单个房间最多保留的信令条数（SDP + 若干 ICE 候选通常 < 40）
export const TRANSFER_MAX_SIGNALS = 400;
// 单条信令 JSON 的最大长度（字符数）；SDP 一般只有 1–2 KB
export const TRANSFER_SIGNAL_MAX_CHARS = 16 * 1024;
export const TRANSFER_POLL_MAX = 100;
// 加入失败限速（按 IP，照抄登录 / 提取码那套 attempts 计数）
export const TRANSFER_JOIN_MAX_FAILS = 20;
export const TRANSFER_JOIN_LOCK_MS = 10 * 60 * 1000;

function randomTransferCode() {
  const n = TRANSFER_CODE_ALPHABET.length;
  const limit = 256 - (256 % n);                 // 拒绝采样，避免取模偏差
  let out = '';
  const buf = new Uint8Array(TRANSFER_CODE_LEN * 2);
  while (out.length < TRANSFER_CODE_LEN) {
    crypto.getRandomValues(buf);
    for (let i = 0; i < buf.length && out.length < TRANSFER_CODE_LEN; i++) {
      if (buf[i] < limit) out += TRANSFER_CODE_ALPHABET[buf[i] % n];
    }
  }
  return out;
}

function randomToken() {
  const b = crypto.getRandomValues(new Uint8Array(24));
  let s = '';
  for (let i = 0; i < b.length; i++) s += b[i].toString(16).padStart(2, '0');
  return s;
}

// 传输码归一化：大写 + 去掉分隔符/空白，长度必须为 6 且字符都在字母表里；不合法返回 ''
export function normalizeTransferCode(raw) {
  const s = String(raw == null ? '' : raw).toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (s.length !== TRANSFER_CODE_LEN) return '';
  for (let i = 0; i < s.length; i++) {
    if (TRANSFER_CODE_ALPHABET.indexOf(s[i]) < 0) return '';
  }
  return s;
}

// 有 Durable Object 绑定就走 DO WebSocket；没有就退回 D1 轮询（不强制绑定）
export function transferSignalingMode(env) {
  return (env && env.TRANSFER_ROOM && typeof env.TRANSFER_ROOM.get === 'function') ? 'do' : 'd1';
}

// 从 /api/transfer/room/<code>/<suffix> 里取 code；格式不对返回 ''
function transferCodeFromPath(path, suffix) {
  const prefix = '/api/transfer/room/';
  if (!path.startsWith(prefix) || !path.endsWith(suffix)) return '';
  const raw = path.slice(prefix.length, path.length - suffix.length);
  if (!raw || raw.indexOf('/') >= 0) return '';
  return normalizeTransferCode(raw);
}

async function pruneExpiredTransfers(database, now) {
  try {
    const expired = await database.prepare('SELECT code FROM transfer_rooms WHERE expires_at <= ?').bind(now).all();
    const rows = expired.results || [];
    for (let i = 0; i < rows.length; i++) {
      await database.prepare('DELETE FROM transfer_signals WHERE code = ?').bind(rows[i].code).run();
    }
    if (rows.length) await database.prepare('DELETE FROM transfer_rooms WHERE expires_at <= ?').bind(now).run();
  } catch (e) { /* 清理失败不影响创建房间 */ }
}

async function removeTransferSignals(database, code) {
  try { await database.prepare('DELETE FROM transfer_signals WHERE code = ?').bind(code).run(); } catch (e) { /* ignore */ }
}

// 校验房间是否存在且未过期；返回 { room } 或 { error, status }
async function loadLiveTransferRoom(database, code, now) {
  const room = await database.prepare('SELECT * FROM transfer_rooms WHERE code = ?').bind(code).first();
  if (!room || Number(room.expires_at) <= now) {
    if (room) { await removeTransferSignals(database, code); await database.prepare('DELETE FROM transfer_rooms WHERE code = ?').bind(code).run(); }
    return { error: '房间不存在或已过期', code: 'ROOM_NOT_FOUND', status: 404 };
  }
  return { room: room };
}

// 校验房间令牌，返回发送方角色（'host' | 'guest'）或 ''
function transferRoleByToken(room, token) {
  if (!token || !room) return '';
  if (room.host_token && timingSafeEqualStr(token, room.host_token)) return 'host';
  if (Number(room.guest_joined) && room.guest_token && timingSafeEqualStr(token, room.guest_token)) return 'guest';
  return '';
}

// POST /api/transfer/room —— 创建传输房间（公开，不要求登录）
export async function handleTransferCreate(request, env) {
  const database = await db(env);
  const now = Date.now();
  await pruneExpiredTransfers(database, now);
  try {
    const countRow = await database.prepare('SELECT COUNT(*) AS n FROM transfer_rooms WHERE expires_at > ?').bind(now).first();
    if (countRow && Number(countRow.n) >= TRANSFER_MAX_ROOMS) {
      return jsonResponse({ error: '当前传输房间过多，请稍后再试', code: 'TOO_MANY_ROOMS' }, 429);
    }
  } catch (e) { /* 计数失败就不拦 */ }
  let code = '';
  for (let attempt = 0; attempt < 6; attempt++) {
    const c = randomTransferCode();
    const exists = await database.prepare('SELECT 1 AS x FROM transfer_rooms WHERE code = ?').bind(c).first();
    if (!exists) { code = c; break; }
  }
  if (!code) return jsonResponse({ error: '创建房间失败，请重试' }, 503);
  const hostToken = randomToken();
  const guestToken = randomToken();
  const expiresAt = now + TRANSFER_ROOM_TTL_MS;
  await database.prepare('INSERT INTO transfer_rooms (code, host_token, guest_token, guest_joined, created_at, expires_at) VALUES (?, ?, ?, 0, ?, ?)')
    .bind(code, hostToken, guestToken, now, expiresAt).run();
  return jsonResponse({
    success: true,
    code: code,
    role: 'host',
    token: hostToken,
    expiresAt: expiresAt,
    ttlMs: TRANSFER_ROOM_TTL_MS,
    signaling: transferSignalingMode(env)
  });
}

// POST /api/transfer/room/<code>/join —— 第二台设备加入房间，领取 guest 令牌
// body 可带 { token } 用于刷新页面后恢复原会话（host / guest 都可以凭已持有的令牌重新取回角色）
export async function handleTransferJoin(request, env, path) {
  const code = transferCodeFromPath(path, '/join');
  if (!code) return jsonResponse({ error: '传输码不合法', code: 'BAD_CODE' }, 400);
  const ip = clientIp(request);
  const lockKey = '_attempts/transfer-join-ip-' + ip;
  const locked = await checkLocked(env, [lockKey]);
  if (locked.locked) {
    return jsonResponse({ error: '尝试过于频繁，请稍后再试', code: 'TOO_MANY_ATTEMPTS', lockedUntil: locked.until }, 429);
  }
  const database = await db(env);
  const now = Date.now();
  const live = await loadLiveTransferRoom(database, code, now);
  if (!live.room) {
    await recordFail(env, [lockKey], TRANSFER_JOIN_MAX_FAILS, TRANSFER_JOIN_LOCK_MS);
    return jsonResponse({ error: live.error, code: live.code }, live.status);
  }
  const room = live.room;
  let body = {};
  try { body = await request.json(); } catch (e) { body = {}; }
  const supplied = (body && typeof body.token === 'string') ? body.token : '';
  const signaling = transferSignalingMode(env);
  if (supplied) {
    const role = transferRoleByToken(room, supplied);
    if (!role) return jsonResponse({ error: '房间令牌无效', code: 'FORBIDDEN' }, 403);
    return jsonResponse({ success: true, code: code, role: role, token: role === 'host' ? room.host_token : room.guest_token, expiresAt: Number(room.expires_at), signaling: signaling });
  }
  // 原子占座：只有 guest_joined 还是 0 的未过期房间能成功置 1
  const claimed = await database.prepare('UPDATE transfer_rooms SET guest_joined = 1 WHERE code = ? AND guest_joined = 0 AND expires_at > ?').bind(code, now).run();
  const changes = (claimed && claimed.meta && typeof claimed.meta.changes === 'number') ? claimed.meta.changes : 0;
  if (changes !== 1) return jsonResponse({ error: '房间已满，请勿重复加入', code: 'ROOM_FULL' }, 409);
  return jsonResponse({ success: true, code: code, role: 'guest', token: room.guest_token, expiresAt: Number(room.expires_at), signaling: signaling });
}

// POST /api/transfer/room/<code>/signal —— D1 信令：写入一条握手消息（Header: X-Transfer-Token）
export async function handleTransferSignal(request, env, path) {
  const code = transferCodeFromPath(path, '/signal');
  if (!code) return jsonResponse({ error: '传输码不合法', code: 'BAD_CODE' }, 400);
  const database = await db(env);
  const now = Date.now();
  const live = await loadLiveTransferRoom(database, code, now);
  if (!live.room) return jsonResponse({ error: live.error, code: live.code }, live.status);
  const room = live.room;
  const token = request.headers.get('X-Transfer-Token') || '';
  const role = transferRoleByToken(room, token);
  if (!role) return jsonResponse({ error: '房间令牌无效', code: 'FORBIDDEN' }, 403);
  let body = null;
  try { body = await request.json(); } catch (e) { body = null; }
  const message = body && body.message;
  if (!message || typeof message !== 'object' || Array.isArray(message)) {
    return jsonResponse({ error: '信令格式不合法' }, 400);
  }
  if (message.type !== 'offer' && message.type !== 'answer' && message.type !== 'ice') {
    return jsonResponse({ error: '不支持的信号类型' }, 400);
  }
  const payload = JSON.stringify(message);
  if (payload.length > TRANSFER_SIGNAL_MAX_CHARS) {
    return jsonResponse({ error: '信令内容过大' }, 413);
  }
  try {
    const cnt = await database.prepare('SELECT COUNT(*) AS n FROM transfer_signals WHERE code = ?').bind(code).first();
    if (cnt && Number(cnt.n) >= TRANSFER_MAX_SIGNALS) {
      return jsonResponse({ error: '信令过多，请重新创建房间', code: 'TOO_MANY_SIGNALS' }, 429);
    }
  } catch (e) { /* ignore */ }
  await database.prepare('INSERT INTO transfer_signals (code, sender, payload, created_at) VALUES (?, ?, ?, ?)').bind(code, role, payload, now).run();
  return jsonResponse({ success: true });
}

// GET /api/transfer/room/<code>/poll?since=<id> —— D1 信令：读取对方新写入的消息（Header: X-Transfer-Token）
export async function handleTransferPoll(request, env, path) {
  const code = transferCodeFromPath(path, '/poll');
  if (!code) return jsonResponse({ error: '传输码不合法', code: 'BAD_CODE' }, 400);
  const database = await db(env);
  const now = Date.now();
  const live = await loadLiveTransferRoom(database, code, now);
  if (!live.room) return jsonResponse({ error: live.error, code: live.code }, live.status);
  const room = live.room;
  const token = request.headers.get('X-Transfer-Token') || '';
  const role = transferRoleByToken(room, token);
  if (!role) return jsonResponse({ error: '房间令牌无效', code: 'FORBIDDEN' }, 403);
  const since = Math.max(0, parseInt(new URL(request.url).searchParams.get('since') || '0', 10) || 0);
  const res = await database.prepare('SELECT id, sender, payload FROM transfer_signals WHERE code = ? AND id > ? AND sender != ? ORDER BY id ASC LIMIT ?')
    .bind(code, since, role, TRANSFER_POLL_MAX).all();
  const rows = res.results || [];
  const messages = [];
  for (let i = 0; i < rows.length; i++) {
    let message = null;
    try { message = JSON.parse(rows[i].payload); } catch (e) { continue; }
    messages.push({ id: Number(rows[i].id), from: rows[i].sender, message: message });
  }
  return jsonResponse({ success: true, messages: messages, now: Date.now() });
}

// GET /api/transfer/ws?code=&role=&token= —— DO 信令入口：校验令牌后把 WebSocket 升级请求转给房间 DO
export async function handleTransferWs(request, env) {
  if (transferSignalingMode(env) !== 'do') {
    return jsonResponse({ error: '当前部署未绑定 Durable Object，请使用 D1 信令', code: 'DO_NOT_BOUND' }, 404);
  }
  if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
    return new Response('Expected WebSocket upgrade', { status: 426, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  }
  const url = new URL(request.url);
  const code = normalizeTransferCode(url.searchParams.get('code'));
  const roleParam = url.searchParams.get('role');
  const role = roleParam === 'host' ? 'host' : (roleParam === 'guest' ? 'guest' : '');
  if (!code || !role) return jsonResponse({ error: '参数不合法', code: 'BAD_CODE' }, 400);
  const database = await db(env);
  const now = Date.now();
  const live = await loadLiveTransferRoom(database, code, now);
  if (!live.room) return jsonResponse({ error: live.error, code: live.code }, live.status);
  const room = live.room;
  const token = url.searchParams.get('token') || request.headers.get('X-Transfer-Token') || '';
  const expect = role === 'host' ? room.host_token : room.guest_token;
  if (!token || !expect || !timingSafeEqualStr(token, expect)) {
    return jsonResponse({ error: '房间令牌无效', code: 'FORBIDDEN' }, 403);
  }
  if (role === 'guest' && !Number(room.guest_joined)) {
    return jsonResponse({ error: '请先加入房间', code: 'NOT_JOINED' }, 403);
  }
  const id = env.TRANSFER_ROOM.idFromName('transfer-room:' + code);
  const stub = env.TRANSFER_ROOM.get(id);
  return await stub.fetch(request);
}

// ============ Durable Object：一个房间一个实例，只做 WebSocket 信令中继 ============
// 不存文件、不存 SDP：一条消息从一端进来就转给房间里的另一端。
// 用 Hibernation API（acceptWebSocket + webSocketMessage/Close）——空闲休眠时不收时长费。
export class TransferRoom {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const roleParam = url.searchParams.get('role');
    const role = roleParam === 'guest' ? 'guest' : (roleParam === 'host' ? 'host' : '');
    if (!role) return new Response('Bad role', { status: 400 });
    if ((request.headers.get('Upgrade') || '').toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    const [client, server] = Object.values(new WebSocketPair());
    // 同一角色只保留最新一条连接（刷新 / 换网络后重连）：先关掉旧连接
    const existing = this.state.getWebSockets(role);
    for (let i = 0; i < existing.length; i++) {
      try { existing[i].close(4001, 'replaced'); } catch (e) { /* ignore */ }
    }
    this.state.acceptWebSocket(server, [role]);
    try { server.serializeAttachment({ role: role }); } catch (e) { /* ignore */ }
    const all = this.state.getWebSockets();
    for (let i = 0; i < all.length; i++) {
      if (all[i] === server) continue;
      try { all[i].send(JSON.stringify({ type: 'peer-joined' })); } catch (e) { /* ignore */ }
    }
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, message) {
    if (typeof message !== 'string') return;                // 信令只传 JSON 文本
    const all = this.state.getWebSockets();
    for (let i = 0; i < all.length; i++) {
      if (all[i] === ws) continue;
      try { all[i].send(message); } catch (e) { /* 对端已断，忽略 */ }
    }
  }

  async webSocketClose(ws, code, reason) {
    const all = this.state.getWebSockets();
    for (let i = 0; i < all.length; i++) {
      if (all[i] === ws) continue;
      try { all[i].send(JSON.stringify({ type: 'peer-left' })); } catch (e) { /* ignore */ }
    }
    try { ws.close(code || 1000, reason || ''); } catch (e) { /* already closed */ }
  }

  async webSocketError(ws) {
    try { ws.close(1011, 'error'); } catch (e) { /* ignore */ }
  }
}
