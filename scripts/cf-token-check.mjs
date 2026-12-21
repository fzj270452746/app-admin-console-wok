/**
 * 校验 Cloudflare API 令牌是否具备「自动绑定域名」所需的权限
 * 用法： CF_API_TOKEN=xxx node scripts/cf-token-check.mjs [account_id]
 * 只做只读探测：verify / accounts / zones / workers/domains 列表
 */
const TOKEN = String(process.env.CF_API_TOKEN || '').trim();
const API = String(process.env.CF_API_BASE || 'https://api.cloudflare.com/client/v4').replace(/\/+$/, '');
const FIXED_ACCOUNT = String(process.argv[2] || process.env.CF_ACCOUNT_ID || '').trim();

if (!TOKEN) {
  console.error('✗ 没有拿到令牌（设置环境变量 CF_API_TOKEN）');
  process.exit(1);
}

async function api(path) {
  const res = await fetch(API + path, { headers: { Authorization: 'Bearer ' + TOKEN } });
  const text = await res.text();
  try {
    return JSON.parse(text);
  } catch {
    return { success: false, errors: [{ message: 'HTTP ' + res.status + ' ' + text.slice(0, 120) }] };
  }
}

const err = (r) => ((r.errors && r.errors[0] && r.errors[0].message) || '未知错误');
const ok = (m) => console.log('  ✔ ' + m);
const bad = (m) => {
  console.log('  ✘ ' + m);
  failed++;
};
let failed = 0;

console.log('▶ 1/4 令牌有效性');
const v = await api('/user/tokens/verify');
if (v.success && v.result && v.result.status === 'active') ok('令牌有效（status=active）');
else console.log('  ! /user/tokens/verify 未通过（OAuth 令牌会这样），继续用实际读取判断：' + err(v));

console.log('▶ 2/4 账号可见性');
const accs = await api('/accounts?per_page=50');
let accountId = FIXED_ACCOUNT;
if (accs.success && (accs.result || []).length) {
  for (const a of accs.result) console.log(`     ${a.id}  ${a.name}`);
  if (!accountId) accountId = accs.result[0].id;
  const hit = accs.result.find((a) => a.id === accountId);
  if (hit) ok('账号：' + hit.name + ' (' + hit.id + ')');
  else bad('指定的账号 ' + accountId + ' 不在令牌可见范围内');
} else {
  bad('读取账号失败：' + err(accs));
}

console.log('▶ 3/4 Zone 可见性（需 Zone:Read）');
const zones = await api('/zones?per_page=50');
if (zones.success) {
  const list = zones.result || [];
  ok(`可见 Zone ${list.length} 个`);
  for (const z of list.slice(0, 12)) console.log(`     ${z.name}  (${z.status})`);
} else {
  bad('读取 Zone 失败（缺 Zone:Read？）：' + err(zones));
}

console.log('▶ 4/4 Workers 自定义域名读取（需 Workers Scripts:Edit）');
if (accountId) {
  const d = await api(`/accounts/${accountId}/workers/domains`);
  if (d.success) {
    const list = d.result || [];
    ok(`可读取自定义域名列表（当前 ${list.length} 条）`);
    for (const x of list.slice(0, 30)) console.log(`     ${x.hostname} → ${x.service}`);
  } else {
    bad('读取自定义域名失败（缺 Workers Scripts:Edit / Workers Routes:Edit？）：' + err(d));
  }
}

console.log('');
if (failed) {
  console.log(`结果：${failed} 项不满足，按上面的提示补权限后重新生成令牌`);
  process.exit(1);
}
console.log('结果：令牌可用于自动绑定域名');
