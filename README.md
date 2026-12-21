# App Server 管理后台

基于 [app-admin-console](https://github.com/fzj270452746/app-admin-console/tree/394a15b) 独立初始化。原仓库的 docs 仅供功能参考，部署参数以本项目 wrangler.toml 为准。

## 本地运行

使用 Node.js 22.12 或更高版本，执行 npm ci。首次运行前，复制 .dev.vars.example 为 .dev.vars，在 INITIAL_ADMIN_PASSWORD 填入随机密码。已有 .dev.vars 时请保留。

运行 npm run dev，打开 http://localhost:8787，用 appmanager 登录。密码仅用于空库首次初始化，后续通过后台修改。进入 App 管理，新增 App，填写名称、AppID 和独立的接口域名，Bundle ID 可选。本地未配置 Cloudflare 令牌时不会自动绑定域名。

## 环境与发布

| 入口 | 测试 | 正式 |
| --- | --- | --- |
| 管理后台 | https://test.appsmanagers.com | https://admin.appsmanagers.com |
| 用户中心 | https://test-user.appsmanagers.com | https://user.appsmanagers.com |
| 接口测试台 | https://test-api.appsmanagers.com | https://testapi.appsmanagers.com |
| Worker | app-server-test | app-server |
| D1 | app-server-test-db | app-server-db |
| 配置 | wrangler.toml | wrangler.production.toml |

两个环境属于 Mottekkehuan 工作组，分别使用独立的数据库和密码。测试环境不配置域名自动绑定令牌。入口已由 Cloudflare 自定义域名绑定，勿添加 routes。初始密码仅保存在部署机器的 .dev.vars.staging 和 .dev.vars.production 中。不要提交密码或令牌。

1. 在 staging 分支开发并提交。运行 npm run deploy 推送 staging 并部署该提交到测试环境。默认 Wrangler 配置只指向测试环境。
2. 运行 npm run test:staging 检查版本、管理和用户入口、数据库初始化及测试台。用测试账号验证本次功能及相关回归场景，记录通过验收的完整 SHA。如有改动，重新测试。
3. 验收通过后，在 staging 分支执行 npm run promote -- <验收通过的完整SHA>。脚本要求本地、远端 staging 和线上测试版本一致，且包含远端 main。正式部署和入口检查成功后才快进远端 main。如正式检查失败，先检查 Worker 版本，必要时在 Cloudflare 回滚，勿强推分支。
4. 发布只更新代码，测试数据和账号不复制到生产。数据库变更需在测试库先验证。部署依赖本机 Git 和 Wrangler 的登录权限。直接用控制台或手动推送可绕过本地脚本，请统一通过上述命令发布。

## 回归测试与发布恢复

运行 `npm test` 检查角色、并发编辑、分配弹窗、搜索、返回字段和发布恢复。部署测试环境和正式发布前都会自动执行。

正式部署前，发布脚本在本机 Git 目录中创建 pending-production.json，记录目标提交和上一版 main。正式入口与远端 main 都核对通过后才清除记录。若 Worker 已上线而 Git 推送失败，请在原部署机器、原 staging 提交下执行 `npm run release:resume -- <原提交完整SHA>`。恢复时会重新核对正式版本，只同步 Git，不重新部署 Worker。若部署根本没有生效或已经回滚，请先确认正式 Worker 和 main 均已恢复到原版本，再归档该记录并重新走验收流程。

修改接口时客户端需要提交版本字段，详见 [后台 API](docs/05-admin-api.md)。旧页面请刷新后再编辑。
