# 部署手册

## 1. 前置

```bash
node -v            # 需要 Node 22.12+
npm install        # 只装 wrangler 一个 devDependency
npx wrangler login # 浏览器授权 Cloudflare 账号
```

需要的东西：

- 一个 Cloudflare 账号（免费版即可）；
- 一个托管在 Cloudflare 的域名（本文以 `woart.app` 为例），用于 `admin.` / `user.` 两个入口；
- 可选：Cloudflare API Token（只为了让后台自动绑定 App 域名，见 [域名绑定](06-domain-binding.md)）。

## 2. 三步部署

### 第 1 步：建库

```bash
npx wrangler d1 create app-admin-db
```

把输出的 `database_id` 填进 `wrangler.toml`：

```toml
[[d1_databases]]
binding = "DB"
database_name = "app-admin-db"
database_id = "xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
```

> 免费账号上限 10 个 D1 库。已满时会报
> `You have reached the maximum number of D1 databases for your account.`
> 先 `npx wrangler d1 delete <不用的库>` 腾一个名额。

### 第 2 步：建表 + 部署

```bash
npx wrangler d1 execute app-admin-db --remote --file=./schema.sql --yes
npx wrangler deploy
```

或者用一条命令做完（会自己识别 / 创建 D1 并回写 `database_id`）：

```bash
./setup.sh
```

> 表结构本身也会在 Worker 首次请求时自动创建，`schema.sql` 只是让部署步骤可预期。

### 第 3 步：挂入口域名

`wrangler.toml` **故意不写 `routes`**（原因见第 4 节坑 ①），三个入口域名用脚本挂一次：

```bash
CF_API_TOKEN=cfut_xxx ./bind-entry-domains.sh   # 幂等，可重复执行
```

脚本读 `wrangler.toml` 里的 `ADMIN_HOST` / `USER_HOST` / `TESTER_HOST`，逐个解析所属 Zone 并 `PUT /accounts/{acc}/workers/domains`。

| 域名 | 用途 |
|---|---|
| `ADMIN_HOST`（`admin.woart.app`） | 管理员后台，只允许 admin 登录 |
| `USER_HOST`（`user.woart.app`） | 普通用户前台，只允许普通用户登录 |
| `TESTER_HOST`（`testapi.woart.app`） | 接口测试台静态页，**不校验登录**，只发页面 + `/__ping` |

等价的手工操作：Cloudflare 控制台 → Workers & Pages → 你的 Worker → Settings → Domains & Routes → Add custom domain → 依次填这三个域名。

## 3. 部署后自检清单

```bash
curl -s https://admin.woart.app/health
# {"ok":true,"time":"2026-..."}

curl -s -o /dev/null -w '%{http_code}\n' https://admin.woart.app/
# 200（后台登录页）

curl -s -o /dev/null -w '%{http_code}\n' https://user.woart.app/
# 200（普通用户登录页）

curl -s https://admin.woart.app/api/meta
# {"ok":true,"origin":"https://admin.woart.app","api_prefix":"https://admin.woart.app/i/",...}
```

| 检查项 | 期望 |
|---|---|
| `admin.woart.app/` | 200，标题是「App 管理后台」 |
| `user.woart.app/` | 200，标题是「App 控制台」 |
| 管理员登录 `admin.woart.app` | 成功；跑到 `user.woart.app` 登录 → 403 并提示去 admin 入口 |
| 普通用户反向 | 同理 403 |
| 建 App → 建接口 → `curl https://admin.woart.app/i/<appid>/<接口名>` | 返回 `{"code":"200","data":{...}}` |
| App 详情页「自定义域名绑定」 | 配了令牌显示 `已绑定`，没配显示 `手动绑定` |

首次登录用 `appmanager / Admin123`，**登录后立刻改密码**。

## 4. 五个必须知道的坑

### ① `wrangler.toml` 里不能写 `routes` / `custom_domain`

`wrangler deploy` 会把「配置里没有的自定义域名」统统摘掉，而后台运行时自动绑定的 App 域名不在配置里 —— 结果就是**每次 deploy 之后所有 App 域名集体 530 / `error code: 1016`**。

所以：入口域名用 `bind-entry-domains.sh` 挂一次，App 域名交给后台，配置文件里不出现 `routes`。

### ② 必须开 `run_worker_first`

```toml
[assets]
directory = "./public"
binding = "ASSETS"
not_found_handling = "single-page-application"
run_worker_first = true
```

不开的话 `/`、`/app.js`、`/style.css` 会被 Assets 静态层直接返回，Worker 根本收不到请求 —— 于是每个 App 域名上都能打开后台登录页。

### ③ PBKDF2 迭代次数上限 10 万

Workers 的 WebCrypto 对 PBKDF2 有硬上限，超过直接抛
`Pbkdf2 failed: iteration counts above 100000 are not supported`。
`src/crypto.js` 里 `PBKDF2_ITER = 100000` 就是这个上限值，不要再往上调。

### ④ wrangler 会读环境变量里的令牌，和 Worker Secret 撞名

如果 shell 里 `export` 过 `CF_API_TOKEN` 或 `CLOUDFLARE_API_TOKEN`，`wrangler` 会优先用它并打印
`Using "CF_API_TOKEN" environment variable. This is deprecated.`
脚本里统一这样调用即可绕开：

```bash
env -u CF_API_TOKEN -u CLOUDFLARE_API_TOKEN npx wrangler deploy
```

### ⑤ `.app` 顶级域强制 HSTS，本地不能直接打域名

`*.woart.app:8788` 这类地址会被浏览器按 HSTS 升级成 HTTPS 后瞬间断开（`ERR_CONNECTION_CLOSED`）。
本地要测两个入口，用 `.test` 域名：

```bash
# .dev.vars
ADMIN_HOST=admin.local.test
USER_HOST=user.local.test
# 并把请求 Host 手动指过去（curl --resolve 或 /etc/hosts）
```

## 5. 本地开发

```bash
npm run dev      # http://127.0.0.1:8788
```

- `wrangler dev` 会把请求 Host 改写成配置里第一个路由域名；想同时测两种角色，把 `.dev.vars` 里的 `ADMIN_HOST` / `USER_HOST` 设成空串（此时按「不区分入口」运行，与单入口版本行为一致）。
- 本地 D1 是独立的一份（`.wrangler/state`），`npm run db:init:local` 初始化；和线上数据无关。
- 本地静态资源和线上一样走 `run_worker_first`，所以 `curl 127.0.0.1:8788/` 能拿到后台页面。

## 6. 重新部署 / 回滚

```bash
npx wrangler deploy              # 重新部署
npx wrangler deployments list    # 看历史版本
npx wrangler rollback            # 回滚到上一个版本
```

回滚 Worker 代码**不会**动：D1 数据、已绑定的自定义域名、`CF_API_TOKEN` 这个 Secret。DB schema 变更走 `src/db.js` 里的 `SCHEMA_VERSION` + `ALTER TABLE` 自动补齐，向前兼容。

## 7. 域名 / 账号变更时

| 变更 | 要做什么 |
|---|---|
| 换入口域名 | 改 `wrangler.toml` 的 `ADMIN_HOST` / `USER_HOST` / `TESTER_HOST` → `npx wrangler deploy` → `./bind-entry-domains.sh` 挂新域名；旧域名在控制台手动删 |
| 换 Cloudflare 账号 | 重新 `npx wrangler login` → 新建 D1 → 改 `database_id` → 重跑第 2、3 步；数据需自己导出导入 |
| 换 App 域名（不用自动绑定） | 后台直接改 App 域名即可，请求即刻按新域名归因；自定义域名需手动绑 |
