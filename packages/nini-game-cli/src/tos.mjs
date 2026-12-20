/**
 * TOS (S3-compatible) object upload with AWS SigV4.
 *
 * Reuses `share_api.py`'s environment naming:
 *   NINI_SHARE_TOS_CONFIG   path to JSON `{bucket, region, endpoint, ak, sk}`
 *   NINI_SHARE_PUBLIC_BASE  public base URL (default https://nini.flygpt.cc)
 *
 * No credentials are ever embedded in repo files or test fixtures; tests run a
 * Moto-style local HTTP mock and use fake values. Path-style URLs
 * (`<endpoint>/<bucket>/<key>`) keep the mock and TOS-compatible endpoints the
 * same shape.
 */

import { createHash, createHmac } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export const TOS_CONFIG_ENV = 'NINI_SHARE_TOS_CONFIG';
export const PUBLIC_BASE_ENV = 'NINI_SHARE_PUBLIC_BASE';
export const DEFAULT_PUBLIC_BASE = 'https://nini.flygpt.cc';
export const TOS_CONFIG_FIELDS = ['bucket', 'region', 'endpoint', 'ak', 'sk'];

export function publicBase(env = process.env) {
  const raw = env[PUBLIC_BASE_ENV] || DEFAULT_PUBLIC_BASE;
  return String(raw).trim().replace(/\/+$/, '') || DEFAULT_PUBLIC_BASE;
}

export function loadTosConfig(env = process.env) {
  const rawPath = env[TOS_CONFIG_ENV];
  if (!rawPath || !rawPath.trim()) {
    throw new Error(
      `TOS 未配置：请设置 ${TOS_CONFIG_ENV} 指向 {bucket,region,endpoint,ak,sk} 的 JSON 文件`,
    );
  }
  const filePath = rawPath.trim();
  if (!existsSync(filePath)) {
    throw new Error(`TOS 未配置：找不到 TOS 配置文件（${filePath}）`);
  }
  let raw;
  try {
    raw = JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    throw new Error(`TOS 未配置：无法读取或解析 TOS 配置文件（${filePath}）`);
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('TOS 未配置：TOS 配置文件格式不正确');
  }
  const config = {};
  for (const field of TOS_CONFIG_FIELDS) {
    const value = raw[field];
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`TOS 未配置：配置文件缺少 ${field}`);
    }
    config[field] = value.trim();
  }
  return config;
}

function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

function hmac(key, data) {
  return createHmac('sha256', key).update(data).digest();
}

function uriEncodeSegment(segment) {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

export function encodeObjectKey(key) {
  return key.split('/').map(uriEncodeSegment).join('/');
}

function formatAmzDate(date) {
  const iso = date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
  return iso; // YYYYMMDDTHHMMSSZ
}

/**
 * Build path-style URL + SigV4 headers for a PUT.
 * @returns {{url: string, headers: Record<string,string>, payloadHash: string}}
 */
export function signPutObject({
  config,
  key,
  body,
  contentType = 'application/octet-stream',
  now = new Date(),
  acl = 'public-read',
  service = 's3',
}) {
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body);
  const endpoint = /^https?:\/\//.test(config.endpoint)
    ? config.endpoint
    : `https://${config.endpoint}`;
  const base = endpoint.replace(/\/+$/, '');
  const url = `${base}/${encodeObjectKey(config.bucket)}/${encodeObjectKey(key)}`;
  const parsed = new URL(url);
  const amzDate = formatAmzDate(now);
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = sha256Hex(bytes);
  const headers = {
    host: parsed.host,
    'content-type': contentType,
    'x-amz-acl': acl,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': amzDate,
  };
  const headerNames = Object.keys(headers).sort();
  const canonicalHeaders = headerNames
    .map((name) => `${name}:${String(headers[name]).trim()}\n`)
    .join('');
  const signedHeaders = headerNames.join(';');
  const canonicalUri = parsed.pathname;
  const canonicalRequest = [
    'PUT',
    canonicalUri,
    '',
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const scope = `${dateStamp}/${config.region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${config.sk}`, dateStamp);
  const kRegion = hmac(kDate, config.region);
  const kService = hmac(kRegion, service);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  const authorization =
    `AWS4-HMAC-SHA256 Credential=${config.ak}/${scope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return {
    url,
    headers: {
      'Content-Type': contentType,
      'x-amz-acl': acl,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      Authorization: authorization,
    },
    payloadHash,
  };
}

export function createTosUploader({ config, fetchImpl = fetch, now = () => new Date() }) {
  const uploaded = [];
  return {
    uploaded,
    async putObject(key, body, contentType = 'application/octet-stream') {
      const signed = signPutObject({
        config,
        key,
        body,
        contentType,
        now: now(),
      });
      const response = await fetchImpl(signed.url, {
        method: 'PUT',
        headers: signed.headers,
        body: typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(body),
      });
      if (!response.ok) {
        let text = '';
        try {
          text = await response.text();
        } catch {
          text = '';
        }
        const scrubbed = text
          .split(config.ak)
          .join('***')
          .split(config.sk)
          .join('***')
          .slice(0, 200);
        throw new Error(`TOS PUT ${key} failed: HTTP ${response.status} ${scrubbed}`.trim());
      }
      uploaded.push({ key, size: Buffer.byteLength(body), contentType });
      return { key, url: signed.url, payloadHash: signed.payloadHash };
    },
  };
}

export function publicObjectUrl(base, key) {
  return `${base.replace(/\/+$/, '')}/${key.replace(/^\/+/, '')}`;
}

export function joinKey(prefix, ...parts) {
  const cleanPrefix = prefix.replace(/^\/+/, '').replace(/\/+$/, '');
  const tail = parts.join('/').replace(/^\/+/, '');
  return cleanPrefix ? `${cleanPrefix}/${tail}` : tail;
}

export function safePathTail(filePath) {
  return path.posix.normalize(filePath.replaceAll('\\', '/'));
}
