# 管理 API 参考

> 开发人员使用用户入口。已分配 App 的接口配置权限与管理员相同，具体范围见[权限模型](03-permissions.md)。

后台前端（`public/app.js`）调用的全部接口。**这些接口只存在于 `admin.woart.app` / `user.woart.app` / `*.workers.dev` 上**，App 的自定义域名一律 404。

## 1. 通用约定

### 响应结构

```json
{ "ok": true,  "...": "..." }                       // 成功
{ "ok": false, "error": "错误原因" }                 // 失败
```

### 状态码

| HTTP | 含义 |
|---|---|
| 200 | 成功 |
| 400 | 参数 / 业务校验失败（`error` 里有可直接展示的中文原因） |
| 401 | 未登录、会话过期、用户名或密码错误 |
| 403 | 角色不足、越权、入口不匹配、账号被禁用 |
| 404 | 资源不存在 |
| 429 | 登录尝试过于频繁（20 次 / 60 秒 / IP） |

### 会话

登录成功后下发 `amsess` Cookie（`HttpOnly; Secure; SameSite=Lax`，`Max-Age = SESSION_TTL`），并在 D1 中记录会话。Cookie 仅在签发域名有效。退出登录会撤销当前会话，改密、重置密码或禁用账号会撤销该账号的全部会话。升级至 v5 后需重新登录。

## 2. 路由总表

`Φ` = 需要登录；`A` = 需要管理员；`—` = 公开。

| 方法 | 路径 | 权限 | 说明 |
|---|---|---|---|
| POST | `/api/auth/login` | — | 登录，签发 Cookie |
| POST | `/api/auth/logout` | — | 退出，清 Cookie |
| GET | `/api/auth/me` | — | 当前会话（未登录返回 `user: null`） |
| POST | `/api/auth/password` | Φ | 改自己的密码 |
| GET | `/api/meta` | — | 实例信息（origin、接口前缀、入口域名） |
| GET | `/api/apps?q=` | Φ | App 列表（普通用户只返回被分配的）；`q` 按名称 / AppID / Bundle ID 搜索 |
| POST | `/api/apps` | A | 创建 App（配了令牌会自动绑定域名） |
| POST | `/api/apps/domain/rebind` | A | 批量补绑所有未绑定的 App 域名 |
| GET | `/api/apps/:id` | Φ | App 详情 + 接口列表 |
| PATCH | `/api/apps/:id` | A / u | 改 App（改名/域名/Bundle ID/上下架/AB 开关/检测地区 `check_regions`）；普通用户只能传 `ab_enabled` |
| DELETE | `/api/apps/:id` | A | 删 App（级联接口、日志、分配关系，并解绑域名） |
| POST | `/api/apps/:id/check` | Φ | 立即做一次上下架检测；普通用户只拿到 `status/failed/check_at`，`msg` 只给管理员 |
| GET | `/api/apps/:id/logs` | A | 请求日志（默认最近 200 条，`?page=&limit=` 翻页，响应带当前上限 `keep`） |
| DELETE | `/api/apps/:id/logs` | A | 清空该 App 日志 |
| POST | `/api/apps/:id/domain/bind` | A | 绑定自定义域名 |
| POST | `/api/apps/:id/domain/unbind` | A | 解绑自定义域名 |
| POST | `/api/apps/:id/domain/check` | A | 查询 Cloudflare 侧当前绑定状态 |
| GET | `/api/apps/:id/endpoints` | Φ | 接口列表（普通用户脱敏） |
| POST | `/api/apps/:id/endpoints` | A | 新增接口 |
| POST | `/api/endpoints/genkey` | A | 生成一套 AES Key/IV |
| PATCH | `/api/endpoints/:id` | Φ | 改接口（字段权限见 [权限模型](03-permissions.md)） |
| DELETE | `/api/endpoints/:id` | A | 删接口 |
| POST | `/api/endpoints/:id/preview` | A | 预览 A / B 两套返回（明文 + 密文） |
| GET | `/api/users` | A | 用户列表（含 `app_count`） |
| POST | `/api/users` | A | 创建用户，role 支持 admin、developer、user，默认 user |
| PATCH | `/api/users/:id` | A | 改用户（用户名/密码/状态/备注） |
| DELETE | `/api/users/:id` | A | 删用户（管理员账号不允许删） |
| GET | `/api/settings` | A | 系统设置：`log_keep`、日志占用统计、`check_regions`、`appstore_proxy` |
| PUT | `/api/settings` | A | 改设置（`log_keep` / `check_regions` / `appstore_proxy`），改上限会立即清理一次 |
| POST | `/api/settings/logs/trim` | A | 按当前上限立即清理日志 |
| POST | `/api/settings/appstore/test` | A | 查询连通性自检（直连 / 中转各查一次已知在架的 App） |
| GET | `/api/users/:id/apps` | A | 该用户已分配的 `app_ids` |
| PUT | `/api/users/:id/apps` | A | 覆盖式设置分配关系 |

## 3. 认证

### POST `/api/auth/login`

```json
{ "username": "appmanager", "password": "Admin123" }
```

成功：

```json
{ "ok": true, "user": { "id": 1, "username": "appmanager", "role": "admin", "status": "active" } }
```

失败：

| 情况 | 返回 |
|---|---|
| 缺字段 | 400 `请输入用户名和密码` |
| 频率超限 | 429 `尝试过于频繁，请稍后再试` |
| 用户不存在 / 密码错 | 401 `用户名或密码错误` |
| 账号被禁用 | 403 `账号已被禁用，请联系管理员` |
| 角色与入口不匹配 | 403 `该入口仅限管理员，普通用户请访问 https://user.woart.app 登录` |

### GET `/api/auth/me`

```json
{
  "ok": true,
  "user": { "id": 2, "username": "u1", "role": "user", "status": "active" },
  "surface": "user",
  "admin_host": "admin.woart.app",
  "user_host": "user.woart.app",
  "app_count": 3
}
```

未登录时 `user: null`（仍然 200，前端据此判断要不要跳登录页）。

### POST `/api/auth/password`

```json
{ "old_password": "Admin123", "new_password": "newpass123" }
```

密码至少 6 位；原密码错误返回 400 `原密码错误`。

## 4. App

### GET `/api/apps?q=`

```bash
curl -s -b $C "$B/api/apps?q=douyin"
```

| 参数 | 说明 |
|---|---|
| `q` | 可选。对 **App 名称 / AppID / Bundle ID** 做子串匹配（三字段取或）。超 100 字符截断；前后空白自动去掉；ASCII 不区分大小写，中文按子串匹配 |

- 匹配用 `instr(lower(列), lower(?)) > 0`（字面子串，不用 LIKE —— D1 对稍长的 LIKE 模式会直接报 `LIKE or GLOB pattern too complex`），所以 `%`、`_`、`\` 都是普通字符；
- 不传或传空串 → 返回全部（仍受角色可见范围限制）；
- 普通用户叠加 `user_apps` 过滤，搜不到未分配给自己的 App（返回的 `apps` 只含已分配项）。

响应额外回显实际生效的关键字：

```json
{ "ok": true, "apps": [ { "id": 2, "name": "抖音国际", "appid": "tiktok002", "bundle_id": "com.zhiliaoapp.musically", "...": "..." } ], "bind": { "configured": true, "worker": "app-admin-console" }, "q": "douyin" }
```

### POST `/api/apps`

```json
{ "name": "示例 App", "appid": "demo001", "bundle_id": "com.example.app", "domain": "app.example.com" }
```

- `appid` 只能字母、数字、`.`、`_`、`-`，全局唯一；
- `domain` 只保存标准化后的主机名。同一主机名只能分配给一个 App，后台入口域名保留。App 可以先保存，稍后配置 Cloudflare 绑定；
- 已配置 `CF_API_TOKEN` 时，保存即尝试绑定自定义域名，返回里带 `bind`：

```json
{ "ok": true, "app": {...}, "bind": { "status": "bound", "msg": "已绑定 app.example.com", "zone": "example.com" } }
```

`bind.status` 取值：`bound` / `none` / `error` / `unsupported`（见 [域名绑定](06-domain-binding.md)）。

### POST `/api/apps/:id/check`

立即查一次 App Store 上架状态，写回 `apps.status` / `check_at` / `check_msg`。

- 管理员：`check` 里带完整 `msg`（例如 `App Store 查询失败（US: HTTP 403…）；可在「系统设置 → App Store 查询中转」配一个中转地址`）
- 普通用户（需被分配到该 App）：`check` 只返回 `{ status, failed, check_at }`，返回的 `app.check_msg` 也恒为空
- 未分配的 App → 403「无权访问该 App」

### PATCH `/api/apps/:id`

可改字段：`name`、`bundle_id`、`domain`、`ab_enabled`、`status`、`check_regions`。

- `ab_enabled`：该 App 还没有任何接口时返回 400 `该 App 尚未配置接口，配置接口后才能切换 A/B 面`；
- `domain` 变化且配了令牌时，先确认新域名绑定，再更新记录并清理旧绑定。新绑定失败返回 502，原域名继续服务。旧绑定清理失败时返回 `bind.cleanup_pending`，可通过重新绑定重试清理。
- **普通用户**（`role = user` 且被分配了该 App）：只接受 `ab_enabled` 一个字段。混入其它字段直接 403 `普通用户仅可切换 A/B 面开关：<字段名>`；空 body 返回 400 `没有可更新字段`；返回的 `app` 对象里同样不带 `domain*` 四项。

### DELETE `/api/apps/:id`

配置令牌时先解绑属于当前 Worker 的域名，解绑失败返回 502。随后用 `DB.batch` 级联删除 `endpoints`、`request_logs`、`user_apps` 和 `apps`。

### GET `/api/apps/:id/logs`

```json
{ "ok": true, "logs": [ { "id": 123, "ip": "1.2.3.4", "country": "HK", "region": "Central", "city": "Hong Kong", "colo": "HKG", "asn": "4134", "ua": "...", "status_code": 200, "blocked": 0, "ab_side": "B", "created_at": "2026-..." } ], "total": 1 }
```

最近 200 条，按 `id DESC`。

## 5. 接口配置

### POST `/api/apps/:id/endpoints`

```json
{
  "name": "config",
  "method": "GET",
  "encrypt_enabled": false,
  "encrypt_type": "none",
  "params": [{ "name": "ver", "type": "number", "required": false, "default": "2" }],
  "strict_params": true,
  "response": { "isUpdate": false, "bannerUrl": "" },
  "response_code": "200",
  "response_b": { "isUpdate": true, "bannerUrl": "https://..." },
  "response_b_code": "200",
  "ip_restrict_enabled": false,
  "ip_allow_list": "",
  "ip_deny_list": "",
  "region_restrict_enabled": false,
  "region_param": "region",
  "region_allow_list": "",
  "region_deny_list": ""
}
```

- `name` 规则同对外路径段（字母、数字、`.`、`_`、`-`、`/`），同一 App 内唯一；
- `encrypt_type` 只接受 `none` / `base64` / `aes`；选 `aes` 且未给 Key/IV 时自动生成；
- `response` 和 `response_b` 接受 JSON 对象，也接受可解析为对象的 JSON 字符串。无效内容返回 400。将 `response_b` 设为 `null` 或空对象可清除 B 面。

### PATCH `/api/endpoints/:id`

所有角色在 PATCH 或 PUT 请求体中都要携带 `expected_updated_at`，值为打开编辑器时该接口返回的 `updated_at` 原始字符串。只发送发生变化的字段。例如：

```json
{"expected_updated_at":"2026-12-21T10:15:30.000Z","response_b_code":"201"}
```

版本缺失返回 428，版本过期返回 409。请先保留修改，再获取最新版并人工合并。不能直接替换版本号重试旧表单。创建接口无需版本号。

字段权限见 [权限模型](03-permissions.md)。**除版本字段外，普通用户只接受 `response_b` / `response_b_code` 两个字段**（加密接口同样可改），混入任何其它字段直接 403 `普通用户仅可编辑 B 面返回数据：<字段名>`；两个字段都没给返回 400 `没有可更新字段`。

### POST `/api/endpoints/genkey`

```json
{ "ok": true, "material": { "key": "32 字节 hex", "iv": "16 字节 hex" } }
```

### POST `/api/endpoints/:id/preview`

```json
{
  "ok": true,
  "a": { "raw": {"code":"200","data":{...}}, "encrypted": {"code":"200","data":"..."} },
  "b": null,
  "has_b": false
}
```

用当前接口的加密配置实时算一遍，方便对照客户端解密结果。

## 6. 用户

### POST `/api/users`

```json
{ "username": "u1", "password": "pass123", "remark": "渠道 A" }
```

- 用户名至少 3 位，只允许字母、数字、`.`、`_`、`@`、`-`；
- 密码至少 6 位；
- 新建账号固定 `role = 'user'`（管理员只能通过直接改库新增，避免误操作）。

### PATCH `/api/users/:id`

可改 `username`、`password`、`status`（`active` / `disabled`）和 `remark`。禁用最后一个已启用的管理员会返回 409。

### DELETE `/api/users/:id`

管理员账号返回 403 `不能删除管理员账号`。

### PUT `/api/users/:id/apps`

```json
{ "app_ids": [1, 3, 5] }
```

`app_ids` 必须是由现有 App ID 组成的正整数数组。校验后整批替换分配关系，传入空数组会清空分配。无效输入返回 400 并保留原有分配。

## 7. 域名绑定接口

| 接口 | 说明 |
|---|---|
| `POST /api/apps/:id/domain/bind` | 绑定当前 `apps.domain`；已绑定则幂等成功 |
| `POST /api/apps/:id/domain/unbind` | 解绑；Cloudflare 侧不存在也算成功 |
| `POST /api/apps/:id/domain/check` | 只查询状态，不修改 |
| `POST /api/apps/domain/rebind` | 批量补绑所有 `domain_status <> 'bound'` 的 App（后台按钮「补绑未绑定域名」） |

绑定结果统一形如：

```json
{ "ok": true, "bind": { "status": "bound", "msg": "已绑定 app.example.com", "zone": "example.com" } }
```

错误原因见 [域名绑定 §5](06-domain-binding.md)。

## 8. 系统设置

### GET `/api/settings`

```json
{
  "ok": true,
  "log_keep": 100,
  "log_keep_default": 100,
  "log_keep_min": 10,
  "log_keep_max": 100000,
  "log_mode": "domain",
  "log_total": 12,
  "log_chars": 5840,
  "log_apps": [{ "id": 1, "name": "Demo", "count": 12, "chars": 5840 }],
  "check_regions": ["us", "cn", "hk", "tw", "jp"],
  "check_regions_default": ["us", "cn", "hk", "tw", "jp"],
  "check_regions_max": 20,
  "check_regions_overrides": [{ "id": 2, "name": "X", "regions": ["us", "jp"] }],
  "appstore_proxy": ""
}
```

### PUT `/api/settings`

请求体三个字段都可选，至少给一个：

| 字段 | 规则 |
|---|---|
| `log_keep` | `0`（不清理）或 `10`~`100000` 的整数；保存后**立即按新上限清理一次** |
| `check_regions` | 逗号分隔的两位地区码，最多 20 个，去重；如 `"us,cn,hk"` |
| `appstore_proxy` | 空 = 直连；否则必须 `http://` / `https://` 开头、无空格、≤300 字符，用 `{url}` 占位符接收目标地址 |
| `log_mode` | `domain`（默认，只记自定义域名 + 接口名的调用）/ `all`（全记，含 `/i/` 与 404） |

响应里的 `trimmed: { deleted, apps }` 是本次清理结果。

```bash
curl -s -b $C -X PUT -H 'content-type: application/json' \
  -d '{"log_keep":100,"check_regions":"us,hk,tw"}' $B/api/settings
```

### POST `/api/settings/appstore/test`

```bash
curl -s -b $C -X POST -H 'content-type: application/json' -d '{}' $B/api/settings/appstore/test
# {"ok":true,"test":{"ok":true,"status":200,"via":"proxy","name":"Facebook",...},
#  "msg":"中转可用：HTTP 200，查到 Facebook v588.1（241ms）"}
```

可选字段：`bundle_id`（查自己的 App）、`track_id`（默认 `284882215`）、`country`（默认 `us`）。

## 9. curl 速查

```bash
B=https://admin.woart.app
C=/tmp/amsess.txt

# 登录
curl -s -c $C -H 'content-type: application/json' \
  -d '{"username":"appmanager","password":"Admin123"}' $B/api/auth/login

# 建 App
curl -s -b $C -H 'content-type: application/json' \
  -d '{"name":"Demo","appid":"demo001","bundle_id":"com.example.demo","domain":"demo.example.com"}' \
  $B/api/apps

# 建接口
curl -s -b $C -H 'content-type: application/json' \
  -d '{"name":"config","method":"GET","response":{"isUpdate":false}}' \
  $B/api/apps/1/endpoints

# 对外调用
curl -s $B/i/demo001/config
# {"code":"200","data":{"isUpdate":false}}
```
