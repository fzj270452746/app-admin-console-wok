#!/usr/bin/env bash
# 配置「App 域名自动绑定」所需的 Cloudflare API 令牌
#
# 用法：
#   ./set-cf-token.sh                        # 交互式粘贴令牌
#   CF_API_TOKEN=xxxxx ./set-cf-token.sh     # 从环境变量读
#   echo 'xxxxx' | ./set-cf-token.sh         # 从管道读
#   ./set-cf-token.sh --check-only           # 只校验令牌权限，不写入
#
# 令牌权限（Cloudflare → My Profile → API Tokens → Create Custom Token）：
#   Account → Workers Scripts → Edit
#   Zone    → Workers Routes  → Edit
#   Zone    → Zone            → Read
set -euo pipefail
cd "$(dirname "$0")"
source scripts/target-account.sh

CHECK_ONLY=0
[ "${1:-}" = "--check-only" ] && CHECK_ONLY=1

TOKEN="${CF_API_TOKEN:-}"
if [ -z "$TOKEN" ] && [ -t 0 ]; then
  read -r -s -p "粘贴 Cloudflare API 令牌: " TOKEN
  echo
elif [ -z "$TOKEN" ]; then
  TOKEN="$(cat)"
fi
TOKEN="$(printf '%s' "$TOKEN" | tr -d '[:space:]')"

if [ -z "$TOKEN" ]; then
  echo "✗ 没拿到令牌。可以这样用："
  echo "    CF_API_TOKEN=xxxxxxxx ./set-cf-token.sh"
  exit 1
fi

echo "▶ [1/2] 校验令牌权限 ..."
CF_API_TOKEN="$TOKEN" node scripts/cf-token-check.mjs "$ACCOUNT" || {
  echo ""
  echo "✗ 令牌权限不足，按上面的提示补齐后重新生成"
  exit 1
}

if [ "$CHECK_ONLY" = "1" ]; then
  echo ""
  echo "✅ 校验通过（--check-only，未写入任何东西）"
  exit 0
fi

echo "▶ [2/2] 写入 Worker Secret CF_API_TOKEN ..."
# 注意：wrangler 自己认 CLOUDFLARE_API_TOKEN / CF_API_TOKEN 环境变量，
# 这里必须从它的环境里摘掉，否则 wrangler 会拿业务令牌去部署
printf '%s' "$TOKEN" | env -u CF_API_TOKEN -u CLOUDFLARE_API_TOKEN npx wrangler secret put CF_API_TOKEN --config wrangler.production.toml >/dev/null
echo "  ✔ 已写入（不会出现在代码或日志里）"

echo ""
echo "✅ 完成。现在创建 / 修改 App 时会自动绑定它的域名。"
echo "   验证：后台 App 详情页「自定义域名绑定」应不再是「未配置 CF_API_TOKEN」"
echo "   想撤销：Cloudflare → My Profile → API Tokens 里 Revoke，或 npx wrangler secret delete CF_API_TOKEN --config wrangler.production.toml"
