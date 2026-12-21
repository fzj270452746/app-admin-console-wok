#!/usr/bin/env bash
# 一键部署到 Cloudflare：创建 D1 → 建表 → 部署 Worker
set -euo pipefail
cd "$(dirname "$0")"
source scripts/target-account.sh

DB_NAME="app-server-db"

echo "▶ [1/3] 检查 Cloudflare 登录状态 ..."
npx wrangler whoami >/dev/null 2>&1 || {
  echo "  未登录，请先执行： npx wrangler login"
  exit 1
}

echo "▶ [2/3] 准备 D1 数据库 ..."
UUID="$(npx wrangler d1 list --json 2>/dev/null | node -e '
let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{
  try{
    const a=JSON.parse(s||"[]");const n=process.argv[1];
    const m=(Array.isArray(a)?a:[]).find(x=>x.name===n||x.database_name===n);
    process.stdout.write(m?(m.uuid||m.id||m.database_id||""):"");
  }catch{process.stdout.write("")}
});' "$DB_NAME" || true)"

if [ -z "$UUID" ]; then
  echo "  未找到 $DB_NAME，正在创建 ..."
  CREATE_OUT="$(npx wrangler d1 create "$DB_NAME" 2>&1 || true)"
  printf '%s\n' "$CREATE_OUT" | sed 's/^/    /'
  UUID="$(printf '%s' "$CREATE_OUT" | grep -oE 'database_id[[:space:]]*=[[:space:]]*"[^"]+"' | head -1 | sed -E 's/.*"(.*)"/\1/')"
fi

if [ -z "$UUID" ]; then
  echo "✗ 无法自动获取 database_id。请到 Cloudflare 控制台 → Storage & Databases → D1 复制，"
  echo "  然后手动替换 wrangler.toml 中的 database_id = \"...\""
  exit 1
fi
echo "  database_id = $UUID"

node -e '
const fs=require("fs");
const f="wrangler.toml";
let s=fs.readFileSync(f,"utf8");
s=s.replace(/database_id\s*=\s*"[^"]*"/, "database_id = \"" + process.argv[1] + "\"");
fs.writeFileSync(f,s);' "$UUID"

echo "  初始化数据表 ..."
npx wrangler d1 execute "$DB_NAME" --remote --file=./schema.sql --yes >/dev/null
echo "  ✔ 表结构就绪"

echo "▶ [3/3] 部署 Worker ..."
npx wrangler deploy

echo ""
echo "✅ 部署完成"
echo "   请绑定 ADMIN_HOST 后访问后台"
echo "   首次访问前执行 npx wrangler secret put INITIAL_ADMIN_PASSWORD"
echo ""
echo "   可选 1：挂上 admin / user 两个入口域名（wrangler.toml 故意不写 routes）："
echo "     CF_API_TOKEN=cfut_xxx ./bind-entry-domains.sh"
echo ""
echo "   可选 2：想让后台自动绑定 App 域名，再执行一次："
echo "     npx wrangler secret put CF_API_TOKEN   # 权限 Workers Scripts:Edit、Zone:Read、Workers Routes:Edit"
