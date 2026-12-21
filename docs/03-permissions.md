# 权限模型

## 1. 三个维度

一次请求能做什么，由三样东西共同决定：

```
谁能进     = 入口面（Host）    → admin.woart.app / user.woart.app / 其它
以谁的身份 = 角色（role）      → admin / user
能碰哪些   = 资源归属（user_apps 分配关系）
```

三者都在**后端**判定，前端的隐藏按钮只是体验，不构成权限边界。

## 2. 入口面 × 角色

| Host | `surface` | 允许登录的角色 | 其它角色登录时 |
|---|---|---|---|
| `ADMIN_HOST`（`admin.woart.app`） | `admin` | 仅 `admin` | 403「该入口仅限管理员，普通用户请访问 https://user.woart.app 登录」 |
| `USER_HOST`（`user.woart.app`） | `user` | 仅 `user` | 403「该入口仅限普通用户，管理员请访问 https://admin.woart.app 登录」 |
| 其它（`*.workers.dev`、App 自定义域名、本地） | `any` | 两者都行 | — |

补充规则：

- 未配置 `ADMIN_HOST` / `USER_HOST` 时全部按 `any` 处理，行为与单入口版本一致；
- 已有 Cookie 但角色与该入口不匹配时，`api.js` 直接把 `user = null`，等同未登录（`/api/auth/me` 返回 `user: null`）；
- Cookie 是 `HttpOnly; Secure` 且不设 `Domain`，所以天然按主机名隔离，`admin` 入口的会话在 `user` 入口不可用；
- 两个入口域名是**保留域名**，App 的 `domain` 字段不能抢走它们。

## 3. 字段级权限矩阵

### 3.1 App

| 操作 | admin | user |
|---|---|---|
| 列表查看 | 全部 App，含域名 / 绑定状态 | 仅 `user_apps` 分配的；**不返回** `domain` / `domain_status` / `domain_msg` / `domain_check_at` |
| 创建 / 删除 | ✅ | ❌ 403「需要管理员权限」 |
| 改名 / 改域名 / Bundle ID / 上下架 / 检测地区 | ✅ | ❌ 403 |
| **切换 A/B 面开关**（`ab_enabled`） | ✅ | ✅ 唯一可写的 App 字段 |
| 上下架检测（`POST /api/apps/:id/check`） | ✅ 返回完整原因 | ✅ 只能检测分配给自己的 App，**只回状态，不回 App Store 失败原因** |
| 查看请求日志 | ✅ | ❌ 403「需要管理员权限」 |
| 清空请求日志 | ✅ | ❌ 403 |
| 自定义域名绑定 / 解绑 / 查状态 | ✅ | ❌ 403 |
| 查看其它 App 详情 | ✅ | ❌ 403「无权访问该 App」 |

### 3.2 接口（endpoint）

普通用户只有一条写入口：**B 面返回数据**。加密接口也不设限——B 面明文由网关在响应时用管理员的 Key/IV 加密下发，普通用户全程接触不到密钥。

| 字段 | admin | user |
|---|---|---|
| `response_b`（B 面返回） | ✅ | ✅ **唯一可写** |
| `response_b_code`（B 面 code） | ✅ | ✅ **唯一可写** |
| `response`（A 面返回） / `response_code` | ✅ | ❌ 403 `普通用户仅可编辑 B 面返回数据：response` |
| `ip_restrict_enabled` / `ip_allow_list` / `ip_deny_list`（IP 项） | ✅ | ❌ 403 |
| `region_restrict_enabled` / `region_param` / `region_allow_list` / `region_deny_list`（地区项） | ✅ | ❌ 403 |
| `name`（接口名） / `method`（GET/POST） | ✅ | ❌ 403 |
| `encrypt_enabled` / `encrypt_type` / `encrypt_key` / `encrypt_iv` | ✅ | ❌ 403，且**不返回** |
| `params`（参数定义） / `strict_params` | ✅ | ❌ 403，且**不返回** |
| `status`（上线/下线） | ✅ | ❌ 403 |
| 创建 / 删除接口 | ✅ | ❌ 403 |

脱敏规则在 `api.js` 的 `pubEndpoint(row, isAdmin)` 里：非管理员拿到的对象里根本没有 `encrypt_*`、`params_json` 这些键；`user_editable` 恒为 `true`（B 面永远可改）。普通用户混传任何非 B 面字段，整条请求 403，不做“忽略多余字段”的宽容处理。

App 侧的域名脱敏在 `pubApp(a, isAdmin)` 里：非管理员的对象里没有 `domain` / `domain_status` / `domain_msg` / `domain_check_at` 这四个键——前端不展示，接口返回体里也搜不到。

### 3.3 用户管理

| 操作 | admin | user |
|---|---|---|
| 用户列表 / 创建 / 编辑 / 禁用 / 删除 | ✅ | ❌ 403 |
| 查看 / 修改某用户的 App 分配 | ✅ | ❌ 403 |
| 改自己的密码 | ✅ | ✅ |

## 4. 后端断言位置

| 断言 | 位置 | 失败返回 |
|---|---|---|
| 是否登录 | `api.js` 路由前置：`if (!user) throw new ApiError('未登录或登录已过期', 401)` | 401 |
| 是否管理员 | `requireAdmin(user)` —— `users.*` 全部、App 写操作、绑定类、日志类 | 403 `需要管理员权限` |
| 是否能访问该 App | `assertAppAccess(env, user, appId)` —— 管理员直通；普通用户查 `user_apps` | 404 `App 不存在` / 403 `无权访问该 App` |
| 是否允许改该 App 字段 | `PATCH /api/apps/:id` 内分支：非管理员只接受 `ab_enabled` | 403 `普通用户仅可切换 A/B 面开关：xxx` |
| 是否允许改该接口字段 | `PATCH /api/endpoints/:id` 内分支：非管理员只接受 `response_b` / `response_b_code` | 403 `普通用户仅可编辑 B 面返回数据：xxx` |
| 入口与角色是否匹配 | 登录时按 `surface` 判角色；每次请求 `roleAllowed(surface, role)` | 403 |

## 5. 前端表现（体验层，不是边界）

| 位置 | admin | user |
|---|---|---|
| 页面标题 / Logo | App 管理后台 | App 控制台 |
| 顶部菜单 | App / 用户管理 / 系统设置 / 接口测试 | App（**没有「接口测试」**） |
| 列表「请求」「删除」按钮 | 显示 | 隐藏 |
| 列表「检测」按钮 | 显示 | 显示（结果只提示「在架 / 已下架 / 检测未完成」） |
| 列表检测原因（App Store 403 / 中转提示） | 显示 | 不渲染（后端也不下发） |
| 列表 A/B 面开关 | 可切 | 可切（同一套就地更新逻辑） |
| 列表「域名」列 | 显示（含绑定徽标） | 整列不渲染 |
| 列表操作按钮 | 改 B 面 / 详情 / 删除 | **只有「改 B 面」**（点 App 名称也是它），不再有进详情页的入口 |
| 详情页信息项 | 含域名、接口调用前缀、自定义域名调用 | 三项都不渲染 |
| 详情页「自定义域名绑定」区块 | 显示（绑定 / 查询 / 解绑） | 整块不渲染 |
| 接口名下方的请求地址 / 备用链接 | 显示 | 不渲染（只有接口名与参数个数） |
| 接口列表「返回值加密」列 | 显示 | 不显示 |
| 「密钥」「预览」按钮 | 显示 | 隐藏 |
| 接口编辑弹窗 | 全部字段 | 只有 B 面返回可编辑，A 面以只读代码块展示；无参数 / 限制 / 加密项 |
| 列表「改 B 面」快捷弹窗 | 可用（含 App 级 A/B 开关） | 可用：选接口 → 改 B 面 → 保存，弹窗内还有 App 级 A/B 开关，全程不跳页 |
| 请求日志页 | 可进 | 直接拦截提示（页面里也不渲染域名与调用地址） |
| 系统设置页（日志上限 / 检测地区 / 查询中转） | 可进 | 直接拦截提示 |

普通用户的改动落在同一张表，管理员刷新即见，对外接口**立即生效**（无需重新部署）。

## 6. 越权测试点

改权限相关代码时，至少回归这几条：

1. 用普通用户 Cookie 调 `GET /api/users` → 403
2. 用普通用户 Cookie 调 `GET /api/apps/<未分配 id>` → 403「无权访问该 App」
3. 用普通用户 Cookie 调 `GET /api/apps/<已分配 id>/logs` → 403
4. 用普通用户 Cookie 调 `PATCH /api/endpoints/<接口>` 带上 `response` / `params` / 限制字段 / 加密字段 → 403；只带 `response_b` / `response_b_code` → 200（加密接口同样 200）
5. 用普通用户 Cookie 调 `POST /api/apps/<id>/domain/bind` → 403
6. 管理员 Cookie 访问 `user.woart.app/api/auth/me` → `user: null`
7. 伪造 / 篡改 `amsess` Cookie → 401（HMAC 校验失败）
8. 普通用户接口返回体里搜 `encrypt_key` / `encrypt_iv` / `domain` → 搜不到
9. 普通用户调 `GET` / `PUT /api/settings`、`POST /api/settings/logs/trim`、`POST /api/settings/appstore/test` → 403「需要管理员权限」
10. 用普通用户 Cookie 调 `PATCH /api/apps/<已分配 id>` 只带 `ab_enabled` → 200；混入 `name` / `domain` / `status` / `bundle_id` / `check_regions` → 403
11. 用普通用户 Cookie 调 `PATCH /api/apps/<未分配 id>` 带 `ab_enabled` → 403「无权访问该 App」
12. 普通用户改动 B 面后，管理员 `GET /api/apps/<id>` 看到同样的值；对外接口在 App 开启 B 面后立即按新值返回
