/**
 * 自定义域名自动绑定（Cloudflare Custom Domain API）
 *
 * 一次性准备（必须在 Cloudflare 侧做一次，Worker 不能给自己绑域名）：
 *   1. App 域名所在的 Zone 已托管在同一个 Cloudflare 账号；
 *   2. 给 Worker 配一个 API 令牌：
 *        npx wrangler secret put CF_API_TOKEN
 *      权限：Account → Workers Scripts:Edit、Zone → Zone:Read、Zone → Workers Routes:Edit
 *   3. 可选：CF_ACCOUNT_ID（多账号时指定）、WORKER_NAME（wrangler.toml 的 [vars] 里已给默认值）
 *
 * 之后：后台创建 / 修改 App 时会自动调用本模块绑定域名，无需再进 Cloudflare 控制台。
 */

import { isReservedHost } from './surface.js';
import { randomToken } from './util.js';

export class DomainError extends Error {
  constructor(message, code = 'api') {
    super(message);
    this.code = code;
  }
}

const CF_DEFAULT = 'https://api.cloudflare.com/client/v4';

/** Worker 名称（Custom Domain 的 service 字段） */
export function workerName(env) {
  return String(env.WORKER_NAME || env.CF_WORKER_NAME || 'app-server').trim();
}

/** 是否配置了令牌（未配置时后台显示为「需手动绑定」） */
export function domainConfigured(env) {
  return !!(env.CF_API_TOKEN && String(env.CF_API_TOKEN).trim());
}

function apiBase(env) {
  return String(env.CF_API_BASE || CF_DEFAULT).replace(/\/+$/, '');
}

function tokenKey(env) {
  const t = String(env.CF_API_TOKEN || '');
  return t.length > 10 ? t.slice(0, 6) + ':' + t.slice(-4) : t;
}

export function hostnameKey(host) {
  return String(host || '').trim().toLowerCase().replace(/\.+$/, '');
}

export function isManagedEntryHost(env, host) {
  const h = hostnameKey(host);
  return isReservedHost(env, h) || h === 'workers.dev' || h.endsWith('.workers.dev') ||
    ['localhost', '127.0.0.1', '[::1]'].includes(h);
}

export function parseAppDomain(env, input) {
  if (typeof input !== 'string' || !input.trim()) throw new DomainError('域名不能为空', 'input');
  let url;
  try {
    const value = input.trim();
    url = new URL(value.includes('://') ? value : 'https://' + value);
  } catch {
    throw new DomainError('请输入有效的域名', 'input');
  }
  const host = hostnameKey(url.hostname);
  const labels = host.split('.');
  if (!['http:', 'https:'].includes(url.protocol) || url.port || url.username || url.password ||
      !url.hostname || host.length > 253 || labels.length < 2 || /^[\d.]+$/.test(host) ||
      labels.some((label) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label))) {
    throw new DomainError('请输入有效的域名', 'input');
  }
  if (isManagedEntryHost(env, host)) {
    throw new DomainError('该域名是保留入口', 'input');
  }
  return host;
}

// 多个 Worker 实例可能同时改同一个域名。锁超时留出 Cloudflare 请求和补偿的时间。
export async function withDomainLocks(env, keys, action) {
  const owner = randomToken();
  const held = [];
  try {
    for (const key of new Set(keys)) {
      const now = Date.now();
      const result = await env.DB.prepare(
        `INSERT INTO domain_locks (key, owner, expires_at) VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET owner = excluded.owner, expires_at = excluded.expires_at
         WHERE domain_locks.expires_at <= ?`,
      ).bind(key, owner, now + 300_000, now).run();
      if (!result.meta.changes) throw new DomainError('该域名或 App 正在更新，请稍后重试', 'busy');
      held.push(key);
    }
    return await action();
  } finally {
    if (held.length) {
      try {
        await env.DB.batch(held.map((key) =>
          env.DB.prepare('DELETE FROM domain_locks WHERE key = ? AND owner = ?').bind(key, owner)));
      } catch (error) {
        console.error('[domain lock release failed]', error);
      }
    }
  }
}

function errMsg(res) {
  const e = (res && res.errors && res.errors[0]) || {};
  return String(e.message || (res && res.error) || 'Cloudflare API 调用失败');
}

async function cf(env, path, init = {}) {
  let res;
  let body;
  try {
    res = await fetch(apiBase(env) + path, {
      ...init,
      signal: AbortSignal.timeout(8000),
      headers: {
        Authorization: 'Bearer ' + String(env.CF_API_TOKEN).trim(),
        'Content-Type': 'application/json',
        ...(init.headers || {}),
      },
    });
    body = await res.text();
  } catch (e) {
    throw new DomainError('请求 Cloudflare API 失败：' + ((e && e.message) || e), 'network');
  }
  try {
    return JSON.parse(body);
  } catch {
    // Cloudflare 的 DELETE 类接口成功时返回 204 + 空响应体（不是 JSON）：
    // 这类响应要按成功处理，否则「解绑成功」会被当成失败（报 HTTP 204）
    if (res.ok && !body.trim()) return { success: true, result: null };
    return { success: false, errors: [{ message: body.slice(0, 200) || 'HTTP ' + res.status }] };
  }
}

/* ── 账号 / Zone（带模块级缓存，避免每次请求都打 API） ── */
const zoneCache = new Map(); // key -> { at, list }

export async function accountId(env) {
  const fixed = String(env.CF_ACCOUNT_ID || '').trim();
  if (!/^[a-f0-9]{32}$/i.test(fixed)) throw new DomainError('请指定目标工作组 CF_ACCOUNT_ID');
  return fixed;
}

export async function loadZones(env) {
  const acc = await accountId(env);
  const key = tokenKey(env) + '|' + acc;
  const hit = zoneCache.get(key);
  if (hit && Date.now() - hit.at < 60_000) return hit.list;
  let out = [];
  for (let page = 1; page <= 5; page++) {
    const r = await cf(
      env,
      `/zones?account.id=${encodeURIComponent(acc)}&per_page=50&page=${page}`,
    );
    if (!r.success) throw new DomainError('读取 Zone 列表失败：' + errMsg(r));
    out = out.concat(r.result || []);
    const info = r.result_info || {};
    if (!info.total_pages || page >= info.total_pages) break;
  }
  zoneCache.set(key, { at: Date.now(), list: out });
  return out;
}

/** 域名是否命中某条 Workers Route 的 pattern（支持 * 通配） */
export function routeMatchesHost(pattern, host) {
  const p = String(pattern || '').toLowerCase().replace(/\/\*+$/, '');
  const h = String(host || '').toLowerCase();
  if (!p) return false;
  if (p === '*') return true;
  if (p.startsWith('*.')) return h.endsWith(p.slice(1)) && h.length > p.length - 1;
  return p === h;
}

async function zoneRoutes(env, zoneId) {
  const r = await cf(env, `/zones/${zoneId}/workers/routes`);
  if (!r.success) throw new DomainError('读取 Workers 路由失败：' + errMsg(r));
  return r.result || [];
}

/** 取最长的匹配 Zone（a.b.example.com → example.com） */
export function zoneForHost(zones, host) {
  const h = hostnameKey(host);
  if (!h) return null;
  let best = null;
  for (const z of zones || []) {
    const n = String(z.name || '').toLowerCase();
    if (!n) continue;
    if (h === n || h.endsWith('.' + n)) {
      if (!best || n.length > String(best.name).length) best = z;
    }
  }
  return best;
}

/* ── 绑定 / 解绑 ───────────────────────────────────────── */
export async function findBinding(env, host) {
  const acc = await accountId(env);
  const h = hostnameKey(host);
  const r = await cf(env, `/accounts/${acc}/workers/domains?hostname=${encodeURIComponent(h)}`);
  if (!r.success) throw new DomainError('读取自定义域名列表失败：' + errMsg(r));
  return (r.result || []).find((d) => hostnameKey(d.hostname) === h) || null;
}

function assertOwnBinding(env, binding) {
  if (binding.service !== workerName(env) || binding.environment !== 'production') {
    throw new DomainError('该域名已绑定到其他 Worker 或环境', 'conflict');
  }
}

export async function checkAppBinding(env, host) {
  const h = parseAppDomain(env, host);
  const binding = await findBinding(env, h);
  if (!binding) return { status: 'none', msg: 'Cloudflare 侧尚未绑定该域名' };
  assertOwnBinding(env, binding);
  return { status: 'bound', msg: '该域名已绑定到本 Worker' };
}

export async function bindDomain(env, host) {
  if (!domainConfigured(env)) throw new DomainError('未配置 CF_API_TOKEN', 'noconf');
  const h = parseAppDomain(env, host);
  const acc = await accountId(env);
  const zone = zoneForHost(await loadZones(env), h);
  if (!zone) {
    throw new DomainError(
      `域名 ${h} 不在本 Cloudflare 账号的 Zone 内（或 API 令牌未授权该 Zone）。` +
        `请先把该域名托管到 Cloudflare，并确保令牌的 Zone 权限覆盖它`,
      'nozone',
    );
  }
  // 同 Zone 上的通配路由（如 *.zone/*）会优先于自定义域名，绑了也拿不到流量
  const routes = await zoneRoutes(env, zone.id);
  const clash = routes.find(
    (x) => routeMatchesHost(x.pattern, h) && String(x.script || '') !== workerName(env),
  );
  if (clash) {
    throw new DomainError(
      `该域名被 Zone 上的 Workers 路由 ${clash.pattern}（→ ${clash.script || '其它 Worker'}）优先匹配，` +
        `绑定后请求不会进入本 Worker；请先删除或调整该路由`,
      'route',
    );
  }

  const existing = await findBinding(env, h);
  if (existing) {
    assertOwnBinding(env, existing);
    return { hostname: h, zone: zone.name, created: false, msg: '该域名已绑定到本 Worker' };
  }
  const r = await cf(env, `/accounts/${acc}/workers/domains`, {
    method: 'PUT',
    body: JSON.stringify({
      environment: 'production',
      hostname: h,
      service: workerName(env),
      zone_id: zone.id,
    }),
  });
  if (r.success) {
    return { hostname: h, zone: zone.name, created: true, msg: '已绑定，Cloudflare 正在签发证书' };
  }
  const m = errMsg(r);
  if (/already|exist|duplicate|已被/i.test(m)) {
    const binding = await findBinding(env, h);
    if (binding) {
      assertOwnBinding(env, binding);
      return { hostname: h, zone: zone.name, created: false, msg: '该域名已绑定到本 Worker' };
    }
  }
  throw new DomainError(m, 'api');
}

export async function unbindDomain(env, host, { ownedOnly = false } = {}) {
  if (!domainConfigured(env)) throw new DomainError('未配置 CF_API_TOKEN', 'noconf');
  const acc = await accountId(env);
  const h = ownedOnly ? hostnameKey(host) : parseAppDomain(env, host);
  if (!h || isManagedEntryHost(env, h)) return { hostname: h, msg: '保留入口无需解绑' };
  const hit = await findBinding(env, h);
  if (!hit) return { hostname: h, msg: '该域名当前未绑定' };
  if (ownedOnly && (hit.service !== workerName(env) || hit.environment !== 'production'))
    return { hostname: h, msg: '该域名由其他 Worker 或环境管理' };
  assertOwnBinding(env, hit);
  const r = await cf(env, `/accounts/${acc}/workers/domains/${hit.id}`, { method: 'DELETE' });
  if (!r.success && !/not found|does not exist/i.test(errMsg(r))) {
    throw new DomainError(errMsg(r), 'api');
  }
  return { hostname: h, msg: '已解绑' };
}

/**
 * 供 API 层调用：绑定并把结果整理成可直接落库的状态
 * status: bound | error | unsupported | none
 */
export async function attachForApp(env, host) {
  if (!domainConfigured(env)) {
    return { status: 'unsupported', msg: '未配置 CF_API_TOKEN，需在 Cloudflare 控制台手动绑定域名' };
  }
  try {
    const r = await bindDomain(env, host);
    return { status: 'bound', msg: r.msg, zone: r.zone, created: r.created };
  } catch (e) {
    const code = (e && e.code) || 'api';
    return {
      status: code === 'noconf' ? 'unsupported' : 'error',
      msg: String((e && e.message) || e),
    };
  }
}

/** 供 API 层调用：解绑（失败不抛，返回状态文本） */
export async function detachForApp(env, host, options) {
  if (!domainConfigured(env)) return { status: 'unsupported', msg: '' };
  try {
    const r = await unbindDomain(env, host, options);
    return { status: 'none', msg: r.msg };
  } catch (e) {
    return { status: 'error', msg: String((e && e.message) || e) };
  }
}
