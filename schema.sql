-- ═══════════════════════════════════════════════════════════════════════════
-- App 管理后台 · D1 Schema（v8 / SCHEMA_VERSION = '8'）
--
-- 本文件与 src/db.js 的 SCHEMA_SQL 保持一致，仅用于「部署时一次性建表」，
-- 让 setup.sh / npm run db:init 的结果可预期。
-- Worker 首次请求也会自动执行同样的语句（幂等），并补齐旧库缺失的列。
--
--   npx wrangler d1 execute app-server-db --remote --file=./schema.sql --yes
--
-- 注意：settings 表的 schema_version、session_secret 两行由 Worker 运行时写入，
--       不在本文件里。
-- ═══════════════════════════════════════════════════════════════════════════

-- ── 配置项（会话密钥、schema 版本）───────────────────────────────────────
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- ── 账号 ─────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS users (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  username      TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,                     -- PBKDF2-SHA256(password, salt, 100000) hex
  salt          TEXT NOT NULL,                     -- 16 字节 hex
  role          TEXT NOT NULL DEFAULT 'user',      -- admin | developer | user
  status        TEXT NOT NULL DEFAULT 'active',    -- active | disabled
  remark        TEXT DEFAULT '',
  created_at    TEXT NOT NULL,                     -- ISO8601
  updated_at    TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  id            TEXT PRIMARY KEY,
  user_id       INTEGER NOT NULL,
  expires_at    INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
CREATE INDEX IF NOT EXISTS idx_sessions_expiry ON sessions(expires_at);

-- ── App ──────────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS apps (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  name            TEXT NOT NULL,
  appid           TEXT NOT NULL UNIQUE,            -- 对外接口路径里的 <appid>
  bundle_id       TEXT DEFAULT '',
  domain          TEXT NOT NULL,                   -- App 域名（自定义域名直连用）
  ab_enabled      INTEGER NOT NULL DEFAULT 0,      -- 0=A 面 1=B 面
  status          TEXT NOT NULL DEFAULT 'unknown', -- online | offline | unknown
  check_at        TEXT DEFAULT '',
  check_msg       TEXT DEFAULT '',
  domain_status   TEXT DEFAULT '',                 -- '' | bound | error | unsupported
  domain_msg      TEXT DEFAULT '',
  domain_check_at TEXT DEFAULT '',
  domain_cleanup  TEXT NOT NULL DEFAULT '',
  -- 该 App 单独的 App Store 检测地区（CSV）；空 = 跟随 settings.check_regions
  check_regions   TEXT DEFAULT '',
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_apps_domain ON apps(lower(rtrim(domain, '.')));
CREATE TABLE IF NOT EXISTS domain_locks (
  key        TEXT PRIMARY KEY,
  owner      TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);

-- ── 用户 ↔ App 分配 ──────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS user_apps (
  user_id INTEGER NOT NULL,
  app_id  INTEGER NOT NULL,
  PRIMARY KEY (user_id, app_id)
);
CREATE INDEX IF NOT EXISTS idx_user_apps_app ON user_apps(app_id);

-- ── 接口配置 ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS endpoints (
  id               INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id           INTEGER NOT NULL,
  name             TEXT NOT NULL,                  -- 即 URL 路径段 /i/<appid>/<name>
  method           TEXT NOT NULL DEFAULT 'GET',    -- GET | POST
  encrypt_enabled  INTEGER NOT NULL DEFAULT 0,
  encrypt_type     TEXT NOT NULL DEFAULT 'none',   -- none | base64 | aes
  encrypt_key      TEXT DEFAULT '',                -- AES-256 密钥，32 字节 hex
  encrypt_iv       TEXT DEFAULT '',                -- AES-CBC IV，16 字节 hex
  params_json      TEXT NOT NULL DEFAULT '[]',     -- [{name,type,required,default}]

  -- A 面（默认面）
  response_code    TEXT NOT NULL DEFAULT '200',
  response_json    TEXT NOT NULL DEFAULT '{}',
  -- B 面（空字符串 = 未配置 B 面，该接口永远走 A 面）
  response_b_code  TEXT NOT NULL DEFAULT '200',
  response_b_json  TEXT DEFAULT '',

  -- 访问限制 ①：IP 项（服务端按请求源 IP 判定的 Country Code）
  ip_restrict_enabled INTEGER NOT NULL DEFAULT 0,
  ip_allow_list       TEXT DEFAULT '',             -- 逗号分隔，如 CN,HK
  ip_deny_list        TEXT DEFAULT '',

  -- 访问限制 ②：地区项（App 端上报的 Locale.current.regionCode）
  region_restrict_enabled INTEGER NOT NULL DEFAULT 0,
  region_param            TEXT DEFAULT 'region',   -- 上报参数名，也接受请求头 x-region
  region_allow_list       TEXT DEFAULT '',
  region_deny_list        TEXT DEFAULT '',

  -- 遗留列（v2 的单组限制 / 时区项，仅供旧库迁移，新库不再写入）
  restrict_enabled         INTEGER NOT NULL DEFAULT 0,
  allow_countries          TEXT DEFAULT '',
  deny_countries           TEXT DEFAULT '',
  allow_ips                TEXT DEFAULT '',
  deny_ips                 TEXT DEFAULT '',
  country_restrict_enabled INTEGER NOT NULL DEFAULT 0,
  country_allow_list       TEXT DEFAULT '',
  country_deny_list        TEXT DEFAULT '',
  tz_restrict_enabled      INTEGER NOT NULL DEFAULT 0,
  tz_param                 TEXT DEFAULT 'tz',
  tz_allow_list            TEXT DEFAULT '',
  tz_deny_list             TEXT DEFAULT '',

  status           TEXT NOT NULL DEFAULT 'online', -- online | offline
  created_at       TEXT NOT NULL,
  updated_at       TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_endpoints_app_name ON endpoints(app_id, name);

-- ── 请求日志 ─────────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS request_logs (
  id            INTEGER PRIMARY KEY AUTOINCREMENT,
  app_id        INTEGER NOT NULL,
  endpoint_id   INTEGER,
  endpoint_name TEXT DEFAULT '',
  method        TEXT DEFAULT '',
  path          TEXT DEFAULT '',                   -- path + query
  ip            TEXT DEFAULT '',                   -- cf-connecting-ip
  country       TEXT DEFAULT '',                   -- cf.country（两位国家码）
  region        TEXT DEFAULT '',                   -- cf.region / cf.regionCode
  city          TEXT DEFAULT '',                   -- cf.city
  colo          TEXT DEFAULT '',                   -- cf.colo（Cloudflare 机房三字码）
  asn           TEXT DEFAULT '',                   -- cf.asn
  as_organization TEXT NOT NULL DEFAULT '',
  ua            TEXT DEFAULT '',                   -- User-Agent，截断到 512 字符
  status_code   INTEGER DEFAULT 0,                 -- 本次响应 HTTP 状态
  blocked       INTEGER DEFAULT 0,                 -- 1 = 400/404/405 这类被拒
  ab_side       TEXT DEFAULT 'A',                  -- A | B
  created_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_logs_app ON request_logs(app_id, id DESC);
