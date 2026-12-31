// Fireank Drive — D1 元数据层：schema 与迁移 / 旧 R2 导入 / users、files、shares、requests、attempts、passkeys、mpu 的读写 / 持久化的存储源设置
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { R2_SOURCE_ID, defaultStorageSettings, normalizeStorageSettings, migrateLegacyStorageSettings } from './storage-config.js';
import { isInternalKey } from './util.js';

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

export const D1_SCHEMA = `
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
  src TEXT NOT NULL DEFAULT 'r2',
  views INTEGER NOT NULL DEFAULT 0,
  downloads INTEGER NOT NULL DEFAULT 0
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
CREATE TABLE IF NOT EXISTS transfer_rooms (
  code TEXT PRIMARY KEY,
  host_token TEXT NOT NULL,
  guest_token TEXT NOT NULL,
  guest_joined INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transfer_rooms_expires ON transfer_rooms(expires_at);
CREATE TABLE IF NOT EXISTS transfer_signals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  code TEXT NOT NULL,
  sender TEXT NOT NULL,
  payload TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transfer_signals_code ON transfer_signals(code, id);
CREATE TABLE IF NOT EXISTS transfer_presence (
  id TEXT PRIMARY KEY,
  group_key TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '',
  last_seen INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transfer_presence_group ON transfer_presence(group_key, last_seen);
CREATE TABLE IF NOT EXISTS transfer_invites (
  code TEXT PRIMARY KEY,
  group_key TEXT NOT NULL,
  target_id TEXT NOT NULL,
  from_id TEXT NOT NULL,
  from_label TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_transfer_invites_target ON transfer_invites(group_key, target_id);
`;

// 按 DB 实例记录「建过表 / 查过旧数据 / 做过结构迁移」，而不是全局布尔：
// 同一个 isolate 里可能会拿到不同的 DB 绑定（测试、灰度切换），全局标记会误判。
export const d1Ready = new WeakSet();

export const d1LegacyChecked = new WeakSet();

export const d1Migrated = new WeakSet();

// db() 初始化期间（旧数据导入 / 孤儿对象认领）防止 db() 被嵌套调用时重复进入
const d1Bootstrapping = new WeakSet();
const d1AdoptDone = new WeakSet();

// —— 结构迁移（多存储源） ——
// SQLite 不能改主键，所以 files 要从 (key) 升到 (key, src) 只能「建新表 → 搬数据 → drop → rename」。
// 判断依据是 sqlite_master 里的建表语句；整个流程可重入（中途失败下次接着跑，数据在中间表里）。
export async function d1TableSql(database, name) {
  try {
    const r = await database.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").bind(name).first();
    return r ? String(r.sql || '') : '';
  } catch (e) { return ''; }
}

export async function d1ColumnNames(database, table) {
  try {
    const res = await database.prepare('PRAGMA table_info(' + table + ')').all();
    return (res.results || []).map(function(r) { return String(r.name); });
  } catch (e) { return []; }
}

export const FILES_PK_UPGRADE_SQL =
  'CREATE TABLE IF NOT EXISTS files_pk_upgrade (' +
  'key TEXT NOT NULL, owner TEXT, published INTEGER NOT NULL DEFAULT 0, ' +
  'uploaded TEXT, src TEXT NOT NULL DEFAULT \'r2\', size INTEGER NOT NULL DEFAULT 0, ' +
  'PRIMARY KEY (key, src))';

export async function migrateFilesPrimaryKey(database) {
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
export async function d1EnsureColumn(database, table, column, ddl) {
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

export async function runSchemaMigrations(database) {
  await migrateFilesPrimaryKey(database);
  await d1EnsureColumn(database, 'shares', 'src', "src TEXT NOT NULL DEFAULT 'r2'");
  await d1EnsureColumn(database, 'shares', 'views', 'views INTEGER NOT NULL DEFAULT 0');
  await d1EnsureColumn(database, 'shares', 'downloads', 'downloads INTEGER NOT NULL DEFAULT 0');
  await d1EnsureColumn(database, 'requests', 'src', "src TEXT NOT NULL DEFAULT 'r2'");
}

// 所有元数据访问的唯一入口：确保有绑定、建好表、旧数据已导入
export async function db(env) {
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
    d1Bootstrapping.add(env.DB);
    try {
      const row = await env.DB.prepare("SELECT value FROM settings WHERE key = 'legacy_imported'").first();
      if (!row || !row.value) await importLegacyR2(env);
    } catch (e) {
      // 导入失败不阻塞服务：清掉标记，下次请求重试
      d1LegacyChecked.delete(env.DB);
    } finally {
      d1Bootstrapping.delete(env.DB);
    }
  }
  if (!d1Bootstrapping.has(env.DB) && !d1AdoptDone.has(env.DB)) {
    d1Bootstrapping.add(env.DB);
    try {
      if (await adoptExistingR2Objects(env)) d1AdoptDone.add(env.DB);
    } catch (e) {
      // 认领失败不阻塞服务：下次请求重试
    } finally {
      d1Bootstrapping.delete(env.DB);
    }
  }
  return env.DB;
}

// 部署前直接放进内置 R2 桶、但没有 D1 文件记录的对象：
// 管理员虽然能靠列桶直接看到/下载，但「设置 → 文件」、普通用户、发布/分享和本地用量统计都看不到它们。
// 首次启动时分批认领为 admin 的私有文件（published=0，避免直接把原本私有桶里的对象公开），
// 并计入本地用量。每批 1000 个，游标存 settings.r2_objects_adopt_cursor，完成后写 r2_objects_adopted。
async function adoptExistingR2Objects(env) {
  const database = env.DB;
  const bucket = env.MY_BUCKET;
  if (!bucket) return true;
  const done = await database.prepare("SELECT value FROM settings WHERE key = 'r2_objects_adopted'").first();
  if (done && done.value) return true;
  const cur = await database.prepare("SELECT value FROM settings WHERE key = 'r2_objects_adopt_cursor'").first();
  const cursor = (cur && cur.value) || undefined;
  let page;
  try {
    page = await bucket.list({ limit: 1000, cursor: cursor });
  } catch (e) {
    return false;
  }
  const objects = (page && page.objects) || [];
  const stmts = [];
  const sizes = [];
  for (let i = 0; i < objects.length; i++) {
    const o = objects[i];
    const key = String((o && o.key) || '');
    if (!key || key.endsWith('/') || isInternalKey(key)) continue;
    let uploaded;
    try { uploaded = new Date(o.uploaded).toISOString(); } catch (e) { uploaded = new Date().toISOString(); }
    stmts.push(database.prepare(
      'INSERT OR IGNORE INTO files (key, owner, published, uploaded, src, size) VALUES (?, ?, ?, ?, ?, ?)'
    ).bind(key, 'admin', 0, uploaded, R2_SOURCE_ID, Number(o.size) || 0));
    sizes.push(Number(o.size) || 0);
  }
  let addedBytes = 0;
  for (let i = 0; i < stmts.length; i += 40) {
    const chunk = stmts.slice(i, i + 40);
    const results = await database.batch(chunk);
    for (let j = 0; j < results.length; j++) {
      const changed = results[j] && results[j].meta && Number(results[j].meta.changes) > 0;
      if (changed) addedBytes += sizes[i + j] || 0;
    }
  }
  if (addedBytes > 0) {
    const store = await loadStorageMeta(env);
    addStorageBytes(store, R2_SOURCE_ID, addedBytes);
    await saveStorageMeta(env, store);
  }
  const nextCursor = (page && page.truncated && page.cursor) ? String(page.cursor) : '';
  if (nextCursor) {
    await database.prepare(
      "INSERT INTO settings (key, value) VALUES ('r2_objects_adopt_cursor', ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value"
    ).bind(nextCursor).run();
    return false;
  }
  await database.batch([
    database.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('r2_objects_adopted', ?)").bind(new Date().toISOString()),
    database.prepare("DELETE FROM settings WHERE key = 'r2_objects_adopt_cursor'")
  ]);
  return true;
}

// 把旧版存在 R2 的 JSON 元数据一次性搬进 D1
export async function importLegacyR2(env) {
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

export async function loadUsers(env) {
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
export async function saveUsers(env, users) {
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

export function fileRowToMeta(r) {
  return {
    owner: r.owner || '',
    published: !!r.published,
    uploaded: r.uploaded || '',
    size: Number(r.size) || 0,
    src: String(r.src || R2_SOURCE_ID)
  };
}

export const FILE_META_COLS = 'key, owner, published, uploaded, src, size';

// 全量（列表 / 搜索 / 管理端需要）。带 src 只取该源；不带 src 取全部源。
// 不带 src 时同一个 key 会出现多条，后写的覆盖前面的 —— 只用于「存在性/权限」这类
// 与源无关的判断；要按源区分必须显式传 src。
export async function loadFileMeta(env, src) {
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
export async function getFileMeta(env, key, src) {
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

export async function upsertFileMeta(env, key, entry, size) {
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
export async function deleteFileMeta(env, keys, src) {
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
export async function renameFileMeta(env, oldKey, newKey, src) {
  const database = await db(env);
  if (src) {
    await database.prepare('UPDATE files SET key = ? WHERE key = ? AND src = ?').bind(newKey, oldKey, src).run();
  } else {
    await database.prepare('UPDATE files SET key = ? WHERE key = ?').bind(newKey, oldKey).run();
  }
}

export async function setFilePublished(env, key, published) {
  const database = await db(env);
  await database.prepare('UPDATE files SET published = ? WHERE key = ?').bind(published ? 1 : 0, key).run();
}

// ============ 存储用量追踪（D1 storage 单行表） ============

export async function loadStorageMeta(env) {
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
export function addStorageBytes(store, src, delta) {
  const field = String(src || R2_SOURCE_ID) === R2_SOURCE_ID ? 'r2Bytes' : 's3Bytes';
  store[field] = Math.max(0, (store[field] || 0) + delta);
  store.totalBytes = Math.max(0, (store.totalBytes || 0) + delta);
  return store;
}

export async function saveStorageMeta(env, meta) {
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
export function canAccessEntry(fm, username, role) {
  if (role === 'admin') return true;
  if (!fm) return false;
  if (fm.owner === username) return true;
  return !!fm.published;
}

// 检查用户是否有权访问某个文件（需要全量 meta 的场景：列表 / 搜索）
export function canAccessFile(meta, key, username, role) {
  if (role === 'admin') return true;
  const fileMeta = (meta.files || {})[key];
  if (!fileMeta) return false;
  if (fileMeta.owner === username) return true;
  if (fileMeta.published) return true;
  return false;
}

// 读某个计数键的状态；过期自动视为清零
export async function loadAttempt(env, key) {
  const database = await db(env);
  const r = await database.prepare('SELECT fails, locked_until FROM attempts WHERE key = ?').bind(key).first();
  if (!r) return { fails: 0, lockedUntil: 0 };
  const lockedUntil = Number(r.locked_until) || 0;
  if (lockedUntil && lockedUntil <= Date.now()) return { fails: 0, lockedUntil: 0 }; // 锁已到期，重置
  return { fails: Number(r.fails) || 0, lockedUntil: lockedUntil };
}

export async function saveAttempt(env, key, state) {
  const database = await db(env);
  await database.prepare(
    'INSERT INTO attempts (key, fails, locked_until) VALUES (?, ?, ?) ' +
    'ON CONFLICT(key) DO UPDATE SET fails = excluded.fails, locked_until = excluded.locked_until'
  ).bind(key, Number(state.fails) || 0, Number(state.lockedUntil) || 0).run();
}

export async function clearAttempt(env, key) {
  try {
    const database = await db(env);
    await database.prepare('DELETE FROM attempts WHERE key = ?').bind(key).run();
  } catch (e) { /* 忽略 */ }
}

export async function loadShare(env, shareId) {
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
    views: Number(r.views) || 0,
    downloads: Number(r.downloads) || 0,
    // 分享钉在创建时那个源上：同一个 key 可能在多个源各有一份，
    // 固定住才能保证分享链接长期稳定（不会因为切了 viewSrc 就指向另一份）。
    src: String(r.src || R2_SOURCE_ID)
  };
}

export async function saveShare(env, shareId, data) {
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

export async function deleteShare(env, shareId) {
  const database = await db(env);
  await database.prepare('DELETE FROM shares WHERE id = ?').bind(shareId).run();
}

// 分享统计：views / downloads 只做递增；失败不影响分享主流程（分享页照常打开/下载）
export async function bumpShareStat(env, shareId, kind) {
  if (kind !== 'views' && kind !== 'downloads') return;
  if (!shareId) return;
  try {
    const database = await db(env);
    await database.prepare('UPDATE shares SET ' + kind + ' = COALESCE(' + kind + ', 0) + 1 WHERE id = ?').bind(shareId).run();
  } catch (e) { /* 统计失败静默忽略 */ }
}

export async function loadPasskeys(env) {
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
export async function savePasskeys(env, data) {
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

export async function updatePasskeyUsage(env, id, lastUsed, counter) {
  const database = await db(env);
  await database.prepare('UPDATE passkeys SET last_used = ?, counter = ? WHERE id = ?')
    .bind(lastUsed, Number(counter) || 0, id).run();
}

export async function loadRequest(env, id) {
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
    // 记下创建时主页显示的存储源；之后所有提交到这个请求的文件都写到这个源
    // （见 handleRequestUpload，调用 uploadTargets(env, req.src)）。
    src: String(r.src || R2_SOURCE_ID)
  };
}

export async function saveRequest(env, id, data) {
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

export async function deleteRequest(env, id) {
  const database = await db(env);
  await database.prepare('DELETE FROM requests WHERE id = ?').bind(id).run();
}

export async function loadStorageSettings(env) {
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

export async function saveStorageSettings(env, settings) {
  const database = await db(env);
  const normalized = normalizeStorageSettings(settings);
  await database.prepare(
    "INSERT INTO settings (key, value) VALUES ('storage', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value"
  ).bind(JSON.stringify(normalized)).run();
  return normalized;
}

// ============ 重命名 / 移动 ============

// 移动后修复指向旧 key 的分享链接（扫描上限 20 条，失败不影响主流程）
export async function fixupSharesForMove(env, oldKey, newKey, isFolder) {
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

// 跨源「移动」投递后，把指向该文件旧源的分享记录改指向新源（分享链接继续有效）
export async function reassignSharesSource(env, key, fromSrc, toSrc) {
  try {
    const database = await db(env);
    await database.prepare('UPDATE shares SET src = ? WHERE file_key = ? AND src = ?')
      .bind(toSrc, key, fromSrc).run();
  } catch (e) { /* 修不上不影响主流程 */ }
}
