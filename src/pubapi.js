/**
 * 对外业务接口
 *   https://<worker>/i/<appid>/<接口名>
 *   https://<app.domain>/<接口名>        （自定义域名绑定到 Worker 后可用）
 *
 * A/B 面规则：
 *   App 开启 B 面 且 该接口配置了 B 面返回 且 访问限制条件满足 → 返回 B 面
 *   其余情况一律返回 A 面
 * 访问限制（两项独立）：
 *   IP  项：服务端根据请求源 IP 判定 Country Code（Cloudflare cf.country）
 *   地区项：App 端上报的 Locale.current.regionCode（默认参数名 region）
 *   拒绝名单命中 → 返回 A 面
 *   允许名单非空且未命中 → 返回 A 面
 *   限制项不拦截请求，只作为 B 面的开启条件
 * 审核来源兜底：
 *   请求来自 Apple（ASN 714 / AS 组织名含 Apple）或爱尔兰 → 无条件返回 A 面，
 *   不受 App 的 A/B 开关与接口限制影响（App Store 审核必须看到稳定版本）
 */
import { csvToList, clientIp, nowIso, safeJson, jsonResp, truncate, shouldLogMiss } from './util.js';
import { encryptPayload, decryptPayload } from './crypto.js';
import {
  ensureInit,
  cachedLogKeep,
  logKeepStale,
  primeLogKeep,
  trimLogs,
  cachedLogMode,
  logModeStale,
  primeLogMode,
} from './db.js';
import { hostnameKey } from './domain.js';

/**
 * 日志上限的执行时机：
 *   - 正常调用：每写入 N 条、或距上次清理超过 5 分钟就清一次（见 trimIfNeeded），
 *     把超出量压在 N 条以内，避免 burst 流量把日志堆起来
 *   - 定时任务：每 6 小时兜底全量清理一次（index.js scheduled）
 *   - 后台改设置：保存时立即清理一次（api.js PUT /api/settings）
 */
const lastTrimAt = new Map();
const writesSinceTrim = new Map();
const TRIM_GAP_MS = 5 * 60_000;
const TRIM_EVERY_WRITES = 10;


const RESERVED_ENDPOINTS = ['api', 'health', 'index.html', 'app.js', 'style.css'];

export function isReservedEndpoint(name) {
  const lower = name.toLowerCase();
  return RESERVED_ENDPOINTS.includes(lower) || lower.startsWith('api/');
}

/** 字符串名单匹配（支持 * 通配，大小写不敏感） */
function matchAny(list, value) {
  const v = String(value || '').trim();
  if (!v) return false;
  const lv = v.toLowerCase();
  return list.some((raw) => {
    const p = String(raw || '').trim();
    if (!p) return false;
    if (p === '*') return true;
    if (p.includes('*')) {
      const rx = new RegExp(
        '^' + p.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$',
        'i',
      );
      return rx.test(v);
    }
    return p.toLowerCase() === lv;
  });
}

/* ── 找 App ───────────────────────────────────────────── */
export async function resolveHostApp(env, host) {
  await ensureInit(env);
  const h = hostnameKey(host);
  const labels = h.split('.');
  const suffixes = labels.map((_, index) => labels.slice(index).join('.'));
  const { results: matches } = await env.DB.prepare(
    `SELECT *, length(rtrim(domain, '.')) AS specificity, 0 AS previous
       FROM apps WHERE lower(rtrim(domain, '.')) IN (SELECT value FROM json_each(?))
     UNION ALL
     SELECT *, length(?) AS specificity, 1 AS previous
       FROM apps WHERE domain_cleanup <> '' AND lower(rtrim(domain_cleanup, '.')) = ?
     ORDER BY specificity DESC, previous ASC LIMIT 2`,
  ).bind(JSON.stringify(suffixes), h, h).all();
  const [first, second] = matches;
  const ambiguous = !!second && first.specificity === second.specificity && first.previous === second.previous;
  return ambiguous ? null : first || null;
}

/* ── 参数解析与校验 ───────────────────────────────────── */
function parsePostBody(rawText, contentType) {
  const ct = String(contentType || '');
  if (ct.includes('application/json') || rawText.trim().startsWith('{')) {
    return safeJson(rawText, {});
  }
  if (ct.includes('application/x-www-form-urlencoded')) {
    const out = Object.create(null);
    for (const [k, v] of new URLSearchParams(rawText)) out[k] = v;
    return out;
  }
  return safeJson(rawText, { _raw: rawText });
}

function coerceParams(params, source) {
  const out = Object.create(null);
  const errors = [];
  for (const p of params) {
    let rawV = Object.hasOwn(source, p.name) ? source[p.name] : undefined;
    if (rawV === undefined || rawV === null || rawV === '') {
      if (p.required) {
        errors.push(`missing parameter: ${p.name}`);
        continue;
      }
      if (p.default === undefined || p.default === '') continue;
      rawV = p.default;
    }
    switch (p.type) {
      case 'number': {
        const n = typeof rawV === 'number' || (typeof rawV === 'string' && rawV.trim()) ? Number(rawV) : NaN;
        if (!Number.isFinite(n)) errors.push(`参数 ${p.name} 应为数字`);
        else out[p.name] = n;
        break;
      }
      case 'boolean':
        out[p.name] = !(rawV === 'false' || rawV === '0' || rawV === false || rawV === 0);
        break;
      case 'json': {
        const invalid = Symbol();
        const v = typeof rawV === 'string' ? safeJson(rawV, invalid) : rawV;
        if (v === invalid) errors.push(`参数 ${p.name} 应为有效的 JSON`);
        else out[p.name] = v;
        break;
      }
      default:
        out[p.name] = String(rawV);
    }
  }
  return { values: out, errors };
}

export function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-allow-headers': 'content-type, authorization, x-requested-with, x-region',
    'access-control-max-age': '86400',
  };
}

/* ── 访问限制判定 ─────────────────────────────────────── */
/**
 * @returns {{blocked:boolean, reason:string, bEligible:boolean, hits:string[]}}
 */
function evaluateRestrictions(ep, ctx) {
  const hits = [];
  let bEligible = true;

  // 单项判定：命中拒绝名单，或允许名单非空但未命中 → 该项不通过（返回 A 面）
  // 两个名单是并列的排除条件，不做先后取舍

  // 1) IP 项：服务端根据请求源 IP 判定的 Country Code
  if (ep.ip_restrict_enabled) {
    const c = String(ctx.ipCountry || '').toUpperCase();
    const deny = csvToList(ep.ip_deny_list).map((x) => x.toUpperCase());
    const allow = csvToList(ep.ip_allow_list).map((x) => x.toUpperCase());
    if (c && matchAny(deny, c)) {
      bEligible = false;
      hits.push(`ip country ${c} in deny list`);
    }
    if (allow.length && (!c || !matchAny(allow, c))) {
      bEligible = false;
      hits.push(`ip country ${c || 'unknown'} not in allow list`);
    }
  }

  // 2) 地区项：App 端上报的 Locale.current.regionCode
  if (ep.region_restrict_enabled) {
    const r = String(ctx.region || '').toUpperCase();
    const deny = csvToList(ep.region_deny_list).map((x) => x.toUpperCase());
    const allow = csvToList(ep.region_allow_list).map((x) => x.toUpperCase());
    if (r && matchAny(deny, r)) {
      bEligible = false;
      hits.push(`region ${r} in deny list`);
    }
    if (allow.length && (!r || !matchAny(allow, r))) {
      bEligible = false;
      hits.push(`region ${r || 'unknown'} not in allow list`);
    }
  }

  return { bEligible, hits };
}

/* ── 审核来源：强制 A 面 ──────────────────────────────── */
/**
 * App Store 审核流量必须看到 A 面（稳定版本），即使线上正开着 B 面灰度。
 * 判定依据来自 Cloudflare 的 request.cf：
 *   - asn = 714（Apple Inc.）
 *   - asOrganization 含 Apple（ASN 归属名兜底）
 *   - country = IE（爱尔兰，Apple 欧洲总部 Cork）
 * 命中后无条件覆盖选面结果，不写进接口的访问限制配置。
 */
const APPLE_ASN = '714';
const APPLE_ORG_RE = /\bapple\b/i;
const IRELAND_COUNTRY = 'IE';

export function reviewSourceReason(cf) {
  const asn = String((cf && cf.asn) || '');
  if (asn === APPLE_ASN) return 'apple_asn';
  const org = String((cf && cf.asOrganization) || '');
  if (org && APPLE_ORG_RE.test(org)) return 'apple_as_org';
  const country = String((cf && cf.country) || '').toUpperCase();
  if (country === IRELAND_COUNTRY) return 'ireland';
  return '';
}

/**
 * 404 去重：isolate 内存快路径 + Cache API（同机房、跨 isolate 有效）。
 * 扫描器拿同一个名字反复撞时，10 分钟内每个 机房 / IP / 接口名 只落一条日志，
 * 避免把 request_logs 和 D1 写额度刷满。Cache API 不可用时退回内存去重。
 */
const MISS_BUDGET = 10;
const MISS_BUDGET_TTL = 600;

/**
 * 每个 IP 的 404 预算：10 分钟内同一个「App + IP」最多记 10 条「接口不存在」。
 * 超出后就静默（不写日志），避免未知扫描器换个路径就多一条记录。
 * 计数放 Cache API（同机房跨 isolate 生效），拿不到 Cache API 就只靠路径去重。
 */
async function missBudgetExceeded(request, key, max = MISS_BUDGET) {
  try {
    const u = new URL(request.url);
    u.pathname = '/__404budget';
    u.search = '?k=' + encodeURIComponent(key);
    const cacheKey = new Request(u.toString(), { method: 'GET' });
    const hit = await caches.default.match(cacheKey);
    const n = hit ? Number(await hit.text()) || 0 : 0;
    if (n >= max) return true;
    await caches.default.put(
      cacheKey,
      new Response(String(n + 1), { headers: { 'cache-control': `max-age=${MISS_BUDGET_TTL}` } }),
    );
  } catch {
    /* Cache API 不可用就不做预算 */
  }
  return false;
}

async function shouldLogMissSlow(request, key, budgetKey) {
  if (!shouldLogMiss(key)) return false;
  if (await missBudgetExceeded(request, budgetKey)) return false;
  try {
    const u = new URL(request.url);
    u.pathname = '/__404miss';
    u.search = '?k=' + encodeURIComponent(key);
    const cacheKey = new Request(u.toString(), { method: 'GET' });
    const hit = await caches.default.match(cacheKey);
    if (hit) return false;
    await caches.default.put(
      cacheKey,
      new Response('1', { headers: { 'cache-control': 'max-age=600' } }),
    );
  } catch {
    /* Cache API 不可用（本地 dev / 特殊情况）就只靠内存去重 */
  }
  return true;
}

/* ── 主入口 ───────────────────────────────────────────── */
export async function handlePublic(request, env, ctx, url, hostApp = null) {
  await ensureInit(env);
  // 日志上限 / 记录范围缓存过期就异步刷新（不阻塞这次请求）
  if (logKeepStale()) {
    const p = primeLogKeep(env).catch(() => {});
    if (ctx && ctx.waitUntil) ctx.waitUntil(p);
  }
  if (logModeStale()) {
    const p = primeLogMode(env).catch(() => {});
    if (ctx && ctx.waitUntil) ctx.waitUntil(p);
  }
  // domain（默认）：只记「自定义域名 + 已配置接口名」的调用；all：全记
  const logMode = cachedLogMode() || 'domain';
  const m = request.method.toUpperCase();

  if (m === 'OPTIONS') {
    return new Response(null, { status: 204, headers: corsHeaders() });
  }

  let appRow = hostApp;
  let endpointName;
  try {
    if (hostApp) {
      endpointName = decodeURIComponent(url.pathname.slice(1));
    } else {
      const path = /^\/i\/([^/]+)\/(.+)$/.exec(url.pathname);
      if (!path) {
        return jsonResp({ code: '404', msg: '路径格式应为 /i/<appid>/<接口名>' }, 404, corsHeaders());
      }
      const [, appid, name] = path;
      endpointName = decodeURIComponent(name);
      appRow = await env.DB.prepare('SELECT * FROM apps WHERE appid = ?').bind(appid).first();
    }
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
    return jsonResp({ code: '400', msg: '接口路径编码无效' }, 400, corsHeaders());
  }

  if (!appRow) {
    return jsonResp({ code: '404', msg: 'App 不存在或域名未绑定' }, 404, corsHeaders());
  }

  const ip = clientIp(request);
  const cf = request.cf || {};
  // Apple / 爱尔兰来源：审核期间固定看 A 面
  const forceA = reviewSourceReason(cf);
  const baseHeaders = { ...corsHeaders(), 'cache-control': 'no-store' };

  const writeLog = (extra) => {
    // 默认只记自定义域名上的调用：/i/<appid>/<接口名> 这类路径不落库
    if (logMode !== 'all' && !hostApp) return;
    const stmt = env.DB.prepare(
      `INSERT INTO request_logs
       (app_id, endpoint_id, endpoint_name, method, path, ip, country, region, city, colo, asn, as_organization, ua,
        status_code, blocked, ab_side, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).bind(
      appRow.id,
      extra.endpoint_id ?? null,
      endpointName,
      m,
      url.pathname + (url.search || ''),
      ip,
      cf.country || '',
      cf.region || cf.regionCode || '',
      cf.city || '',
      cf.colo || '',
      cf.asn ? String(cf.asn) : '',
      truncate(String(cf.asOrganization || '').trim(), 256),
      truncate(request.headers.get('user-agent') || '', 512),
      extra.status_code ?? 200,
      extra.blocked ? 1 : 0,
      extra.side || (forceA || !appRow.ab_enabled ? 'A' : 'B'),
      nowIso(),
    );
    const after = () => trimIfNeeded();
    if (ctx && ctx.waitUntil) ctx.waitUntil(stmt.run().then(after).catch(() => {}));
    else stmt.run().then(after).catch(() => {});
  };

  /** 超出「每 App 保留条数」就删最旧的：每 TRIM_EVERY_WRITES 条或 5 分钟触发一次 */
  const trimIfNeeded = () => {
    const keep = cachedLogKeep();
    if (!keep) return undefined;
    const id = appRow.id;
    const writes = (writesSinceTrim.get(id) || 0) + 1;
    writesSinceTrim.set(id, writes);
    const now = Date.now();
    const due = writes >= TRIM_EVERY_WRITES || now - (lastTrimAt.get(id) || 0) >= TRIM_GAP_MS;
    if (!due) return undefined;
    writesSinceTrim.set(id, 0);
    lastTrimAt.set(id, now);
    return trimLogs(env, id, keep).catch(() => {});
  };

  const getEndpoint = (name) => env.DB.prepare(
    'SELECT * FROM endpoints WHERE app_id = ? AND name = ?',
  ).bind(appRow.id, name).first();
  let endpoint = await getEndpoint(endpointName);
  const ownPrefix = `i/${appRow.appid}/`;
  if (!endpoint && hostApp && endpointName.startsWith(ownPrefix)) {
    endpointName = endpointName.slice(ownPrefix.length);
    endpoint = await getEndpoint(endpointName);
  }

  if (!endpoint || endpoint.status === 'offline') {
    // 默认（domain）模式下「接口不存在」完全不落库；只有 all 模式才记，且仍走去重 + 每 IP 预算
    if (logMode === 'all' && await shouldLogMissSlow(request, `${appRow.id}|${ip}|${endpointName}`, `${appRow.id}|${ip}`)) {
      writeLog({ status_code: 404, blocked: 1, side: 'A' });
    }
    return jsonResp({ code: '404', msg: '接口不存在' }, 404, baseHeaders);
  }

  const side = !forceA && appRow.ab_enabled ? 'B' : 'A';
  // A/B 调试头：默认不返回，避免所有 App 域名共享同一组特征头
  // 需要排查选面问题时把 EXPOSE_AB_HEADERS 设为 "1"
  const exposeAb = String(env.EXPOSE_AB_HEADERS || '') === '1';
  const headers = exposeAb ? { ...baseHeaders, 'x-app-side': side } : { ...baseHeaders };

  /* 1. 请求方法 */
  const needMethod = String(endpoint.method || 'GET').toUpperCase();
  const allowedMethods = needMethod === 'POST' ? ['POST', 'PUT', 'PATCH'] : ['GET', 'HEAD'];
  if (!allowedMethods.includes(m)) {
    writeLog({ endpoint_id: endpoint.id, status_code: 405, blocked: 1, side: 'A' });
    return jsonResp({ code: '405', msg: `only ${needMethod} allowed` }, 405, {
      ...headers,
      allow: [...allowedMethods, 'OPTIONS'].join(', '),
    });
  }

  /* 2. 读取入参（时区等限制条件也来自入参） */
  let source = {};
  if (needMethod === 'GET') {
    source = Object.fromEntries(url.searchParams.entries());
  } else {
    const rawText = await request.text().catch(() => '');
    let parsed = parsePostBody(rawText, request.headers.get('content-type'));

    if (endpoint.encrypt_enabled && endpoint.encrypt_type !== 'none') {
      const cipher = parsed && (parsed.data || parsed.payload || parsed.body);
      if (!cipher) {
        writeLog({ endpoint_id: endpoint.id, status_code: 400, blocked: 1, side: 'A' });
        // 客户端没带参数（非加密接口也会走到「缺少必填参数」）→ 统一给一句英文，别把
        // 加密细节（data 字段 / aes）暴露给调用方
        return jsonResp({ code: '400', msg: 'missing parameter' }, 400, headers);
      }
      try {
        parsed = await decryptPayload(cipher, endpoint.encrypt_type, endpoint.encrypt_key, endpoint.encrypt_iv);
      } catch (e) {
        writeLog({ endpoint_id: endpoint.id, status_code: 400, blocked: 1, side: 'A' });
        return jsonResp({ code: '400', msg: '参数解密失败: ' + e.message }, 400, headers);
      }
    }
    source = parsed && typeof parsed === 'object' ? parsed : {};
  }

  /* 3. 访问限制：拒绝名单拦截 + 允许名单决定 B 面资格 */
  const regionParam = String(endpoint.region_param || 'region').trim() || 'region';
  const regionValue =
    (Object.hasOwn(source, regionParam) ? source[regionParam] : undefined) ??
    url.searchParams.get(regionParam) ??
    request.headers.get('x-region') ??
    '';

  const verdict = evaluateRestrictions(endpoint, {
    ip,
    ipCountry: cf.country || '',
    region: regionValue,
  });
  // 限制条件只决定能否走 B 面，不拦截请求

  /* 4. 参数校验 */
  const paramsDef = safeJson(endpoint.params_json, []);

  // 严格模式（默认开）：body 里出现没声明的参数就报错。
  // 只看 POST 家族的 body —— GET 的 query 常带 _t、版本号之类缓存参数，不查。
  // 地区参数名（region_param）本身是限制条件，允许出现在 body 里。
  if (needMethod === 'POST' && endpoint.strict_params) {
    const declared = new Set(paramsDef.map((p) => p && p.name).filter(Boolean));
    declared.add(String(endpoint.region_param || 'region').trim() || 'region');
    const extra = Object.keys(source || {}).filter((k) => !declared.has(k));
    if (extra.length) {
      writeLog({ endpoint_id: endpoint.id, status_code: 400, blocked: 1, side: 'A' });
      return jsonResp({ code: '400', msg: 'unknown parameter: ' + extra.join(', ') }, 400, headers);
    }
  }

  // 一个参数都没带、而接口有必填项 → 只说一句 missing parameter
  // （比逐项中文报错更适合给客户端看：调用方在没传参时也不需要知道字段名）
  const providedNothing = !source || !Object.keys(source).length;
  if (providedNothing && paramsDef.some((p) => p && p.required)) {
    writeLog({ endpoint_id: endpoint.id, status_code: 400, blocked: 1, side: 'A' });
    return jsonResp({ code: '400', msg: 'missing parameter' }, 400, headers);
  }
  const { errors } = coerceParams(paramsDef, source);
  if (errors.length) {
    writeLog({ endpoint_id: endpoint.id, status_code: 400, blocked: 1, side: 'A' });
    return jsonResp({ code: '400', msg: errors.join('; ') }, 400, headers);
  }

  /* 5. 选择 A 面 / B 面 */
  const hasB = !!endpoint.response_b_json;
  let useB = false;
  let abReason = '';

  if (forceA) abReason = 'force_a:' + forceA;
  else if (!appRow.ab_enabled) abReason = 'ab_off';
  else if (!hasB) abReason = 'no_b_config';
  else if (!verdict.bEligible) abReason = 'restriction:' + (verdict.hits[0] || 'not_matched');
  else {
    useB = true;
    abReason = 'b_matched';
  }

  const code = String((useB ? endpoint.response_b_code : endpoint.response_code) || '200');
  const dataObj = useB
    ? safeJson(endpoint.response_b_json, {})
    : safeJson(endpoint.response_json, {});

  let payload = dataObj;
  try {
    payload = await encryptPayload(
      dataObj,
      endpoint.encrypt_enabled ? endpoint.encrypt_type : 'none',
      endpoint.encrypt_key,
      endpoint.encrypt_iv,
    );
  } catch (e) {
    writeLog({ endpoint_id: endpoint.id, status_code: 500, blocked: 0, side: useB ? 'B' : 'A' });
    return jsonResp({ code: '500', msg: '返回值加密失败' }, 500, headers);
  }

  writeLog({
    endpoint_id: endpoint.id,
    status_code: 200,
    blocked: 0,
    side: useB ? 'B' : 'A',
  });

  return jsonResp({ code, data: payload }, 200, {
    ...headers,
    ...(exposeAb ? { 'x-ab-side': useB ? 'B' : 'A', 'x-ab-reason': abReason } : {}),
  });
}
