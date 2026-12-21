/**
 * App 上下架检测（iTunes Lookup）
 *
 * 检测地区可配置：
 *   1) App 级：apps.check_regions（CSV，如 "us,hk,jp"），优先
 *   2) 全局：settings.check_regions（后台「系统设置」里改）
 *   3) 兜底：us,cn,hk,tw,jp
 *
 * ⚠ Apple 的 lookup 对共享出口 IP 有频率限制，Cloudflare Workers 出口常被直接 403。
 *   所以：串行 + 间隔 + 403/429/5xx 退避重试；仍失败时可选用 settings.appstore_proxy
 *   配一个中转（形如 https://relay.example.com/?url={url}）。
 *   失败时把每个地区的真实原因（HTTP 状态 / 超时 / 网络错误）写回 check_msg。
 */
import { nowIso, csvToList } from './util.js';
import { getCheckRegionsSetting, getSetting, DEFAULT_CHECK_REGIONS } from './db.js';

const LOOKUP_HOST = 'https://itunes.apple.com/lookup';
const TIMEOUT_MS = 8000;
const GAP_MS = 250;
const RETRY_DELAYS = [700, 2000];
const RETRYABLE = new Set([403, 429, 500, 502, 503, 504]);
const UA = 'AppAdminConsole/1.2 (+https://github.com/fzj270452746/app-admin-console)';
export const MAX_REGIONS = 20;


/** ISO 3166-1 alpha-2（App Store storefront 用的就是这套） */
export const REGION_CODES = new Set(
  ('ad ae af ag ai al am ao aq ar as at au aw ax az ba bb bd be bf bg bh bi bj bl bm bn bo bq br bs bt bv bw by bz ' +
    'ca cc cd cf cg ch ci ck cl cm cn co cr cu cv cw cx cy cz de dj dk dm do dz ec ee eg eh er es et fi fj fk fm fo fr ' +
    'ga gb gd ge gf gg gh gi gl gm gn gp gq gr gs gt gu gw gy hk hm hn hr ht hu id ie il im in io iq ir is it je jm jo jp ' +
    'ke kg kh ki km kn kp kr kw ky kz la lb lc li lk lr ls lt lu lv ly ma mc md me mf mg mh mk ml mm mn mo mp mq mr ms mt ' +
    'mu mv mw mx my mz na nc ne nf ng ni nl no np nr nu nz om pa pe pf pg ph pk pl pm pn pr ps pt pw py qa re ro rs ru rw ' +
    'sa sb sc sd se sg sh si sj sk sl sm sn so sr ss st sv sx sy sz tc td tf tg th tj tk tl tm tn to tr tt tv tw tz ua ug ' +
    'um us uy uz va vc ve vg vi vn vu wf ws ye yt za zm zw').split(' '),
);

/** 规范化地区码：两位字母，小写去重，最多 MAX_REGIONS 个 */
export function normalizeRegions(raw) {
  const out = [];
  for (const part of csvToList(raw)) {
    const code = part.toLowerCase();
    if (!/^[a-z]{2}$/.test(code) || out.includes(code)) continue;
    out.push(code);
    if (out.length >= MAX_REGIONS) break;
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 该 App 实际要查哪些地区 */
export async function regionsFor(env, app) {
  const own = normalizeRegions(app && app.check_regions);
  if (own.length) return own;
  let raw = '';
  try {
    raw = await getCheckRegionsSetting(env);
  } catch {
    /* 读不到就用默认 */
  }
  const codes = normalizeRegions(raw);
  return codes.length ? codes : normalizeRegions(DEFAULT_CHECK_REGIONS);
}

/** 读取可选的中转地址（{url} 占位符或前缀形式） */
async function proxyTemplate(env) {
  try {
    return String((await getSetting(env, 'appstore_proxy')) || '').trim();
  } catch {
    return '';
  }
}

function applyProxy(tpl, target) {
  if (!tpl) return target;
  const enc = encodeURIComponent(target);
  if (tpl.includes('{url}')) return tpl.replace(/\{url\}/g, enc);
  return tpl.replace(/\/+$/, '') + '/' + enc;
}

/**
 * 单地区查询（失败按 RETRYABLE 退避重试）
 * @returns {{country:string, item?:object, missing?:true, error?:string, limited?:boolean}}
 */
async function lookupOne(bundleId, country, proxy) {
  const target = `${LOOKUP_HOST}?bundleId=${encodeURIComponent(bundleId)}&country=${country}&limit=1`;
  const url = applyProxy(proxy, target);

  const attempt = async () => {
    let res;
    try {
      res = await fetch(url, {
        headers: { accept: 'application/json', 'user-agent': UA },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      const name = String((e && e.name) || '');
      const timedOut = name === 'TimeoutError' || name === 'AbortError';
      return { retry: true, error: timedOut ? '超时' : `网络错误 ${(e && e.message) || name || 'fetch failed'}` };
    }
    if (!res.ok) {
      return {
        retry: RETRYABLE.has(res.status),
        limited: res.status === 403 || res.status === 429,
        error: `HTTP ${res.status}`,
      };
    }
    let data;
    try {
      data = await res.json();
    } catch {
      return { retry: true, error: '响应不是 JSON' };
    }
    if (!Number.isInteger(data?.resultCount) || !Array.isArray(data.results)) {
      return { retry: true, error: '响应格式异常' };
    }
    if (data.resultCount === 0 || data.results.length === 0) return { missing: true };
    const item = data.results[0];
    if (!item || typeof item !== 'object') return { retry: false, error: '结果为空' };
    return { item };
  };

  let r = await attempt();
  for (const delay of RETRY_DELAYS) {
    if (!r.retry) break;
    await sleep(delay + Math.floor(Math.random() * 250));
    r = await attempt();
  }
  return { country, ...r };
}

/** 连通性自检：用已知在架的 App（默认 Facebook id=284882215）试一次查询 */
export async function probeLookup(env, { bundleId = '', trackId = '284882215', country = 'us' } = {}) {
  const proxy = await proxyTemplate(env);
  const q = bundleId
    ? `bundleId=${encodeURIComponent(bundleId)}`
    : `id=${encodeURIComponent(trackId)}`;
  const target = `${LOOKUP_HOST}?${q}&country=${encodeURIComponent(country)}&limit=1`;
  const url = applyProxy(proxy, target);
  const t0 = Date.now();
  try {
    const res = await fetch(url, {
      headers: { accept: 'application/json', 'user-agent': UA },
      signal: AbortSignal.timeout(10000),
    });
    const text = await res.text();
    let data = null;
    try {
      data = JSON.parse(text);
    } catch {
      /* 不是 JSON */
    }
    const item = data && Array.isArray(data.results) ? data.results[0] : null;
    return {
      ok: res.ok && !!item,
      status: res.status,
      ms: Date.now() - t0,
      via: proxy ? 'proxy' : 'direct',
      count: data && Number.isInteger(data.resultCount) ? data.resultCount : null,
      name: (item && item.trackName) || '',
      version: (item && item.version) || '',
      head: text.slice(0, 140),
    };
  } catch (e) {
    return { ok: false, status: 0, ms: Date.now() - t0, via: proxy ? 'proxy' : 'direct', error: String((e && e.message) || e) };
  }
}

export async function checkAppAvailability(env, app) {
  const bundleId = String((app && app.bundle_id) || '').trim();
  if (!bundleId) {
    return { status: 'unknown', msg: '未配置 Bundle ID，无法自动检测' };
  }

  const regions = await regionsFor(env, app);
  const proxy = await proxyTemplate(env);
  const results = [];
  for (let i = 0; i < regions.length; i += 1) {
    if (i) await sleep(GAP_MS);
    results.push(await lookupOne(bundleId, regions[i], proxy));
  }

  const hit = results.find((r) => r.item);
  if (hit) {
    const it = hit.item;
    return {
      status: 'online',
      msg: `在架 · ${it.trackName || bundleId} v${it.version || '?'} · ${hit.country.toUpperCase()}`,
      trackId: it.trackId || '',
      trackName: it.trackName || '',
    };
  }

  const failed = results.filter((r) => r.error);
  const missing = results.filter((r) => r.missing);
  if (failed.length) {
    const detail = failed.map((r) => `${r.country.toUpperCase()}: ${r.error}`).join('；');
    const extra = missing.length ? `；${missing.length} 个地区无结果` : '';
    const limited = failed.some((r) => r.limited);
    const hint = limited
      ? proxy
        ? '；中转地址也无法取到数据，请检查中转服务'
        : '；Apple 对 Cloudflare 出口 IP 限流，可在「系统设置 → App Store 查询中转」配一个中转地址'
      : '';
    return { status: 'unknown', msg: `App Store 查询失败（${detail}${extra}）${hint}`, failed: true };
  }

  return {
    status: 'offline',
    msg: `App Store 未检索到该 Bundle ID（${regions.map((r) => r.toUpperCase()).join('/')} 区均无结果），可能已下架`,
  };
}

export async function refreshAppStatus(env, app) {
  const startedAt = nowIso();
  const r = await checkAppAvailability(env, app);
  const result = await env.DB.prepare(
    `UPDATE apps SET status = COALESCE(?, status), check_at = ?, check_msg = ?
     WHERE id = ? AND COALESCE(bundle_id, '') = ? AND COALESCE(check_at, '') <= ?`,
  )
    .bind(r.failed ? null : r.status, startedAt, r.msg, app.id, app.bundle_id || '', startedAt)
    .run();
  if (!result.meta.changes) return { status: 'unknown', msg: 'App 配置或检测结果已更新，请刷新后重试', failed: true };
  return { ...r, check_at: startedAt };
}
