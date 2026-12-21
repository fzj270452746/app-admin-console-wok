/**
 * 管理后台 API
 */
import {
  parseCookies,
  cookie,
  jsonResp,
  ok,
  fail,
  readJson,
  safeJson,
  nowIso,
  listToCsv,
  rateLimit,
  clientIp,
  randomToken,
} from './util.js';
import {
  verifyPassword,
  hashPassword,
  newSalt,
  signSession,
  verifySession,
  generateAesMaterial,
  encryptPayload,
} from './crypto.js';
import { ensureInit, getSessionSecret, q, DEFAULT_ADMIN_USER } from './db.js';
import {
  getLogKeep,
  normalizeLogKeep,
  trimAllLogs,
  logStats,
  setSetting,
  getSetting,
  primeLogKeepSync,
  getCheckRegionsSetting,
  getLogMode,
  primeLogModeSync,
  LOG_MODES,
  DEFAULT_LOG_MODE,
  MIN_LOG_KEEP,
  MAX_LOG_KEEP,
  DEFAULT_LOG_KEEP,
  DEFAULT_CHECK_REGIONS,
} from './db.js';
import { refreshAppStatus, normalizeRegions, MAX_REGIONS, REGION_CODES, probeLookup } from './checker.js';
import { isReservedEndpoint } from './pubapi.js';
import { surfaceOf, surfaceMeta, roleAllowed } from './surface.js';
import {
  domainConfigured,
  workerName,
  attachForApp,
  detachForApp,
  checkAppBinding,
  DomainError,
  hostnameKey,
  parseAppDomain,
  withDomainLocks,
} from './domain.js';

const COOKIE = 'amsess';

class ApiError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}
const bad = (msg) => {
  throw new ApiError(msg, 400);
};

async function readBody(request) {
  const body = await readJson(request);
  if (!body) bad('请求体必须是有效的 JSON 对象');
  return body;
}

const sessionCookie = (url, token, maxAge) =>
  cookie(COOKIE, token, { maxAge, secure: url.protocol === 'https:' });

/* ── 域名绑定 ─────────────────────────────────────────── */
function bindInfo(env) {
  return { configured: domainConfigured(env), worker: workerName(env) };
}

async function saveDomainState(env, appId, st) {
  await env.DB.prepare(
    'UPDATE apps SET domain_status = ?, domain_msg = ?, domain_check_at = ? WHERE id = ?',
  ).bind(st.status, st.msg || '', nowIso(), appId).run();
}

async function otherDomainOwner(env, host, appId = 0, includePending = false) {
  const domain = hostnameKey(host);
  const matching = includePending
    ? "(lower(rtrim(domain, '.')) = ? OR lower(rtrim(domain_cleanup, '.')) = ?)"
    : "lower(rtrim(domain, '.')) = ?";
  return env.DB.prepare(
    `SELECT id FROM apps WHERE id <> ? AND ${matching} LIMIT 1`,
  ).bind(appId, domain, ...(includePending ? [domain] : [])).first();
}

async function withAppDomain(env, appId, newDomain, action) {
  return withDomainLocks(env, ['app:' + appId], async () => {
    const app = await q.appById(env, appId);
    if (!app) throw new ApiError('App 不存在', 404);
    const keys = [app.domain, app.domain_cleanup, newDomain].filter(Boolean)
      .map((domain) => 'host:' + hostnameKey(domain));
    return withDomainLocks(env, keys, () => action(app));
  });
}

async function cleanupPreviousDomain(env, app) {
  const previous = app.domain_cleanup;
  if (!previous) return null;
  if (!domainConfigured(env)) return { status: 'error', msg: '未配置 CF_API_TOKEN，无法清理旧域名' };
  if (!await otherDomainOwner(env, previous, app.id)) {
    const result = await detachForApp(env, previous, { ownedOnly: true });
    if (result.status === 'error') return result;
  }
  await env.DB.prepare("UPDATE apps SET domain_cleanup = '' WHERE id = ?").bind(app.id).run();
  return null;
}

function assertUsableDomainOwner(duplicate) {
  if (duplicate) throw new ApiError('该域名已被其他 App 使用', 409);
}

/* ── 可调参数（日志保留 / 检测地区） ─────────────────── */
function parseRegionsField(raw) {
  const codes = normalizeRegions(raw);
  if (!codes.length) {
    throw new ApiError(`检测地区格式不对：请填两位国家/地区代码（如 us,cn,hk），最多 ${MAX_REGIONS} 个`);
  }
  const unknown = codes.filter((c) => !REGION_CODES.has(c));
  if (unknown.length) {
    throw new ApiError(`未知的地区代码：${unknown.map((c) => c.toUpperCase()).join('/')}（请用 ISO 两位代码，如 us,cn,hk）`);
  }
  return codes.join(',');
}

async function settingsPayload(env) {
  const [keep, logMode, regionsRaw, proxy, stats, appsRows, overrideRows] = await Promise.all([
    getLogKeep(env),
    getLogMode(env),
    getCheckRegionsSetting(env).catch(() => DEFAULT_CHECK_REGIONS),
    getSetting(env, 'appstore_proxy').catch(() => ''),
    logStats(env),
    env.DB.prepare('SELECT id, name FROM apps ORDER BY id').all(),
    env.DB.prepare(
      "SELECT id, name, check_regions FROM apps WHERE COALESCE(check_regions, '') <> '' ORDER BY id",
    ).all(),
  ]);
  const perApp = new Map(stats.perApp.map((r) => [r.app_id, r]));
  return {
    log_keep: keep,
    log_keep_default: DEFAULT_LOG_KEEP,
    log_keep_min: MIN_LOG_KEEP,
    log_keep_max: MAX_LOG_KEEP,
    log_total: stats.total,
    log_chars: stats.chars,
    log_mode: logMode,
    log_mode_default: DEFAULT_LOG_MODE,
    log_modes: LOG_MODES,
    log_apps: (appsRows.results || []).map((a) => {
      const hit = perApp.get(a.id);
      return { id: a.id, name: a.name, count: hit ? hit.count : 0, chars: hit ? hit.chars : 0 };
    }),
    check_regions: normalizeRegions(regionsRaw),
    check_regions_default: normalizeRegions(DEFAULT_CHECK_REGIONS),
    check_regions_max: MAX_REGIONS,
    appstore_proxy: String(proxy || ''),
    check_regions_overrides: (overrideRows.results || []).map((a) => ({
      id: a.id,
      name: a.name,
      regions: normalizeRegions(a.check_regions),
    })),
  };
}


/* ── 序列化 ───────────────────────────────────────────── */
function pubUser(u) {
  return {
    id: u.id,
    username: u.username,
    role: u.role,
    status: u.status,
    remark: u.remark || '',
    created_at: u.created_at,
    updated_at: u.updated_at,
  };
}

function pubApp(a, isAdmin = false) {
  const out = {
    id: a.id,
    name: a.name,
    appid: a.appid,
    bundle_id: a.bundle_id || '',
    ab_enabled: !!a.ab_enabled,
    ab_side: a.ab_enabled ? 'B' : 'A',
    status: a.status,
    check_at: a.check_at || '',
    check_msg: isAdmin ? a.check_msg || '' : '',
    check_regions: a.check_regions || '',
    endpoint_count: a.endpoint_count ?? 0,
    log_count: a.log_count ?? 0,
    created_at: a.created_at,
    updated_at: a.updated_at,
  };
  // 域名四项只给管理员：普通用户界面上不展示任何域名、接口调用前缀与请求地址，
  // 返回体里也一起摘掉，避免“前端藏了但接口还能看到”。
  if (isAdmin) {
    out.domain = a.domain;
    out.domain_status = a.domain_status || '';
    out.domain_msg = a.domain_msg || '';
    out.domain_check_at = a.domain_check_at || '';
  }
  return out;
}

function pubEndpoint(row, isAdmin) {
  const bRaw = row.response_b_json || '';
  const out = {
    id: row.id,
    app_id: row.app_id,
    name: row.name,
    method: row.method,
    params: safeJson(row.params_json, []),
    // 严格参数校验：body 里出现未声明的参数 → 400（默认开）
    strict_params: row.strict_params === 0 || row.strict_params === '0' ? false : true,

    // A 面返回（默认面）
    response_code: row.response_code || '200',
    response: safeJson(row.response_json, {}),

    // B 面返回（未配置时为空）
    response_b_code: row.response_b_code || '200',
    response_b: bRaw ? safeJson(bRaw, {}) : null,
    has_response_b: !!bRaw,

    // 访问限制（两项独立）
    // IP 项：服务端根据请求源 IP 判定 Country Code
    ip_restrict_enabled: !!row.ip_restrict_enabled,
    ip_allow_list: row.ip_allow_list || '',
    ip_deny_list: row.ip_deny_list || '',
    // 地区项：App 端上报的 Locale.current.regionCode
    region_restrict_enabled: !!row.region_restrict_enabled,
    region_param: row.region_param || 'region',
    region_allow_list: row.region_allow_list || '',
    region_deny_list: row.region_deny_list || '',

    restrict_any: !!row.ip_restrict_enabled || !!row.region_restrict_enabled,

    status: row.status,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
  if (isAdmin) {
    out.encrypt_enabled = !!row.encrypt_enabled;
    out.encrypt_type = row.encrypt_type;
    out.encrypt_key = row.encrypt_key || '';
    out.encrypt_iv = row.encrypt_iv || '';
    out.user_editable = true;
  } else {
    // 普通用户不接触加密细节（encrypt_* 一概不返回），但 B 面返回数据始终可编辑，
    // 加密接口也一样——B 面明文由网关在响应时加密，用户全程看不到密钥。
    out.user_editable = true;
  }
  return out;
}

/* ── 权限 ─────────────────────────────────────────────── */
async function assertAppAccess(env, user, appId) {
  const app = await q.appById(env, appId);
  if (!app) throw new ApiError('App 不存在', 404);
  if (user.role === 'admin') return app;
  const rel = await env.DB.prepare('SELECT 1 FROM user_apps WHERE user_id = ? AND app_id = ?')
    .bind(user.id, app.id)
    .first();
  if (!rel) throw new ApiError('无权访问该 App', 403);
  return app;
}

const roles = ['admin', 'developer', 'user'];
const canConfigure = user => user.role === 'admin' || user.role === 'developer';

function requireConfigurator(user) {
  if (!canConfigure(user)) throw new ApiError('需要开发或管理员权限', 403);
}

function requireAdmin(user) {
  if (!user || user.role !== 'admin') throw new ApiError('需要管理员权限', 403);
}

/* ── 入口 ─────────────────────────────────────────────── */
export async function handleApi(request, env, ctx, url) {
  await ensureInit(env);
  const secret = await getSessionSecret(env);
  const m = request.method.toUpperCase();
  const seg = url.pathname.replace(/^\/api\/?/, '').split('/').filter(Boolean);

  try {
    // 会话
    const token = parseCookies(request.headers.get('cookie'))[COOKIE];
    const signed = await verifySession(token, secret);
    const session = signed?.sid && signed.host === url.hostname ? signed : null;
    let user = null;
    if (session) {
      user = await env.DB.prepare(
        `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
         WHERE s.id = ? AND s.expires_at > ? AND u.status = 'active'`,
      ).bind(session.sid, Date.now()).first();
    }

    // 入口面：admin.xxx 只认管理员，user.xxx 允许开发人员和普通用户
    const surface = surfaceOf(env, url.hostname);
    if (user && !roleAllowed(surface, user.role)) user = null;

    /* ── auth ── */
    if (seg[0] === 'auth') {
      if (seg[1] === 'login' && m === 'POST') {
        const body = await readBody(request);
        const username = String(body.username || '').trim();
        const password = String(body.password || '');
        if (!username || !password) return fail('请输入用户名和密码');
        if (!rateLimit('login:' + clientIp(request), 20, 60_000))
          return fail('尝试过于频繁，请稍后再试', 429);

        const u = await q.userByUsername(env, username);
        if (!u) return fail('用户名或密码错误', 401);
        if (u.status !== 'active') return fail('账号已被禁用，请联系管理员', 403);
        const pass = await verifyPassword(password, u.salt, u.password_hash);
        if (!pass) return fail('用户名或密码错误', 401);

        const meta = surfaceMeta(env);
        if (surface === 'admin' && u.role !== 'admin') {
          return fail(`该入口仅限管理员，开发人员和普通用户请访问 https://${meta.user_host || 'user 入口'} 登录`, 403);
        }
        if (surface === 'user' && u.role === 'admin') {
          return fail(`该入口仅限开发人员和普通用户，管理员请访问 https://${meta.admin_host || 'admin 入口'} 登录`, 403);
        }

        const configuredTtl = Number(env.SESSION_TTL);
        const ttl = Number.isSafeInteger(configuredTtl) && configuredTtl > 0 ? configuredTtl : 604800;
        const sid = randomToken();
        const expiresAt = Date.now() + ttl * 1000;
        const result = await env.DB.prepare(
          `INSERT INTO sessions (id, user_id, expires_at)
           SELECT ?, id, ? FROM users WHERE id = ? AND salt = ? AND status = 'active'`,
        ).bind(sid, expiresAt, u.id, u.salt).run();
        if (!result.meta.changes) return fail('账号状态已变更，请重新登录', 401);
        const tk = await signSession({ sid, host: url.hostname, exp: expiresAt }, secret);
        return jsonResp(
          { ok: true, user: pubUser(u), tester_url: canConfigure(u) ? meta.tester_url : '' },
          200,
          {
            'set-cookie': sessionCookie(url, tk, ttl),
          },
        );
      }

      if (seg[1] === 'logout' && m === 'POST') {
        if (session) await env.DB.prepare('DELETE FROM sessions WHERE id = ?').bind(session.sid).run();
        return jsonResp({ ok: true }, 200, {
          'set-cookie': sessionCookie(url, '', 0),
        });
      }

      if (seg[1] === 'me' && m === 'GET') {
        const meta = surfaceMeta(env);
        if (!user) return ok({ user: null, surface, ...meta });
        const data = { user: pubUser(user), surface, ...meta };
        // 接口测试台入口提供给管理员和开发人员：普通用户的会话里不带 tester_host / tester_url
        if (!canConfigure(user)) {
          delete data.tester_host;
          delete data.tester_url;
        }
        if (user.role !== 'admin') {
          const r = await env.DB.prepare('SELECT COUNT(*) AS c FROM user_apps WHERE user_id = ?')
            .bind(user.id)
            .first();
          data.app_count = r ? r.c : 0;
        }
        return ok(data);
      }

      if (seg[1] === 'password' && m === 'POST') {
        if (!user) throw new ApiError('未登录', 401);
        const body = await readBody(request);
        const oldPw = String(body.old_password || '');
        const newPw = String(body.new_password || '');
        if (newPw.length < 6) return fail('新密码至少 6 位');
        const pass = await verifyPassword(oldPw, user.salt, user.password_hash);
        if (!pass) return fail('原密码错误');
        const salt = newSalt();
        const hash = await hashPassword(newPw, salt);
        const [result] = await env.DB.batch([
          env.DB.prepare(
            "UPDATE users SET password_hash = ?, salt = ?, updated_at = ? WHERE id = ? AND salt = ? AND status = 'active'",
          ).bind(hash, salt, nowIso(), user.id, user.salt),
          env.DB.prepare(
            'DELETE FROM sessions WHERE user_id = ? AND EXISTS (SELECT 1 FROM users WHERE id = ? AND salt = ?)',
          ).bind(user.id, user.id, salt),
        ]);
        if (!result.meta.changes) return fail('密码已变更，请重新登录', 409);
        return jsonResp({ ok: true }, 200, { 'set-cookie': sessionCookie(url, '', 0) });
      }
    }

    /* ── meta ── */
    if (seg[0] === 'meta' && m === 'GET') {
      return ok({
        origin: url.origin,
        api_prefix: url.origin + '/i/',
        server_time: nowIso(),
        default_admin: DEFAULT_ADMIN_USER,
        surface,
        ...surfaceMeta(env),
      });
    }

    /* 以下接口均需登录 */
    if (!user) throw new ApiError('未登录或登录已过期', 401);

    /* ═══ settings（系统设置：日志保留 / App Store 检测地区） ═══ */
    if (seg[0] === 'settings') {
      requireAdmin(user);

      if (seg.length === 1 && m === 'GET') return ok(await settingsPayload(env));

      // 连通性自检：直接/中转 各查一次已知在架的 App，证明中转是否可用
      if (seg.length === 3 && seg[1] === 'appstore' && seg[2] === 'test' && m === 'POST') {
        const body = await readBody(request);
        const country = normalizeRegions(body.country)[0] || 'us';
        const trackId = String(body.track_id || '').trim() || '284882215';
        const bundleId = String(body.bundle_id || '').trim();
        const result = await probeLookup(env, { bundleId, trackId, country });
        const via = result.via === 'proxy' ? '中转' : '直连';
        const msg = result.ok
          ? `${via}可用：HTTP ${result.status}，查到 ${result.name || '结果'} v${result.version || '?'}（${result.ms}ms）`
          : `${via}不可用：${result.error || 'HTTP ' + result.status}（${result.ms}ms）`;
        return ok({ test: result, msg });
      }

      // 立即按当前上限清理一次
      if (seg.length === 3 && seg[1] === 'logs' && seg[2] === 'trim' && m === 'POST') {
        const keep = await getLogKeep(env);
        const trimmed = await trimAllLogs(env, keep);
        return ok({ trimmed, settings: await settingsPayload(env) });
      }

      if (seg.length === 1 && (m === 'PUT' || m === 'PATCH' || m === 'POST')) {
        const body = await readBody(request);
        let keep = null;
        if (body.log_keep !== undefined) {
          keep = normalizeLogKeep(body.log_keep);
          if (keep === null) {
            throw new ApiError(
              `日志保留条数需为 0（不自动清理）或 ${MIN_LOG_KEEP}~${MAX_LOG_KEEP} 之间的整数`,
            );
          }
        }
        let mode = null;
        if (body.log_mode !== undefined) {
          mode = String(body.log_mode || '').trim();
          if (!LOG_MODES.includes(mode)) throw new ApiError(`日志记录范围只能是 ${LOG_MODES.join(' / ')}`);
        }
        const regions = body.check_regions === undefined ? null : parseRegionsField(body.check_regions);
        let proxy = null;
        if (body.appstore_proxy !== undefined) {
          proxy = String(body.appstore_proxy || '').trim();
          if (proxy) {
            if (!/^https?:\/\//i.test(proxy)) throw new ApiError('中转地址必须以 http:// 或 https:// 开头');
            if (proxy.length > 300) throw new ApiError('中转地址过长（最多 300 字符）');
            if (/\s/.test(proxy)) throw new ApiError('中转地址不能包含空格');
          }
        }
        if (keep === null && !regions && proxy === null && mode === null) return fail('没有可更新字段');

        if (keep !== null) {
          await setSetting(env, 'log_keep', String(keep));
          primeLogKeepSync(keep);
        }
        if (mode !== null) {
          await setSetting(env, 'log_mode', mode);
          primeLogModeSync(mode);
        }
        if (regions) await setSetting(env, 'check_regions', regions);
        if (proxy !== null) await setSetting(env, 'appstore_proxy', proxy);

        // 改完立刻生效：按新上限清理一遍
        const trimmed = keep !== null ? await trimAllLogs(env, keep) : { deleted: 0, apps: 0 };
        return ok({ trimmed, settings: await settingsPayload(env) });
      }

      throw new ApiError('接口不存在', 404);
    }

    /* ═══ apps ═══ */
    if (seg[0] === 'apps') {
      // GET /api/apps?q=关键字
      //   q 同时对 App 名称 / AppID / Bundle ID 做子串匹配（ASCII 不区分大小写）
      if (seg.length === 1 && m === 'GET') {
        const kw = String(url.searchParams.get('q') || '').trim().slice(0, 100);
        const baseSql = `
          SELECT a.*,
            (SELECT COUNT(*) FROM endpoints e WHERE e.app_id = a.id) AS endpoint_count,
            (SELECT COUNT(*) FROM request_logs l WHERE l.app_id = a.id) AS log_count
          FROM apps a`;
        const joinSql = user.role === 'admin' ? '' : ' JOIN user_apps ua ON ua.app_id = a.id';
        const where = [];
        const binds = [];
        if (user.role !== 'admin') {
          where.push('ua.user_id = ?');
          binds.push(user.id);
        }
        if (kw) {
          // 用 instr() 做字面子串匹配，不用 LIKE：D1 里稍长的 LIKE 模式会直接报
          // "LIKE or GLOB pattern too complex"，而 % _ \ 也就不需要转义了
          where.push(
            `(instr(lower(a.name), lower(?)) > 0` +
              ` OR instr(lower(a.appid), lower(?)) > 0` +
              ` OR instr(lower(COALESCE(a.bundle_id, '')), lower(?)) > 0)`,
          );
          binds.push(kw, kw, kw);
        }
        const sql =
          baseSql + joinSql + (where.length ? ' WHERE ' + where.join(' AND ') : '') + ' ORDER BY a.id DESC';
        const stmt = env.DB.prepare(sql);
        const res = await (binds.length ? stmt.bind(...binds) : stmt).all();
        return ok({
          apps: (res.results || []).map((a) => pubApp(a, user.role === 'admin')),
          bind: bindInfo(env),
          q: kw,
        });
      }

      // POST /api/apps
      if (seg.length === 1 && m === 'POST') {
        requireAdmin(user);
        const body = await readBody(request);
        const name = String(body.name || '').trim();
        const appid = String(body.appid || '').trim();
        const bundleId = String(body.bundle_id || '').trim();
        if (!name || !appid || !body.domain) return fail('App 名称、AppID、域名均为必填');
        if (!/^[A-Za-z0-9._-]+$/.test(appid) || appid === '.' || appid === '..')
          return fail('AppID 只能包含字母、数字、点、下划线、横线，且不能为 . 或 ..');
        const domain = parseAppDomain(env, body.domain);
        const regions = body.check_regions ? parseRegionsField(body.check_regions) : '';
        return await withDomainLocks(env, ['host:' + domain], async () => {
          assertUsableDomainOwner(await otherDomainOwner(env, domain, 0, true));
          const t = nowIso();
          const r = await env.DB.prepare(
            `INSERT INTO apps (name, appid, bundle_id, domain, ab_enabled, status, check_regions, created_at, updated_at)
             VALUES (?, ?, ?, ?, 0, 'unknown', ?, ?, ?) ON CONFLICT(appid) DO NOTHING`,
          ).bind(name, appid, bundleId, domain, regions, t, t).run();
          if (!r.meta.changes) return fail('该 AppID 已存在');
          const id = r.meta.last_row_id;
          let bind = null;
          if (domainConfigured(env)) {
            bind = await attachForApp(env, domain);
            await saveDomainState(env, id, bind);
          }
          return ok({ app: pubApp(await q.appById(env, id), true), bind });
        });
      }

      // POST /api/apps/domain/rebind  批量补绑（配置令牌之前创建的 App）
      if (seg.length === 3 && seg[1] === 'domain' && seg[2] === 'rebind' && m === 'POST') {
        requireAdmin(user);
        if (!domainConfigured(env)) return fail('未配置 CF_API_TOKEN，无法自动绑定');
        const rows = await env.DB.prepare(
          `SELECT * FROM apps WHERE domain <> '' AND
           (COALESCE(domain_status, '') <> 'bound' OR domain_cleanup <> '') ORDER BY id`,
        ).all();
        const done = [];
        for (const app of rows.results || []) {
          try {
            await withAppDomain(env, app.id, null, async (current) => {
              assertUsableDomainOwner(await otherDomainOwner(env, current.domain, current.id));
              let bind = await attachForApp(env, current.domain);
              if (bind.status === 'bound') {
                const cleanup = await cleanupPreviousDomain(env, current);
                if (cleanup) bind = { ...bind, msg: bind.msg + '；旧域名清理待重试：' + cleanup.msg };
              }
              await saveDomainState(env, current.id, bind);
              done.push({ id: current.id, domain: current.domain, status: bind.status, msg: bind.msg });
            });
          } catch (error) {
            if (!(error instanceof ApiError || error instanceof DomainError)) throw error;
            done.push({ id: app.id, domain: app.domain, status: 'error', msg: error.message });
          }
        }
        return ok({ rebind: done, count: done.length });
      }

      const appId = Number(seg[1]);

      // GET /api/apps/:id
      if (seg.length === 2 && m === 'GET') {
        const app = await assertAppAccess(env, user, appId);
        const eps = await q.endpointsByApp(env, app.id);
        return ok({
          app: { ...pubApp(app, user.role === 'admin'), ...(user.role === 'developer' ? { domain: app.domain, domain_status: app.domain_status } : {}) },
          endpoints: (eps.results || []).map((r) => pubEndpoint(r, canConfigure(user))),
          bind: bindInfo(env),
        });
      }

      // PATCH /api/apps/:id
      if (seg.length === 2 && (m === 'PATCH' || m === 'PUT')) {
        const body = await readBody(request);

        // 普通用户：只有 A/B 面开关可改，其余字段（名称 / 域名 / 上下架 / 检测地区）一律 403
        if (user.role !== 'admin') {
          const ownApp = await assertAppAccess(env, user, appId);
          const extra = Object.keys(body || {}).filter((k) => k !== 'ab_enabled');
          if (extra.length) return fail('当前角色仅可切换 A/B 面开关：' + extra.join(', '), 403);
          if (body.ab_enabled === undefined) return fail('没有可更新字段');
          const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM endpoints WHERE app_id = ?')
            .bind(ownApp.id)
            .first();
          if (!cnt?.c) return fail('该 App 尚未配置接口，配置接口后才能切换 A/B 面');
          await env.DB.prepare('UPDATE apps SET ab_enabled = ?, updated_at = ? WHERE id = ?')
            .bind(body.ab_enabled ? 1 : 0, nowIso(), ownApp.id)
            .run();
          return ok({ app: pubApp(await q.appById(env, ownApp.id), false) });
        }

        requireAdmin(user);
        const domain = body.domain === undefined ? null : parseAppDomain(env, body.domain);
        return await withAppDomain(env, appId, domain, async (app) => {
          const fields = [];
          const vals = [];
          const set = (k, v) => {
            fields.push(`${k} = ?`);
            vals.push(v);
          };
          if (body.name !== undefined) set('name', String(body.name).trim());
          if (body.bundle_id !== undefined) set('bundle_id', String(body.bundle_id).trim());
          if (body.ab_enabled !== undefined) {
            const cnt = await env.DB.prepare('SELECT COUNT(*) AS c FROM endpoints WHERE app_id = ?')
              .bind(app.id).first();
            if (!cnt?.c) return fail('该 App 尚未配置接口，配置接口后才能切换 A/B 面');
            set('ab_enabled', body.ab_enabled ? 1 : 0);
          }
          if (body.status !== undefined && ['online', 'offline', 'unknown'].includes(body.status))
            set('status', body.status);
          if (body.check_regions !== undefined) {
            const raw = String(body.check_regions || '').trim();
            set('check_regions', raw ? parseRegionsField(raw) : '');
          }
          if (domain) set('domain', domain);
          if (!fields.length) return fail('没有可更新字段');

          const changedDomain = domain && domain !== hostnameKey(app.domain);
          let bind = null;
          if (changedDomain) {
            assertUsableDomainOwner(await otherDomainOwner(env, domain, app.id, true));
            const cleanup = await cleanupPreviousDomain(env, app);
            if (cleanup) return fail('旧域名清理失败，请稍后重试：' + cleanup.msg, 502);
            const autoBind = domainConfigured(env);
            bind = autoBind
              ? await attachForApp(env, domain)
              : { status: 'unsupported', msg: '请在 Cloudflare 手动绑定新域名' };
            if (bind.status === 'error') return fail('新域名绑定失败：' + bind.msg, 502);
            set('domain_status', bind.status);
            set('domain_msg', bind.msg);
            set('domain_check_at', nowIso());
            set('domain_cleanup', autoBind ? app.domain : '');
          }

          set('updated_at', nowIso());
          try {
            await env.DB.prepare(`UPDATE apps SET ${fields.join(', ')} WHERE id = ?`).bind(...vals, app.id).run();
          } catch (error) {
            if (bind?.created) {
              const cleanup = await detachForApp(env, domain, { ownedOnly: true });
              if (cleanup.status === 'error') console.error('[new domain rollback failed]', domain, cleanup.msg);
            }
            throw error;
          }
          let fresh = await q.appById(env, app.id);
          if (changedDomain && bind.status === 'bound') {
            const cleanup = await cleanupPreviousDomain(env, fresh);
            if (cleanup) {
              bind = { ...bind, msg: bind.msg + '；旧域名清理待重试：' + cleanup.msg, cleanup_pending: true };
              await saveDomainState(env, app.id, bind);
            }
            fresh = await q.appById(env, app.id);
          }
          return ok({ app: pubApp(fresh, true), ...(bind && { bind }) });
        });
      }

      // DELETE /api/apps/:id
      if (seg.length === 2 && m === 'DELETE') {
        requireAdmin(user);
        return await withAppDomain(env, appId, null, async (app) => {
          const cleanup = await cleanupPreviousDomain(env, app);
          if (cleanup) return fail('旧域名清理失败：' + cleanup.msg, 502);
          if (app.domain && !await otherDomainOwner(env, app.domain, app.id)) {
            if (domainConfigured(env)) {
              const bind = await detachForApp(env, app.domain, { ownedOnly: true });
              if (bind.status === 'error') return fail('域名解绑失败：' + bind.msg, 502);
              await saveDomainState(env, app.id, bind);
            }
          }
          await env.DB.batch([
            env.DB.prepare('DELETE FROM endpoints WHERE app_id = ?').bind(app.id),
            env.DB.prepare('DELETE FROM request_logs WHERE app_id = ?').bind(app.id),
            env.DB.prepare('DELETE FROM user_apps WHERE app_id = ?').bind(app.id),
            env.DB.prepare('DELETE FROM apps WHERE id = ?').bind(app.id),
          ]);
          return ok({});
        });
      }

      // POST /api/apps/:id/domain/{bind,unbind,check}
      if (seg.length === 4 && seg[2] === 'domain' && ['bind', 'unbind', 'check'].includes(seg[3]) && m === 'POST') {
        requireAdmin(user);
        return await withAppDomain(env, appId, null, async (app) => {
          assertUsableDomainOwner(await otherDomainOwner(env, app.domain, app.id));
          let bind;
          if (!domainConfigured(env)) {
            return ok({ bind: { status: 'unsupported', msg: '未配置 CF_API_TOKEN' }, app: pubApp(app, true) });
          }
          if (seg[3] === 'bind') bind = await attachForApp(env, app.domain);
          else if (seg[3] === 'unbind') {
            const cleanup = await cleanupPreviousDomain(env, app);
            bind = cleanup || await detachForApp(env, app.domain);
          }
          else {
            try {
              bind = await checkAppBinding(env, app.domain);
            } catch (e) {
              bind = { status: 'error', msg: String((e && e.message) || e) };
            }
          }
          if (seg[3] === 'bind' && bind.status === 'bound') {
            const cleanup = await cleanupPreviousDomain(env, app);
            if (cleanup) bind = { ...bind, msg: bind.msg + '；旧域名清理待重试：' + cleanup.msg, cleanup_pending: true };
          }
          await saveDomainState(env, app.id, bind);
          return ok({ bind, app: pubApp(await q.appById(env, app.id), true) });
        });
      }

      // POST /api/apps/:id/check  下架检测
      if (seg.length === 3 && seg[2] === 'check' && m === 'POST') {
        // 普通用户也能点（只能检测分配给自己的 App）；App Store 的失败原因只回给管理员
        const app = await assertAppAccess(env, user, appId);
        const r = await refreshAppStatus(env, app);
        const isAdmin = user.role === 'admin';
        return ok({
          check: isAdmin ? r : { status: r.status, failed: !!r.failed, check_at: r.check_at },
          app: pubApp(await q.appById(env, app.id), isAdmin),
        });
      }

      // GET /api/apps/:id/logs  仅管理员可查看请求来源
      if (seg.length === 3 && seg[2] === 'logs' && m === 'GET') {
        requireAdmin(user);
        const app = await assertAppAccess(env, user, appId);
        const requestedLimit = Number(url.searchParams.get('limit') || 200);
        const requestedPage = Number(url.searchParams.get('page') || 1);
        if (!Number.isSafeInteger(requestedLimit) || !Number.isSafeInteger(requestedPage) ||
            requestedLimit < 1 || requestedPage < 1) return fail('page 和 limit 必须是正整数');
        const limit = Math.min(requestedLimit, 1000);
        const total = await env.DB.prepare('SELECT COUNT(*) AS c FROM request_logs WHERE app_id = ?')
          .bind(app.id)
          .first();
        const page = Math.min(requestedPage, Math.max(1, Math.ceil((total?.c || 0) / limit)));
        const offset = (page - 1) * limit;
        const rows = await env.DB.prepare(
          'SELECT * FROM request_logs WHERE app_id = ? ORDER BY id DESC LIMIT ? OFFSET ?',
        )
          .bind(app.id, limit, offset)
          .all();
        const [keep, logMode] = await Promise.all([getLogKeep(env), getLogMode(env)]);
        return ok({ logs: rows.results || [], total: total ? total.c : 0, page, limit, keep, log_mode: logMode });
      }

      // DELETE /api/apps/:id/logs
      if (seg.length === 3 && seg[2] === 'logs' && m === 'DELETE') {
        requireAdmin(user);
        const app = await q.appById(env, appId);
        if (!app) throw new ApiError('App 不存在', 404);
        await env.DB.prepare('DELETE FROM request_logs WHERE app_id = ?').bind(app.id).run();
        return ok({});
      }

      // GET/POST /api/apps/:id/endpoints
      if (seg.length === 3 && seg[2] === 'endpoints') {
        const app = await assertAppAccess(env, user, appId);
        if (m === 'GET') {
          const eps = await q.endpointsByApp(env, app.id);
          return ok({
            endpoints: (eps.results || []).map((r) => pubEndpoint(r, canConfigure(user))),
          });
        }
        if (m === 'POST') {
          requireConfigurator(user);
          const body = await readBody(request);
          const name = String(body.name || '').trim();
          if (!name) return fail('接口名必填');
          validateEndpointName(name);
          const dup = await env.DB.prepare('SELECT id FROM endpoints WHERE app_id = ? AND name = ?')
            .bind(app.id, name)
            .first();
          if (dup) return fail('该接口名已存在');

          const method = String(body.method || 'GET').toUpperCase() === 'POST' ? 'POST' : 'GET';
          const encryptEnabled = body.encrypt_enabled ? 1 : 0;
          let encryptType = String(body.encrypt_type || 'none');
          if (!['none', 'base64', 'aes'].includes(encryptType)) encryptType = 'none';
          if (!encryptEnabled) encryptType = 'none';

          let encKey = String(body.encrypt_key || '');
          let encIv = String(body.encrypt_iv || '');
          if (encryptEnabled && encryptType === 'aes' && (!encKey || !encIv)) {
            const mat = generateAesMaterial();
            encKey = mat.key;
            encIv = mat.iv;
          }

          const params = normalizeParams(body.params);
          const response = body.response === undefined ? {} : normalizeResponse(body.response);
          const code = String(body.response_code || '200');
          const respB = body.response_b == null ? {} : normalizeResponse(body.response_b);
          const hasB = Object.keys(respB).length > 0;
          const codeB = String(body.response_b_code || '200');
          const rl = restrictionFields(body);

          const t = nowIso();
          let r;
          try {
            r = await env.DB.prepare(
              `INSERT INTO endpoints
             (app_id, name, method, encrypt_enabled, encrypt_type, encrypt_key, encrypt_iv,
              params_json, strict_params, response_code, response_json, response_b_code, response_b_json,
              ip_restrict_enabled, ip_allow_list, ip_deny_list,
              region_restrict_enabled, region_param, region_allow_list, region_deny_list,
              status, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'online', ?, ?)`,
            )
            .bind(
              app.id,
              name,
              method,
              encryptEnabled,
              encryptType,
              encKey,
              encIv,
              JSON.stringify(params),
              body.strict_params === undefined ? 1 : body.strict_params ? 1 : 0,
              code,
              JSON.stringify(response),
              codeB,
              hasB ? JSON.stringify(respB) : '',
              rl.ip_restrict_enabled,
              rl.ip_allow_list,
              rl.ip_deny_list,
              rl.region_restrict_enabled,
              rl.region_param,
              rl.region_allow_list,
              rl.region_deny_list,
              t,
              t,
            )
            .run();
          } catch (e) {
            if (/UNIQUE/i.test(String(e && e.message))) return fail('该接口名已存在');
            throw e;
          }

          await env.DB.prepare('UPDATE apps SET updated_at = ? WHERE id = ?').bind(t, app.id).run();
          const row = await q.endpointById(env, r.meta.last_row_id);
          return ok({ endpoint: pubEndpoint(row, true) });
        }
      }
    }

    /* ═══ endpoints ═══ */
    if (seg[0] === 'endpoints') {
      // POST /api/endpoints/genkey
      if (seg[1] === 'genkey' && m === 'POST') {
        requireConfigurator(user);
        return ok({ material: generateAesMaterial() });
      }

      const epId = Number(seg[1]);
      const row = await q.endpointById(env, epId);
      if (!row) throw new ApiError('接口不存在', 404);
      const app = await assertAppAccess(env, user, row.app_id);
      const fullAccess = canConfigure(user);

      // PATCH /api/endpoints/:id
      if (seg.length === 2 && (m === 'PATCH' || m === 'PUT')) {
        const { expected_updated_at: expected, ...body } = (await readBody(request)) || {};
        const fields = [];
        const vals = [];
        const set = (k, v) => {
          fields.push(`${k} = ?`);
          vals.push(v);
        };

        if (!fullAccess) {
          // 普通用户：只可编辑 B 面返回数据。加密接口同样可改——B 面明文由网关在响应时
          // 加密下发，普通用户全程接触不到密钥。A 面 / 参数 / 访问限制 / 加密设置一律只读。
          const extra = Object.keys(body || {}).filter((k) => k !== 'response_b' && k !== 'response_b_code');
          if (extra.length) return fail('普通用户仅可编辑 B 面返回数据：' + extra.join(', '), 403);
          if (body.response_b !== undefined) {
            const rb = body.response_b === null ? {} : normalizeResponse(body.response_b);
            set('response_b_json', Object.keys(rb).length ? JSON.stringify(rb) : '');
          }
          if (body.response_b_code !== undefined) set('response_b_code', String(body.response_b_code || '200'));
          if (!fields.length) return fail('没有可更新字段');
        } else {
          if (body.name !== undefined) {
            const n = String(body.name).trim();
            if (!n) return fail('接口名不能为空');
            if (n !== row.name) validateEndpointName(n);
            const dup = await env.DB.prepare(
              'SELECT id FROM endpoints WHERE app_id = ? AND name = ? AND id <> ?',
            )
              .bind(row.app_id, n, row.id)
              .first();
            if (dup) return fail('该接口名已存在');
            set('name', n);
          }
          if (body.method !== undefined)
            set('method', String(body.method).toUpperCase() === 'POST' ? 'POST' : 'GET');

          let encryptEnabled = body.encrypt_enabled !== undefined ? (body.encrypt_enabled ? 1 : 0) : row.encrypt_enabled;
          let encryptType = body.encrypt_type !== undefined ? String(body.encrypt_type) : row.encrypt_type;
          if (!['none', 'base64', 'aes'].includes(encryptType)) encryptType = 'none';
          if (!encryptEnabled) encryptType = 'none';
          set('encrypt_enabled', encryptEnabled);
          set('encrypt_type', encryptType);

          let encKey = body.encrypt_key !== undefined ? String(body.encrypt_key) : row.encrypt_key || '';
          let encIv = body.encrypt_iv !== undefined ? String(body.encrypt_iv) : row.encrypt_iv || '';
          if (encryptEnabled && encryptType === 'aes' && (!encKey || !encIv)) {
            const mat = generateAesMaterial();
            encKey = mat.key;
            encIv = mat.iv;
          }
          set('encrypt_key', encKey);
          set('encrypt_iv', encIv);

          if (body.params !== undefined) set('params_json', JSON.stringify(normalizeParams(body.params)));
          if (body.strict_params !== undefined) set('strict_params', body.strict_params ? 1 : 0);

          // A 面 / B 面返回
          if (body.response !== undefined) set('response_json', JSON.stringify(normalizeResponse(body.response)));
          if (body.response_code !== undefined) set('response_code', String(body.response_code || '200'));
          if (body.response_b !== undefined) {
            const rb = body.response_b === null ? {} : normalizeResponse(body.response_b);
            set('response_b_json', Object.keys(rb).length ? JSON.stringify(rb) : '');
          }
          if (body.response_b_code !== undefined) set('response_b_code', String(body.response_b_code || '200'));

          // 两项独立访问限制（IP 项 / 地区项）
          const rl = restrictionFields(body, row);
          for (const [k, v] of Object.entries(rl)) set(k, v);

          if (body.status !== undefined && ['online', 'offline'].includes(body.status))
            set('status', body.status);
          if (!fields.length) return fail('没有可更新字段');
        }

        if (!expected) return fail('缺少接口版本，请刷新页面后重新编辑', 428);
        const conflict = () => fail('该接口已被其他人修改，请保留草稿，刷新后重新编辑', 409);
        if (expected !== row.updated_at) return conflict();
        // 同一毫秒内的连续保存也必须使用不同版本。
        const t = new Date(Math.max(Date.now(), Date.parse(row.updated_at) + 1)).toISOString();
        set('updated_at', t);
        vals.push(row.id, expected);
        try {
          const result = await env.DB.prepare(`UPDATE endpoints SET ${fields.join(', ')} WHERE id = ? AND updated_at = ?`)
            .bind(...vals)
            .run();
          if (!result.meta.changes) return conflict();
        } catch (e) {
          if (/UNIQUE/i.test(String(e && e.message))) return fail('该接口名已存在');
          throw e;
        }
        await env.DB.prepare('UPDATE apps SET updated_at = ? WHERE id = ?').bind(t, app.id).run();
        return ok({ endpoint: pubEndpoint(await q.endpointById(env, row.id), fullAccess) });
      }

      // DELETE /api/endpoints/:id
      if (seg.length === 2 && m === 'DELETE') {
        requireConfigurator(user);
        await env.DB.prepare('DELETE FROM endpoints WHERE id = ?').bind(row.id).run();
        await env.DB.prepare('UPDATE apps SET updated_at = ? WHERE id = ?').bind(nowIso(), row.app_id).run();
        return ok({});
      }

      // POST /api/endpoints/:id/preview  预览 A / B 两套返回
      if (seg.length === 3 && seg[2] === 'preview' && m === 'POST') {
        requireConfigurator(user);
        const encType = row.encrypt_enabled ? row.encrypt_type : 'none';
        const build = async (code, jsonRaw) => {
          const raw = safeJson(jsonRaw, {});
          const payload = await encryptPayload(raw, encType, row.encrypt_key, row.encrypt_iv);
          return {
            raw: { code: String(code || '200'), data: raw },
            encrypted: { code: String(code || '200'), data: payload },
          };
        };
        const a = await build(row.response_code, row.response_json);
        const b = row.response_b_json
          ? await build(row.response_b_code, row.response_b_json)
          : null;
        return ok({ a, b, has_b: !!row.response_b_json });
      }
    }

    /* ═══ users ═══ */
    if (seg[0] === 'users') {
      requireAdmin(user);

      if (seg.length === 1 && m === 'GET') {
        const rows = await env.DB.prepare(
          `SELECT u.*, (SELECT COUNT(*) FROM user_apps ua WHERE ua.user_id = u.id) AS app_count
           FROM users u ORDER BY u.id ASC`,
        ).all();
        return ok({ users: (rows.results || []).map((u) => ({ ...pubUser(u), app_count: u.app_count })) });
      }

      if (seg.length === 1 && m === 'POST') {
        const body = await readBody(request);
        const username = String(body.username || '').trim();
        const password = String(body.password || '');
        const role = body.role === undefined ? 'user' : body.role;
        if (!roles.includes(role)) return fail('无效的用户角色');
        if (!username || username.length < 3) return fail('用户名至少 3 位');
        if (!/^[A-Za-z0-9._@-]+$/.test(username)) return fail('用户名只能包含字母、数字、点、下划线、@、横线');
        if (password.length < 6) return fail('密码至少 6 位');
        const dup = await q.userByUsername(env, username);
        if (dup) return fail('该用户名已存在');
        const salt = newSalt();
        const hash = await hashPassword(password, salt);
        const t = nowIso();
        const r = await env.DB.prepare(
          `INSERT INTO users (username, password_hash, salt, role, status, remark, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`,
        ).bind(username, hash, salt, role, String(body.remark || ''), t, t).run();
        const u = await q.userById(env, r.meta.last_row_id);
        return ok({ user: pubUser(u) });
      }

      const uid = Number(seg[1]);
      const target = await q.userById(env, uid);
      if (!target) throw new ApiError('用户不存在', 404);

      // PATCH /api/users/:id
      if (seg.length === 2 && (m === 'PATCH' || m === 'PUT')) {
        const body = await readBody(request);
        const fields = [];
        const vals = [];
        const set = (k, v) => {
          fields.push(`${k} = ?`);
          vals.push(v);
        };
        if (body.role !== undefined) {
          if (!roles.includes(body.role)) return fail('无效的用户角色');
          set('role', body.role);
        }
        if (body.username !== undefined) {
          const n = String(body.username).trim();
          if (!n) return fail('用户名不能为空');
          const dup = await env.DB.prepare('SELECT id FROM users WHERE username = ? AND id <> ?')
            .bind(n, target.id)
            .first();
          if (dup) return fail('该用户名已存在');
          set('username', n);
        }
        if (body.password !== undefined && typeof body.password !== 'string') return fail('密码必须为字符串');
        const passwordChanged = !!body.password;
        if (passwordChanged) {
          const pw = body.password;
          if (pw.length < 6) return fail('密码至少 6 位');
          const salt = newSalt();
          set('password_hash', await hashPassword(pw, salt));
          set('salt', salt);
        }
        if (body.status !== undefined) {
          if (!['active', 'disabled'].includes(body.status)) return fail('无效的账号状态');
          set('status', body.status);
        }
        if (body.remark !== undefined) set('remark', String(body.remark));
        if (!fields.length) return fail('没有可更新字段');
        set('updated_at', nowIso());
        const disabling = body.status === 'disabled';
        const protectLast = disabling || (body.role !== undefined && body.role !== 'admin');
        const update = env.DB.prepare(
          `UPDATE users SET ${fields.join(', ')} WHERE id = ?` + (protectLast
            ? " AND (role <> 'admin' OR status <> 'active' OR EXISTS (" +
              "SELECT 1 FROM users WHERE role = 'admin' AND status = 'active' AND id <> ?))"
            : ''),
        ).bind(...vals, target.id, ...(protectLast ? [target.id] : []));
        const revoke = passwordChanged || disabling || (body.role !== undefined && body.role !== target.role);
        const [result] = await env.DB.batch(revoke ? [
          update,
          env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND changes() > 0').bind(target.id),
        ] : [update]);
        if (!result.meta.changes) {
          if (!await q.userById(env, target.id)) return fail('用户不存在', 404);
          return fail('至少需要保留一个启用的管理员', 409);
        }
        return ok({ user: pubUser(await q.userById(env, target.id)) });
      }

      // DELETE /api/users/:id
      if (seg.length === 2 && m === 'DELETE') {
        if (target.role === 'admin') return fail('不能删除管理员账号', 403);
        await env.DB.batch([
          env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(target.id),
          env.DB.prepare('DELETE FROM user_apps WHERE user_id = ?').bind(target.id),
          env.DB.prepare('DELETE FROM users WHERE id = ?').bind(target.id),
        ]);
        return ok({});
      }

      // GET /api/users/:id/apps
      if (seg.length === 3 && seg[2] === 'apps' && m === 'GET') {
        const rows = await env.DB.prepare(
          'SELECT app_id FROM user_apps WHERE user_id = ?',
        ).bind(target.id).all();
        return ok({ app_ids: (rows.results || []).map((r) => r.app_id) });
      }

      // PUT /api/users/:id/apps
      if (seg.length === 3 && seg[2] === 'apps' && (m === 'PUT' || m === 'POST')) {
        const body = await readBody(request);
        if (!Array.isArray(body.app_ids) || body.app_ids.some((id) => !Number.isSafeInteger(id) || id < 1))
          return fail('app_ids 必须是正整数数组');
        const ids = [...new Set(body.app_ids)];
        const selected = JSON.stringify(ids);
        const validApps = 'NOT EXISTS (SELECT value FROM json_each(?) EXCEPT SELECT id FROM apps)';
        const [validation] = await env.DB.batch([
          env.DB.prepare(`SELECT ${validApps} AS valid`).bind(selected),
          env.DB.prepare(`DELETE FROM user_apps WHERE user_id = ? AND ${validApps}`).bind(target.id, selected),
          env.DB.prepare(
            `INSERT INTO user_apps (user_id, app_id)
             SELECT u.id, value FROM users u, json_each(?)
             WHERE u.id = ? AND ${validApps}`,
          ).bind(selected, target.id, selected),
        ]);
        if (!validation.results[0].valid) return fail('app_ids 包含不存在的 App');
        return ok({ app_ids: ids });
      }
    }

    throw new ApiError('接口不存在', 404);
  } catch (e) {
    if (e instanceof ApiError) return fail(e.message, e.status);
    if (e instanceof DomainError) return fail(e.message, e.code === 'busy' ? 409 : 400);
    console.error('[api error]', e && e.stack ? e.stack : e);
    return fail('服务器内部错误', 500);
  }
}

/* ── 字段规范化 ───────────────────────────────────────── */
function validateEndpointName(name) {
  if (!/^[A-Za-z0-9._/-]+$/.test(name)) bad('接口名只能包含字母、数字、点、下划线、横线、斜杠');
  if (name.split('/').some((part) => !part || part === '.' || part === '..'))
    bad('接口路径不能含有空路径段、. 或 ..');
  if (isReservedEndpoint(name)) bad('该接口名用于后台路由');
}

function normalizeParams(input) {
  if (!Array.isArray(input)) return [];
  const TYPES = ['string', 'number', 'boolean', 'json'];
  return input
    .map((p) => ({
      name: String((p && p.name) || '').trim(),
      type: TYPES.includes(p && p.type) ? p.type : 'string',
      required: !!(p && p.required),
      default: p && p.default !== undefined ? String(p.default) : '',
    }))
    .filter((p) => p.name);
}

/** 访问限制字段归一化（body 优先，其次沿用旧值） */
function restrictionFields(body, row = {}) {
  const pick = (k, d) => (body[k] !== undefined ? body[k] : row[k] !== undefined && row[k] !== null ? row[k] : d);
  const upperCsv = (v) =>
    listToCsv(v)
      .split(',')
      .map((x) => x.trim().toUpperCase())
      .filter(Boolean)
      .join(',');
  return {
    // IP 项：服务端按源 IP 判定的国家码
    ip_restrict_enabled: pick('ip_restrict_enabled', 0) ? 1 : 0,
    ip_allow_list: upperCsv(pick('ip_allow_list', '')),
    ip_deny_list: upperCsv(pick('ip_deny_list', '')),
    // 地区项：App 上报 regionCode
    region_restrict_enabled: pick('region_restrict_enabled', 0) ? 1 : 0,
    region_param: String(pick('region_param', 'region') || 'region').trim() || 'region',
    region_allow_list: upperCsv(pick('region_allow_list', '')),
    region_deny_list: upperCsv(pick('region_deny_list', '')),
  };
}

function normalizeResponse(input) {
  const value = typeof input === 'string' ? safeJson(input, null) : input;
  if (!value || typeof value !== 'object' || Array.isArray(value)) bad('接口返回值必须是有效的 JSON 对象');
  return value;
}
