// Fireank Drive — Web Crypto 工具：base64url / SHA-256 / HMAC / PBKDF2 密码哈希
// 模块约定见 AGENTS.md；入口是 src/index.js。

// ============ 加密工具（Web Crypto API） ============

export function base64urlEncode(buffer) {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
}

export function base64urlDecode(str) {
  str = str.replace(/-/g, '+').replace(/_/g, '/');
  while (str.length % 4) str += '=';
  const binary = atob(str);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export const encoder = new TextEncoder();

export const decoder = new TextDecoder();

export async function sha256(data) {
  return await crypto.subtle.digest('SHA-256', data);
}

export async function hmacSign(keyBytes, data) {
  const cryptoKey = await crypto.subtle.importKey(
    'raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  return await crypto.subtle.sign('HMAC', cryptoKey, data);
}

export async function hashPassword(password) {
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

export async function verifyPassword(password, storedHash, storedSalt) {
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
export function timingSafeEqualStr(a, b) {
  const ab = encoder.encode(String(a));
  const bb = encoder.encode(String(b));
  let diff = ab.length ^ bb.length;
  const n = Math.max(ab.length, bb.length);
  for (let i = 0; i < n; i++) {
    diff |= (ab[i] === undefined ? 0 : ab[i]) ^ (bb[i] === undefined ? 0 : bb[i]);
  }
  return diff === 0;
}
