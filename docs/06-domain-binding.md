# 域名绑定与可识别性

App 的「域名」有两个作用：

1. **请求归因** —— 日志里按域名归属到 App；
2. **自定义域名直连** —— `https://<App 域名>/<接口名>`，客户端不用记 `workers.dev` 地址。

第 1 个作用只要填了字段就生效，**不需要任何 Cloudflare 配置**；第 2 个作用需要把域名挂到 Worker 上（DNS + 证书）。

## 1. 三种绑定方式

| 环节 | 是否自动 | 说明 |
|---|---|---|
| 后台填域名 + 接口路由 | **自动** | 保存 App 后立刻生效，不用重新部署 |
| 把域名挂到 Worker（DNS + 证书） | **一次性配置后自动** | 需要一次 `./set-cf-token.sh`；之后创建 / 修改 App 时后台自己调 Cloudflare API |
| 跨 Zone 的域名 | 自动（同账号） | 只要该域名也托管在同一 Cloudflare 账号、且令牌 Zone 权限覆盖它 |
| 域名不在 Cloudflare 账号下 | 手动 | 先把 DNS 托管到 Cloudflare，否则无法自动绑定 |

> Worker 本身没有给自己绑域名的权限，第一次那一下必须在 Cloudflare 侧做；做完之后所有 App 域名都由后台自动处理。

### 方式 A：后台自动绑定（推荐）

#### A1. 创建 API Token

Cloudflare 控制台 → 右上角头像 → **My Profile** → **API Tokens** → **Create Token** → Custom token，权限只给这三行：

| 类型 | 资源 | 权限 |
|---|---|---|
| Account | Workers Scripts | **Edit** |
| Zone | Workers Routes | **Edit** |
| Zone | Zone | **Read** |

Account Resources 选自己的账号；Zone Resources 选 **All zones from an account**（跨 Zone 绑定必需）。创建后复制那串 `cfut_...`（只显示一次）。

#### A2. 写入 Worker

```bash
./set-cf-token.sh                        # 交互式粘贴，脚本先校验权限再写入
CF_API_TOKEN=cfut_xxx ./set-cf-token.sh  # 或者直接带参数
./set-cf-token.sh --check-only           # 只校验权限，不写入
```

脚本做的事：校验令牌（账号 / Zone / 自定义域名读取）→ `wrangler secret put CF_API_TOKEN` → 自动识别并回写 `CF_ACCOUNT_ID` 到 `wrangler.toml` → 重新 `deploy`。

手工等价：

```bash
npx wrangler secret put CF_API_TOKEN     # 粘贴 cfut_xxx
npx wrangler deploy
```

#### A3. 配好之后

- 后台「创建 App」保存 → 自动绑定该域名（页面提示结果）；
- 修改 App 域名 → 确认新域名绑定成功后切换流量，再清理旧绑定。清理失败可通过「重新绑定」重试；
- App 详情页「自定义域名绑定」可手动 **绑定 / 重新绑定 / 查询状态 / 解绑**；
- 删除 App → 自动解绑；
- App 列表顶部「补绑未绑定域名」按钮 → 批量绑定历史上漏掉的域名（`POST /api/apps/domain/rebind`）。

绑定状态落库在 `apps.domain_status` / `domain_msg` / `domain_check_at`，列表与详情页用徽标显示：

| 徽标 | `domain_status` | 含义 |
|---|---|---|
| 已绑定 | `bound` | Cloudflare 侧已是 Custom Domain |
| 未绑定 | `''` / `none` | 还没绑过，或已解绑 |
| 绑定失败 | `error` | 悬停看原因（无 Zone / 路由冲突 / API 报错） |
| 手动绑定 | `unsupported` | 未配置 `CF_API_TOKEN` |

### 方式 B：通配路由（一次配置，子域名免绑）

所有 App 都在同一个 Zone 时，直接开通配路由，后台填任何子域名都能进 Worker：

```toml
routes = [
  { pattern = "example.com/*",   zone_name = "example.com" },
  { pattern = "*.example.com/*", zone_name = "example.com" },
]
```

⚠️ 通配路由会接管该 Zone 整层子域名，同 Zone 的其它服务不要混用 —— 而且一旦写了 `routes`，`wrangler deploy` 就会摘掉运行时绑定的一切域名（见 [§4 坑 ①](02-deployment.md)）。

### 方式 C：控制台手动添加

Workers & Pages → 你的 Worker → Settings → Domains & Routes → Add custom domain。

## 2. 自动绑定的实际流程

`src/domain.js` 的 `bindDomain(env, host)`：

```
① 令牌存在？            否 → DomainError('未配置 CF_API_TOKEN', noconf)
② 规范化 host（去 scheme、路径、转小写）
③ accountId()           读 CF_ACCOUNT_ID，缺省则 GET /accounts 取第一个（结果缓存 60s）
④ loadZones()           GET /zones?account.id=...（最多 5 页 × 50，缓存 60s）
⑤ zoneForHost()         在 Zone 列表里找「最长后缀匹配」，a.b.example.com → example.com
                        找不到 → DomainError(..., nozone)
⑥ zoneRoutes()          GET /zones/{id}/workers/routes，做路由冲突检查
                        命中且 script ≠ 本 Worker → DomainError(..., route)
⑦ PUT /accounts/{acc}/workers/domains
   { environment: 'production', hostname, service: <WORKER_NAME>, zone_id }
⑧ 成功 → { status: 'bound', msg: '已绑定，Cloudflare 正在签发证书（一般 1 分钟内生效）' }
   already/exist → 幂等成功
   其它           → status: 'error' + 原始报错
```

两个缓存（`zoneCache` / `accountCache`）都是**模块级 + 60 秒 TTL**，所以连续建多个 App 不会把 Cloudflare API 打满。

## 3. 状态与错误码

| `DomainError.code` | 触发场景 | 后台提示 |
|---|---|---|
| `noconf` | 没配 `CF_API_TOKEN` | 未配置 CF_API_TOKEN，需在 Cloudflare 控制台手动绑定域名 |
| `nozone` | 域名不在账号内任何 Zone | 域名 xxx 不在本 Cloudflare 账号的 Zone 内（或 API 令牌未授权该 Zone）… |
| `route` | 被 Zone 上的通配路由抢先匹配 | 该域名被 Zone 上的 Workers 路由 `*.x.cc/*`（→ mock-api）优先匹配… |
| `input` | 域名为空 | 域名为空 |
| `api` | Cloudflare 返回 success=false | Cloudflare 原始报错 |
| `network` | fetch 抛错 | 请求 Cloudflare API 失败：… |

## 4. 两个必须知道的坑

### ① `wrangler.toml` 里不能写 `routes`

`wrangler deploy` 会把「配置里没有的自定义域名」全部摘掉，而运行时绑定的 App 域名不在配置里 —— 每次 deploy 之后所有 App 域名集体 530 / `error code: 1016`。

所以入口域名改用脚本挂一次（幂等）：

```bash
CF_API_TOKEN=cfut_xxx ./bind-entry-domains.sh
```

### ② Zone 上的通配路由会抢流量

Zone 里已有 `*.example.com/* → 别的 Worker` 时，自定义域名绑上去也拿不到请求（路由优先于 Custom Domain）。后台绑定前会先查路由，命中就拒绝并说明原因，不会留一个「绑了但没流量」的坑。

### ③ 两级子域名需要 ACM

Universal SSL 只覆盖一层通配（`*.example.com`）。像 `deep.a.example.com` 这种两级子域能绑成功，但 TLS 握手会失败 —— 需要在 Cloudflare 控制台为该域名开通 **Advanced Certificate Manager**。

## 5. 对外接口的可识别性

「同一套接口部署在不同域名上，客户端能不能看出是同一个服务？」——原来能，现在基本不能。

### 5.1 加固前（实测，两个不同 Zone 的域名）

```
t1.pansdoor.com            t1.changuchey.com
──────────────────────────────────────────────
x-app-side: A              x-app-side: A          ← 同一组自定义头
x-ab-side: A               x-ab-side: A
x-ab-reason: ab_off        x-ab-reason: ab_off
{"code":"200","data":{...}}        ← 响应体一字不差
/ → 同一份后台登录页 HTML          ← 最致命
```

客户端一行代码就能把这些域名串成同一套服务。

### 5.2 加固后

| 请求 | App 自定义域名 | `admin` / `user` 入口 |
|---|---|---|
| `/<接口名>` | 正常返回 | — |
| `/`、`/index.html`、`/app.js`、`/style.css` | `404 {"code":"404","msg":"接口不存在"}` | 正常返回后台页面 |
| `/api/*`（后台接口） | `404`（不暴露） | 正常 |
| `/health` | `404` | `200 {"ok":true,...}` |
| `x-app-side` / `x-ab-side` / `x-ab-reason` | **默认不返回** | — |

实现要点：

1. `[assets] run_worker_first = true` —— 否则 `/`、`/app.js` 会被静态层直接吐出，等于在每个 App 域名上挂一份后台前端；
2. `index.js` 里 `appHost` 判定后，`/api/*`、`/health`、`/` 一律走 `interfaceNotFound()`；
3. `EXPOSE_AB_HEADERS` 默认 `"0"`，需要排查选面时临时设 `"1"`。

### 5.3 仍然存在的弱信号

| 信号 | 强度 | 说明 |
|---|---|---|
| 响应信封 `{"code":"200","data":{...}}` 一致 | 中 | 自己的接口契约；想弱化只能给不同 App 配不同结构 |
| 错误文案一致（`接口不存在` / `only GET allowed`） | 中 | 同上 |
| `server: cloudflare`、`cf-ray` 的机房后缀 | 弱 | 全球几百万站点共享 |
| TLS 握手特征（JA4 等） | 弱 | 所有 Cloudflare 站点一致 |
| 证书 | 弱 | 同 Zone 共享泛域名证书；跨 Zone 不同证书 |
| 同客户端 → 同机房、延迟相近 | 弱 | 地理位置决定 |

结论：**能推断「这是同一套接口系统」，但没法凭域名判断「同一台机器」** —— 因为本来就不是独立机器，是同一个 Worker 实例跑在你的 Cloudflare 账号里。想进一步拉开距离只有两条路：

- 给不同 App 配不同的响应模板 / 文案（后台已支持 A/B 两套返回，可以当模板用）；
- 把不同 App 分散到不同的 Cloudflare 账号 + 不同的 Worker。

## 6. 常见排障

| 现象 | 原因 / 处理 |
|---|---|
| 绑定成功但访问 522 / 证书错误 | 证书签发中，等 1~5 分钟；仍失败检查 DNS 是否被其它记录占用 |
| 绑定返回「不在本账号的 Zone 内」 | 域名 NS 不在当前账号，或令牌的 Zone 权限没覆盖它 |
| 绑定返回路由冲突 | Zone 上有通配路由抢流量，先删那条 route |
| 访问 `/<接口名>` 返回后台页面 | `run_worker_first` 没开，或 `wrangler.toml` 里又写回了 `routes` |
| 访问 `/<接口名>` 返回「App 不存在或域名未绑定」 | `apps.domain` 与实际 Host 不一致（注意大小写、是否带 `www`） |
| deploy 后所有 App 域名 530 / 1016 | 配置文件里出现了 `routes`，被剪掉了运行时绑定 —— 删掉 `routes`，重跑 `bind-entry-domains.sh` 并重新绑 App 域名 |
