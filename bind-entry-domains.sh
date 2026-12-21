#!/usr/bin/env bash
# 把 ADMIN_HOST / USER_HOST / TESTER_HOST 绑成 Worker 的自定义域名（幂等，可重复执行）
# 用法： CF_API_TOKEN=cfut_xxx ./bind-entry-domains.sh
# 说明：wrangler.toml 里故意不写 routes —— 否则每次 deploy 会把后台运行时
#       自动绑定的 App 域名一起摘掉；入口域名改用本脚本一次性挂上。
set -euo pipefail
cd "$(dirname "$0")"
source scripts/target-account.sh

TOKEN="${CF_API_TOKEN:-}"
if [ -z "$TOKEN" ] && [ -t 0 ]; then
  read -r -s -p "粘贴 Cloudflare API 令牌: " TOKEN
  echo
fi
TOKEN="$(printf '%s' "${TOKEN}" | tr -d '[:space:]')"
[ -n "$TOKEN" ] || { echo "✗ 需要 CF_API_TOKEN"; exit 1; }

get_toml() {
  grep -E "^$1[[:space:]]*=" wrangler.toml | head -1 | sed -E 's/^[^=]*=[[:space:]]*"([^"]*)".*/\1/'
}
WORKER="$(get_toml name)"
ADMIN="$(get_toml ADMIN_HOST)"
USER_HOST="$(get_toml USER_HOST)"
TESTER_HOST="$(get_toml TESTER_HOST)"

[ -n "${WORKER}" ] || { echo "✗ 读不到 wrangler.toml 的 name"; exit 1; }

for HOST in "${ADMIN}" "${USER_HOST}" "${TESTER_HOST}"; do
  [ -n "${HOST}" ] || continue
  ZONE_ID="$(ACCOUNT="$ACCOUNT" CF_API_TOKEN="$TOKEN" HOST="$HOST" node -e '
const t = process.env.CF_API_TOKEN, h = process.env.HOST;
(async () => {
  const r = await fetch("https://api.cloudflare.com/client/v4/zones?account.id=" + process.env.ACCOUNT + "&per_page=50", { headers: { Authorization: "Bearer " + t } });
  const d = await r.json();
  let best = null;
  for (const z of d.result || []) {
    const n = z.name.toLowerCase();
    if (h === n || h.endsWith("." + n)) if (!best || n.length > best.name.length) best = { name: n, id: z.id };
  }
  process.stdout.write(best ? best.id : "");
})();
')"
  [ -n "${ZONE_ID}" ] || { echo "  ✘ ${HOST}：找不到所在 Zone"; continue; }
  CF_API_TOKEN="$TOKEN" ACCOUNT="$ACCOUNT" ZONE_ID="$ZONE_ID" HOST="$HOST" WORKER="$WORKER" node -e '
const t = process.env.CF_API_TOKEN;
(async () => {
  const r = await fetch(`https://api.cloudflare.com/client/v4/accounts/${process.env.ACCOUNT}/workers/domains`, {
    method: "PUT",
    headers: { Authorization: "Bearer " + t, "Content-Type": "application/json" },
    body: JSON.stringify({ environment: "production", hostname: process.env.HOST, service: process.env.WORKER, zone_id: process.env.ZONE_ID }),
  });
  const d = await r.json();
  const msg = d.success ? "已绑定" : ((d.errors && d.errors[0] && d.errors[0].message) || "失败");
  console.log(`  ${d.success ? "✔" : (/(already|exist)/i.test(msg) ? "✔" : "✘")} ${process.env.HOST} → ${process.env.WORKER}  ${msg}`);
})();
'
done
echo "完成"
