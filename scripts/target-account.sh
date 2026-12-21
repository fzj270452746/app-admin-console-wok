# 由项目根目录下的部署脚本加载
ACCOUNT="$(sed -n 's/^account_id = "\([a-f0-9]*\)"$/\1/p' wrangler.toml)"
RUNTIME_ACCOUNT="$(sed -n 's/^CF_ACCOUNT_ID = "\([a-f0-9]*\)"$/\1/p' wrangler.toml)"
if [[ ! "$ACCOUNT" =~ ^[a-f0-9]{32}$ || "$ACCOUNT" != "$RUNTIME_ACCOUNT" ]]; then
  echo "请将 account_id 和 CF_ACCOUNT_ID 设为同一目标工作组 ID" >&2
  exit 1
fi
export CLOUDFLARE_ACCOUNT_ID="$ACCOUNT"
