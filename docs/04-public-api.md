# 对外接口规范

面向 App 客户端（iOS / Android / 小程序 / 服务端）。这套接口**公开无鉴权**，安全边界靠「接口名不可猜 + 可选 AES 加密 + 访问限制只做灰度」。

## 1. 地址

两种形态，等价：

```
https://<worker 域名>/i/<appid>/<接口名>      规范地址，随时可用
https://<App 域名>/<接口名>                   自定义域名绑定到 Worker 后可用
```

- `<appid>` 是后台创建 App 时填的 AppID；
- `<接口名>` 就是后台「添加接口」时填的名字，支持字母、数字、`.`、`_`、`-`、`/`（如 `v1/config`）。路径段不能为空，也不能为 `.` 或 `..`，后台路由与静态资源名称保留；
- 接口名可在后台随时改名，旧地址立即失效、新地址即时生效，**不需要重新部署**。

## 2. 请求

### 2.1 方法

接口创建时选定 `GET` 或 `POST`，不匹配直接 405：

| 配置 | 接受的方法 | 其余普通方法 |
|---|---|---|
| `GET` | GET / HEAD | HTTP 405 |
| `POST` | POST / PUT / PATCH | HTTP 405 |

`OPTIONS` 在公开接口入口返回 `204` 和 CORS 头（预检）。

### 2.2 GET 参数

直接走 query string：

```
GET /i/demo001/config?ver=2&region=HK
```

### 2.3 POST 参数

请求体支持 `application/json`、`application/x-www-form-urlencoded`、裸文本（会包成 `{_raw: "..."}`）。

开启加密时，请求体固定为：

```json
{ "data": "<Base64 密文>" }
```

也接受字段名 `payload` / `body`（三者取第一个非空）。

### 2.4 参数校验

后台可为每个接口声明参数表（名称、类型 `string|number|boolean|json`、是否必填、默认值），服务端按序校验：

- **未声明的参数**（接口开了严格校验，默认开）→ 400 `unknown parameter: xxx`；只查 POST 家族的 body
  （解密后的明文对象），GET 的 query 不查（常带 `_t` 之类缓存参数）；地区参数名（默认 `region`）例外，允许出现
- **一个参数都没带**（且有必填项）→ 400 `missing parameter`（英文，不列字段名）
- 缺某个必填项（其它参数带了）→ 400 `missing parameter: xxx`
- 类型不符（如 `number` 收到 `abc`）→ 400 `参数 xxx 应为数字`
- 非必填且有默认值 → 用默认值补齐
- `boolean`：字符串 `"false"` / `"0"` 视为 `false`，其它非空值视为 `true`

## 3. 返回

### 3.1 结构

```json
{ "code": "200", "data": { ... } }
```

`code` 由后台配置（默认 `'200'`），`data` 是后台配的键值对象。开启加密时 `data` 是密文：

```json
{ "code": "200", "data": "NqKsT8zWYeYXjt+87jRPIp6cgvRSqT2xMnMTfp3vgJE..." }
```

### 3.2 HTTP 状态码

| 场景 | HTTP | 响应体 |
|---|---|---|
| 正常 | **200** | `{"code":"200","data":{...}}` |
| 参数缺失 / 类型错误 / 解密失败 | 400 | `{"code":"400","msg":"..."}` |
| 方法不匹配 | 405 | `{"code":"405","msg":"only GET allowed"}` |
| 接口名不存在 / 已下线 | 404 | `{"code":"404","msg":"接口不存在"}` |
| App 不存在 / 域名未绑定 | 404 | `{"code":"404","msg":"App 不存在或域名未绑定"}` |
| 路径格式错（`/i/` 后不足两段） | 404 | `{"code":"404","msg":"路径格式应为 /i/<appid>/<接口名>"}` |
| 返回值加密失败（Key/IV 损坏） | 500 | `{"code":"500","msg":"返回值加密失败"}` |

**访问限制不产生任何错误状态码** —— 被限制的请求同样 200，只是拿到 A 面数据。

### 3.3 CORS

所有对外接口响应都带：

```
access-control-allow-origin: *
access-control-allow-methods: GET, POST, OPTIONS
access-control-allow-headers: content-type, authorization, x-requested-with, x-region
access-control-max-age: 86400
cache-control: no-store
```

### 3.4 调试响应头（默认关闭）

排查「为什么这次走了 A 面」时，把 `wrangler.toml` 的 `EXPOSE_AB_HEADERS` 设为 `"1"` 并重新部署，响应会多出：

| 头 | 值 |
|---|---|
| `x-app-side` | App 当前面：`A` / `B` |
| `x-ab-side` | 本次实际返回：`A` / `B` |
| `x-ab-reason` | `force_a:apple_asn` / `force_a:apple_as_org` / `force_a:ireland` / `ab_off` / `no_b_config` / `restriction:...` / `b_matched` |

> 默认 `"0"`：所有 App 域名共享同一组特征头会被用来判定「这些域名是同一套服务」，排查完请改回 `"0"`。

## 4. A/B 面选面规则

```
if (来源是 Apple / 爱尔兰)          → A 面   (x-ab-reason: force_a:apple_asn | force_a:apple_as_org | force_a:ireland)
else if (!app.ab_enabled)          → A 面   (x-ab-reason: ab_off)
else if (接口没配 B 面返回)        → A 面   (x-ab-reason: no_b_config)
else if (已启用的限制项未全部满足) → A 面   (x-ab-reason: restriction:...)
else                              → B 面   (x-ab-reason: b_matched)
```

- **审核来源强制 A 面**：请求源 IP 判定为 Apple（`cf.asn = 714`，或 `cf.asOrganization` 含 `Apple`）或爱尔兰（`cf.country = IE`，Apple 欧洲总部 Cork）时，无条件返回 A 面 ——
  不受 App 的 A/B 开关、接口有没有 B 面、限制项是否满足影响。App Store 审核期间线上开着 B 面灰度也不会把 B 面给审核员；
  该规则在网关层统一生效，不需要也不允许在后台配置；
- App 的 A/B 开关在没有接口时不允许切换（后端 400「该 App 尚未配置接口，配置接口后才能切换 A/B 面」）；
- 多个限制项之间是**与**关系：全部通过才走 B 面；
- A / B 两面各有独立的 `code` 与 `data`，B 面可以只改一个字段。

## 5. 两项访问限制

| 限制项 | 判定依据 | 名单字段 |
|---|---|---|
| **IP** | 服务端从请求源 IP 解析的 Country Code（Cloudflare `cf.country`，如 `CN` / `US` / `HK`） | `ip_allow_list` / `ip_deny_list` |
| **地区** | App 端上报的 `Locale.current.regionCode` | `region_allow_list` / `region_deny_list`，参数名可配（默认 `region`） |

判定顺序（每项独立，互不影响）：

1. 该值命中**拒绝名单** → 不满足
2. **允许名单非空**且未命中 → 不满足
3. 允许名单为空 → 该项视为满足（不参与判定）

名单支持 `*` 通配（如 `*` 表示全部），大小写不敏感，逗号 / 空格 / 分号分隔。

> Apple / 爱尔兰来源的请求一律走 A 面（见 §4），与这两项限制无关，也不受它们影响。

### 地区值的三种上报方式（优先级从高到低）

```
1) 请求体里的 data.region（POST）/ query 里的 region（GET）
2) query string 里的 region（即使接口是 POST 也会看 query）
3) 请求头 x-region
```

参数名在后台「地区参数名」里可改（例如改成 `rc`），改名后客户端就要用新名字上报。

### iOS 示例

```swift
let regionCode = Locale.current.regionCode ?? ""          // "CN" / "HK" / "US"

var components = URLComponents(string: "https://app.example.com/config")!
components.queryItems = [URLQueryItem(name: "region", value: regionCode)]
let (data, _) = try await URLSession.shared.data(from: components.url!)
```

```objc
NSString *regionCode = [[NSLocale currentLocale] objectForKey:NSLocaleCountryCode] ?: @"";
NSString *url = [NSString stringWithFormat:@"https://app.example.com/config?region=%@", regionCode];
```

POST 接口把 region 放进请求体；开启加密时放进**加密前的明文对象**：

```json
{ "region": "HK", "uid": "u123" }
```

## 6. 参数加密

| 类型 | 算法 | 请求体 |
|---|---|---|
| `none` | 不加密 | 明文 JSON |
| `base64` | Base64（UTF-8 JSON 文本） | `{"data":"<base64>"}` |
| `aes` | AES-CBC + PKCS7 + Base64，Key 32 字节 / IV 16 字节（hex） | `{"data":"<base64 密文>"}` |

加解密双向都生效：**请求体解密**、**返回 `data` 加密**。Key / IV 在后台接口配置里可见（管理员），可一键重新生成 —— 重新生成后旧客户端立即失效。

### 客户端加密示例（WebCrypto）

```js
async function aesEncrypt(obj, keyHex, ivHex) {
  const raw = new Uint8Array(keyHex.match(/../g).map((h) => parseInt(h, 16)));
  const iv = new Uint8Array(ivHex.match(/../g).map((h) => parseInt(h, 16)));
  const key = await crypto.subtle.importKey('raw', raw, 'AES-CBC', false, ['encrypt']);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-CBC', iv },
    key,
    new TextEncoder().encode(JSON.stringify(obj)),
  );
  return btoa(String.fromCharCode(...new Uint8Array(ct)));
}

const data = await aesEncrypt({ uid: 'u123', region: 'HK' }, KEY_HEX, IV_HEX);
const res = await fetch('https://app.example.com/secure/config', {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ data }),
});
const json = await res.json();   // json.data 是密文，用同一 Key/IV 解密
```

### 客户端加密示例（Objective-C）

```objc
NSData *plain = [NSJSONSerialization dataWithJSONObject:@{@"uid": @"u123"} options:0 error:nil];
NSMutableData *out = [NSMutableData dataWithLength:plain.length + kCCBlockSizeAES128];
size_t moved = 0;
CCCrypt(kCCEncrypt, kCCAlgorithmAES, kCCOptionPKCS7Padding,
        keyBytes, kCCKeySizeAES256, ivBytes,
        plain.bytes, plain.length, out.mutableBytes, out.length, &moved);
NSString *b64 = [[out subdataWithRange:NSMakeRange(0, moved)] base64EncodedStringWithOptions:0];
```

## 7. 请求日志

每次调用（包括 400 / 404 / 405）都会写一条 `request_logs`，管理员在 App 详情页「请求」里可查：

| 字段 | 说明 |
|---|---|
| `ip` | `cf-connecting-ip` |
| `country` | Cloudflare 判定的两位国家码 |
| `region` / `city` | 省/州、城市 |
| `colo` | Cloudflare 机房三字码（如 `HKG`、`SJC`） |
| `asn` | 运营商 ASN |
| `ua` | User-Agent（截断 512 字符；后台表格两行截断，点「查看全文」看完整值并可复制） |
| `status_code` / `blocked` | 本次 HTTP 状态、是否被拒 |
| `ab_side` | 本次实际返回的面 `A` / `B` |

默认只记录「自定义域名 + 已配置接口名」的调用（`settings.log_mode = 'domain'`）：用 `/i/<appid>/<接口名>` 访问、以及任何「接口不存在」的 404 都不落库；改成 `all` 才全记。写库走 `ctx.waitUntil`，不阻塞响应；每个 App 只保留最近 `settings.log_keep` 条（默认 100，后台可改，`0` = 不清理）——写日志时每 10 条或隔 5 分钟自清一次，Cron 每 6 小时兜底。

## 8. 客户端接入检查清单

- [ ] 拿到正确的 `<appid>` 与接口名，先用 `curl` 验证 200
- [ ] 确认接口是 GET 还是 POST，方法错了会 405
- [ ] 开启加密的接口，Key/IV 与后台一致，密文 Base64 标准编码（非 URL-safe）
- [ ] 上报 `region`（或后台配置的参数名），否则地区限制项拿不到值
- [ ] 处理三种非 200：400 / 404 / 405，都有 `msg` 可直接展示或忽略
- [ ] 别把 `code` 字段当成 HTTP 状态 —— HTTP 永远是 200，`code` 是后台可配的业务码
