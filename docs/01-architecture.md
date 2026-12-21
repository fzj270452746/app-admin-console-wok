# 架构与请求分流

## 1. 定位

一个跑在 Cloudflare 边缘上的 **App 配置中台 + 接口网关**：

- 管理员在后台维护 App、接口、A/B 返回值、访问限制；
- App 通过一个 HTTP 接口（`GET`/`POST`，可选 Base64 / AES 加密）拉取配置；
- 同一份配置可以按「A/B 面」和「IP 国家 / 设备地区」做灰度，而不是发版。

线上地址：

| 入口 | 域名 | 说明 |
|---|---|---|
| 管理后台 | `https://admin.woart.app` | `ADMIN_HOST`，只允许 `admin` 角色 |
| 普通用户前台 | `https://user.woart.app` | `USER_HOST`，只允许 `user` 角色 |
| 对外接口 | `https://<App 域名>/<接口名>`、`https://<worker>/i/<appid>/<接口名>` | 公开，无鉴权 |

## 2. 技术栈

| 层 | 选型 | 原因 |
|---|---|---|
| 计算 | Cloudflare Workers（ES Module） | 零服务器、全球边缘、免费额度足够 |
| 存储 | Cloudflare D1（Serverless SQLite） | 与 Worker 同账号，用于配置、会话、域名操作锁和请求日志 |
| 前端 | 原生 ES Module SPA + hash 路由 | 无框架、无打包，随 Worker 一起发布 |
| 构建 | 仅 `wrangler` | `npx wrangler deploy` 一条命令 |
| 定时 | Cron Triggers `0 */6 * * *` | 上下架检测、日志裁剪、清理过期会话 |
| 静态资源 | Workers Assets（`public/`） | 与 Worker 同源，无需额外域名 |

没有 package 依赖（只有 `wrangler` 一个 devDependency），所以没有供应链面、也不会因为某个包停止维护而烂掉。

## 3. 模块职责

```
src/
├── index.js     Worker 入口：Host 分流、Cron、统一 404
├── surface.js   入口面判定：admin / user / any、保留域名、角色准入
├── api.js       管理后台 API（/api/*，880 行，全部路由集中在此）
├── pubapi.js    对外业务接口（/i/<appid>/<接口名> 或 /<接口名>）
├── domain.js    自定义域名自动绑定（Cloudflare API 封装）
├── db.js        D1 建表 / 迁移 / 常用查询 / 默认管理员
├── crypto.js    PBKDF2 密码、HMAC 会话签名、AES-CBC 加解密
├── checker.js   iTunes Lookup 上下架检测
└── util.js      响应、Cookie、编码、IP、限速等无状态工具
```

职责边界很硬：

- `index.js` **只做分流**，不含任何业务逻辑；
- `api.js` / `pubapi.js` 互不 import，后台与对外接口没有任何共享入口；
- 所有 D1 访问走 `env.DB.prepare(...)`，没有 ORM，SQL 就在调用处。

## 4. 请求分流决策树

`src/index.js` 的 `fetch` 是唯一入口，按顺序判定：

```
0a. 已知扫描器 UA（LeakIX / l9scan / zgrab / nuclei / Censys / Shodan …）
     └─ 任意域名 → 直接 404，不解析 App、不查库、不写日志

0b. 扫描器探测路径（.env / backup.sql / CLAUDE.md / wp-admin / actuator / security.txt / META-INF …）
     └─ 非入口域名，或入口域名上的 /i/* → 直接 404，不查库、不写日志

1. ADMIN_HOST / USER_HOST / workers.dev / 本地入口
     ├─ /health、/api/health → 健康检查
     ├─ /api/* → 管理 API
     ├─ /i/<appid>/<接口名> → 按 AppID 查询接口
     └─ 其余 → 后台前端静态资源

2. 其他域名
     ├─ 精确匹配优先，其次取最长域名后缀
     ├─ 未匹配到唯一 App，或访问后台路径 → 404
     └─ /<接口名> → 只查询绑定 App 的接口
```

三条必须记住的规则：

1. **保留域名优先**：`admin.woart.app` / `user.woart.app` 永远按入口处理，哪怕某个 App 把 `domain` 填成 `woart.app`，也抢不走 `admin.woart.app/<接口名>`。
2. **App 域名只提供接口**：根路径、`/app.js`、`/style.css`、`/api/*`、`/health` 全部 404，不泄露后台前端（详见 [域名绑定与可识别性](06-domain-binding.md)）。
3. **静态资源在 Worker 之后**：`wrangler.toml` 里 `[assets] run_worker_first = true`，否则 `/` 会被静态层直接返回，上面第 2 条失效。
4. **探测先于一切**：第 0a/0b 步在 `resolveHostApp` 之前就把扫描器流量挡掉，不碰 D1（既省读也省写），后台入口上的 `/`、`/app.js`、`/style.css` 不受影响。

## 5. 一次对外接口请求的完整生命周期

以 `POST https://app.example.com/secure/config` 为例（`src/pubapi.js`）：

```
① ensureInit(env)          建表 / 会话密钥 / 默认管理员（进程内单例 Promise，每个 isolate 只跑一次）
② OPTIONS → 204 + CORS
③ 定位 App
   /i/<appid>/... → 按 appid 查 apps
   否则           → 按 Host 查 apps（domain 精确匹配或后缀匹配）
   未命中 → 404 {"code":"404","msg":"App 不存在或域名未绑定"}
④ 定位接口：endpoints(app_id, name)，status='offline' 视为不存在 → 404
⑤ 方法校验：GET 接口收到 POST/PUT/PATCH → 405；POST 接口收到 GET → 405
⑥ 取入参：GET 取 query；POST 取 body（json / form-urlencoded / 裸文本）
   开启加密时取 body.data（兼容 payload / body 字段）→ 解密
⑦ 访问限制判定（只决定能不能走 B 面，不拦截）
⑧ 参数校验（required / 类型 / 默认值）→ 400
⑨ 选面：A 面 or B 面
⑩ 序列化 + 可选加密 → 200 {code, data}
⑪ 写 request_logs（ctx.waitUntil，不阻塞响应）
```

第 ⑦ 步的判定细节见 [A/B 面与访问限制](#)，第 ⑧ 步的错误文案见 [对外接口规范](04-public-api.md)。

## 6. 冷启动与初始化

`db.js` 用模块级 `initPromise` 把初始化收敛成「每个 isolate 一次」：

| 步骤 | 内容 |
|---|---|
| 1 | 读 `settings.schema_version`，等于 `'5'` 就跳过建表 |
| 2 | 否则逐条执行 `SCHEMA_SQL`（`already exists` 视为成功），再用 `ALTER TABLE ... ADD COLUMN` 补旧库缺列 |
| 3 | 生成 / 读取 `settings.session_secret`（32+16 字节 hex，用于 HMAC 签名 Cookie） |
| 4 | 若不存在任何 `admin` 角色用户，创建默认管理员 `appmanager / Admin123` |

失败时会把 `initPromise` 复位，下一次请求重试（避免一次抖动导致整个 isolate 永久 500）。

## 7. 会话与安全

| 项 | 实现 |
|---|---|
| 密码哈希 | PBKDF2-SHA256，10 万次迭代，16 字节随机盐（Workers WebCrypto 的迭代上限就是 100000） |
| 会话 | `amsess` Cookie：`uid / role / exp` 经 HMAC-SHA256 签名，`HttpOnly; Secure; SameSite=Lax` |
| 有效期 | `SESSION_TTL`，默认 604800 秒（7 天） |
| 登录限速 | 按客户端 IP，20 次 / 60 秒，超出返回 429（isolate 内存级，抗单点爆破足够） |
| 越权防线 | `requireAdmin()`、`assertAppAccess()` 在路由内逐条断言，前端隐藏按钮只是体验 |
| 密钥存放 | `CF_API_TOKEN` 走 `wrangler secret`，不落库不进代码 |

## 8. 设计取舍

| 取舍 | 说明 |
|---|---|
| 单一 Worker 承载两个入口 | 省一份部署与一份数据库；靠 Host + 角色双重判定做隔离，Cookie 天然按域名隔离 |
| 不用 ORM | D1 是 SQLite 方言，`prepare().bind()` 足够；避免打包体积与运行时不必要抽象 |
| 前后端同源 | 静态资源与 API 同域，省掉 CORS 与额外证书；代价是必须用 `run_worker_first` 精确控制 App 域名上的暴露面 |
| 限制不拦截请求 | 访问限制的语义是「B 面灰度条件」，被限制的用户仍拿到完整 A 面，客户端无需为错误分支写代码 |
| 固定表结构 | 新增 App 和接口时在现有数据表中写入记录（见 [数据模型](07-data-model.md)） |
| 日志写库用 `waitUntil` | 响应不等落库，接口延迟不受 D1 写延迟影响 |
