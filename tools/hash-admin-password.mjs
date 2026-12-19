#!/usr/bin/env node
/**
 * 生成 ADMIN_PASSWORD_HASH —— 管理员密码的 PBKDF2 哈希
 *
 * 用法：
 *   node tools/hash-admin-password.mjs '你的密码'
 *   printf %s '你的密码' | node tools/hash-admin-password.mjs     # 避免密码留在 shell 历史里
 *
 * 输出形如：
 *   pbkdf2-sha256$100000$<base64url 盐>$<base64url 哈希>
 *
 * 填到 Cloudflare → Worker → 设置 → 变量 → 添加 ADMIN_PASSWORD_HASH（建议选「加密」类型）。
 *
 * 参数与 src/auth.js 里的 verifyAdminPassword 完全一致，改一处必须两处都改：
 *   PBKDF2-SHA256 / 100000 次迭代 / 256 位输出 / 16 字节随机盐 / 去填充 base64url
 */

import { webcrypto as crypto } from 'node:crypto';
import { readFileSync } from 'node:fs';

const ITERATIONS = 100000;
const KEY_BITS = 256;
const SALT_BYTES = 16;
const SCHEME = 'pbkdf2-sha256';

// 与 src/crypto.js 的 base64urlEncode 保持一致：+/ 换成 -_，去掉 = 填充
function b64url(bytes) {
  return Buffer.from(bytes).toString('base64')
    .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function derive(password, salt) {
  return crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'])
    .then((km) => crypto.subtle.deriveBits(
      { name: 'PBKDF2', salt, iterations: ITERATIONS, hash: 'SHA-256' }, km, KEY_BITS
    ))
    .then((bits) => b64url(new Uint8Array(bits)));
}

function readPassword() {
  const arg = process.argv[2];
  if (arg !== undefined && arg !== '') return arg;
  if (!process.stdin.isTTY) {
    // 读管道输入（去掉末尾换行）
    const raw = readFileSync(0, 'utf8');
    return raw.replace(/\r?\n$/, '');
  }
  return null;
}

const password = readPassword();
if (password === null) {
  console.error('用法：node tools/hash-admin-password.mjs \'你的密码\'');
  console.error("  或：printf %s '你的密码' | node tools/hash-admin-password.mjs");
  process.exit(1);
}
if (!password) {
  console.error('错误：密码不能为空');
  process.exit(1);
}

const salt = crypto.getRandomValues(new Uint8Array(SALT_BYTES));
const hash = await derive(password, salt);
const out = `${SCHEME}$${ITERATIONS}$${b64url(salt)}$${hash}`;

// 自检 1：同盐同密码可复现
const again = await derive(password, salt);
// 自检 2：换密码必须得到不同结果（否则说明根本没算对）
const other = await derive(password + '\u0000-x', salt);
// 自检 3：格式可被 worker 端解析（4 段 + scheme 正确 + 段内无 $）
const parts = out.split('$');

if (again !== hash || other === hash || parts.length !== 4 || parts[0] !== SCHEME) {
  console.error('错误：自检未通过，已中止（请检查运行环境）');
  process.exit(1);
}

console.log(out);
