// Fireank Drive — 通行密钥（WebAuthn / Passkey）注册、登录与凭据管理
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { jsonResponse, setSessionCookie } from './util.js';
import { base64urlEncode, base64urlDecode, encoder, decoder, sha256, hmacSign } from './crypto.js';
import { loadUsers, loadPasskeys, savePasskeys } from './db.js';
import { getTokenSecret, createSessionToken } from './auth.js';

// ============ 通行密钥（WebAuthn / Passkey） ============
// 支持多种 WebAuthn 算法（COSE alg）：ES256(-7) / ES384(-35) / ES512(-36) / EdDSA(-8，Ed25519)
// 以及 RSA：RS256/RS384/RS512(-257/-258/-259)、PS256/PS384/PS512(-37/-38/-39)。
// 注册 begin 的 pubKeyCredParams 按 PASSKEY_ALGORITHMS 的顺序列出（ES256 平台默认，排第一），
// 由认证器挑它支持且最偏好的那个；finish 时按 COSE 公钥实际的 alg 记下来。
// 凭据存 D1 `passkeys` 表（由 db.js 的 loadPasskeys/savePasskeys 读写）。
// pubKey 列：ES256 沿用旧格式 = 65 字节未压缩点(base64url)；
//            其它算法 = 'jwk:' + base64url(JSON.stringify(jwk))（EC / OKP / RSA JWK）。
// 挑战值不落库：HMAC 签名后交给客户端，回来验签 + 校验时效（无状态，不增加存储）

export const CHALLENGE_TTL_MS = 5 * 60 * 1000;

// P-256 公钥的 SPKI DER 前缀（'raw' 导入不被支持时的回退路径）
export const P256_SPKI_PREFIX_B64 = 'MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAA';

// 支持的 WebAuthn 公钥算法表（顺序即注册时 pubKeyCredParams 的偏好顺序）。
// cose = COSE alg；kty = COSE key type（2=EC2, 1=OKP, 3=RSA）；size = ECDSA 坐标字节数；
// salt = RSA-PSS 的盐长（=哈希输出长度）。RS1(-65535)/ES256K(-47) 不支持。
export const PASSKEY_ALGORITHMS = [
  { cose: -7, name: 'ES256', kty: 2, crv: 1, curve: 'P-256', hash: 'SHA-256', size: 32 },
  { cose: -8, name: 'EdDSA', kty: 1, crv: 6, curve: 'Ed25519' },
  { cose: -35, name: 'ES384', kty: 2, crv: 2, curve: 'P-384', hash: 'SHA-384', size: 48 },
  { cose: -36, name: 'ES512', kty: 2, crv: 3, curve: 'P-521', hash: 'SHA-512', size: 66 },
  { cose: -257, name: 'RS256', kty: 3, hash: 'SHA-256' },
  { cose: -258, name: 'RS384', kty: 3, hash: 'SHA-384' },
  { cose: -259, name: 'RS512', kty: 3, hash: 'SHA-512' },
  { cose: -37, name: 'PS256', kty: 3, hash: 'SHA-256', salt: 32 },
  { cose: -38, name: 'PS384', kty: 3, hash: 'SHA-384', salt: 48 },
  { cose: -39, name: 'PS512', kty: 3, hash: 'SHA-512', salt: 64 }
];
export const PASSKEY_PUBKEY_CRED_PARAMS = PASSKEY_ALGORITHMS.map(function(a) { return { type: 'public-key', alg: a.cose }; });

export function newChallenge() {
  return base64urlEncode(crypto.getRandomValues(new Uint8Array(32)));
}

export async function signChallengeToken(env, challenge, username, type) {
  const payload = JSON.stringify({ c: challenge, u: username, t: type, e: Date.now() + CHALLENGE_TTL_MS });
  const payloadB64 = base64urlEncode(encoder.encode(payload));
  const secret = await getTokenSecret(env);
  return payloadB64 + '.' + base64urlEncode(await hmacSign(secret, encoder.encode(payloadB64)));
}

export async function verifyChallengeToken(env, token, type) {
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

// 最小 CBOR 解码器（仅覆盖 WebAuthn 用到的类型）
export function cborDecode(data, off) {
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

// COSE 公钥（EC2 / OKP / RSA）→ JWK。返回 { alg: 算法名, jwk }；参数不合规就抛错。
export function coseToJwk(cose) {
  if (!cose || typeof cose !== 'object') throw new Error('公钥格式异常');
  const kty = cose['1'];
  const alg = PASSKEY_ALGORITHMS.find(function(a) { return a.cose === cose['3']; });
  if (!alg) throw new Error('该通行密钥使用的算法不受支持（支持 ES256 / ES384 / ES512 / EdDSA / RS256 / RS384 / RS512 / PS256 / PS384 / PS512）');
  if (kty !== alg.kty) throw new Error('公钥类型与算法不匹配');
  if (kty === 2) {
    if (cose['-1'] !== alg.crv) throw new Error('公钥曲线与算法不匹配');
    const x = cose['-2'], y = cose['-3'];
    if (!(x instanceof Uint8Array) || !(y instanceof Uint8Array) || x.length !== alg.size || y.length !== alg.size) throw new Error('公钥坐标长度异常');
    return { alg: alg.name, jwk: { kty: 'EC', crv: alg.curve, x: base64urlEncode(x), y: base64urlEncode(y) } };
  }
  if (kty === 1) {
    if (cose['-1'] !== alg.crv) throw new Error('公钥曲线与算法不匹配');
    const x = cose['-2'];
    if (!(x instanceof Uint8Array) || x.length !== 32) throw new Error('Ed25519 公钥长度异常');
    return { alg: alg.name, jwk: { kty: 'OKP', crv: 'Ed25519', x: base64urlEncode(x) } };
  }
  if (kty === 3) {
    const n = cose['-1'], e = cose['-2'];
    if (!(n instanceof Uint8Array) || !(e instanceof Uint8Array)) throw new Error('RSA 公钥参数缺失');
    if (n.length < 256 || n.length > 1024) throw new Error('RSA 公钥长度不合适（需 2048–8192 位）');
    if (!e.length || e.length > 8) throw new Error('RSA 公钥参数异常');
    return { alg: alg.name, jwk: { kty: 'RSA', n: base64urlEncode(n), e: base64urlEncode(e) } };
  }
  throw new Error('不支持的公钥类型');
}

// WebAuthn 的 ES256 签名是 DER 编码（SEQUENCE{INTEGER r, INTEGER s}），
// WebCrypto 的 verify 需要 r||s 定长拼接，这里做转换（含去前导零 / 左侧补零）
export function derToP1363(der, size) {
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
export async function importP256PublicKey(rawPoint) {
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

// 按算法把 JWK 公钥导入成可 verify 的 CryptoKey。
async function importPasskeyJwk(alg, jwk) {
  if (alg.kty === 2) return crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: alg.curve }, false, ['verify']);
  if (alg.kty === 1) return crypto.subtle.importKey('jwk', jwk, { name: 'Ed25519' }, false, ['verify']);
  if (alg.cose === -257 || alg.cose === -258 || alg.cose === -259) return crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: alg.hash }, false, ['verify']);
  return crypto.subtle.importKey('jwk', jwk, { name: 'RSA-PSS', hash: alg.hash }, false, ['verify']);
}

// 用存储的公钥验证 WebAuthn 签名。cred = { alg, pubKey }。
//  - ES256 的旧格式：pubKey = base64url(0x04||x||y)（65 字节未压缩点）——兼容已注册的凭据
//  - 其它算法：pubKey = 'jwk:' + base64url(JSON.stringify(jwk))
// ECDSA 的 WebAuthn 签名是 DER（SEQUENCE{INTEGER r, INTEGER s}），WebCrypto 要 r||s（P1363），需转换；
// EdDSA / RSA 的签名原样喂给 verify。
export async function verifyPasskeySignature(cred, signatureB64, signedData) {
  const rawSig = base64urlDecode(signatureB64 || '');
  const algName = String(cred.alg || 'ES256');
  if (algName === 'ES256') {
    if (String(cred.pubKey || '').indexOf('jwk:') === 0) {
      // 将来若 ES256 也改存 JWK 也能验
      const jwk = JSON.parse(decoder.decode(base64urlDecode(cred.pubKey.slice(4))));
      const k = await crypto.subtle.importKey('jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
      const s = rawSig.length === 64 ? rawSig : derToP1363(rawSig, 32);
      return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, k, s, signedData);
    }
    const key = await importP256PublicKey(base64urlDecode(cred.pubKey));
    const sig = rawSig.length === 64 ? rawSig : derToP1363(rawSig, 32);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, sig, signedData);
  }
  const stored = String(cred.pubKey || '');
  if (stored.indexOf('jwk:') !== 0) throw new Error('公钥存储格式不受支持');
  const jwk = JSON.parse(decoder.decode(base64urlDecode(stored.slice(4))));
  const alg = PASSKEY_ALGORITHMS.find(function(a) { return a.name === algName; });
  if (!alg) throw new Error('不支持的通行密钥算法: ' + algName);
  if (alg.kty === 2) {
    const key = await importPasskeyJwk(alg, jwk);
    const size = alg.size;
    const sig = rawSig.length === size * 2 ? rawSig : derToP1363(rawSig, size);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: alg.hash }, key, sig, signedData);
  }
  if (alg.kty === 1) {
    const key = await importPasskeyJwk(alg, jwk);
    return await crypto.subtle.verify({ name: 'Ed25519' }, key, rawSig, signedData);
  }
  if (alg.cose === -257 || alg.cose === -258 || alg.cose === -259) {
    const key = await importPasskeyJwk(alg, jwk);
    return await crypto.subtle.verify({ name: 'RSASSA-PKCS1-v1_5' }, key, rawSig, signedData);
  }
  const key = await importPasskeyJwk(alg, jwk);
  return await crypto.subtle.verify({ name: 'RSA-PSS', saltLength: alg.salt }, key, rawSig, signedData);
}

export function concatBytes(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

export function rpIdFromRequest(request) {
  return new URL(request.url).hostname;
}

export function originFromRequest(request) {
  const u = new URL(request.url);
  return u.protocol + '//' + u.host;
}

// POST /api/passkey/register/begin（需登录）
export async function handlePasskeyRegisterBegin(request, env, session) {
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
      pubKeyCredParams: PASSKEY_PUBKEY_CRED_PARAMS,
      timeout: 60000,
      attestation: 'none',
      // residentKey 必须为 required：免用户名登录依赖"可发现凭据"（常驻密钥）
      authenticatorSelection: { residentKey: 'required', requireResidentKey: true, userVerification: 'preferred' }
    }
  });
}

// POST /api/passkey/register/finish（需登录）
export async function handlePasskeyRegisterFinish(request, env, session) {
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

  let keyInfo;
  try {
    keyInfo = coseToJwk(cborDecode(authData.slice(55 + credIdLen))[0]);
  } catch (e) {
    return jsonResponse({ error: e.message }, 400);
  }
  // 确认当前运行环境能导入这把公钥（例如 Worker 是否支持该曲线/算法），不能就当场拒绝，
  // 避免「注册成功却登录时验不了签」。
  try {
    const algDef = PASSKEY_ALGORITHMS.find(function(a) { return a.name === keyInfo.alg; });
    await importPasskeyJwk(algDef, keyInfo.jwk);
  } catch (e) {
    return jsonResponse({ error: '该公钥算法在当前运行环境不可用：' + (e && e.message ? e.message : e) }, 400);
  }
  // ES256 保持旧存储格式（raw 未压缩点），已注册凭据与现有读取方都不受影响；其它算法存 JWK。
  let storedPubKey;
  if (keyInfo.alg === 'ES256') {
    const x = base64urlDecode(keyInfo.jwk.x), y = base64urlDecode(keyInfo.jwk.y);
    const rawPoint = new Uint8Array(65);
    rawPoint[0] = 4;
    rawPoint.set(x, 1);
    rawPoint.set(y, 33);
    storedPubKey = base64urlEncode(rawPoint);
  } else {
    storedPubKey = 'jwk:' + base64urlEncode(encoder.encode(JSON.stringify(keyInfo.jwk)));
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
    pubKey: storedPubKey,
    alg: keyInfo.alg,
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
export async function handlePasskeyLoginBegin(request, env) {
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
export async function handlePasskeyLoginFinish(request, env) {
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
    verified = await verifyPasskeySignature(cred, body.signature, signedData);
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
export async function handleListPasskeys(env, session) {
  const all = await loadPasskeys(env);
  const mine = (all[session.username] || []).map(function(p) {
    return { id: p.id, label: p.label, alg: p.alg, created: p.created, lastUsed: p.lastUsed };
  });
  return jsonResponse({ passkeys: mine });
}

// DELETE /api/passkey/<id>（需登录，仅限本人）
export async function handleDeletePasskey(env, path, session) {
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
