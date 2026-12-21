# 测试与验收

本项目没有引入测试框架（零依赖），所有验证都是「真跑一遍」：

- **后端**：Node 脚本直连 `http://127.0.0.1:8788`，用 `node:http` 而不是 `fetch`（`fetch` 会丢掉自定义 `Host` 头，测不了多入口）；
- **前端**：无头 Chrome（DevTools Protocol）点真实按钮，检查 DOM 与 `console` 报错；
- **线上**：`curl` 直接打 `https://admin.woart.app` / `https://user.woart.app`。

## 1. 已验证用例汇总

| 层 | 用例数 | 结果 |
|---|---|---|
| 后端 API（权限、加解密、限制、日志、校验） | 43 | 全通过 |
| 后端关键链路复验（AES 往返、错误码、CORS） | 12 | 全通过 |
| 浏览器端 UI 全流程（建 App → 建接口 → 建用户 → 分配 → 普通用户编辑 → 管理员回看 → 日志） | 23 | 全通过，无 JS 报错 |
| A/B 面与限制（选面降级、黑白名单语义、加密接口 B 面） | 22 | 全通过 |
| 黑名单命中仍返回 A 面（拒绝优先、始终 200、日志无 403） | 14 | 全通过 |
| 浏览器端 A/B 与限制配置（无接口时禁用开关、双套返回、限制面板、预览） | 10 | 全通过，无 JS 报错 |
| IP 项（源 IP 判定国家）/ 地区项（客户端 regionCode） | 15 | 全通过 |
| 浏览器端两项限制界面（结构、限制面板、列表徽标、对外返回） | 10 | 全通过，无 JS 报错 |
| 子用户权限边界（日志 403、加密信息脱敏、限制可管、越权拦截、同步） | 18 | 全通过 |
| 浏览器端子用户界面（无请求按钮 / 加密列、编辑弹窗范围、日志页拦截） | 12 | 全通过，无 JS 报错 |
| 域名自动绑定 API（创建即绑、改域名换绑、幂等、解绑、删 App 自动解绑） | 24 | 全通过 |
| 未配置令牌降级 + 子用户越权（绑定类接口 403） | 17 | 全通过 |
| 浏览器端域名绑定（区块、徽标、按钮、点击反馈、子用户不可见） | 26 | 全通过，无 JS 报错 |
| 自定义域名 Host 路由（`https://<域名>/<接口名>`） | 4 | 全通过 |
| 双入口（admin / user）：入口识别、角色拦截、Cookie 隔离、保留域名不被 App 抢走 | 20 | 全通过 |
| 双入口浏览器行为（标题、跳转提示、菜单范围、请求按钮隐藏） | 15 | 全通过，无 JS 报错 |
| 线上验收 `admin.woart.app` / `user.woart.app`（HTTPS、登录、权限、A/B 选面、`/i/` 接口） | 16 | 全通过 |
| 域名自动绑定（创建即绑、换绑、幂等、解绑、删 App 自动解绑、跨 Zone） | 24 | 全通过 |
| App 域名加固（前端 / API / health 全挡 404、A/B 头默认关闭、入口不受影响） | 12 | 全通过 |
| 路由冲突检测（`*.retabuc.cc/*` 命中即拒绝绑定并说明原因） | 2 | 全通过 |
| `routes` 移除后运行时绑定域名可跨 deploy 存活 | 2 | 全通过 |
| 浏览器回归（入口登录、App 详情、静态资源、无 JS 报错） | 5 | 全通过 |
| App 搜索后端（AppID / Bundle ID / 中文名子串、大小写、`%` `_` 转义、空关键字、子用户隔离） | 17 | 全通过 |
| App 搜索浏览器（占位提示、三字段筛选、计数文案、空态、防抖不丢焦点、`×` 清空、Esc 清空、详情返回保留关键字） | 9 | 全通过，无 JS 报错 |
| 探测路径正则（17 类扫描特征命中、12 条合法路径不误伤，含 `.well-known/security.txt`、`/graphql`） | 29 | 全通过 |
| 探测拦截本地集成（11 个路径零日志、普通 404 首次记一条、重复折叠、换名 +1、真接口 +1、入口静态资源不受影响） | 20 | 全通过 |
| 探测拦截生产验证（10 个路径日志条数不变、`/v1/config` 200 且 +1、伪造名 5 连打只 +1） | 16 | 全通过 |
| 日志 UA 展示（470 字符 UA 完整入库、表格两行截断 + `title` 悬浮、`查看全文`/`详情` 文案切换、弹窗完整值 470 字符可滚动、复制按钮载荷 470 字符、9 个字段齐全、无 JS 报错） | 8 | 全通过 |
| 日志保留上限后端（默认 100、保存即清 35→10、100 连打 keep=20 收在 29 条、Cron 兜底 29→20、`keep=0` 15 条不清理、恢复上限删 5、手动 trim、非法值 400×2、普通用户 403×3） | 21 | 全通过 |
| App Store 检测地区后端（默认五区、改成 `us,cn,hk` 后 `check_msg` 随之变化、单 App 覆盖 `us,jp`、非法地区 400、清空跟随全局、失败原因细化到区） | 8 | 全通过 |
| 查询中转（`{url}` 模板与前缀两种写法、本地中转实测 4 次命中、非法地址 400×2、清空回直连、自检直连 200 / 中转 200 均查到 Facebook、中转脚本 allowlist 拒绝其它域名） | 10 | 全通过 |
| 系统设置与接口地址浏览器验证（管理员导航 3 项、地区快捷勾选回写输入框、保存 toast + 重进保持、中转字段持久化、接口列表显示 `https://<App 域名>/<接口名>` + 备用链接、App 弹窗地区字段、详情页地区项、无 JS 报错） | 15 | 全通过，无 JS 报错 |
| 扫描器 UA 拦截（LeakIX UA ×7 路径零日志、普通 UA 不误伤） | 2 | 全通过 |
| 404 预算（同 IP 25 个不同路径只记 10 条、真实接口连打 3 次 +3） | 2 | 全通过 |
| 日志记录范围（默认 `domain`：域名+接口名 +1、`/i/` 路径不记、未知接口不记、405 照记；切 `all` 后 `/i/` 与 404 恢复记录；设置持久化 + 日志页副标题） | 7 | 全通过 |
| 接口测试台（完整地址输入 + 协议补全、地址内 query 优先、非法地址不崩、GET 200、缺参 400、方法不匹配 405、明文打加密接口 400、AES 往返 + 请求体只含 `data`、地区 query 与 `x-region`、条件矩阵 4 组 / 2 分组、自定义 UA 拦截、历史回填、重置、直连通道、`OPTIONS` 204、旧配置迁移、GET 参数全部拼进 query + 实时预览行、POST 预览变请求体明文、POST 加密后参数不进 URL、空地址内联提示不弹窗、无 JS 报错） | 35 | 全通过 |
| 测试台入口（测试台域名 `/` 与 `/tester.html` 200、`/__ping` 返回 `proxy:false`、`/api/apps` `/app.js` 404、admin 入口 `/tester.html` 404、无代理时禁用本地代理选项且直连 200、管理员导航 4 项含外链、普通用户导航 2 项含外链、`_blank`+`noopener`、`tester_url` 下发、无 JS 报错） | 12 | 全通过 |
| A/B 开关就地更新（开关状态翻转、徽标 `B 面`/`A 面` + 配色、主区 DOM 节点未被替换、滚动 160px 保留、无「加载中…」闪烁、toast 文案、刷新后与服务端一致、无 JS 报错） | 11 | 全通过，无 JS 报错 |
| A/B 开关线上复验（临时 App，验完即删：开关翻到 B 面、徽标同步、主区未重建、无「加载中…」、toast、`/api/apps/22` 落库为 `true`、无 console 报错） | 9 | 全通过 |
| 参数缺失报错英文化（加密接口空 body、密文解出空对象、非加密 POST 空 body、GET 空 query 四种 → `missing parameter`；带了部分参数缺必填 → `missing parameter: uid`；类型错仍 `参数 ver 应为数字`；解密失败仍中文；参数齐全 200） | 8 | 全通过 |
| 严格参数校验（加密接口多传字段 → 400 `unknown parameter: xxx`、只传声明字段 200、body 里带 `region` 放行、非加密 POST 多传 400、关掉开关后同一请求 200、GET 带 `_t` 不受影响、多个未声明字段一次列出、空 body 仍 `missing parameter`） | 8 | 全通过 |
| 严格参数校验界面（开关存在且默认勾选、取消后保存落库 `false`、重开保持、改回 `true` 落库、无 JS 报错） | 6 | 全通过，无 JS 报错 |
| 严格参数校验线上复验（临时 App，验完即删：加密接口 `{uid,junk}` → 400、`{uid}` → 200、body 带 `region` → 200、非加密接口多传 → 400、单/多未声明字段一次列出、用户线上接口 `{}` → 200 / `{foo:1}` → 400） | 6 | 全通过 |
| 子用户权限收窄后端（普通用户切 A/B 200、改 `name`/`domain`/`status`/`bundle_id`/`check_regions` 全 403、混传 403、空 body 400、改未分配 App 403；改 B 面 200（加密接口也 200）并落库、改 A 面 / `response_code` / `params` / IP 限制 / 地区限制 / 加密设置 / 接口名 / `strict_params` 全 403、B+A 混传 403、管理员改 A 面 200；返回体无 `domain` 四项、接口无 `encrypt_key`、`user_editable` 恒 `true`） | 36 | 全通过 |
| 子用户界面与「改 B 面」快捷弹窗（管理员列表仍有域名列、行内按钮为 改 B 面 + 详情、点改 B 面不跳页、弹窗标题、多接口下拉、管理员保存 B 面、弹窗关闭、管理员详情页仍有域名三块；普通用户列表无域名列、无任何 URL 文本、行内**只有「改 B 面」**（无详情/请求/删除）、点 App 名称弹同一弹窗且不跳页、列表开关可用且就地更新并落库、**弹窗内 A/B 开关可控制并与列表行同步、落库**、快捷弹窗只有 B 面（无 A 面 / 限制 / 加密项）、保存落库、多接口切换重载；详情页无域名/前缀/绑定区块/任何 http 地址、接口列表仍在；两侧无 console 报错） | 28 | 全通过，无 JS 报错 |
| 普通用户去掉测试台 + 可点检测（后端 13：`/api/auth/me` 普通用户无 `tester_host`/`tester_url`、管理员仍有；普通用户检测 200 且 `check` 只有 `status/failed/check_at`、无 `msg`、`app.check_msg` 空；管理员检测带 `msg` 且 `check_msg` 有内容；列表侧同样脱敏；检测未分配 App 403；GET 检测 404） | 13 | 全通过 |
| 普通用户去掉测试台 + 可点检测（浏览器 12：管理员导航 4 项含「接口测试」、普通用户导航仅「我的 App」、列表不出现 App Store 失败原因、普通用户可见「检测」按钮、点击后提示「检测未完成，请稍后重试」等不含 HTTP/中转/出口 IP 的文案、检测后仍不显示原因、无 console 报错） | 12 | 全通过，无 JS 报错 |
| 审核来源强制 A 面（`reviewSourceReason` 纯函数 9 组：ASN `714` 数字 / 字符串、AS 组织名 `Apple Inc.`、`Appleby Networks` 不误伤、`IE` / `ie`、普通来源、空 cf、`undefined`） | 9 | 全通过 |
|  `wrangler deploy` 打包校验 | 116.18 KiB / gzip 30.16 KiB | 通过 |

合计 **688 条用例 + 1 次打包校验**。

## 2. 关键结论（值得单独记下来的）

1. **访问限制从不拦截请求**：黑名单命中、允许名单不匹配，返回的都是完整 A 面，HTTP 恒为 200，日志里 `blocked = 0`、`ab_side = A`。
2. **A/B 面在加密接口上同样生效**：B 面返回对象加密后放进 `data`，客户端用同一 Key/IV 解密即可。
3. **双入口的 Cookie 真隔离**：`admin.` 的 `amsess` 拿到 `user.` 无效，反之亦然。
4. **保留域名不可被抢**：把 App 的 `domain` 设为 `woart.app` 后，`admin.woart.app/<接口名>` 仍走后台，不会被当成 App 接口。
5. **deploy 与域名解耦**：`wrangler.toml` 不写 `routes` 时，运行时绑定的 App 域名在 `wrangler deploy` 之后仍然存活。
6. **App 域名不泄露后台**：加固后 `/`、`/app.js`、`/api/*`、`/health` 在 App 域名上一律 404，A/B 调试头默认不返回。

## 3. 冒烟测试清单（每次改动后 5 分钟跑完）

```bash
B=http://127.0.0.1:8788
C=/tmp/c.txt

# 1. 健康检查
curl -s $B/health

# 2. 登录
curl -s -c $C -H 'content-type: application/json' \
  -d '{"username":"appmanager","password":"Admin123"}' $B/api/auth/login

# 3. 建 App（域名用 .test，避免 .app 的 HSTS）
curl -s -b $C -H 'content-type: application/json' \
  -d '{"name":"t","appid":"t001","bundle_id":"com.x.t","domain":"t001.local.test"}' $B/api/apps

# 4. 建接口（A/B 两套 + 地区限制）
curl -s -b $C -H 'content-type: application/json' \
  -d '{"name":"config","method":"GET","response":{"v":"A"},"response_b":{"v":"B"},
       "region_restrict_enabled":true,"region_allow_list":"HK"}' $B/api/apps/1/endpoints

# 5. 走 A 面（App 没开 B）
curl -s $B/i/t001/config
# {"code":"200","data":{"v":"A"}}

# 6. 开 B 面，region=HK 命中允许名单 → B
curl -s -b $C -X PATCH -H 'content-type: application/json' \
  -d '{"ab_enabled":true}' $B/api/apps/1
curl -s "$B/i/t001/config?region=HK"       # {"code":"200","data":{"v":"B"}}
curl -s "$B/i/t001/config?region=US"       # {"code":"200","data":{"v":"A"}}

# 7. 方法不匹配
curl -s -X POST $B/i/t001/config            # 405 only GET allowed

# 8. 清理
curl -s -b $C -X DELETE $B/api/apps/1
```

浏览器侧手工补 4 条：

- [ ] `admin` 入口登录 → 列表 → 详情 → 无 JS 报错
- [ ] 普通用户登录 → 看不到「请求」按钮、「返回值加密」列、域名列、任何接口地址
- [ ] 普通用户点列表「改 B 面」→ 弹窗只有 B 面，保存后管理员刷新看到同样的值
- [ ] 普通用户拖 A/B 开关 → 徽标就地变 B/A，管理员侧状态一致
- [ ] 普通用户调 `PATCH /api/endpoints/<id>` 带 `response` → 403；只带 `response_b` → 200
- [ ] 请求日志页能翻页，`A/B` 列正确

## 4. 测试环境注意

| 坑 | 处理 |
|---|---|
| `fetch` 会丢掉 `Host` 头 | 测多入口必须用 `node:http` 的 `request({ headers: { host } })` |
| `.app` 顶级域强制 HSTS | 本地测域名路由用 `.test`（`.dev.vars` 里设 `ADMIN_HOST=admin.local.test`） |
| Chrome 走了系统代理会连不上 8788 | 启动加 `--no-proxy-server`，或请求加 `--noproxy '*'` |
| `wrangler dev` 会改写 Host | 想测原样 Host，把 `.dev.vars` 的 `ADMIN_HOST` / `USER_HOST` 设为空 |
| 建 App 复用同一个 `appid` | 会被唯一约束拒绝（400「该 AppID 已存在」），脚本里用时间戳后缀 |
| 检查 DOM 太早 | 前端首屏有 `${loading}` 占位，等它消失再断言 |
