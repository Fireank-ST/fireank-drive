// Fireank Drive — S3 兼容后端：SigV4 签名 / XML 小工具 / 请求封装 / R2 绑定形状的适配器
// 模块约定见 AGENTS.md；入口是 src/index.js。

import { encoder, sha256 } from './crypto.js';
import { openSecret } from './storage-config.js';

// ============ S3 兼容后端（手写 SigV4，无 SDK） ============
// 只用 Web Crypto 做 HMAC-SHA256 链；payload 一律 UNSIGNED-PAYLOAD（HTTPS 下 AWS/MinIO/B2 都接受），
// 这样上传可以流式直传，不用把整个文件读进内存。

export function rfc3986(s) {
  return encodeURIComponent(String(s)).replace(/[!'()*]/g, function(c) {
    return '%' + c.charCodeAt(0).toString(16).toUpperCase();
  });
}

export function encodeS3Key(key) {
  return String(key).split('/').map(rfc3986).join('/');
}

export function hexOf(buf) {
  const b = new Uint8Array(buf);
  let out = '';
  for (let i = 0; i < b.length; i++) out += b[i].toString(16).padStart(2, '0');
  return out;
}

export async function hmacRaw(keyBytes, data) {
  const k = await crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, bytes));
}

export async function sha256Hex(data) {
  const bytes = typeof data === 'string' ? encoder.encode(data) : data;
  return hexOf(await sha256(bytes));
}

export function amzDateString(d) {
  return d.toISOString().replace(/\.\d{3}Z$/, 'Z').replace(/[-:]/g, '');
}

export function xmlUnescape(s) {
  return String(s)
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

export function xmlTag(xml, tag) {
  const m = String(xml).match(new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>'));
  return m ? xmlUnescape(m[1]) : '';
}

export function xmlBlocks(xml, tag) {
  const out = [];
  const re = new RegExp('<' + tag + '>([\\s\\S]*?)</' + tag + '>', 'g');
  let m;
  while ((m = re.exec(xml))) out.push(m[1]);
  return out;
}

export function xmlEscape(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// 由一个 S3 存储源解析出可直接发请求的配置（含解密后的 secret）
export async function resolveS3Config(env, source) {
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

export function s3BuildUrl(cfg, key, query) {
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

export async function s3Send(cfg, spec) {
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

export function s3Backend(cfg) {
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
    // 流式对象体（例如跨源投递）需要显式长度；普通上传没传 contentLength 时保持原行为。
    if (options && options.contentLength != null) headers['content-length'] = String(options.contentLength);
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
