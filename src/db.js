/**
 * 数据库初始化与常用查询
 */
import { nowIso, randomHex } from './util.js';
import { hashPassword } from './crypto.js';

export const DEFAULT_ADMIN_USER = 'appmanager';


/* ── 可调参数默认值 ──────────────────────────────────── */
/** 每个 App 默认保留的请求日志条数（0 = 不自动清理） */
export const DEFAULT_LOG_KEEP = 100;
export const MIN_LOG_KEEP = 10;
export const MAX_LOG_KEEP = 100000;
/** 默认 App Store 检测地区 */
export const DEFAULT_CHECK_REGIONS = 'us,cn,hk,tw,jp';

const SCHEMA_VERSION = '8';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  salt          TEXT NOT NULL,
  role          TEXT NOT NULL DEFAULT 'user',
  status        TEXT NOT NULL DEFAULT 'active',
  remark        TEXT DEFAULT '',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  id            TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);
CREATE TABLE IF NOT EXISTS apps (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  name          TEXT NOT NULL,
  appid         TEXT NOT NULL UNIQUE,
  bundle_id     TEXT DEFAULT '',
  domain        TEXT NOT NULL,
  ab_enabled    INTEGER NOT NULL DEFAULT 0,
  status        TEXT NOT NULL DEFAULT 'unknown',
  check_at      TEXT DEFAULT '',
  check_msg     TEXT DEFAULT '',
  domain_status TEXT DEFAULT '',
  domain_msg    TEXT DEFAULT '',
  domain_check_at TEXT DEFAULT '',
  domain_cleanup TEXT NOT NULL DEFAULT '',
  check_regions TEXT DEFAULT '',
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_apps_domain ON apps(lower(rtrim(domain, '.')));
CREATE TABLE IF NOT EXISTS domain_locks (
  key        TEXT PRIMARY KEY,
  owner      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_apps (
  user_id INTEGER NOT NULL,
  app_id  INTEGER NOT NULL,
  PRIMARY KEY (user_id, app_id)
);
CREATE INDEX IF NOT EXISTS idx_user_apps_app ON user_apps(app_id);
CREATE TABLE IF NOT EXISTS endpoints (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id           INTEGER NOT NULL,
  name             TEXT NOT NULL,
  method           TEXT NOT NULL DEFAULT 'GET',
  encrypt_enabled  INTEGER NOT NULL DEFAULT 0,
  encrypt_type     TEXT NOT NULL DEFAULT 'none',
  encrypt_key      TEXT DEFAULT '',
  encrypt_iv       TEXT DEFAULT '',
  params_json      TEXT NOT NULL DEFAULT '[]',
  strict_params    INTEGER NOT NULL DEFAULT 1,
  restrict_enabled INTEGER NOT NULL DEFAULT 0,
  allow_countries  TEXT DEFAULT '',
  deny_countries   TEXT DEFAULT '',
  allow_ips        TEXT DEFAULT '',
  deny_ips         TEXT DEFAULT '',
  response_code    TEXT NOT NULL DEFAULT '200',
  response_json    TEXT NOT NULL DEFAULT '{}',
  response_b_code  TEXT NOT NULL DEFAULT '200',
  response_b_json  TEXT DEFAULT '',
  ip_restrict_enabled      INTEGER NOT NULL DEFAULT 0,
  ip_allow_list            TEXT DEFAULT '',
  ip_deny_list             TEXT DEFAULT '',
  country_restrict_enabled INTEGER NOT NULL DEFAULT 0,
  country_allow_list       TEXT DEFAULT '',
  country_deny_list        TEXT DEFAULT '',
  tz_restrict_enabled      INTEGER NOT NULL DEFAULT 0,
  tz_param                 TEXT DEFAULT 'tz',
  tz_allow_list            TEXT DEFAULT '',
  tz_deny_list             TEXT DEFAULT '',
  region_restrict_enabled  INTEGER NOT NULL DEFAULT 0,
  region_param             TEXT DEFAULT 'region',
  region_allow_list        TEXT DEFAULT '',
  region_deny_list         TEXT DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'online',
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_endpoints_app_name ON endpoints(app_id, name);
CREATE TABLE IF NOT EXISTS request_logs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id        INTEGER NOT NULL,
  endpoint_id   INTEGER,
  endpoint_name TEXT DEFAULT '',
  method        TEXT DEFAULT '',
  path          TEXT DEFAULT '',
  ip            TEXT DEFAULT '',
  country       TEXT DEFAULT '',
  region        TEXT DEFAULT '',
  city          TEXT DEFAULT '',
  colo          TEXT DEFAULT '',
  asn           TEXT DEFAULT '',
  as_organization TEXT NOT NULL DEFAULT '',
  ua            TEXT DEFAULT '',
  status_code   INTEGER DEFAULT 0,
  blocked       INTEGER DEFAULT 0,
  ab_side       TEXT DEFAULT 'A',
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_logs_app ON request_logs(app_id, id DESC);
`;

let initPromise = null;

export function ensureInit(env) {
  if (!initPromise) initPromise = doInit(env).catch((e) => {
    initPromise = null;
    throw e;
  });
  return initPromise;
}

async function doInit(env) {
  const db = env.DB;

  // 1) 建表（幂等；已初始化时跳过，减少冷启动开销）
  let schemaReady = false;
  let prevVersion = null;
  try {
    const v = await db.prepare("SELECT value FROM settings WHERE key = 'schema_version'").first();
    prevVersion = v ? String(v.value) : null;
    schemaReady = prevVersion === SCHEMA_VERSION;
  } catch {
    schemaReady = false;
  }

  if (!schemaReady) {
    const stmts = SCHEMA_SQL.split(';')
      .map((s) => s.trim())
      .filter(Boolean)
      .map((s) => s + ';');
    for (const sql of stmts) {
      try {
        await db.prepare(sql).run();
      } catch (e) {
        // 并发下可能重复建表，忽略已存在
        const msg = String(e && e.message);
        if (!/already exists/i.test(msg)) throw e;
      }
    }
    // 老库补列 + 旧限制字段搬迁
    await migrateColumns(db, prevVersion);
    await db
      .prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
      .bind('schema_version', SCHEMA_VERSION)
      .run();
  }

  // 1.5) 可调参数的默认值（已存在则保留用户设置）
  await db
    .prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
    .bind('log_keep', String(envLogKeep(env)))
    .run();
  await db
    .prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
    .bind('check_regions', DEFAULT_CHECK_REGIONS)
    .run();
  await db
    .prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
    .bind('log_mode', DEFAULT_LOG_MODE)
    .run();

  // 2) 会话密钥
  let secret = await getSetting(env, 'session_secret');
  if (!secret) {
    secret = randomHex(32) + randomHex(16);
    await db.prepare('INSERT OR IGNORE INTO settings (key, value) VALUES (?, ?)')
      .bind('session_secret', secret).run();
    secret = (await getSetting(env, 'session_secret')) || secret;
  }

  // 3) 默认管理员
  const admin = await db.prepare("SELECT id FROM users WHERE role = 'admin' LIMIT 1").first();
  if (!admin) {
    const salt = randomHex(16);
    if (!env.INITIAL_ADMIN_PASSWORD) throw new Error('请先设置 INITIAL_ADMIN_PASSWORD');
    const hash = await hashPassword(env.INITIAL_ADMIN_PASSWORD, salt);
    const t = nowIso();
    try {
      await db.prepare(
        `INSERT INTO users (username, password_hash, salt, role, status, remark, created_at, updated_at)
         VALUES (?, ?, ?, 'admin', 'active', '默认管理员', ?, ?)`,
      ).bind(DEFAULT_ADMIN_USER, hash, salt, t, t).run();
    } catch (e) {
      if (!/UNIQUE/i.test(String(e && e.message))) throw e;
    }
  }

  // 4) 日志上限 / 记录范围缓存（isolate 内热路径直接用）
  await primeLogKeep(env);
  await primeLogMode(env);

  return { secret };
}

/** 旧库补列：v1 → v2（A/B 双套返回 + IP/地区/时区三项限制） */
const EXTRA_COLUMNS = {
  endpoints: [
    ['response_b_code', "TEXT NOT NULL DEFAULT '200'"],
    ['response_b_json', "TEXT DEFAULT ''"],
    ['ip_restrict_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['ip_allow_list', "TEXT DEFAULT ''"],
    ['ip_deny_list', "TEXT DEFAULT ''"],
    ['country_restrict_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['country_allow_list', "TEXT DEFAULT ''"],
    ['country_deny_list', "TEXT DEFAULT ''"],
    ['tz_restrict_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['tz_param', "TEXT DEFAULT 'tz'"],
    ['tz_allow_list', "TEXT DEFAULT ''"],
    ['tz_deny_list', "TEXT DEFAULT ''"],
    ['region_restrict_enabled', 'INTEGER NOT NULL DEFAULT 0'],
    ['region_param', "TEXT DEFAULT 'region'"],
    ['region_allow_list', "TEXT DEFAULT ''"],
    ['region_deny_list', "TEXT DEFAULT ''"],
    ['strict_params', 'INTEGER NOT NULL DEFAULT 1'],
  ],
  apps: [
    ['domain_status', "TEXT DEFAULT ''"],
    ['domain_msg', "TEXT DEFAULT ''"],
    ['domain_check_at', "TEXT DEFAULT ''"],
    ['domain_cleanup', "TEXT NOT NULL DEFAULT ''"],
    ['check_regions', "TEXT DEFAULT ''"],
  ],
  request_logs: [['ab_side', "TEXT DEFAULT 'A'"], ['as_organization', "TEXT NOT NULL DEFAULT ''"]],
};

async function migrateColumns(db, prevVersion) {
  for (const [table, cols] of Object.entries(EXTRA_COLUMNS)) {
    if (prevVersion === '7' && table !== 'request_logs') continue;
    let have = new Set();
    try {
      const info = await db.prepare(`PRAGMA table_info(${table})`).all();
      have = new Set((info.results || []).map((c) => c.name));
    } catch (e) {
      if (table === 'request_logs') throw e;
      continue;
    }
    if (!have.size && table === 'request_logs') throw new Error('无法读取日志表结构');
    if (!have.size) continue;
    for (const [name, def] of cols) {
      if (have.has(name)) continue;
      try {
        await db.prepare(`ALTER TABLE ${table} ADD COLUMN ${name} ${def}`).run();
      } catch (e) {
        if (!/duplicate column/i.test(String(e && e.message))) throw e;
      }
    }
  }

  if (prevVersion === '4' || prevVersion === '7') return;

  // v2 → v3：限制语义变更
  //   IP 项   ：由「精确 IP 名单」改为「服务端按源 IP 判定的国家名单」
  //   地区项  ：由「服务端判定」改为「App 上报 regionCode」
  //   时区项  ：移除
  // 旧值不再适用，统一清空，避免按旧格式误判。
  if (prevVersion === '2') {
    try {
      await db
        .prepare(
          `UPDATE endpoints SET
             ip_restrict_enabled = 0, ip_allow_list = '', ip_deny_list = '',
             country_restrict_enabled = 0, country_allow_list = '', country_deny_list = '',
             tz_restrict_enabled = 0, tz_allow_list = '', tz_deny_list = ''`,
        )
        .run();
    } catch {
      /* ignore */
    }
  }

  // 旧版单组限制 → 拆到 IP / 地区两项
  try {
    await db
      .prepare(
        `UPDATE endpoints SET
           country_restrict_enabled = 1,
           country_allow_list = COALESCE(allow_countries, ''),
           country_deny_list  = COALESCE(deny_countries, ''),
           ip_restrict_enabled = 1,
           ip_allow_list = COALESCE(allow_ips, ''),
           ip_deny_list  = COALESCE(deny_ips, '')
         WHERE restrict_enabled = 1
           AND (COALESCE(allow_countries,'') <> '' OR COALESCE(deny_countries,'') <> ''
             OR COALESCE(allow_ips,'') <> '' OR COALESCE(deny_ips,'') <> '')
           AND country_restrict_enabled = 0 AND ip_restrict_enabled = 0`,
      )
      .run();
  } catch {
    /* 新库无旧数据，忽略 */
  }
}

export async function getSetting(env, key) {
  const row = await env.DB.prepare('SELECT value FROM settings WHERE key = ?').bind(key).first();
  return row ? row.value : null;
}

export async function setSetting(env, key, value) {
  await env.DB.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
    .bind(key, String(value))
    .run();
}

/* ── 请求日志保留上限 ─────────────────────────────────── */
/**
 * 上限取值顺序：settings.log_keep → env.LOG_KEEP → 默认 100
 * 0 表示不自动清理；其余必须是 MIN_LOG_KEEP ~ MAX_LOG_KEEP 的整数。
 */
export function normalizeLogKeep(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const i = Math.floor(n);
  if (i === 0) return 0;
  if (i < MIN_LOG_KEEP || i > MAX_LOG_KEEP) return null;
  return i;
}

function envLogKeep(env) {
  const n = normalizeLogKeep(env && env.LOG_KEEP);
  return n === null ? DEFAULT_LOG_KEEP : n;
}

export async function getLogKeep(env) {
  let raw = null;
  try {
    raw = await getSetting(env, 'log_keep');
  } catch {
    return envLogKeep(env);
  }
  const n = normalizeLogKeep(raw);
  return n === null ? envLogKeep(env) : n;
}

/** isolate 内缓存：对外接口写入日志时读它，避免每次请求多打一次 D1 读 */
let logKeepCache = { value: null, at: 0 };
const LOG_KEEP_TTL = 60_000;

export function cachedLogKeep() {
  return logKeepCache.value;
}

export function logKeepStale() {
  return logKeepCache.value === null || Date.now() - logKeepCache.at > LOG_KEEP_TTL;
}

export function primeLogKeepSync(value) {
  logKeepCache = { value: value, at: Date.now() };
}

export async function primeLogKeep(env) {
  if (!logKeepStale()) return logKeepCache.value;
  const v = await getLogKeep(env);
  primeLogKeepSync(v);
  return v;
}

/** 只保留该 App 最新的 keep 条，返回删除条数 */
export async function trimLogs(env, appId, keep) {
  if (!keep || keep <= 0) return 0;
  const r = await env.DB.prepare(
    `DELETE FROM request_logs
      WHERE app_id = ? AND id NOT IN (
        SELECT id FROM request_logs WHERE app_id = ? ORDER BY id DESC LIMIT ?
      )`,
  )
    .bind(appId, appId, keep)
    .run();
  return (r.meta && r.meta.changes) || 0;
}

/** 按上限把全部 App 的日志清一遍 */
export async function trimAllLogs(env, keep) {
  if (!keep || keep <= 0) return { deleted: 0, apps: 0 };
  const rows = await env.DB.prepare(
    'SELECT app_id, COUNT(*) AS c FROM request_logs GROUP BY app_id',
  ).all();
  let deleted = 0;
  let apps = 0;
  for (const row of rows.results || []) {
    if (Number(row.c) <= keep) continue;
    deleted += await trimLogs(env, row.app_id, keep);
    apps += 1;
  }
  return { deleted, apps };
}

/** 日志占用统计（条数 + 粗算字符量，用于设置页展示） */
export async function logStats(env) {
  const rows = await env.DB.prepare(
    `SELECT app_id, COUNT(*) AS c,
       SUM(length(COALESCE(endpoint_name,'')) + length(COALESCE(method,'')) + length(COALESCE(path,''))
         + length(COALESCE(ip,'')) + length(COALESCE(country,'')) + length(COALESCE(region,''))
         + length(COALESCE(city,'')) + length(COALESCE(colo,'')) + length(COALESCE(asn,'')) + length(COALESCE(as_organization,''))
         + length(COALESCE(ua,'')) + length(COALESCE(created_at,''))) AS chars
     FROM request_logs GROUP BY app_id`,
  ).all();
  const perApp = (rows.results || []).map((r) => ({
    app_id: r.app_id,
    count: Number(r.c) || 0,
    chars: Number(r.chars) || 0,
  }));
  return {
    total: perApp.reduce((n, r) => n + r.count, 0),
    chars: perApp.reduce((n, r) => n + r.chars, 0),
    perApp,
  };
}

/* ── 请求日志记录范围 ─────────────────────────────────── */
/**
 * domain：只记录「自定义域名 + 已配置接口名」的调用（默认）
 * all   ：全记，包括 /i/<appid>/<接口名> 路径与「接口不存在」的 404
 */
export const LOG_MODES = ['domain', 'all'];
export const DEFAULT_LOG_MODE = 'domain';

export async function getLogMode(env) {
  let raw = null;
  try {
    raw = await getSetting(env, 'log_mode');
  } catch {
    return DEFAULT_LOG_MODE;
  }
  return LOG_MODES.includes(raw) ? raw : DEFAULT_LOG_MODE;
}

let logModeCache = { value: null, at: 0 };

export function cachedLogMode() {
  return logModeCache.value;
}

export function logModeStale() {
  return logModeCache.value === null || Date.now() - logModeCache.at > LOG_KEEP_TTL;
}

export function primeLogModeSync(value) {
  logModeCache = { value: LOG_MODES.includes(value) ? value : DEFAULT_LOG_MODE, at: Date.now() };
}

export async function primeLogMode(env) {
  if (!logModeStale()) return logModeCache.value;
  const v = await getLogMode(env);
  primeLogModeSync(v);
  return v;
}

/* ── App Store 检测地区 ───────────────────────────────── */
export async function getCheckRegionsSetting(env) {
  const raw = await getSetting(env, 'check_regions');
  return raw === null ? DEFAULT_CHECK_REGIONS : raw;
}


export async function getSessionSecret(env) {
  await ensureInit(env);
  return getSetting(env, 'session_secret');
}

/* ── 常用查询 ─────────────────────────────────────────── */
export const q = {
  userByUsername: (env, username) =>
    env.DB.prepare('SELECT * FROM users WHERE username = ?').bind(username).first(),
  userById: (env, id) => env.DB.prepare('SELECT * FROM users WHERE id = ?').bind(id).first(),
  appById: (env, id) => env.DB.prepare('SELECT * FROM apps WHERE id = ?').bind(id).first(),
  appByAppid: (env, appid) => env.DB.prepare('SELECT * FROM apps WHERE appid = ?').bind(appid).first(),
  endpointById: (env, id) => env.DB.prepare('SELECT * FROM endpoints WHERE id = ?').bind(id).first(),
  endpointsByApp: (env, appId) =>
    env.DB.prepare('SELECT * FROM endpoints WHERE app_id = ? ORDER BY id ASC').bind(appId).all(),
};
