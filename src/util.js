/**
 * 通用工具：响应、Cookie、编码、时间、IP
 */

export const te = new TextEncoder();
export const td = new TextDecoder();

export const nowIso = () => new Date().toISOString();

export function jsonResp(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });
}

export const ok = (data = {}) => jsonResp({ ok: true, ...data });
export const fail = (error, status = 400, extra = {}) =>
  jsonResp({ ok: false, error, ...extra }, status);

/* ── Cookie ───────────────────────────────────────────── */
export function parseCookies(header) {
  const out = {};
  if (!header) return out;
  for (const part of String(header).split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const k = part.slice(0, i).trim();
    const v = part.slice(i + 1).trim();
    if (!k) continue;
    try {
      out[k] = decodeURIComponent(v);
    } catch {
      out[k] = v;
    }
  }
  return out;
}

export function cookie(name, value, opts = {}) {
  const {
    maxAge = 604800,
    path = '/',
    httpOnly = true,
    secure = true,
    sameSite = 'Lax',
  } = opts;
  let s = `${name}=${encodeURIComponent(value)}; Path=${path}; Max-Age=${maxAge}; SameSite=${sameSite}`;
  if (httpOnly) s += '; HttpOnly';
  if (secure) s += '; Secure';
  return s;
}

/* ── 字节/编码 ─────────────────────────────────────────── */
export function bytesToHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

export function hexToBytes(hex) {
  const clean = String(hex || '').replace(/[^0-9a-fA-F]/g, '');
  const len = clean.length >> 1;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

export function bytesToB64(bytes) {
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

export function b64ToBytes(b64) {
  let s = String(b64 || '').replace(/-/g, '+').replace(/_/g, '/').replace(/\s/g, '');
  const pad = s.length % 4;
  if (pad) s += '='.repeat(4 - pad);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function tryB64ToBytes(str) {
  try {
    const b = b64ToBytes(str);
    return b.length ? b : null;
  } catch {
    return null;
  }
}

export function b64urlEncode(bytes) {
  return bytesToB64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function randomHex(bytes = 16) {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(bytes)));
}

export function randomToken(bytes = 24) {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(bytes)));
}

/* ── 杂项 ─────────────────────────────────────────────── */
export function safeJson(str, fallback) {
  try {
    return JSON.parse(str);
  } catch {
    return fallback;
  }
}

export async function readJson(req) {
  try {
    const body = await req.json();
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

export function csvToList(s) {
  return String(s || '')
    .split(/[,\s;]+/)
    .map((x) => x.trim())
    .filter(Boolean);
}

export function listToCsv(a) {
  return (Array.isArray(a) ? a : csvToList(a))
    .map((x) => String(x).trim())
    .filter(Boolean)
    .join(',');
}

export function clientIp(req) {
  return (
    req.headers.get('cf-connecting-ip') ||
    (req.headers.get('x-forwarded-for') || '').split(',')[0].trim() ||
    '0.0.0.0'
  );
}

export function truncate(s, n = 500) {
  const v = String(s ?? '');
  return v.length > n ? v.slice(0, n) + '…' : v;
}

/** 简单限速（isolate 内存级），用于登录爆破防护 */
const rateMap = new Map();
export function rateLimit(key, limit, windowMs) {
  const now = Date.now();
  const rec = rateMap.get(key);
  if (!rec || now - rec.start > windowMs) {
    rateMap.set(key, { start: now, count: 1 });
    return true;
  }
  rec.count++;
  if (rec.count > limit) return false;
  return true;
}

/* ── 扫描器探测路径 ───────────────────────────────────── */
/**
 * 全网扫描器最爱探的东西：密钥文件、备份、构建产物、后台指纹、AI 配置。
 * 命中就直接 404，不查库、不写日志 —— 省 D1 读/写，也不让日志被刷满。
 * 只在「非入口域名」与 /i/ 接口路径上判定，后台前端的 /app.js、/style.css 不受影响。
 */
const PROBE_RE = new RegExp(
  [
    // 密钥 / 环境 / 证书
    '(?:^|/)\\.env(?:\\.[\\w-]+)?',
    '(?:^|/)\\.(?:git|svn|hg|aws|ssh|ds_store|htaccess|htpasswd|npmrc|dockercfg)',
    '(?:^|/)(?:id_rsa|id_dsa|id_ecdsa|server\\.key|secrets?\\.(?:json|ya?ml|txt)|credentials(?:\\.[\\w-]+)?)',
    '\\.(?:pem|key|p12|pfx|crt|csr)(?:$|\\?)',
    // 备份 / 压缩包 / 数据库导出
    '\\.(?:sql|bak|dump|old|orig|swp|zip|tar|tgz|rar|7z|gz|bz2)(?:$|\\?)',
    // 常见后端 / 框架指纹
    '(?:^|/)(?:wp-admin|wp-login\\.php|wp-content|wp-includes|xmlrpc\\.php|phpmyadmin|pma|adminer|administrator|cgi-bin|hnap1|owa|autodiscover|ecp|rdweb)',
    '\\.(?:php|asp|aspx|jsp|jspx|cgi|pl|do|action|cfm)(?:$|\\?)',
    // 构建 / 依赖清单
    '(?:^|/)(?:composer\\.(?:json|lock)|docker-?compose\\.ya?ml|dockerfile|package\\.json|package-lock\\.json|yarn\\.lock|pnpm-lock\\.yaml)',
    '(?:^|/)config\\.(?:json|js|ya?ml|xml|ini|toml|properties)',
    '(?:^|/)env\\.js',
    // AI Agent 配置（2025 年后扫描器的新目标）
    '(?:^|/)(?:readme\\.md|agents?\\.md|claude\\.md|gemini\\.md|cursorrules|copilot-instructions\\.md|\\.github/)',
    // 框架 / 中间件指纹（Spring Actuator、Laravel Telescope、Docker Registry、Jira、Vite…）
    '(?:^|/)(?:actuator|telescope|___proxy_subdomain[\\w]*|manager/html|jmx-console|web-console|_ignition|boaform|solr/admin|geoserver/web)(?:/|$)',
    '(?:^|/)(?:debug/(?:default|pprof)|v2/_catalog|@vite/env|trace\\.axd|server-status|server-info|\\.vscode/)',
    // 站点杂项
    '(?:^|/)(?:favicon\\.ico|robots\\.txt|sitemap\\.xml|apple-touch-icon[\\w.-]*|browserconfig\\.xml|manifest\\.json)',
    // 安全联系文件 / Java 打包指纹（LeakIX、Jira 扫描器的固定套路）
    '(?:^|/)\\.well-known/security\\.txt',
    '(?:^|/)(?:meta-inf|web-inf)/',
    'pom\\.properties',
    '\\.(?:jar|war)(?:$|\\?)',
  ].join('|'),
  'i',
);

export function isProbePath(pathname) {
  const p = String(pathname || '');
  if (!p) return false;
  if (p.startsWith('//')) return true; // //www/.env 这类字典变体
  return PROBE_RE.test(p);
}

/* ── 已知扫描器 UA ─────────────────────────────────────── */
/**
 * 这些 UA 来自全网扫描器 / 资产测绘平台，不是真实用户，也不是你的 App 客户端。
 * 命中后直接 404：不解析域名、不查 D1、不写日志 —— 从源头掐掉噪音。
 * 只放明确的指纹，避免误伤正常 SDK（例如 Go-http-client、python-requests 都没放进来）。
 */
const SCANNER_UA_RE = new RegExp(
  [
    'leakix',
    'l9scan',
    '9scan',
    'zgrab',
    'nuclei',
    'masscan',
    'shodan',
    'censys',
    'netsystemsresearch',
    'internetmeasurement',
    'internet-measurement',
    'expanse',
    'stretchoid',
    'bitsight',
    'binaryedge',
    'onyphe',
    'alphastrike',
    'palo alto networks',
    'netscan',
    'nmap scripting engine',
    'zmap',
    'interactsh',
    'security scanner',
  ].join('|'),
  'i',
);

export function isScannerUA(ua) {
  const v = String(ua || '');
  return v.length > 0 && SCANNER_UA_RE.test(v);
}

/**
 * 404 日志去重（isolate 内存快路径）：同一 App + IP + 接口名，10 分钟内只记一条。
 * 注意 isolate 会被重启 / 同一个机房会有多个 isolate，单靠它挡不住跨 isolate 的重复请求，
 * 真正的去重在 pubapi.js 里叠加了一层 Cache API。
 */
const seenMiss = new Map();
export function shouldLogMiss(key, windowMs = 10 * 60_000, max = 4000) {
  const now = Date.now();
  const prev = seenMiss.get(key);
  if (prev && now - prev < windowMs) return false;
  if (seenMiss.size >= max) {
    for (const [k, at] of seenMiss) if (now - at >= windowMs) seenMiss.delete(k);
    if (seenMiss.size >= max) seenMiss.clear();
  }
  seenMiss.set(key, now);
  return true;
}
