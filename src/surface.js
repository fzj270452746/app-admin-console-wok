/**
 * 站点面（surface）：同一个 Worker 按 Host 分成几个入口
 *   ADMIN_HOST  → 管理员后台（只允许 admin 登录）
 *   USER_HOST   → 用户前台（允许 developer 和 user 登录）
 *   TESTER_HOST → 接口测试台（静态页，任何角色都能打开，不校验登录）
 *   其它 Host   → any（workers.dev、本地调试、App 自定义域名）
 *
 * 未配置 ADMIN_HOST / USER_HOST 时全部按 any 处理，行为与单入口版本一致。
 */
export function surfaceOf(env, hostname) {
  const h = hostKey(hostname);
  const a = hostKey(env.ADMIN_HOST);
  const u = hostKey(env.USER_HOST);
  if (a && h === a) return 'admin';
  if (u && h === u) return 'user';
  return 'any';
}

/** 接口测试台的域名（未配置时为空 = 该入口不可用） */
export function testerHost(env) {
  return hostKey(env.TESTER_HOST);
}

export function isTesterHost(env, hostname) {
  const t = testerHost(env);
  return !!t && t === hostKey(hostname);
}

/** 保留域名：不与 App 自定义域名做后缀匹配，避免被 App 抢走 */
export function isReservedHost(env, hostname) {
  const h = hostKey(hostname);
  const list = [env.ADMIN_HOST, env.USER_HOST, env.TESTER_HOST]
    .map(hostKey)
    .filter(Boolean);
  return list.includes(h);
}

function hostKey(hostname) {
  return String(hostname || '').trim().toLowerCase().replace(/\.+$/, '');
}

/** 该 surface 是否允许此角色登录 */
export function roleAllowed(surface, role) {
  if (surface === 'admin') return role === 'admin';
  if (surface === 'user') return role === 'developer' || role === 'user';
  return true;
}

/** 登录页/接口提示文案 */
export function surfaceMeta(env) {
  const tester = testerHost(env);
  return {
    admin_host: String(env.ADMIN_HOST || '').trim(),
    user_host: String(env.USER_HOST || '').trim(),
    tester_host: tester,
    tester_url: tester ? `https://${tester}/` : '',
  };
}
