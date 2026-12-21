# 运维与排障

## 1. 日常清单

| 频率 | 事项 |
|---|---|
| 首次部署后 | 改默认管理员密码 |
| 上线前 | 跑一遍 [测试与验收](09-testing.md) 的冒烟清单 |
| 每次 deploy 后 | 看 `npx wrangler deployments list`，确认版本；抽查 `admin.woart.app/health` |
| 每周 | 看一眼 App 上下架检测结果（Cron 自动跑，`check_msg` 有结论） |
| 每月 | Cloudflare 控制台看 Workers / D1 用量，令牌快到期就轮换 |

## 2. 定时任务

`wrangler.toml`：

```toml
[triggers]
crons = ["0 */6 * * *"]
```

每 6 小时对每个 App 依次做两件事：

1. **上下架检测**（`src/checker.js`）：用 `bundle_id` 查 iTunes Lookup，逐区串行查询（间隔 250ms，403/429/5xx 退避重试两次），任意一个区返回结果即判 `online`，全部无结果判 `offline`，写 `status / check_at / check_msg`；
   - 查哪些区：App 的 `check_regions` → 全局 `settings.check_regions` → 默认 `us,cn,hk,tw,jp`；
   - 失败原因会写进 `check_msg`，精确到区（如 `US: HTTP 403；CN: 超时`）。
2. **日志裁剪**：按 `settings.log_keep`（默认 100/App，`0` = 不清理）删最旧的记录；写日志时也会按「每 10 条或隔 5 分钟」自行清理一次，所以不必等 Cron。

单个 App 出错只打日志、不影响其它 App（`[cron check fail]` / `[cron log trim fail]`）。整个任务用 `ctx.waitUntil` 挂起，Cron 触发后立即返回。

改频率：改 `crons` 后 `npx wrangler deploy`。

## 3. 配置项

### `wrangler.toml [vars]`

| 变量 | 默认 | 说明 |
|---|---|---|
| `SESSION_TTL` | `604800` | 会话有效期（秒），7 天 |
| `LOG_KEEP` | `100` | 日志上限的**初始值**（首次初始化写入 `settings.log_keep`）；之后以后台「系统设置」里的值为准 |
| `WORKER_NAME` | `app-admin-console` | 绑定自定义域名时作为 `service` 字段，须与文件顶部 `name` 一致 |
| `CF_ACCOUNT_ID` | 你的账号 ID | 域名自动绑定用；多账号时必须显式指定 |
| `ADMIN_HOST` | `admin.woart.app` | 管理员入口域名 |
| `USER_HOST` | `user.woart.app` | 普通用户入口域名 |
| `EXPOSE_AB_HEADERS` | `"0"` | 是否返回 A/B 调试头；排查时临时设 `"1"` |

改 `[vars]` 需要重新 deploy 才生效。

### Secret

| 名称 | 用途 | 撤销方式 |
|---|---|---|
| `CF_API_TOKEN` | 后台自动绑定 App 域名 | Cloudflare → My Profile → API Tokens → Revoke，或 `npx wrangler secret delete CF_API_TOKEN` |

```bash
npx wrangler secret put CF_API_TOKEN      # 写入 / 覆盖
npx wrangler secret list                  # 看有哪些（不含值）
```

## 4. 看日志

```bash
npx wrangler tail                        # 实时
npx wrangler tail --status error         # 只看异常
npx wrangler tail --format pretty        # 可读格式
```

代码里打点的位置：

| 前缀 | 位置 | 含义 |
|---|---|---|
| `[fetch error]` | `index.js` | Worker 入口未捕获异常（返回 500） |
| `[api error]` | `api.js` | 后台 API 内部异常（含堆栈） |
| `[cron check fail]` | `index.js` | 某 App 上下架检测失败 |
| `[cron log trim fail]` | `index.js` | 某 App 日志裁剪失败 |

对外接口的每次调用都落在 `request_logs`（走 `ctx.waitUntil`，失败静默），后台 App 详情页「请求」可查。

## 5. 额度

| 资源 | 免费额度 | 本项目用量特征 |
|---|---|---|
| Workers 请求 | 10 万 / 天 | 一次接口调用 1 个请求；Cron 每天 4 次 |
| D1 行读 | 500 万 / 天 | 每次接口调用读 2~3 行（App + 接口），后台翻页多些 |
| D1 行写 | 10 万 / 天 | 每次调用写 1 行日志 |
| D1 存储 | 500 MB | 日志裁剪后通常 < 50 MB |
| D1 数据库数量 | 10 个 | 只用 1 个 |

超了会直接报错（例如建库时报 `You have reached the maximum number of D1 databases`），不会静默降级。

## 6. 故障排查

### 6.1 域名与访问

| 现象 | 原因 | 处理 |
|---|---|---|
| 所有 App 域名 530 / `error code: 1016` | `wrangler.toml` 里出现了 `routes`，deploy 把运行时绑定的域名剪掉了 | 删掉 `routes` → deploy → 重跑 `./bind-entry-domains.sh` → 后台点「补绑未绑定域名」 |
| 绑定成功但 522 / 证书错误 | 证书签发中；或 DNS 被其它记录占用 | 等 1~5 分钟；检查 DNS |
| `deep.a.example.com` 绑上了但 TLS 失败 | Universal SSL 只覆盖一层通配 | 为该域名开通 ACM |
| 访问 `/<接口名>` 却看到后台登录页 | `run_worker_first` 没开，或又写回了 `routes` | 见 [部署手册 §4](02-deployment.md) |
| 返回「App 不存在或域名未绑定」 | `apps.domain` 与请求 Host 不一致（大小写、`www`、多级子域） | 后台改 `domain` 为实际 Host |
| 绑定提示「被 Workers 路由优先匹配」 | Zone 上有通配路由 | 删掉该路由，或换域名 |

### 6.2 接口

| 现象 | 原因 | 处理 |
|---|---|---|
| 404「接口不存在」 | 接口名改了 / 接口被设为 `offline` / 路径大小写不符 | 后台核对接口名与状态 |
| 405 | 客户端方法不对（GET 接口发了 POST） | 改接口方法或改客户端 |
| 400「`missing parameter`」 | 一个参数都没带（有必填项）；或开启了加密但请求体没包 `{"data": ...}` | 客户端按 [对外接口规范 §6](04-public-api.md) 加密；必填项见 §2.4 |
| 400「`missing parameter: xxx`」 | 带了部分参数，但缺某个必填项 | 补齐该字段 |
| 400「`unknown parameter: xxx`」 | POST body（解密后）里有接口没声明的字段 | 在接口里声明该参数，或关掉「严格校验」；GET 的 query 不受影响 |
| 400「参数解密失败」 | Key / IV 不匹配，或密文不是标准 Base64 | 核对后台 Key/IV；URL-safe Base64 需先转标准 |
| 本应走 B 面却返回 A 面 | `ab_enabled=0` / 没配 B 面 / 限制项不满足 | 临时设 `EXPOSE_AB_HEADERS="1"` 看 `x-ab-reason`，排查完改回 `"0"` |
| 地区限制永远不生效 | 客户端没上报 `region`（或改了 `region_param` 但客户端没跟着改） | 核对参数名；也支持 `x-region` 头 |
| App 搜索返回 500 / `LIKE or GLOB pattern too complex` | 早期搜索用 `LIKE '%kw%'`，D1 对稍长的模式会直接拒绝 | 现已改用 `instr(lower(列), lower(?)) > 0` 做字面匹配，无此限制 |

### 6.3 登录与权限

| 现象 | 原因 | 处理 |
|---|---|---|
| 403「该入口仅限管理员…」 | 普通用户跑到 `admin.` 入口 | 换 `user.` 入口 |
| 登录后立刻掉线 | Cookie 被浏览器拦（`Secure` 在 http 下不生效） | 本地调试用 `127.0.0.1`，或关掉跨站拦截 |
| 429「尝试过于频繁」 | 同一 IP 60 秒内超过 20 次登录 | 等 1 分钟；限速状态在 isolate 内存里，无需清理 |
| 401「未登录或登录已过期」 | 会话超 `SESSION_TTL`，或 `session_secret` 变了 | 重新登录 |
| 普通用户看不到「请求」按钮 | 正常行为（后端同样 403） | — |
| 500 且日志里 `Pbkdf2 failed` | PBKDF2 迭代数被调超过 100000 | 改回 `PBKDF2_ITER = 100000` |

### 6.4 部署

| 现象 | 原因 | 处理 |
|---|---|---|
| `Using "CF_API_TOKEN" environment variable. This is deprecated.` | shell 里有同名环境变量，wrangler 优先用它 | `env -u CF_API_TOKEN -u CLOUDFLARE_API_TOKEN npx wrangler deploy` |
| `You have reached the maximum number of D1 databases` | 免费账号 10 库已满 | `npx wrangler d1 delete <不用的库>` |
| `wrangler deploy` 后域名消失 | 同 6.1 第一行 | 同 6.1 |
| 本地 `*.woart.app:8788` 直接 `ERR_CONNECTION_CLOSED` | `.app` 顶级域强制 HSTS（只能 443） | 本地用 `.test` 域名 + `--resolve` |

## 7. 安全运维

| 项 | 做法 |
|---|---|
| 默认密码 | 上线第一件事就是改 `appmanager` 的密码 |
| 初始密钥 | `/i/<appid>/<接口名>` 是**公开无鉴权**的，靠接口名不可猜 + 可选 AES 加密；别把接口名放进可被枚举的位置 |
| AES Key 轮换 | 后台接口配置里一键重新生成；轮换后旧客户端立即失效，需要发版配合 |
| 令牌轮换 | `npx wrangler secret put CF_API_TOKEN` 覆盖；旧令牌在 Cloudflare 控制台 Revoke |
| 会话密钥 | `settings.session_secret` 在库里；清空该行等于强制所有人重新登录 |
| 越权自检 | 每次改权限代码，跑 [权限模型 §6](03-permissions.md) 的 8 条 |
| 可识别性 | 排查完 A/B 问题记得把 `EXPOSE_AB_HEADERS` 改回 `"0"` 并重部署 |

## 8. 扫描器噪音（`.env` / `backup.sql` / `CLAUDE.md` 扫描）

### 8.1 现象

> 2026-11-29 22:34 又出现一波：LeakIX 的扫描节点（SG / NL / DE / US，UA 里带 `l9scan` 与 `leakix.net`）在 1 分钟内打了 47 次，路径是 `.well-known/security.txt` / `version` / `graphql` / `graphql/api` / `server` / `about` / `console/` / `…/META-INF/maven/com.atlassian.jira/…/pom.properties`。这些请求在加固前会各记一条 404 —— 现在全部被第 ① 层按 UA 挡掉，连 D1 都不碰。


App 域名一旦绑上 Worker（Cloudflare 会签证书 → 证书进 CT 日志 → 扫描器几分钟内找上来），日志里就会出现成片的 404：

```
21:20:53 ~ 21:23:10（2 分 17 秒）  216 条，全部 404
  //www/.env  //web/.env  //panel/.env …   ← DE 102.220.162.137，175 次，Mac UA
  /.env  /server.key  /secrets.json  /backup.sql  ← NL 91.148.244.131，Go-http-client
  /favicon.ico                              ← AWS 各 IP，爬虫
  /README.md  /CLAUDE.md  /AGENTS.md  /.github/copilot-instructions.md
                                            ← 2025 年后新增套路：找 AI Agent 配置
```

这不是被针对，是全网背景扫描：任何新绑定的域名都会在几小时内收到同一批字典。

### 8.2 已内建的三层防护（无需配置）

| 层 | 位置 | 行为 |
|---|---|---|
| ① 扫描器 UA 拦截 | `src/index.js` + `util.isScannerUA()` | UA 命中 `leakix` / `l9scan` / `zgrab` / `nuclei` / `censys` / `shodan` / `masscan` / `zmap` / `bitsight` / `binaryedge` 等指纹 → **不解析域名、不查库、不写日志**，直接 404 |
| ② 探测路径拦截 | `src/index.js` + `util.isProbePath()` | 命中 `.env` / 备份包 / `.git` / `wp-*` / `actuator` / `config.*` / `README.md` / `CLAUDE.md` / `//xxx/.env` / `.well-known/security.txt` / `META-INF/` / `pom.properties` / `*.jar` `*.war` → **直接 404，不查库、不写日志** |
| ③ 404 去重 + 每 IP 预算 | `src/pubapi.js` + `util.shouldLogMiss()` | 同一 App + IP + 接口名 10 分钟一条；同一个 App + IP **10 分钟内最多 10 条**「接口不存在」，超出静默；内存 Map（isolate 快路径）+ Cache API（跨 isolate，同机房生效） |

实测（生产）：10 个典型探测路径打进去 → 全部 404，`request_logs` 条数**不变**；真实接口 `/v1/config` 照常 200 并记一条；伪造接口名连打 5 次 → 只记 1 条。
本地补充验证：7 个 LeakIX 常用路径（UA 带 `l9scan`）→ **零日志**；普通 UA 打 `.well-known/security.txt` / `META-INF/…/pom.properties` / `app.jar` → 零日志；同一 IP 换 25 个不同路径 → 只记 **10** 条；真实接口连打 3 次 → 正好 +3。

拦截以 `isProbePath()` 里的正则为准，可按需增删；它只作用于「非入口域名」和 `/i/*`，后台前端的 `/`、`/app.js`、`/style.css` 不受影响。副作用：如果真把某个接口命名成 `config.json`、`backup.sql` 这类名字，会被当成探测路径挡掉。

### 8.3 想在最外层再挡一层（Cloudflare WAF）

请求根本不到 Worker，也就不会消耗 Workers 请求数（现在的防护已经省掉了 D1 读写的绝大部分）。需要令牌带 **Zone → WAF → Edit** 权限；`set-cf-token.sh` 建的那种（Workers Scripts / Zone Read / Workers Routes）**不够**，会返回 `Authentication error`。

控制台路径：域名 → **Security → WAF → Custom rules → Create rule**，对每个存在 App 域名的 Zone 各建一条：

```
表达式（Edit expression 粘贴）：

(http.request.uri.path contains ".env") or
(http.request.uri.path contains ".git") or
(http.request.uri.path contains "/wp-") or
(http.request.uri.path contains "phpmyadmin") or
(http.request.uri.path matches "^//") or
(http.request.uri.path matches "\.(sql|bak|zip|tar|gz|rar|7z|key|pem|crt|p12|php|asp|aspx|jsp)$") or
(http.request.uri.path contains "actuator") or
(http.request.uri.path contains "server-status") or
(http.request.uri.path matches "^/(README|CLAUDE|AGENTS)\.md$")

动作：Block
```

另外 **Security → Bots → Bot Fight Mode** 打开（免费），会把一批已知扫描器直接挡在边缘。

> 注意：WAF 规则是按 Zone 生效的，App 域名分散在多个 Zone 时每个 Zone 都要建；Worker 内建的探测拦截是「一次部署、所有 Zone 生效」，两者互补。

### 8.4 还能从哪里看扫描

`request_logs` 只记「进过接口逻辑」的请求；被第 ① 层挡掉的流量不会出现在后台日志里。想看全量：

- Cloudflare → 你的域名 → **Analytics → Traffic**（请求数、状态码分布）
- **Security → Events**（WAF / Bot 拦截明细）

## 9. 备份

D1 的备份靠导出：

```bash
# 导出整库（SQL）
npx wrangler d1 export app-admin-db --remote --output=backup-$(date +%F).sql

# 只导某个表
npx wrangler d1 export app-admin-db --remote --table=endpoints --output=endpoints.sql
```

恢复：`npx wrangler d1 execute app-admin-db --remote --file=backup-2026-11-29.sql`。
注意 `settings.session_secret` 会一起导出 —— 那是会话密钥，备份文件按机密对待。

## 10. App Store 查询被 403（中转方案）

### 现象

后台点「检测」，`check_msg` 变成：

```
App Store 查询失败（US: HTTP 403；CN: HTTP 403；HK: HTTP 403；TW: HTTP 403；JP: HTTP 403）；
Apple 对 Cloudflare 出口 IP 限流，可在「系统设置 → App Store 查询中转」配一个中转地址
```

本机 `curl 'https://itunes.apple.com/lookup?bundleId=xxx&country=us'` 却正常返回 `resultCount: 0`。

### 原因

Cloudflare Workers 的出口是一大票共享 IP，Apple 对 `itunes.apple.com` 的 API 路径（`/lookup`、`/search`）做了 IP 级限流：
同一时刻大量 Worker 共用这些 IP，于是经常直接回 `403`（空 body）或 `429`。这跟你的 Bundle ID、代码都对，换 UA / 加 `Referer` / 换成 `apps.apple.com` 都绕不过去 —— 实测过这些变体，403 依旧。

### 解决：给自己的中转（2 分钟）

仓库里带了一个零依赖的中转脚本：

```bash
node scripts/appstore-relay.mjs           # 默认 0.0.0.0:8799
# 放到公网机器 / 群晖 / 家里的旧电脑都行，只要不是 Cloudflare 的出口
```

然后在后台「系统设置 → 查询中转」填：

```
https://<中转地址>/?url={url}
```

点「测试查询连通性」，直连/中转各查一次已知在架的 App（默认 Facebook `id=284882215`）：

| 结果显示 | 含义 |
|---|---|
| `直连可用：HTTP 200，查到 Facebook v588.1` | 这个时间点 Apple 没限流，直连就行 |
| `直连不可用：HTTP 403（xxx ms）` | 被限流，需要中转 |
| `中转可用：HTTP 200，查到 Facebook v588.1` | 中转通了，之后检测走中转 |
| `中转不可用：…` | 中转地址写错 / 中转本身也被限流 / 中转只允许 `itunes.apple.com` |

中转脚本只放行 `itunes.apple.com` 和 `apps.apple.com`（不会变成开放代理），且带 10 秒超时。

### 其他可选项

- **少查几个区**：地区越少、请求越少，越不容易被限流。只做港台就填 `hk,tw`。
- **单 App 覆盖**：某个 App 只想查 `us,jp`，在「编辑 App → 检测地区」里单独填，不影响其它 App。
- **保持上次结论**：查询失败时不会把 `status` 覆盖成 `unknown`，界面继续显示上一次的判定，`check_msg` 说明失败原因。
