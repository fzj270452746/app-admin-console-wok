# App Server 管理后台

基于 [app-admin-console](https://github.com/fzj270452746/app-admin-console/tree/394a15b) 独立初始化。原仓库的 docs 仅供功能参考，部署参数以本项目 wrangler.toml 为准。

## 本地运行

使用 Node.js 22.12 或更高版本，执行 npm ci。首次运行前，复制 .dev.vars.example 为 .dev.vars，在 INITIAL_ADMIN_PASSWORD 填入随机密码。已有 .dev.vars 时请保留。

运行 npm run dev，打开 http://localhost:8787，用 appmanager 登录。密码仅用于空库首次初始化，后续通过后台修改。进入 App 管理，新增 App，填写名称、AppID 和独立的接口域名，Bundle ID 可选。本地未配置 Cloudflare 令牌时不会自动绑定域名。

## 生产环境

项目已部署在 Mottekkehuan 工作组，Worker 为 app-server，D1 为 app-server-db（APAC）。wrangler.toml 的 account_id 和 CF_ACCOUNT_ID 必须保持一致。更新前用 npx wrangler whoami 确认有目标账号权限，然后运行 npm run deploy。无需重新创建数据库或重新绑定入口。

- 管理后台 https://admin.appsmanagers.com
- 普通用户 https://user.appsmanagers.com
- 公开测试台 https://testapi.appsmanagers.com

生产初始密码保存在部署机器的 .dev.vars.production 中，仅用于首次初始化。请登录后修改。根域名保留，勿在 wrangler.toml 添加 routes，以免覆盖运行时绑定的域名。

新 App 接口域名可在该工作组的 Worker 自定义域名设置里手动绑定。要启用自动绑定，需单独为目标账号和相关域名配置 CF_API_TOKEN，执行 ./set-cf-token.sh。不要使用个人登录凭据作为 Worker 令牌。
