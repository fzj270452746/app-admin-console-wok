# 变更记录

遵循「一个能跑的版本 + 一份可对照的记录」，不追语义化版本号的仪式感。当前版本 `1.3.0`。

## 未发布

### 新增

- **Apple / 爱尔兰来源的请求强制走 A 面**：接口网关在选面前先看 Cloudflare 提供的请求源信息 ——
  ASN `714`（Apple Inc.）、AS 组织名含 `Apple`，或国家为 `IE`（爱尔兰，Apple 欧洲总部 Cork），
  命中任一即**无条件**返回 A 面，不受 App 的 A/B 开关、接口有没有 B 面返回、限制项是否满足影响。
  用于 App Store 审核期间线上开着 B 面灰度时，审核员仍看到稳定版本。
  该规则在网关层统一生效、后台无开关；`EXPOSE_AB_HEADERS=1` 时响应头为
  `x-ab-reason: force_a:apple_asn | force_a:apple_as_org | force_a:ireland`，请求日志的 A/B 面同样记为 `A`。

### 改进

- **普通用户后台去掉「接口测试」**：侧边栏只剩「我的 App」，`/api/auth/me` 对非管理员也不再下发
  `tester_host` / `tester_url`（测试台地址只发给管理员；测试台页面本身仍是公开的独立域名）。
- **普通用户能点「检测」，但看不到 App Store 的失败细节**：以前「检测」按钮是管理员专属，
  列表里那行 `App Store 查询失败（US: HTTP 403；VN: HTTP 403…）；可在「系统设置 → App Store 查询中转」
  配一个中转地址` 也直接摆给普通用户看（而「系统设置」他们根本进不去）。
  现在：`POST /api/apps/:id/check` 对普通用户开放（只能检测分配给自己的 App），
  但响应只回 `{ status, failed, check_at }`，`app.check_msg` 恒为空、前端也不渲染；
  失败时提示统一为「检测未完成，请稍后重试」，成功时只报「检测完成：在架 / 已下架」。
- **普通用户的权限收窄成「只会改 B 面」**：
  - 列表里的 A/B 面开关对普通用户开放（`PATCH /api/apps/:id` 现在只接受 `ab_enabled` 一个字段，
    混入任何其它字段整条 403 `普通用户仅可切换 A/B 面开关：xxx`）；未分配的 App 仍然 403。
  - 接口编辑收窄为 **只能改 B 面返回数据**（`response_b` / `response_b_code`）。A 面、参数、访问限制、
    加密设置、接口名一律 403。以前普通用户还能改 A 面与黑白名单、加密接口则完全只读；现在反过来：
    B 面永远可改（加密接口也行——B 面明文由网关在响应时加密，用户接触不到 Key/IV），别的都不可改。
  - 接口编辑弹窗对普通用户只保留 B 面编辑器，A 面以只读代码块展示，给个上下文。
- **App 列表新增「改 B 面」快捷弹窗**：以前要「App 操作 → 详情 → 接口列表 → 编辑 → 保存」四跳，
  现在列表里点「改 B 面」（或直接点 App 名称）就弹出 B 面编辑器：App 有多个接口时用下拉切换
  （切换前若有未保存修改会先确认），支持「复制 A 面」与字段增删，保存后立即生效，不再跳页。
  弹窗里还带一个 **App 级 A/B 开关**，改哪一面和开关开不开在同一处就能弄完。
  普通用户列表里只留这一个入口，原来的「详情」按钮（＝旧的接口配置页）不再出现。
- **普通用户界面上彻底看不到域名与调用地址**：
  - 列表去掉「域名」列（连同绑定状态徽标）；
  - 详情页去掉「域名」「接口调用前缀」「自定义域名调用」三项，以及整个「自定义域名绑定」区块；
  - 接口行不再显示请求地址与备用链接（只留接口名 + 参数个数）；
  - 日志页（本来就 403）也不再把域名/调用地址渲染进标题；
  - 后端同步脱敏：`pubApp()` 对非管理员不下发 `domain` / `domain_status` / `domain_msg` / `domain_check_at`，
    所以「前端藏了但接口还能看到」也不成立。
- **POST 带上接口没声明的参数 → 400 `unknown parameter: xxx`**：以前参数校验是「只查声明过的字段」，
  未声明字段被静默忽略（例如接口声明了 `uid`，body 里塞 `{"uid":"u1","junk":1}` 也返回 200）。
  现在每个接口带 `strict_params`（默认开）：POST / PUT / PATCH 的 body（加密接口按解密后的明文算）
  出现未声明字段就报 400；地区参数名（默认 `region`）与 GET 的 query 不受影响。
- **没带参数时的报错改成英文 `missing parameter`**：以前 POST 打加密接口、请求体是空的会返回
  `400 缺少加密参数 data（aes）`（还顺带把加密方式和字段名告诉了调用方）。现在：
  - 一个参数都没带、且接口有必填项 → `400 {"code":"400","msg":"missing parameter"}`
  - 带了部分参数但缺某个必填项 → `400 {"code":"400","msg":"missing parameter: xxx"}`
  - 覆盖四种入口：加密接口没包 `data`、加密接口的密文解出来是空对象、非加密接口空请求体、GET 空 query
- **切换 A/B 开关不再整页重绘**：以前 `toggle-ab` 成功后直接 `await render()`，等于把侧边栏 + 主区整块重建
  —— 中间闪一下「加载中…」、滚动位置回到顶部、连登录 toast 都还挂在页面里，看起来就像「必须刷新网页才生效」。
  现在改为就地更新：`state.apps` 里的 `ab_enabled` + 该行徽标（`B 面`/`A 面`，配色跟着切）、详情页的「A/B 面」信息项；
  请求失败只把开关退回原状态并 toast，页面其余部分不动。

### 修复

- **删 App 报「域名解绑失败：HTTP 204」**：Cloudflare 解绑 Custom Domain 成功时返回 `204` + 空响应体，
  而 `cf()` 只认 JSON，把空响应当成失败 → 解绑动作其实已经生效，删 App 却 502 卡住（App、接口、日志都留在库里）。
  现在「`2xx` + 空响应体」一律按成功处理。线上实测：重新绑定 → 单接口解绑「已解绑」→ 重复解绑「当前未绑定」→ 删 App 成功。

## 1.3.0 — 2026-11-29

### 新增

- **接口测试台接入后台**：本地那个 `npm run tester` 的页面搬到 `public/tester.html`，由 Worker 在独立域名上直接发：
  - 新入口域名 `TESTER_HOST = testapi.woart.app`（Custom Domain，需绑到同一个 Worker）
  - 该域名只发页面（`/`、`/index.html`、`/tester.html`）+ 一个 `/__ping`，其余路径统一 404；`/api/*`、`/i/*`、`/app.js` 都不在这条域名上暴露
  - 页面不校验登录 —— 管理员的 `admin.woart.app` 和普通用户的 `user.woart.app` 都能点开
- **后台导航「接口测试」**（管理员与普通用户都可见，`target="_blank"` + `rel="noopener noreferrer"`）：点一下在新标签页打开 `https://testapi.woart.app/`
- `/api/meta` 与 `/api/auth/me` 下发 `tester_host` / `tester_url`，前端不写死域名
- 本地服务加 `PROXY=0`：模拟线上「没有本地代理」的状态，页面自动切浏览器直连并把该选项置灰

### 加固

- `TESTER_HOST` 进入保留域名列表：App 域名不能绑定 `testapi.woart.app`，也不做后缀匹配
- 入口域名上访问 `/tester.html` 返回统一 404，页面只在测试台域名可取

### 实测

本地（Host 头模拟）：测试台域名 `/` 200 HTML、`/tester.html` 200、`/__ping` 返回 `proxy:false`、`/api/apps` 与 `/app.js` 404、`admin` 入口 `/tester.html` 404。浏览器：无代理时通道显示「浏览器直连」且该选项禁用；管理员导航 `App 管理 / 用户管理 / 系统设置 / 接口测试`，普通用户 `我的 App / 接口测试`，外链均带 `_blank` + `noopener`。共 12 条断言 + 3 条路由检查全通过。

### 文档

- `docs/11` 增「线上入口」一节；`docs/02` 补第三个入口域名的绑定；`docs/09` +12 条用例（530 → 542）

## 1.2.2 — 2026-11-29

### 改进

- **请求日志默认只记「自定义域名 + 接口名」的调用**（`settings.log_mode = 'domain'`）：
  - 用 `/i/<appid>/<接口名>` 访问 → 不落库
  - 任何「接口不存在」的 404（扫描器、写错路径）→ 不落库
  - 方法不对（405）、参数错误（400）这类「命中了配置好的接口但调用有误」仍会记录
  - 想回到全量记录：系统设置 → 记录范围 → 「全部请求」
- 日志页副标题显示当前范围（`只记自定义域名的接口调用` / `记录全部请求`）。

### 实测

本地：自定义域名 + 接口名 `+1`；`/i/` 路径 `+0`；未知接口 ×3 `+0`；405 `+1`；切到 `all` 后 `/i/` 与 404 各 `+1`；切回 `domain` 生效且持久化。浏览器端下拉、保存、副标题均正常，无 JS 报错。

### 文档

- `docs/07` 补 `settings.log_mode`；`docs/04`、`docs/05` 说明记录范围；`docs/09` +7 条用例（488 → 495）


## 1.2.1 — 2026-11-29

### 加固（第二波扫描器：LeakIX）

生产日志里出现 47 条来自 LeakIX 的 404（SG / NL / DE / US 六个节点，UA 带 `l9scan` + `leakix.net`，路径 `.well-known/security.txt` / `version` / `graphql` / `graphql/api` / `server` / `about` / `console/` / `META-INF/maven/…/pom.properties`）。加了两道：

- **扫描器 UA 拦截**（`util.isScannerUA()` + `src/index.js` 第 0a 步）：LeakIX / l9scan / zgrab / nuclei / Censys / Shodan / masscan / zmap / bitsight / binaryedge / onyphe 等指纹直接 404，**不解析域名、不查 D1、不写日志**。只匹配明确指纹，`Go-http-client`、`python-requests` 这类正常 SDK 不在名单里。
- **探测路径补充**：`.well-known/security.txt`、`META-INF/`、`WEB-INF/`、`pom.properties`、`*.jar` / `*.war` 加入 `isProbePath()`（`version` / `console` / `graphql` 这类可能是真实接口名，不按路径封，交给第三步的预算处理）。
- **每 IP 404 预算**（`src/pubapi.js`）：同一个「App + IP」10 分钟内最多记 10 条「接口不存在」，超出静默；计数走 Cache API，跨 isolate 生效。

### 实测

本地：LeakIX UA 打 7 个路径 → 日志 **零增长**；普通 UA 打 3 个新探测路径 → 零增长；同一 IP 换 25 个不同路径 → 只记 **10** 条；真实接口连打 3 次 → 正好 **+3**。生产同款验证通过。

### 文档

- `docs/08-operations.md` 8.1 补这波实测、8.2 从「两层」升级为「三层」
- `docs/01-architecture.md` 分流决策树拆成第 0a（UA）/ 0b（路径）步
- `docs/09-testing.md` +4 条用例（484 → 488）


## 1.2.0 — 2026-11-29

### 新增

- **请求日志自动清理，上限可配**：后台「系统设置」里改每个 App 保留多少条（默认 **100**，`0` = 不清理，范围 10~100000）。
  - 写日志时按「每 10 条或隔 5 分钟」自行裁剪，超额最多 +10 条，不用等定时任务；
  - Cron 每 6 小时兜底一次；改上限保存时**立即**清理并回报删了多少条；
  - 设置页展示日志总条数与粗算字符量，D1 占用一眼可见。
- **App Store 检测地区可配**：全局默认 `us,cn,hk,tw,jp`，可在「系统设置」里增减（含国别快捷勾选 + 自由填写，最多 20 个）；单个 App 可在「编辑 App」里单独覆盖。
- **查询失败原因细化**：`check_msg` 从笼统的一句，变成精确到区的原因（`US: HTTP 403；CN: 超时`），并提示限流与中转方案。
- **查询中转**：新增「系统设置 → 查询中转」，填 `https://relay.example.com/?url={url}` 即可绕开 Apple 对 Cloudflare 出口 IP 的 403；仓库附带零依赖中转脚本 `scripts/appstore-relay.mjs`（allowlist 只放行 `itunes.apple.com` / `apps.apple.com`）。
- **连通性自检**：设置页「测试查询连通性」按钮，直连 / 中转各查一次已知在架的 App（Facebook `id=284882215`），直接告诉你哪条路通。

### 改进

- **接口列表显示 App 自己的域名**：接口名下方从 `https://admin.woart.app/i/<appid>/<接口名>` 换成 `https://<App 域名>/<接口名>`，点一下复制；域名还没绑定成功时额外给一条 `/i/` 备用链接。加密密钥弹窗、日志空态里的调用地址同步。
- 日志页头部显示当前上限与「调整上限」入口。

### 背景数据（生产实测）

`admin.woart.app` 触发检测：`App Store 查询失败（US: HTTP 403；CN: HTTP 403；HK: HTTP 403；TW: HTTP 403；JP: HTTP 403）`；同一时刻本机 `curl` 正常返回。逐项验证过 UA / `Referer` / `Origin` / `apps.apple.com` 页面 / `WebObjects` 旧接口等变体，`itunes.apple.com` 的 API 路径一律 403 —— 是 Cloudflare 出口 IP 被 Apple 限流，不是配置问题。

### 文档

- `docs/08-operations.md` 新增第 10 节「App Store 查询被 403（中转方案）」；定时任务、配置项同步
- `docs/07-data-model.md` 补 `settings.log_keep` / `check_regions` / `appstore_proxy`、`apps.check_regions`，迁移到 v6
- `docs/05-admin-api.md` 新增第 8 节「系统设置」，路由总表补 4 个接口
- `docs/09-testing.md` +54 条用例（445 → 484）

## 1.1.2 — 2026-11-29

### 改进

- **请求日志的 User-Agent 不再看不全**：
  - 表格里从「单行省略号」改成**两行截断**，一眼能看到更多；鼠标悬浮有原生 tooltip（`title`）
  - 单元格可点，弹出**请求详情**：时间、接口、方法、状态、A/B 面、来源 IP、国家 / 地区 / 城市、机房 / ASN、完整路径，以及**完整 UA（带字符数、可滚动、可一键复制）**
  - UA 为空的历史记录，入口文案显示「详情」而不是「查看全文」
  - 服务端 UA 保存上限 300 → **512 字符**（旧数据不受影响）

### 文档

- `docs/04-public-api.md`、`docs/07-data-model.md` 的 UA 截断长度同步；README 功能表补说明；`docs/09-testing.md` +8 条用例

## 1.1.1 — 2026-11-29

### 加固（应对全网扫描器）

- **探测路径拦截**：`util.isProbePath()` 覆盖密钥文件（`.env`、`*.pem` / `*.key` / `id_rsa`）、备份包（`*.sql` / `*.bak` / `*.zip`）、VCS 目录（`.git` / `.svn` / `.DS_Store`）、后端指纹（`wp-*`、`phpmyadmin`、`actuator`、`v2/_catalog`、`trace.axd`、`server-status`）、构建清单（`package.json`、`config.*`）、AI Agent 配置（`README.md` / `CLAUDE.md` / `AGENTS.md` / `.github/`）、站点杂项（`favicon.ico` / `robots.txt`），以及 `//xxx/.env` 这类双斜杠变体。
  - 命中后在 `resolveHostApp` 之前就返回统一的 `404 {"code":"404","msg":"接口不存在"}`：**不查 D1、不写日志**
  - 只作用于「非入口域名」与入口域名上的 `/i/*`，后台前端的 `/`、`/app.js`、`/style.css` 完全不受影响
- **404 日志去重**：同一 App + IP + 接口名，10 分钟内只落一条。内存 Map（isolate 快路径）+ **Cache API**（跨 isolate、同机房生效）双层；实测连续 5 次撞同一名字只 +1 条。

### 背景数据（生产实测）

绑定 App 域名后 4 分钟即被扫，2 分 17 秒内 216 条请求、全部 404：`//www/.env` 之类字典（DE，175 次）、`/.env`+`/server.key`+`/backup.sql` 密钥字典（NL，Go-http-client）、`favicon.ico` 爬虫、以及专门找 `CLAUDE.md` / `AGENTS.md` / `copilot-instructions.md` 的新套路。

### 文档

- `docs/08-operations.md` 新增第 8 节「扫描器噪音」：现象数据、两层内建防护、Cloudflare WAF 配方（需 Zone WAF:Edit，现有令牌不具备）
- `docs/01-architecture.md` 分流决策树补第 0 步；`docs/09-testing.md` +65 条用例

## 1.1.0 — 2026-11-29

### 新增

- **App 搜索**：App 列表顶部加搜索框，按 **App 名称 / AppID / Bundle ID** 子串匹配（三字段取或）。
  - 后端 `GET /api/apps?q=`，用 `instr(lower(列), lower(?)) > 0` 做字面子串匹配（不用 LIKE：D1 里稍长的 LIKE 模式会报 `LIKE or GLOB pattern too complex`），`%` `_` `\` 天然按字面量；关键字截断到 100 字符
  - 普通用户的搜索结果叠加 `user_apps` 过滤，搜不到未分配给自己的 App
  - 前端输入防抖 200ms，只刷新列表区域（不重绘搜索框，焦点/光标不丢）；`×` 按钮与 Esc 都能清空；Enter 立即搜索
  - 有结果时计数文案变成「匹配 N 个 App」，无结果给出「没有匹配「xxx」的 App」空态
  - 从 App 详情返回列表、或增删 App 后重新渲染，搜索关键字保留（新建 App 后自动清空，避免刚建的 App 被过滤掉看不见）

### 文档

- README 功能表、`docs/05-admin-api.md`（`q` 参数语义与响应回显）、`docs/09-testing.md`（+26 条用例）同步更新。

## 1.0.0 — 2026-11-29

首个公开版本。功能与关键修复按主题归并：

### 核心

- **App 管理**：创建 / 编辑 / 删除 App（App 名、AppID、Bundle ID、域名），列表带接口数、日志数、绑定状态徽标。
- **动态接口**：每个 App 下可配多个接口，`GET` / `POST`，接口名即 URL 路径段，支持改名（旧地址立即失效）、支持 `v1/config` 这类分组写法。
- **参数与校验**：参数行编辑器（类型 `string/number/boolean/json`、必填、默认值），服务端按声明校验并返回明确错误。
- **加解密**：`none` / `base64` / `aes`（AES-256-CBC + PKCS7 + Base64），Key 32 字节、IV 16 字节 hex，可一键重新生成；请求体解密与返回加密双向生效。
- **A/B 面**：每个接口独立的 A / B 两套返回值与业务码；App 级开关；未配置 B 面或接口为空时不允许切换开关（前后端双重校验）。
- **访问限制（两项独立）**：IP 项（服务端按源 IP 判定国家码）与地区项（客户端上报 `Locale.current.regionCode`），各自独立开关 + 允许 / 拒绝名单，支持 `*` 通配；判定结果只决定返回哪一面，**从不拦截请求**。
- **请求日志**：IP、国家、省/州、城市、机房、ASN、UA、状态码、A/B 面；Cron 每 6 小时按 `LOG_KEEP` 裁剪。
- **上下架检测**：iTunes Lookup 查 `us/cn/hk/tw/jp` 五个区，Cron 自动 + 手动「检测」按钮。

### 权限

- 管理员 / 普通用户两级；PBKDF2-SHA256（10 万次迭代）+ HMAC 签名 Cookie。
- 普通用户只看被分配的 App；看不到接口名以外的配置（加密信息、参数定义完全不返回）；可改未加密接口的 A/B 返回与访问限制；加密接口整体只读。
- 越权一律后端 403，前端隐藏按钮只是体验。

### 双入口

- `ADMIN_HOST` / `USER_HOST` 按 Host 分流：`admin.woart.app` 只允许管理员、`user.woart.app` 只允许普通用户，走错入口给明确提示。
- Cookie 按域名隔离；两个入口域名是保留域名，不会被某个 App 的 `domain` 抢走。
- 未配置两个变量时退化为单入口（`any`），与旧版本行为一致。

### 域名绑定

- 配置一次 `CF_API_TOKEN` 后，创建 / 修改 / 删除 App 时自动绑定 / 换绑 / 解绑自定义域名，支持跨 Zone。
- App 详情页可手动绑定 / 重新绑定 / 查询状态 / 解绑；列表提供「补绑未绑定域名」批量操作。
- 绑定前检查 Zone 上的 Workers 路由冲突，命中即拒绝并说明原因（避免「绑了但没流量」）。
- 绑定结果落库（`bound` / `error` / `unsupported` / `none`），带原始错误信息。

### 加固

- App 自定义域名只提供接口：`/`、`/app.js`、`/style.css`、`/api/*`、`/health` 一律 `404 {"code":"404","msg":"接口不存在"}`，不再泄露后台前端。
- `[assets] run_worker_first = true`（不开的话静态层会绕过 Worker 直接吐出前端）。
- `EXPOSE_AB_HEADERS` 默认 `"0"`，A/B 调试头默认不返回，需要排查时临时打开。

### 修复

| 问题 | 原因 | 处理 |
|---|---|---|
| `Pbkdf2 failed: iteration counts above 100000 are not supported` | Workers WebCrypto 的 PBKDF2 迭代上限 10 万 | `PBKDF2_ITER = 100000` |
| 每次 `wrangler deploy` 后所有 App 域名 530 / `error code: 1016` | 配置里的 `routes` 与运行时绑定的域名不同步，deploy 会剪掉后者 | 移除 `routes`，入口域名改用 `bind-entry-domains.sh` 挂一次 |
| App 域名上能打开后台登录页 | Assets 静态层先于 Worker 返回 | `run_worker_first = true` + `index.js` 里按 `appHost` 统一 404 |
| 绑定成功但请求进了别的 Worker | Zone 上有 `*.zone/*` 通配路由优先匹配 | 绑定前做路由冲突检测并拒绝 |
| `Using "CF_API_TOKEN" environment variable. This is deprecated.` | wrangler 优先读环境变量 | 脚本统一 `env -u CF_API_TOKEN -u CLOUDFLARE_API_TOKEN` |
| 本地 `*.woart.app:8788` 秒断（`ERR_CONNECTION_CLOSED`） | `.app` 顶级域强制 HSTS | 本地用 `.test` 域名测试 |

### 已知限制

- PBKDF2 迭代数不能超过 10 万（平台上限）。
- 登录限速是 isolate 内存级，不做跨节点共享。
- Universal SSL 只覆盖一层通配，两级子域名需 ACM。
- 接口本身无鉴权，安全性依赖「接口名不可猜 + 可选加密」。
- App 域名之间仍存在弱指纹（统一响应信封、`server: cloudflare`、错误文案），详见 [域名绑定 §5.3](06-domain-binding.md)。

## 版本约定

| 变更类型 | 版本位 |
|---|---|
| 破坏性接口契约 / DB 不兼容 | `MAJOR` |
| 新功能、新字段（向后兼容） | `MINOR` |
| 修复、文案、样式 | `PATCH` |

DB schema 变更必须同步 `src/db.js` 的 `SCHEMA_VERSION` 与 `schema.sql`，并在本文件记录迁移行为。
