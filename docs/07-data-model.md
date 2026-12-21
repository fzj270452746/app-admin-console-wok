# 数据模型

D1（SQLite）单库，**固定 6 张业务表 + 1 张 Cloudflare 内部表（`_cf_KV`）**。新增 App、新增接口、新增用户都只是加行，不会新增表 —— 所以业务规模和数据表数量无关。

```
settings ────────── 配置（会话密钥 / schema 版本）
users ────┬──────── 账号
          └─ user_apps ── 用户 ↔ App 分配（多对多）
apps ─────┬──────── App
          ├─ endpoints ──── 接口配置（含 A/B 两套返回、两项限制）
          └─ request_logs ─ 调用日志
```

## 1. `settings`

| 列 | 类型 | 说明 |
|---|---|---|
| `key` | TEXT PK | 配置名 |
| `value` | TEXT | 配置值 |

实际写入的两行：

| key | value |
|---|---|
| `schema_version` | DDL 版本，当前 `'6'` |
| `session_secret` | HMAC 签名密钥（64 字节 hex），首次启动自动生成 |
| `log_keep` | 每个 App 保留的日志条数，`0` = 不清理；未设置时取 `env.LOG_KEEP`，再兜底 `100` |
| `check_regions` | 全局 App Store 检测地区，CSV（默认 `us,cn,hk,tw,jp`） |
| `appstore_proxy` | 可选查询中转，形如 `https://relay.example.com/?url={url}`；空 = 直连 |
| `log_mode` | 日志记录范围：`domain`（默认，只记自定义域名 + 已配置接口名的调用）/ `all`（全记，含 `/i/` 与 404） |

## 2. `users`

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | INTEGER PK | |
| `username` | TEXT UNIQUE | 登录名，3 位以上，字母数字 `.` `_` `@` `-` |
| `password_hash` | TEXT | PBKDF2-SHA256(password, salt, 100000)，hex |
| `salt` | TEXT | 16 字节 hex，改密码时重新生成 |
| `role` | TEXT | `admin` / `user` |
| `status` | TEXT | `active` / `disabled`（禁用后登录直接 403） |
| `remark` | TEXT | 备注 |
| `created_at` / `updated_at` | TEXT | ISO8601 |

默认管理员 `appmanager / Admin123` 在首次初始化时创建（仅当库中不存在任何 `admin`）。

## 3. `apps`

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | INTEGER PK | |
| `name` | TEXT | App 名（展示用） |
| `appid` | TEXT UNIQUE | 对外路径里的 `<appid>`，字母数字 `.` `_` `-` |
| `bundle_id` | TEXT | iOS Bundle ID，上下架检测用；为空则无法检测 |
| `domain` | TEXT | App 域名（无 scheme、无路径、小写） |
| `ab_enabled` | INTEGER | `0` = A 面，`1` = B 面 |
| `status` | TEXT | `online` / `offline` / `unknown` |
| `check_at` / `check_msg` | TEXT | 最近一次检测时间与结论 |
| `domain_status` | TEXT | `''` / `bound` / `error` / `unsupported` |
| `domain_msg` | TEXT | 绑定结果或失败原因 |
| `domain_check_at` | TEXT | 最近一次绑定操作时间 |
| `check_regions` | TEXT | 该 App 单独的检测地区（CSV，如 `us,hk,jp`）；空 = 跟随全局 `settings.check_regions` |
| `created_at` / `updated_at` | TEXT | |

## 4. `user_apps`

| 列 | 类型 | 说明 |
|---|---|---|
| `user_id` | INTEGER | |
| `app_id` | INTEGER | |

联合主键 `(user_id, app_id)`，外加 `idx_user_apps_app(app_id)` 反向索引。分配关系是**覆盖式**写入（`PUT /api/users/:id/apps`：先删后插）。

## 5. `endpoints`

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | INTEGER PK | |
| `app_id` | INTEGER | 所属 App |
| `name` | TEXT | 接口名，即 URL 路径段；同 App 内唯一（`idx_endpoints_app_name`） |
| `method` | TEXT | `GET` / `POST` |
| `encrypt_enabled` | INTEGER | 是否加密请求体与返回 |
| `encrypt_type` | TEXT | `none` / `base64` / `aes` |
| `encrypt_key` | TEXT | AES-256 密钥，32 字节 hex |
| `encrypt_iv` | TEXT | AES-CBC IV，16 字节 hex |
| `params_json` | TEXT | `[{name,type,required,default}]`，`type` ∈ `string/number/boolean/json` |
| `strict_params` | INTEGER | 严格参数校验（默认 `1`）：POST body 出现未声明参数 → 400 `unknown parameter: xxx` |
| `response_code` | TEXT | A 面业务码，默认 `'200'` |
| `response_json` | TEXT | A 面返回对象 |
| `response_b_code` | TEXT | B 面业务码，默认 `'200'` |
| `response_b_json` | TEXT | B 面返回对象；**空字符串 = 未配置 B 面** |
| `ip_restrict_enabled` | INTEGER | IP 项开关 |
| `ip_allow_list` / `ip_deny_list` | TEXT | 国家码 CSV，如 `CN,HK`，支持 `*` |
| `region_restrict_enabled` | INTEGER | 地区项开关 |
| `region_param` | TEXT | 上报参数名，默认 `region`（也接受 `x-region` 头） |
| `region_allow_list` / `region_deny_list` | TEXT | regionCode CSV |
| `status` | TEXT | `online` / `offline`（offline 视为接口不存在，返回 404） |
| `created_at` / `updated_at` | TEXT | |

遗留列（仅旧库迁移用，新库不再写入）：`restrict_enabled`、`allow_countries`、`deny_countries`、`allow_ips`、`deny_ips`、`country_*`、`tz_*`。

## 6. `request_logs`

| 列 | 类型 | 说明 |
|---|---|---|
| `id` | INTEGER PK | |
| `app_id` | INTEGER | |
| `endpoint_id` | INTEGER | 未命中接口时为 NULL |
| `endpoint_name` | TEXT | 请求的接口名（可能是找不到的那个名字） |
| `method` | TEXT | |
| `path` | TEXT | path + query |
| `ip` | TEXT | `cf-connecting-ip` |
| `country` | TEXT | 两位国家码 |
| `region` | TEXT | `cf.region` / `cf.regionCode` |
| `city` | TEXT | |
| `colo` | TEXT | Cloudflare 机房三字码 |
| `asn` | TEXT | |
| `ua` | TEXT | User-Agent，截断 512 字符 |
| `status_code` | INTEGER | 本次响应 HTTP 状态 |
| `blocked` | INTEGER | `1` = 400/404/405 这类被拒请求 |
| `ab_side` | TEXT | 本次实际返回 `A` / `B` |
| `created_at` | TEXT | |

索引 `idx_logs_app(app_id, id DESC)`，后台查询与裁剪都按它走。

## 7. 迁移机制

`src/db.js`：

```js
const SCHEMA_VERSION = '4';
```

启动时（每个 isolate 一次）：

1. 读 `settings.schema_version`，等于 `'5'` → 跳过建表；
2. 否则执行 `SCHEMA_SQL`（`CREATE TABLE IF NOT EXISTS` 幂等，`already exists` 视为成功）；
3. `migrateColumns()`：`PRAGMA table_info` 比对，缺列就 `ALTER TABLE ADD COLUMN`（`duplicate column` 视为成功）；
4. 历史数据搬迁：
   - `prevVersion === '2'`：清空 v2 时代的「精确 IP 名单 / 国家 / 时区」旧值（语义已变，避免误判）；
   - 更早的单组限制（`restrict_enabled = 1`）拆到 IP / 地区两项；
5. 写回 `schema_version`。

v5 自动创建 `sessions` 和 `domain_locks`，并为 `apps` 增加 `domain_cleanup`。旧版 Cookie 需要重新登录。历史重复域名保留在库中，域名路由出现同等优先级的重复记录时返回 404，管理员可在后台调整其中一个 App 的域名。

v6 为 `apps` 增加 `check_regions`（空值表示跟随全局），并写入 `settings` 的 `log_keep` / `check_regions` 默认值（`INSERT OR IGNORE`，不会覆盖已改过的值）。补列走 `PRAGMA table_info` + `ALTER TABLE`，老库无损升级。

## 8. 容量与增长

| 数据 | 增长方式 | 控制手段 |
|---|---|---|
| `apps` | 每个 App 一行 | 手工增删 |
| `endpoints` | 每个接口一行 | 手工增删 |
| `users` / `user_apps` | 每用户一行 / 每条分配一行 | 手工增删 |
| `sessions` | 每次登录一行 | 退出或撤销时删除，Cron 裁剪过期会话 |
| `request_logs` | 默认**只记自定义域名上的接口调用**（`/i/` 路径与 404 不落库，见 `settings.log_mode`） | 按 `settings.log_keep`（默认 100/App，后台可改，`0` = 不清理）裁剪：写日志时每 10 条或隔 5 分钟清一次（超额最多 +10 条），Cron 每 6 小时兜底；`DELETE /api/apps/:id/logs` 手动清空 |

粗算：一条日志约 300~600 字节。上限 100 时单个 App 长期占用约 60 KB，10 个 App 也只有几百 KB；即使开到 5000 条/App，10 个 App 也就 15~25 MB，D1 免费额度 5 GB 完全够用。


## 9. 直接查库

```bash
# 线上
npx wrangler d1 execute app-admin-db --remote --command "SELECT id,name,appid,domain,ab_enabled FROM apps"

# 本地（.wrangler/state）
npx wrangler d1 execute app-admin-db --local --command "SELECT COUNT(*) FROM request_logs"
```

> 直接改库时注意：`apps.domain` 必须小写且不带 scheme；`endpoints.response_b_json` 必须为空字符串才算「未配置 B 面」。
