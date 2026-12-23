const staging = ['test.appsmanagers.com', 'test-user.appsmanagers.com'].includes(location.hostname);
/* App 管理后台 · 前端（无构建，原生 ES Module） */

const $root = document.getElementById('root');
const $modal = document.getElementById('modal-root');
const $toast = document.getElementById('toast');

const state = {
  user: null,
  apps: [],
  appsQuery: '',
  app: null,
  endpoints: [],
  users: [],
  logs: { rows: [], total: 0, page: 1, limit: 200, keep: 0, log_mode: 'domain' },
  bind: { configured: false, worker: '' },
  settings: null,
  surface: 'any',
  testerUrl: '',
  hosts: { admin_host: '', user_host: '' },
  booted: false,
};

/* ── 基础工具 ─────────────────────────────────────── */
const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function fmtTime(t, seconds = false) {
  if (!t) return '—';
  const d = new Date(t);
  if (Number.isNaN(d.getTime())) return String(t);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}` + (seconds ? `:${p(d.getSeconds())}` : '');
}

function toast(msg, type = '') {
  const el = document.createElement('div');
  el.className = 'toast ' + type;
  el.textContent = msg;
  $toast.appendChild(el);
  setTimeout(() => {
    el.style.transition = 'opacity .25s, transform .25s';
    el.style.opacity = '0';
    el.style.transform = 'translateX(18px)';
    setTimeout(() => el.remove(), 260);
  }, 3200);
}

async function api(path, opts = {}) {
  const res = await fetch('/api' + path, {
    method: opts.method || 'GET',
    headers: { 'content-type': 'application/json' },
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    credentials: 'same-origin',
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    /* ignore */
  }
  if (res.status === 401 && !path.startsWith('/auth/')) {
    logoutView();
    throw new Error(data.error || '登录已过期');
  }
  if (!res.ok || data.ok === false) throw new Error(data.error || `请求失败 (${res.status})`);
  return data;
}

const roleLabel = role => ({ admin: '管理员', developer: '开发人员', user: '普通用户' })[role] || '普通用户';
const canConfigure = () => isAdmin() || state.user?.role === 'developer';
const isAdmin = () => state.user && state.user.role === 'admin';

/** 接口测试台的地址（由 Worker 按 TESTER_HOST 下发） */
const testerUrl = () => state.testerUrl;

/* ── App 列表里的「改 B 面」快捷弹窗 ──────────────── */
const quickB = { appId: 0, eps: [], idx: 0, snap: '' };
const quickBEp = () => quickB.eps[quickB.idx] || null;

/* ── 弹窗 ─────────────────────────────────────────── */
function openModal(inner, size = '') {
  $modal.innerHTML = `<div class="modal-mask"><div class="modal ${size}">${inner}</div></div>`;
  document.body.style.overflow = 'hidden';
}
function closeModal() {
  if (!$modal.innerHTML) return;
  $modal.innerHTML = '';
  document.body.style.overflow = '';
}

/* ── 键值编辑器 ───────────────────────────────────── */
function inferType(v) {
  if (typeof v === 'boolean') return 'boolean';
  if (typeof v === 'number') return 'number';
  if (typeof v === 'object') return 'json';
  return 'string';
}
function valueToInput(v, type) {
  if (type === 'json') return JSON.stringify(v);
  return v === null || v === undefined ? '' : String(v);
}
function valueControl(type, value) {
  if (type === 'boolean') {
    const v = String(value) === 'true' || value === true;
    return `<select data-k="value"><option value="true"${v ? ' selected' : ''}>true</option><option value="false"${!v ? ' selected' : ''}>false</option></select>`;
  }
  if (type === 'string')
    return `<textarea data-k="value" rows="1" placeholder="值">\n${esc(value)}</textarea>`;
  return `<input data-k="value" type="text" value="${esc(value)}" placeholder="值" />`;
}
function kvRow(key = '', type = 'string', value = '') {
  return `<div class="kv-row" data-kv>
    <input data-k="key" type="text" value="${esc(key)}" placeholder="字段名" />
    <select data-k="type">
      <option value="string"${type === 'string' ? ' selected' : ''}>字符串</option>
      <option value="number"${type === 'number' ? ' selected' : ''}>数字</option>
      <option value="boolean"${type === 'boolean' ? ' selected' : ''}>布尔</option>
      <option value="json"${type === 'json' ? ' selected' : ''}>JSON</option>
    </select>
    ${valueControl(type, value)}
    <button class="icon-btn" data-act="kv-del" title="删除">×</button>
  </div>`;
}
function buildKvEditor(containerId, obj) {
  const el = document.getElementById(containerId);
  if (!el) return;
  const entries = Object.entries(obj && typeof obj === 'object' ? obj : {});
  el.innerHTML = entries.length
    ? entries.map(([k, v]) => kvRow(k, inferType(v), valueToInput(v, inferType(v)))).join('')
    : kvRow('', 'string', '');
}
function collectKv(containerId) {
  const el = document.getElementById(containerId);
  const out = Object.create(null);
  if (!el) return out;
  el.querySelectorAll('[data-kv]').forEach((row) => {
    const key = row.querySelector('[data-k="key"]').value.trim();
    if (!key) return;
    if (Object.hasOwn(out, key)) throw new Error(`返回字段「${key}」重复，请修改后再保存`);
    const type = row.querySelector('[data-k="type"]').value;
    const raw = row.querySelector('[data-k="value"]').value;
    if (type === 'number') {
      const value = Number(raw);
      if (!raw.trim() || !Number.isFinite(value)) throw new Error(`「${key}」应为有效数字`);
      out[key] = value;
    } else if (type === 'boolean') out[key] = raw === 'true';
    else if (type === 'json') {
      try {
        out[key] = JSON.parse(raw);
      } catch {
        throw new Error(`「${key}」应为有效的 JSON`);
      }
    } else out[key] = raw;
  });
  return out;
}

/* 参数行 */
function paramRow(p = {}) {
  return `<div class="kv-row" data-param style="grid-template-columns:1.2fr 110px 78px 1fr 34px">
    <input data-p="name" type="text" value="${esc(p.name || '')}" placeholder="参数名" />
    <select data-p="type">
      ${['string', 'number', 'boolean', 'json']
        .map((t) => `<option value="${t}"${(p.type || 'string') === t ? ' selected' : ''}>${t}</option>`)
        .join('')}
    </select>
    <label class="chk" style="padding:6px 8px;font-size:12px"><input type="checkbox" data-p="required"${p.required ? ' checked' : ''} />必填</label>
    <input data-p="default" type="text" value="${esc(p.default || '')}" placeholder="默认值（可选）" />
    <button class="icon-btn" data-act="param-del" title="删除">×</button>
  </div>`;
}
function collectParams(containerId) {
  const el = document.getElementById(containerId);
  const out = [];
  if (!el) return out;
  el.querySelectorAll('[data-param]').forEach((row) => {
    const name = row.querySelector('[data-p="name"]').value.trim();
    if (!name) return;
    out.push({
      name,
      type: row.querySelector('[data-p="type"]').value,
      required: row.querySelector('[data-p="required"]').checked,
      default: row.querySelector('[data-p="default"]').value,
    });
  });
  return out;
}

/* ── 路由 ─────────────────────────────────────────── */
function parseRoute() {
  const h = location.hash.replace(/^#\/?/, '');
  const p = h.split('/').filter(Boolean);
  if (p[0] === 'app' && p[1]) return { name: p[2] === 'logs' ? 'logs' : 'detail', appId: Number(p[1]) };
  if (p[0] === 'users') return { name: 'users' };
  if (p[0] === 'settings') return { name: 'settings' };
  return { name: 'apps' };
}

function logoutView() {
  state.user = null;
  state.testerUrl = "";
  state.app = null;
  state.endpoints = [];
  state.users = [];
  state.apps = [];
  state.appsQuery = '';
  closeModal();
  location.hash = '';
  return render();
}

/**
 * A/B 开关的局部更新：只改这一行的徽标与状态，不重绘整页。
 * 以前是 await render()，等于把侧边栏 + 主区整块重建（闪一下「加载中…」、滚动位置回到顶部），
 * 看起来就像「必须刷新一下网页才生效」。
 */
function applyAbState(id, enabled) {
  const on = !!enabled;
  const hit = state.apps.find((x) => x.id === id);
  if (hit) hit.ab_enabled = on;
  if (state.app?.id === id) state.app.ab_enabled = on;

  const input = document.querySelector(`input[data-act="toggle-ab"][data-id="${id}"]`);
  if (input && input.checked !== on) input.checked = on;
  const row = input && input.closest('tr');
  const badge = row && row.querySelector('.switch-row .badge');
  if (badge) {
    badge.textContent = on ? 'B 面' : 'A 面';
    badge.className = 'badge ' + (on ? 'warn' : 'gray');
  }
  const info = document.getElementById('ab-info');
  if (info) info.textContent = (on ? 'B' : 'A') + ' 面' + (on ? '（已开启 B 面）' : '（默认 A 面）');
}

async function render(logPage = 1) {
  clearTimeout(appSearchTimer);
  searchSequence++;
  assignmentSequence++;
  const route = parseRoute();

  if (!state.user) {
    $root.innerHTML = viewLogin();
    return;
  }

  // 侧边栏
  const nav = [
    { k: 'apps', icon: '▦', label: isAdmin() ? 'App 管理' : '我的 App', href: '#/apps' },
    ...(isAdmin()
      ? [
          { k: 'users', icon: '☰', label: '用户管理', href: '#/users' },
          { k: 'settings', icon: '⚙', label: '系统设置', href: '#/settings' },
        ]
      : []),
    // 接口测试台：独立域名上的静态页，管理员和开发人员可见（普通用户后台不出现）
    ...(canConfigure() && testerUrl() ? [{ k: 'tester', icon: '↗', label: '接口测试', href: testerUrl(), external: true }] : []),
  ];
  const activeKey =
    route.name === 'users' ? 'users' : route.name === 'settings' ? 'settings' : 'apps';
  const navHtml = nav
    .map((n) =>
      n.external
        ? `<a class="nav-item ext" href="${esc(n.href)}" target="_blank" rel="noopener noreferrer"><span class="ico">${n.icon}</span>${n.label}</a>`
        : `<a class="nav-item ${n.k === activeKey ? 'active' : ''}" href="${n.href}"><span class="ico">${n.icon}</span>${n.label}</a>`,
    )
    .join('');

  const loading = '<div class="empty"><div class="big">◌</div>加载中…</div>';
  $root.innerHTML = `<div class="app-shell">
    <aside class="sidebar">
      <div class="sb-brand"><div class="dot">${staging ? '测' : 'A'}</div><b>${staging ? '测试环境 · ' : ''}${state.surface === 'user' ? '用户中心' : 'App 管理后台'}</b></div>
      ${navHtml}
      <div class="sb-spacer"></div>
      <div class="sb-user">
        <div class="name">${esc(state.user.username)}
          <span class="badge ${isAdmin() ? 'info' : 'gray'}">${roleLabel(state.user.role)}</span>
        </div>
        <div style="margin-top:8px;display:flex;gap:8px">
          <button class="btn sm ghost" data-act="change-pw">改密码</button>
          <button class="btn sm ghost" data-act="logout">退出</button>
        </div>
      </div>
    </aside>
    <main class="main" id="main">${loading}</main>
  </div>`;

  const main = document.getElementById('main');
  try {
    if (route.name === 'users' && isAdmin()) {
      const users = await api('/users');
      if (document.getElementById('main') !== main) return;
      state.users = users.users || [];
      main.innerHTML = viewUsers();
    } else if (route.name === 'detail') {
      const detail = await api('/apps/' + route.appId);
      if (document.getElementById('main') !== main) return;
      state.app = detail.app;
      state.endpoints = detail.endpoints || [];
      if (detail.bind) state.bind = detail.bind;
      main.innerHTML = viewAppDetail();
    } else if (route.name === 'logs') {
      if (!isAdmin()) {
        main.innerHTML = `<div class="card"><div class="empty"><div class="big">🔒</div>仅管理员可查看请求记录</div></div>`;
      } else {
        const [detail, logs] = await Promise.all([
          api('/apps/' + route.appId),
          api(`/apps/${route.appId}/logs?page=${logPage}&limit=200`),
        ]);
        if (document.getElementById('main') !== main) return;
        state.app = detail.app;
        state.logs = {
          rows: logs.logs || [],
          total: logs.total || 0,
          page: logs.page || 1,
          limit: logs.limit || 200,
          keep: logs.keep || 0,
          log_mode: logs.log_mode || 'domain',
        };
        main.innerHTML = viewLogs();
      }
    } else if (route.name === 'settings') {
      if (!isAdmin()) {
        main.innerHTML = `<div class="card"><div class="empty"><div class="big">🔒</div>仅管理员可访问系统设置</div></div>`;
      } else {
        const s = await api('/settings');
        if (document.getElementById('main') !== main) return;
        state.settings = s;
        main.innerHTML = viewSettings();
      }
    } else {
      const apps = await api(appsPath());
      if (document.getElementById('main') !== main) return;
      state.apps = apps.apps || [];
      if (apps.bind) state.bind = apps.bind;
      main.innerHTML = viewApps();
    }
  } catch (e) {
    main.innerHTML = `<div class="card"><div class="empty"><div class="big">⚠</div>${esc(e.message)}</div></div>`;
  }
}

/* ── 域名绑定状态 ─────────────────────────────────── */
function domBadge(a) {
  const st = a && a.domain_status;
  const msg = esc((a && a.domain_msg) || '');
  if (st === 'bound') return `<span class="badge ok" title="${msg || '已绑定到本 Worker'}">已绑定</span>`;
  if (st === 'error') return `<span class="badge err" title="${msg}">绑定失败</span>`;
  if (st === 'unsupported') return `<span class="badge gray" title="未配置 CF_API_TOKEN，需手动绑定">手动绑定</span>`;
  return `<span class="badge gray" title="尚未把该域名绑定到本 Worker">未绑定</span>`;
}

/* ── 视图：登录 ───────────────────────────────────── */
function viewLogin() {
  const userSide = state.surface === 'user';
  const other = userSide ? state.hosts.admin_host : state.hosts.user_host;
  const tip = other
    ? `<p class="sub" style="margin-top:14px;font-size:12px">${userSide ? '管理员请访问' : '开发人员和普通用户请访问'} <b>${esc(other)}</b></p>`
    : '';
  return `<div class="login-wrap"><div class="login-card">
    <div class="brand-dot">A</div>
    <h1>${staging ? '测试环境 · ' : ''}${userSide ? '用户中心' : 'App 管理后台'}</h1>
    <p class="sub">${userSide ? '登录以查看与管理分配给你的 App' : '登录以管理 App、接口配置与请求日志'}</p>
    <form id="login-form">
      <div class="field"><label>用户名</label><input id="lg-user" type="text" autocomplete="username" placeholder="请输入用户名" /></div>
      <div class="field"><label>密码</label><input id="lg-pass" type="password" autocomplete="current-password" placeholder="请输入密码" /></div>
      <button class="btn pri btn-block" type="submit" id="lg-btn" style="margin-top:8px">登 录</button>
    </form>
    ${tip}
  </div></div>`;
}

/* ── 视图：App 列表 ───────────────────────────────── */
/* ── App 列表：搜索（App 名称 / AppID / Bundle ID） ── */
function appsPath(q = state.appsQuery) {
  const kw = String(q || '').trim();
  return '/apps' + (kw ? '?q=' + encodeURIComponent(kw) : '');
}

function appsCountHtml() {
  const q = state.appsQuery.trim();
  return q
    ? `匹配 <b>${state.apps.length}</b> 个 App`
    : `共 ${state.apps.length} 个 App${isAdmin() ? '' : '（由管理员分配）'}`;
}

function appRowsHtml() {
  return state.apps
    .map((a) => {
      const st =
        a.status === 'online'
          ? `<span class="badge ok">在架</span>`
          : a.status === 'offline'
            ? `<span class="badge err">已下架</span>`
            : `<span class="badge gray">未检测</span>`;
      const epCount = a.endpoint_count || 0;
      // A/B 面开关：普通用户也可以切（它决定所有客户端拿到哪一面）
      const canToggle = epCount > 0;
      const abTip = epCount > 0 ? '切换 A/B 面' : '尚未配置接口，配置接口后才能切换';
      return `<tr>
      <td>
        <div style="font-weight:600${isAdmin() ? '' : ';cursor:pointer'}"${
          isAdmin() ? '' : ` data-act="edit-b" data-id="${a.id}" title="点这里直接改 B 面返回"`
        }>${esc(a.name)}</div>
        <div class="mono muted" style="font-size:11.5px;margin-top:2px">${esc(a.appid)}</div>
      </td>
      <td class="mono dim">${esc(a.bundle_id || '—')}</td>
      ${isAdmin() ? `<td class="mono dim">${esc(a.domain)}<div style="margin-top:3px">${domBadge(a)}</div></td>` : ''}
      <td>
        <div class="switch-row">
          <label class="switch" title="${abTip}"><input type="checkbox" data-act="toggle-ab" data-id="${a.id}"${a.ab_enabled ? ' checked' : ''}${canToggle ? '' : ' disabled'} /><span class="sl"></span></label>
          <span class="badge ${a.ab_enabled ? 'warn' : 'gray'}">${a.ab_enabled ? 'B 面' : 'A 面'}</span>
          ${epCount === 0 ? '<span class="muted" style="font-size:11px">无接口</span>' : ''}
        </div>
      </td>
      <td>
        <div class="switch-row" style="gap:8px">
          ${st}
          <button class="btn sm ghost" data-act="check-app" data-id="${a.id}" title="立即重新检测上架状态">检测</button>
        </div>
        ${isAdmin() && a.check_msg ? `<div class="muted" style="font-size:11px;margin-top:4px;max-width:230px">${esc(a.check_msg)}</div>` : ''}
      </td>
      <td class="nowrap dim">${fmtTime(a.updated_at)}</td>
      <td>
        <div class="acts">
          ${isAdmin() ? `<button class="btn sm" data-act="open-logs" data-id="${a.id}">请求 <span class="badge gray" style="padding:0 6px">${a.log_count}</span></button>` : ''}
          <button class="btn sm pri" data-act="edit-b" data-id="${a.id}" title="不跳页，直接改这个 App 的 B 面返回数据">改 B 面</button>
          ${canConfigure() ? `<button class="btn sm" data-act="open-app" data-id="${a.id}">详情</button>` : ''}
          ${isAdmin() ? `<button class="btn sm danger" data-act="del-app" data-id="${a.id}">删除</button>` : ''}
        </div>
      </td>
    </tr>`;
    })
    .join('');
}

function appsBodyHtml() {
  if (!state.apps.length) {
    const q = state.appsQuery.trim();
    return q
      ? `<div class="empty"><div class="big">🔍</div>没有匹配「${esc(q)}」的 App<div class="hint">可以试试 App 名称、AppID 或 Bundle ID 的一部分</div></div>`
      : `<div class="empty"><div class="big">▦</div>还没有 App${isAdmin() ? '，点击右上角「创建 App」开始' : '，请联系管理员分配'}</div>`;
  }
  return `<div class="table-wrap"><table>
      <thead><tr>
        <th>App 名称 / AppID</th><th>Bundle ID</th>${isAdmin() ? '<th>域名</th>' : ''}<th>A/B 面</th><th>是否下架</th><th>更新时间</th><th>操作</th>
      </tr></thead>
      <tbody>${appRowsHtml()}</tbody>
    </table></div>`;
}

function viewApps() {
  const q = state.appsQuery.trim();
  return `
  <div class="page-head">
    <div>
      <h2>${isAdmin() ? 'App 管理' : '我的 App'}</h2>
      <div class="sub" id="apps-total">${appsCountHtml()}</div>
    </div>
    ${isAdmin() && state.bind.configured ? `<button class="btn" data-act="rebind-all" title="把没绑定的 App 域名一次性绑到本 Worker">补绑未绑定域名</button>` : ''}
    ${isAdmin() ? `<button class="btn pri" data-act="new-app">+ 创建 App</button>` : ''}
  </div>
  <div class="card">
    <div class="toolbar">
      <div class="search${q ? ' on' : ''}">
        <span class="search-ico">⌕</span>
        <input id="app-search" type="text" value="${esc(q)}" autocomplete="off" spellcheck="false"
          placeholder="搜索 App 名称 / AppID / Bundle ID" aria-label="搜索 App" />
        <button class="search-clear" data-act="clear-search" title="清空搜索"${q ? '' : ' hidden'}>×</button>
      </div>
    </div>
    <div id="apps-body">${appsBodyHtml()}</div>
  </div>`;
}

/** 只刷新列表区域，保留搜索框焦点与光标位置 */
async function runAppSearch() {
  const body = document.getElementById('apps-body');
  if (!body) return;
  const seq = ++searchSequence;
  const q = state.appsQuery.trim();
  const current = () => seq === searchSequence && body === document.getElementById('apps-body') && q === state.appsQuery.trim();
  try {
    const r = await api(appsPath(q));
    if (!current()) return;
    state.apps = r.apps || [];
  } catch (e) {
    if (current()) toast(e.message || '搜索失败', 'err');
    return;
  }
  body.innerHTML = appsBodyHtml();
  const total = document.getElementById('apps-total');
  if (total) total.innerHTML = appsCountHtml();
  const box = document.querySelector('.search');
  if (box) box.classList.toggle('on', !!q);
  const clearBtn = document.querySelector('.search-clear');
  if (clearBtn) clearBtn.hidden = !q;
}

/* ── 视图：App 详情 ───────────────────────────────── */
function viewAppDetail() {
  const a = state.app;
  if (!a) return '<div class="empty">App 不存在</div>';
  const configure = canConfigure();
  const prefix = location.origin + '/i/' + a.appid + '/';
  // 接口地址优先展示 App 自己的自定义域名（而不是后台的 入口域名）
  const customPrefix = configure && a.domain ? 'https://' + a.domain + '/' : '';
  const domainReady = configure && !!a.domain && a.domain_status === 'bound';

  const rows = state.endpoints
    .map((e) => {
      const editable = !!e.user_editable;
      const fallbackUrl = prefix + e.name;
      const fullUrl = customPrefix ? customPrefix + e.name : fallbackUrl;
      const enc = `<span class="badge info">${String(e.encrypt_type || '').toUpperCase()}</span>`;
      const rl = [];
      if (e.ip_restrict_enabled) rl.push('IP');
      if (e.region_restrict_enabled) rl.push('地区');
      const restrictCell = rl.length
        ? rl.map((x) => `<span class="badge err">${x}</span>`).join(' ')
        : `<span class="badge gray">未限制</span>`;
      const abCell = e.has_response_b
        ? `<span class="badge ok" title="已配置 B 面返回">A / B</span>`
        : `<span class="badge gray" title="仅配置了 A 面返回">仅 A 面</span>`;
      return `<tr>
        <td>
          <div class="mono" style="font-weight:600">/${esc(e.name)}</div>
          ${
            configure
              ? `<div class="ep-url mono" data-act="copy" data-copy="${esc(fullUrl)}" title="点击复制：${esc(fullUrl)}">${esc(fullUrl)}</div>`
              : ''
          }
          <div class="muted" style="font-size:11.5px;margin-top:2px">${e.params.length} 个参数${
            configure && a.domain && !domainReady ? ' · <span class="muted">域名还没绑定，暂用备用链接</span>' : ''
          }</div>
          ${
            configure && a.domain && !domainReady
              ? `<div class="ep-fallback mono" data-act="copy" data-copy="${esc(fallbackUrl)}" title="点击复制备用链接">备用 ${esc(fallbackUrl)}</div>`
              : ''
          }
        </td>
        <td><span class="badge ${e.method === 'POST' ? 'warn' : 'ok'}">${esc(e.method)}</span></td>
        ${configure ? `<td>${e.encrypt_enabled ? enc : '<span class="badge gray">明文</span>'}</td>` : ''}
        <td>${abCell}</td>
        <td>${restrictCell}</td>
        <td class="nowrap dim">${fmtTime(e.updated_at)}</td>
        <td>
          <div class="acts">
            ${
              editable
                ? `<button class="btn sm" data-act="edit-ep" data-id="${e.id}" title="${configure ? '编辑接口' : '只可编辑 B 面返回数据'}">${configure ? '编辑' : '编辑 B 面'}</button>`
                : `<span class="badge gray" title="该接口已加密，管理员或开发人员可修改">只读</span>`
            }
            ${configure && e.encrypt_enabled ? `<button class="btn sm ghost" data-act="show-key" data-id="${e.id}">密钥</button>` : ''}
            ${configure ? `<button class="btn sm ghost" data-act="preview-ep" data-id="${e.id}">预览</button>` : ''}
            ${configure ? `<button class="btn sm danger" data-act="del-ep" data-id="${e.id}">删除</button>` : ''}
          </div>
        </td>
      </tr>`;
    })
    .join('');

  return `
  <div class="page-head">
    <div>
      <div class="sub" style="margin-bottom:4px"><a href="#/apps">← 返回 App 列表</a></div>
      <h2>${esc(a.name)}</h2>
      <div class="sub">${esc(a.appid)}${configure && a.domain ? ' · ' + esc(a.domain) : ''} · ${a.ab_side} 面</div>
    </div>
    <div class="acts">
      ${isAdmin() ? `<button class="btn" data-act="edit-app" data-id="${a.id}">编辑 App</button>` : ''}
      ${configure ? `<button class="btn pri" data-act="new-ep">+ 添加接口</button>` : ''}
    </div>
  </div>

  <div class="card"><div class="card-body">
    <div class="info-grid">
      <div class="info-item"><div class="k">App 名称</div><div class="v">${esc(a.name)}</div></div>
      <div class="info-item"><div class="k">AppID</div><div class="v mono">${esc(a.appid)}</div></div>
      <div class="info-item"><div class="k">Bundle ID</div><div class="v mono">${esc(a.bundle_id || '—')}</div></div>
      ${configure ? `<div class="info-item"><div class="k">域名</div><div class="v mono">${esc(a.domain)}</div></div>` : ''}
      <div class="info-item"><div class="k">App Store 检测地区</div><div class="v mono">${
        a.check_regions ? esc(String(a.check_regions).toUpperCase()) : '跟随系统设置'
      }</div></div>
      <div class="info-item"><div class="k">上架状态</div><div class="v">${
        a.status === 'online' ? '<span class="badge ok">在架</span>' : a.status === 'offline' ? '<span class="badge err">已下架</span>' : '<span class="badge gray">未检测</span>'
      }</div></div>
      <div class="info-item"><div class="k">A/B 面</div><div class="v" id="ab-info">${a.ab_side} 面${a.ab_enabled ? '（已开启 B 面）' : '（默认 A 面）'}</div></div>
      ${configure ? `<div class="info-item"><div class="k">接口调用前缀</div><div class="v mono" style="font-size:12px">${esc(prefix)}<span class="copy-inline" data-act="copy" data-copy="${esc(prefix)}">复制</span></div></div>` : ''}
      ${configure ? `<div class="info-item"><div class="k">自定义域名调用</div><div class="v mono" style="font-size:12px">https://${esc(a.domain)}/&lt;接口名&gt;</div></div>` : ''}
    </div>
  </div></div>

  ${
    isAdmin()
      ? `<div class="card"><div class="card-body">
    <div class="section-title">自定义域名绑定</div>
    <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;margin:10px 0 8px">
      <span class="mono" style="font-size:13px">https://${esc(a.domain)}/&lt;接口名&gt;</span>
      <span class="copy-inline" data-act="copy" data-copy="https://${esc(a.domain)}/">复制</span>
      ${domBadge(a)}
    </div>
    ${(() => {
      const st = a.domain_status;
      const msg = a.domain_msg || '';
      if (st === 'error' && msg) return `<div class="hint" style="color:var(--err,#f87171)">${esc(msg)}</div>`;
      if (st === 'bound') return `<div class="hint">${esc(msg || '域名已绑定，Cloudflare 证书生效后即可用 https://' + a.domain + '/<接口名> 直接调用。')}</div>`;
      if (!state.bind.configured || st === 'unsupported')
        return `<div class="hint">服务器未配置 <code>CF_API_TOKEN</code>，无法自动绑定。在项目目录跑一次 <code class="mono">./set-cf-token.sh</code> 即可（令牌权限：Workers Scripts:Edit、Zone:Read、Workers Routes:Edit）。</div>`;
      return `<div class="hint">把该域名绑定到本 Worker 后，即可用自定义域名直连接口。</div>`;
    })()}
    <div class="acts" style="margin-top:10px">
      <button class="btn sm pri" data-act="bind-domain" data-id="${a.id}">${a.domain_status === 'bound' ? '重新绑定' : '绑定域名'}</button>
      <button class="btn sm ghost" data-act="check-domain" data-id="${a.id}">查询状态</button>
      ${a.domain_status === 'bound' ? `<button class="btn sm danger" data-act="unbind-domain" data-id="${a.id}">解绑</button>` : ''}
    </div>
  </div></div>`
      : ''
  }

  <div class="card">
    <div class="card-head"><h3>接口列表</h3><span class="muted">${state.endpoints.length} 个接口</span></div>
    ${
      state.endpoints.length
        ? `<div class="table-wrap"><table>
            <thead><tr><th>接口名</th><th>方法</th>${configure ? '<th>返回值加密</th>' : ''}<th>A/B 面</th><th>访问限制</th><th>更新时间</th><th>操作</th></tr></thead>
            <tbody>${rows}</tbody>
          </table></div>`
        : `<div class="empty"><div class="big">⌗</div>还没有配置接口${configure ? '，点击「添加接口」创建第一个' : ''}</div>`
    }
  </div>`;
}

/* ── 视图：请求日志 ───────────────────────────────── */
// 新请求保存 Cloudflare 报告的 AS 组织，历史日志仅回退到已核实的 ASN。
const knownNetworks = new Map([['714', 'Apple'], ['151338', 'POLONETWORK LIMITED']]);
function validIPv6(ip) {
  try { return !!new URL('http://[' + ip + ']/').hostname; }
  catch { return false; }
}

function logNetwork(log) {
  const number = String(log.asn ?? '').trim().replace(/^AS/i, '');
  const reported = String(log.as_organization || '').trim();
  const organization = reported || knownNetworks.get(number) || '';
  const ip = String(log.ip || '').trim();
  let family = '';
  if (ip && ip !== '0.0.0.0') {
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(ip) && ip.split('.').every(n => Number(n) <= 255)) family = 'IPv4';
    else if (ip.includes(':') && /^[a-f\d:.]+$/i.test(ip) && validIPv6(ip)) family = 'IPv6';
  }
  return { number, organization, family };
}

function parseLogUA(ua) {
  const text = String(ua || '').trim();
  const product = text.match(/^([^/]+?)\/([^\s()]+)(?:\s|$)/);
  const framework = text.match(/(?:^|\s)(CFNetwork|okhttp|Alamofire|Cronet)\/([^\s()]+)/i);
  const kernel = text.match(/(?:^|\s)(Darwin)\/([^\s()]+)/i);
  const browser = text.match(/(?:^|\s)(Edg|OPR)\/([\d.]+)/i)
    || text.match(/(?:^|\s)(Firefox|FxiOS|CriOS|Chrome)\/([\d.]+)/i)
    || text.match(/\b(Version)\/([\d.]+).*Safari\//);
  const client = browser || product;
  const aliases = new Map([['Edg', 'Edge'], ['OPR', 'Opera'], ['CriOS', 'Chrome'], ['FxiOS', 'Firefox'], ['Version', 'Safari']]);
  const named = client && !/^(Mozilla|CFNetwork|Darwin|okhttp|Alamofire|Cronet)$/i.test(client[1]);
  return {
    name: named ? (browser && aliases.get(client[1]) || client[1]) : '',
    version: named ? client[2] : '',
    framework: framework ? framework[1] + ' ' + framework[2] : '',
    kernel: kernel ? kernel[1] + ' ' + kernel[2] : '',
  };
}

/** 请求详情：把 UA 等长字段完整展示出来（表格里放不下） */
function openLogDetail(id) {
  const l = state.logs.rows.find((r) => Number(r.id) === Number(id));
  if (!l) return;
  const ua = l.ua || '—';
  const geo = [l.country, l.region, l.city].filter(Boolean).map((x) => esc(x)).join(' · ') || '—';
  const { number, organization, family } = logNetwork(l);
  const client = parseLogUA(l.ua);
  const net = [l.colo ? `机房 ${esc(l.colo)}` : '', number ? `AS${esc(number)}` : ''].filter(Boolean).join(' · ') || '—';
  const row = (k, v) => `<div class="ld-row"><span class="ld-k">${k}</span><span class="ld-v">${v}</span></div>`;
  openModal(
    `${modalTitle('请求详情')}
    <div class="modal-body">
      <div class="logdetail">
        ${row('时间', esc(fmtTime(l.created_at, true)))}
        ${row('接口', `<span class="mono">/${esc(l.endpoint_name || '')}</span>`)}
        ${row('方法', `<span class="badge ${l.method === 'POST' ? 'warn' : 'gray'}">${esc(l.method || '—')}</span>`)}
        ${row('状态', `<span class="badge ${l.blocked ? 'err' : 'ok'}">${esc(l.status_code)}</span>${l.blocked ? ' <span class="dim" style="font-size:11.5px">被拒</span>' : ''}`)}
        ${row('A/B 面', `<span class="badge ${l.ab_side === 'B' ? 'warn' : 'gray'}">${esc(l.ab_side || 'A')} 面</span>`)}
        ${row('来源 IP', `<span class="mono">${esc(l.ip || '—')}</span>`)}
        ${row('IP 类型', family || '—')}
        ${row('国家 / 地区 / 城市', geo)}
        ${organization ? row('网络归属 / 运营商', `<span class="log-org">${esc(organization)}</span>`) : row('运营商', '未记录')}
        ${row('机房 / ASN', net)}
        ${row('路径', `<span class="mono" style="word-break:break-all">${esc(l.path || '—')}</span>`)}
      </div>
      <div class="field" style="margin-top:16px">
        <div class="logdetail">
          ${row('客户端名称', esc(client.name || '—'))}
          ${row('客户端版本', esc(client.version || '—'))}
          ${row('网络框架', esc(client.framework || '—'))}
          ${row('系统内核', esc(client.kernel || '—'))}
        </div>
      </div>
      <div class="field">
        <label>User-Agent（记录 · ${String(ua).length} 字符）</label>
        <div class="ua-full mono">${esc(ua)}</div>
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn" data-act="copy" data-copy="${esc(ua)}">复制 UA</button>
      <button class="btn pri" data-act="close-modal">关闭</button>
    </div>`,
    '',
  );
}

function viewLogs() {
  const a = state.app;
  const { rows, total, page, limit, keep } = state.logs;
  const keepText = keep > 0 ? `自动保留最近 ${keep} 条` : '未设上限（不自动清理）';
  const scopeText = state.logs.log_mode === 'all' ? '记录全部请求' : '只记自定义域名的接口调用';
  const body = rows
    .map(
      (l) => {
        const { organization, family } = logNetwork(l);
        const client = parseLogUA(l.ua);
        return `<tr>
      <td class="nowrap dim mono" style="font-size:11.5px">${fmtTime(l.created_at, true)}</td>
      <td class="log-ip"><span class="mono">${esc(l.ip || '—')}</span>
        <div class="log-network">${family ? `<span class="badge gray">${family}</span>` : ''}
          ${organization ? `<span class="log-org" title="${esc(organization)}">${esc(organization)}</span>` : ''}</div></td>
      <td>${l.country ? `<span class="badge info">${esc(l.country)}</span>` : '<span class="muted">—</span>'}
          ${l.region ? `<span class="dim" style="font-size:11.5px">${esc(l.region)}</span>` : ''}
          ${l.city ? `<span class="dim" style="font-size:11.5px"> ${esc(l.city)}</span>` : ''}</td>
      <td class="mono dim">${esc(l.endpoint_name || '/')}</td>
      <td><span class="badge ${l.method === 'POST' ? 'warn' : 'gray'}">${esc(l.method)}</span></td>
      <td><span class="badge ${l.ab_side === 'B' ? 'warn' : 'gray'}">${esc(l.ab_side || 'A')} 面</span></td>
      <td>${l.blocked ? `<span class="badge err">${l.status_code}</span>` : `<span class="badge ok">${l.status_code}</span>`}</td>
      <td class="ua-cell" data-act="log-detail" data-id="${l.id}" title="${esc(l.ua || '')}">
        ${client.name ? `<strong>${esc(client.name)} ${esc(client.version)}</strong>` : ''}
        <span class="ua-text dim">${esc(l.ua || '—')}</span>
        <span class="ua-more">${String(l.ua || '').length > 30 ? '查看全文' : '详情'}</span>
      </td>
    </tr>`;
      },
    )
    .join('');

  const pages = Math.max(1, Math.ceil(total / limit) || 1);
  return `
  <div class="page-head">
    <div>
      <div class="sub" style="margin-bottom:4px"><a href="#/app/${a.id}">← 返回 ${esc(a.name)}</a></div>
      <h2>请求记录</h2>
      <div class="sub">${isAdmin() && a.domain ? esc(a.domain) + ' · ' : ''}共 ${total} 条请求 · ${scopeText} · ${keepText}${
        isAdmin() ? ' · <a href="#/settings">调整上限</a>' : ''
      }</div>
    </div>
    <div class="acts">
      <button class="btn" data-act="reload-logs" data-id="${a.id}">刷新</button>
      ${isAdmin() ? `<button class="btn danger" data-act="clear-logs" data-id="${a.id}">清空记录</button>` : ''}
    </div>
  </div>
  <div class="card">
    ${
      rows.length
        ? `<div class="table-wrap"><table>
          <thead><tr><th>时间</th><th>来源 IP</th><th>国家 / 地区 / 城市</th><th>接口</th><th>方法</th><th>A/B</th><th>状态</th><th>User-Agent</th></tr></thead>
          <tbody>${body}</tbody></table></div>
          <div class="pager"><span>第 ${page} / ${pages} 页</span>
            <span class="acts">
              <button class="btn sm" data-act="log-page" data-id="${a.id}" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>上一页</button>
              <button class="btn sm" data-act="log-page" data-id="${a.id}" data-page="${page + 1}" ${page >= pages ? 'disabled' : ''}>下一页</button>
            </span>
          </div>`
        : `<div class="empty"><div class="big">◷</div>暂无请求记录<br /><span class="muted" style="font-size:12px">${
            isAdmin()
              ? `调用 <span class="mono">${esc((a.domain ? 'https://' + a.domain + '/' : location.origin + '/i/' + a.appid + '/') + '&lt;接口名&gt;')}</span> 后会实时记录来源 IP 与地理位置`
              : '有客户端调用该 App 的接口后，这里会实时记录来源 IP 与地理位置'
          }</span></div>`
    }
  </div>`;
}

/* ── 视图：系统设置 ───────────────────────────────── */
const REGION_PRESETS = [
  ['us', '美国'],
  ['cn', '中国大陆'],
  ['hk', '香港'],
  ['tw', '台湾'],
  ['jp', '日本'],
  ['kr', '韩国'],
  ['sg', '新加坡'],
  ['gb', '英国'],
  ['de', '德国'],
  ['fr', '法国'],
  ['ca', '加拿大'],
  ['au', '澳大利亚'],
];

function fmtChars(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} 字符`;
  if (v < 1048576) return `${(v / 1024).toFixed(1)} K 字符`;
  return `${(v / 1048576).toFixed(2)} M 字符`;
}

function viewSettings() {
  const s = state.settings || {};
  const keep = Number(s.log_keep ?? 100);
  const regions = (s.check_regions || []).map((x) => String(x).toLowerCase());
  const total = Number(s.log_total) || 0;
  const upper = (x) => String(x || '').toUpperCase();

  const chips = REGION_PRESETS.map(([code, label]) => {
    const on = regions.includes(code);
    return `<label class="chk${on ? ' on' : ''}">
      <input type="checkbox" data-act="region-chip" data-code="${code}"${on ? ' checked' : ''} />
      <span>${label} <span class="mono muted">${code.toUpperCase()}</span></span>
    </label>`;
  }).join('');

  const appRows = (s.log_apps || [])
    .map((a) => {
      const over = keep > 0 && a.count > keep;
      return `<tr>
        <td>${esc(a.name)}</td>
        <td><span class="badge ${over ? 'warn' : 'gray'}">${a.count} 条</span></td>
        <td class="mono dim">${fmtChars(a.chars)}</td>
      </tr>`;
    })
    .join('');

  const overrides = (s.check_regions_overrides || [])
    .map((a) => `${esc(a.name)}：${esc((a.regions || []).map(upper).join('/'))}`)
    .join('　');

  return `
  <div class="page-head">
    <div>
      <h2>系统设置</h2>
      <div class="sub">请求日志保留上限 · App Store 检测地区</div>
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h3>请求日志自动清理</h3>
      <span class="muted">当前共 ${total} 条 / ${fmtChars(s.log_chars)}</span>
    </div>
    <div class="card-body">
      <div class="row2">
        <div class="field">
          <label>每个 App 最多保留多少条</label>
          <input id="st-log-keep" type="number" min="0" step="10" value="${keep}" />
          <div class="hint">超出后自动删除最旧的记录：写日志时每 10 条（或隔 5 分钟）自清一次，另外每 6 小时的定时任务兜底。填 <span class="mono">0</span> 表示不自动清理。范围 ${s.log_keep_min || 10}~${s.log_keep_max || 100000}，默认 ${s.log_keep_default || 100}。</div>
        </div>
        <div class="field">
          <label>记录范围</label>
          <select id="st-log-mode">
            <option value="domain"${(s.log_mode || 'domain') === 'domain' ? ' selected' : ''}>只记录自定义域名的接口调用（推荐）</option>
            <option value="all"${s.log_mode === 'all' ? ' selected' : ''}>全部请求（含 /i/ 路径与「接口不存在」的 404）</option>
          </select>
          <div class="hint">默认只记 <span class="mono">https://&lt;App 域名&gt;/&lt;接口名&gt;</span> 的调用；用 <span class="mono">/i/&lt;appid&gt;/&lt;接口名&gt;</span> 访问、以及任何「接口不存在」的 404 都不落库。</div>
        </div>
        <div class="field">
          <label>存储占用</label>
          <div class="info-item">
            <div class="k">日志条数 / 粗算字符量</div>
            <div class="v">${total} 条 · ${fmtChars(s.log_chars)}</div>
          </div>
          <div class="hint">D1 免费额度 5 GB。一条日志（时间、接口、路径、IP、地区、UA 等）通常 300~600 字节，上限 ${keep > 0 ? `设成 ${keep}` : '不限制'} 时${keep > 0 ? `单个 App 长期占用约 ${(keep * 0.6 / 1024).toFixed(1)} KB` : '会随请求量持续增长'}。</div>
        </div>
      </div>
      <div class="acts">
        <button class="btn pri" data-act="save-settings">保存设置</button>
        <button class="btn" data-act="trim-logs">立即按上限清理</button>
      </div>
      ${
        appRows
          ? `<div class="table-wrap" style="margin-top:16px"><table>
              <thead><tr><th>App</th><th>日志条数</th><th>占用</th></tr></thead>
              <tbody>${appRows}</tbody></table></div>`
          : ''
      }
    </div>
  </div>

  <div class="card">
    <div class="card-head"><h3>App Store 检测地区</h3>
      <span class="muted">当前：${esc(regions.map(upper).join(' / ') || '—')}</span>
    </div>
    <div class="card-body">
      <div class="hint" style="margin-top:0;margin-bottom:12px">
        自动检测上下架时逐区查询 iTunes Lookup（默认 ${esc((s.check_regions_default || ['us','cn','hk','tw','jp']).map(upper).join(' / '))}）。
        地区越少越快；查询失败时，检测结果里会写明每个区的真实原因（HTTP 状态 / 超时 / 网络错误）。
      </div>
      <div class="chk-list" id="st-regions-chips">${chips}</div>
      <div class="field" style="margin-top:14px">
        <label>地区代码（逗号分隔，两位字母）</label>
        <input id="st-regions-text" type="text" value="${esc(regions.join(','))}" placeholder="us,cn,hk,tw,jp" />
        <div class="hint">最多 ${s.check_regions_max || 20} 个，用 ISO 两位国家/地区代码；预设之外也能填，如 <span class="mono">my,th,vn</span>。单个 App 可以在「编辑 App」里单独覆盖。</div>
      </div>
      <div class="field" style="margin-top:14px">
        <label>查询中转（可选，用于绕开 Apple 对 Cloudflare 出口 IP 的限流）</label>
        <input id="st-proxy" type="text" value="${esc(s.appstore_proxy || '')}" placeholder="留空＝直连；例如 https://relay.example.com/?url={url}" />
        <div class="hint">Cloudflare 的出口 IP 常被 iTunes 直接返回 <span class="mono">HTTP 403</span>，这时检测结果里会写明「查询失败」。填一个自己的中转即可绕开：中转用 <span class="mono">{url}</span> 占位符接收目标地址（不写占位符则按前缀拼接），返回 Apple 的原始 JSON。</div>
      </div>
      <div class="acts">
        <button class="btn pri" data-act="save-settings">保存设置</button>
        <button class="btn" data-act="test-lookup" title="用已知在架的 App 试一次查询，验证直连/中转是否通">测试查询连通性</button>
        ${overrides ? `<span class="dim" style="font-size:12px;align-self:center">已单独设置：${overrides}</span>` : ''}
      </div>
    </div>
  </div>`;
}

/* ── 视图：用户管理 ───────────────────────────────── */
function viewUsers() {
  const rows = state.users
    .map(
      (u) => `<tr>
      <td><div style="font-weight:600">${esc(u.username)}</div>${u.remark ? `<div class="muted" style="font-size:11.5px">${esc(u.remark)}</div>` : ''}</td>
      <td><span class="badge ${u.role === 'admin' ? 'info' : 'gray'}">${roleLabel(u.role)}</span></td>
      <td>${u.status === 'active' ? '<span class="badge ok">正常</span>' : '<span class="badge err">已禁用</span>'}</td>
      <td><span class="badge gray">${u.role === 'admin' ? '全部' : u.app_count + ' 个'}</span></td>
      <td class="nowrap dim">${fmtTime(u.created_at)}</td>
      <td><div class="acts">
        <button class="btn sm" data-act="edit-user" data-id="${u.id}">编辑</button>
        ${u.role !== 'admin' ? `<button class="btn sm pri" data-act="assign-apps" data-id="${u.id}">分配 App</button>` : ''}
        ${u.role !== 'admin' ? `<button class="btn sm danger" data-act="del-user" data-id="${u.id}">删除</button>` : ''}
      </div></td>
    </tr>`,
    )
    .join('');

  return `
  <div class="page-head">
    <div><h2>用户管理</h2><div class="sub">共 ${state.users.length} 个账号</div></div>
    <button class="btn pri" data-act="new-user">+ 创建用户</button>
  </div>
  <div class="card">
    <div class="table-wrap"><table>
      <thead><tr><th>用户名</th><th>角色</th><th>状态</th><th>已分配 App</th><th>创建时间</th><th>操作</th></tr></thead>
      <tbody>${rows}</tbody>
    </table></div>
  </div>`;
}

/* ── 弹窗内容 ─────────────────────────────────────── */
function modalTitle(t) {
  return `<div class="modal-head"><h3>${esc(t)}</h3><button class="x-btn" data-act="close-modal">×</button></div>`;
}

function openAppModal(app) {
  const isEdit = !!app;
  openModal(`
    ${modalTitle(isEdit ? '编辑 App' : '创建 App')}
    <div class="modal-body">
      <div class="field"><label>App 名称 <span class="req">*</span></label><input id="fm-app-name" type="text" value="${esc(app?.name || '')}" placeholder="例如：My Demo App" /></div>
      <div class="row2">
        <div class="field"><label>AppID <span class="req">*</span></label><input id="fm-app-appid" type="text" value="${esc(app?.appid || '')}" placeholder="例如：app_demo_001" ${isEdit ? 'disabled' : ''} /></div>
        <div class="field"><label>Bundle ID</label><input id="fm-app-bundle" type="text" value="${esc(app?.bundle_id || '')}" placeholder="例如：com.example.demo" /></div>
      </div>
      <div class="field"><label>域名 <span class="req">*</span></label><input id="fm-app-domain" type="text" value="${esc(app?.domain || '')}" placeholder="例如：api.example.com" />
        <div class="hint">用于请求归因与自定义域名调用：https://&lt;域名&gt;/&lt;接口名&gt;${
          state.bind.configured
            ? '（保存时自动绑定到本 Worker）'
            : '（服务器未配置 CF_API_TOKEN，需在 Cloudflare 控制台手动绑定）'
        }</div>
      </div>
      <div class="field"><label>App Store 检测地区（留空＝跟随系统设置）</label>
        <input id="fm-app-regions" type="text" value="${esc(app?.check_regions || '')}" placeholder="us,hk,jp" />
        <div class="hint">两位地区代码，逗号分隔；留空则使用「系统设置 → App Store 检测地区」里的配置（默认 US/CN/HK/TW/JP）。</div>
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn" data-act="close-modal">取消</button>
      <button class="btn pri" data-act="save-app" data-id="${app?.id || ''}">${isEdit ? '保存' : '创建'}</button>
    </div>`);
}

/* ── 「改 B 面」：列表页直接弹窗编辑，不用进详情/接口配置页 ── */
function quickBSnapshot() {
  return JSON.stringify([document.getElementById('qb-code').value, collectKv('qb-resp')]);
}

function quickBFill(ep) {
  const code = document.getElementById('qb-code');
  if (code) code.value = ep.response_b_code || '200';
  buildKvEditor('qb-resp', ep.response_b || {});
  try {
    quickB.snap = quickBSnapshot();
  } catch {
    quickB.snap = '';
  }
}

function quickBDirty() {
  if (!document.getElementById('qb-resp')) return false;
  try {
    return quickBSnapshot() !== quickB.snap;
  } catch {
    return true; // 填了非法数字/JSON 也算改过
  }
}

async function openQuickB(appId) {
  let r;
  try {
    r = await api('/apps/' + appId);
  } catch (e) {
    toast(e.message || '加载失败', 'err');
    return;
  }
  const eps = (r.endpoints || []).filter((e) => e.user_editable !== false);
  if (!eps.length) {
    toast('该 App 还没有配置接口', 'err');
    return;
  }
  const app = r.app || { id: appId, name: '' };
  quickB.appId = app.id;
  quickB.eps = eps;
  quickB.idx = 0;
  const ep = eps[0];
  openModal(
    `${modalTitle('改 B 面返回 · ' + (app.name || ''))}
    <div class="modal-body">
      <div class="switch-row" style="margin-bottom:14px;gap:10px">
        <label class="switch" title="控制所有客户端拿到哪一面"><input type="checkbox" id="qb-ab"${app.ab_enabled ? ' checked' : ''} /><span class="sl"></span></label>
        <span class="lbl">A/B 面：<b id="qb-ab-badge">${app.ab_enabled ? 'B 面' : 'A 面'}</b>
          <span class="muted" style="font-size:12px">（关＝全部返回 A 面；开＝满足访问限制时返回 B 面）</span></span>
      </div>
      ${
        eps.length > 1
          ? `<div class="field"><label>接口（共 ${eps.length} 个，可切换）</label>
              <select id="qb-ep">${eps
                .map(
                  (e, i) =>
                    `<option value="${i}">/${esc(e.name)} · ${esc(e.method)}${e.has_response_b ? '' : ' · 未配置 B 面'}</option>`,
                )
                .join('')}</select></div>`
          : `<div class="hint" style="margin-bottom:12px">接口：<span class="mono">/${esc(ep.name)}</span> · ${esc(ep.method)}</div>`
      }
      <div class="section">
        <div class="section-title">
          <span>B 面返回</span>
          <span class="acts">
            <button class="btn sm ghost" data-act="qb-copy-a">复制 A 面</button>
            <button class="btn sm ghost" data-act="kv-add" data-target="qb-resp">+ 添加字段</button>
          </span>
        </div>
        <div class="hint" style="margin-bottom:10px">留空表示未配置 B 面，此时即使 App 开了 B 面也会返回 A 面。保存后对客户端立即生效。</div>
        <div class="field"><label>返回 code</label><input id="qb-code" type="text" value="${esc(ep.response_b_code || '200')}" style="max-width:200px" /></div>
        <div id="qb-resp"></div>
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn" data-act="close-modal">取消</button>
      <button class="btn pri" data-act="qb-save">保存 B 面</button>
    </div>`,
    'wide',
  );
  quickBFill(ep);
}

function restrictionSectionHtml(ep) {
  return `      <div class="section">
        <div class="section-title">访问限制（每项独立控制）</div>
        <div class="hint" style="margin-bottom:14px">
          以下条件只决定<b>是否返回 B 面</b>，不会拦截请求：<b>拒绝名单</b>命中 → 返回 A 面；
          <b>允许名单</b>非空且未命中 → 返回 A 面。只有 App 开启 B 面、且所有已启用限制项都满足时才返回 B 面，否则一律返回 A 面。
        </div>
        <div class="switch-row" style="margin-bottom:10px">
          <label class="switch"><input type="checkbox" id="fm-r-ip"${ep?.ip_restrict_enabled ? ' checked' : ''} /><span class="sl"></span></label>
          <span class="lbl">IP 限制（服务端根据请求源 IP 判定所在 Country Code）</span>
        </div>
        <div id="fm-r-ip-box" style="display:${ep?.ip_restrict_enabled ? 'block' : 'none'};padding-left:50px;margin-bottom:18px">
          <div class="row2">
            <div class="field"><label>允许的国家/地区（在名单内才走 B 面）</label>
              <input id="fm-ip-allow" type="text" value="${esc(ep?.ip_allow_list || '')}" placeholder="CN,HK,TW（留空=不限）" /></div>
            <div class="field"><label>拒绝的国家/地区（命中返回 A 面）</label>
              <input id="fm-ip-deny" type="text" value="${esc(ep?.ip_deny_list || '')}" placeholder="US,KP" /></div>
          </div>
          <div class="hint">服务端解析请求 IP 得到 Country Code（如 CN / US / HK），按 Country Code 比对；支持 <span class="mono">*</span> 通配。</div>
        </div>

        <div class="switch-row" style="margin-bottom:10px">
          <label class="switch"><input type="checkbox" id="fm-r-region"${ep?.region_restrict_enabled ? ' checked' : ''} /><span class="sl"></span></label>
          <span class="lbl">地区限制（读取 App 端上报的 Locale.current.regionCode）</span>
        </div>
        <div id="fm-r-region-box" style="display:${ep?.region_restrict_enabled ? 'block' : 'none'};padding-left:50px">
          <div class="field"><label>地区参数名</label>
            <input id="fm-region-param" type="text" value="${esc(ep?.region_param || 'region')}" placeholder="region" style="max-width:220px" />
            <div class="hint">iOS 端取 <span class="mono">Locale.current.regionCode</span> 后通过该参数上报；GET 走 query、POST 走 body，也支持请求头 <span class="mono">x-region</span></div>
          </div>
          <div class="row2">
            <div class="field"><label>允许的地区 regionCode（在名单内才走 B 面）</label>
              <input id="fm-region-allow" type="text" value="${esc(ep?.region_allow_list || '')}" placeholder="CN,HK,TW（留空=不限）" /></div>
            <div class="field"><label>拒绝的地区 regionCode（命中返回 A 面）</label>
              <input id="fm-region-deny" type="text" value="${esc(ep?.region_deny_list || '')}" placeholder="US,KR" /></div>
          </div>
        </div>
      </div>`;
}

let endpointDraft;
function endpointChanges(original, current) {
  const changes = Object.entries(current).filter(([key, value]) =>
    JSON.stringify(value) !== JSON.stringify(original[key]));
  if (!changes.length) throw new Error('没有修改需要保存');
  return Object.fromEntries(changes);
}

function openEndpointModal(ep) {
  const isEdit = !!ep;

  const method = ep?.method || 'GET';

  /* ── 普通用户：只能编辑 B 面返回数据（A 面只读） ── */
  if (!canConfigure()) {
    openModal(
      `${modalTitle('编辑 B 面返回 · /' + (ep?.name || ''))}
      <div class="modal-body">
        <div class="hint" style="margin-bottom:16px">
          你只能修改该接口的 <b>B 面返回数据</b>（App 开启 B 面后下发的内容），保存后立即同步到管理员后台。
          A 面、请求参数、访问限制与加密设置由管理员或开发人员维护，这里只读。
        </div>
        <div class="section">
          <div class="section-title"><span>B 面返回</span><button class="btn sm ghost" data-act="kv-add" data-target="fm-resp-b">+ 添加字段</button></div>
          <div class="hint" style="margin-bottom:10px">留空表示未配置 B 面，此时接口始终返回 A 面。</div>
          <div class="field"><label>返回 code</label><input id="fm-code-b" type="text" value="${esc(ep?.response_b_code || '200')}" style="max-width:200px" /></div>
          <div id="fm-resp-b"></div>
        </div>
        <div class="section">
          <div class="section-title">A 面返回（只读）</div>
          <div class="field"><label>返回 code</label><input type="text" value="${esc(ep?.response_code || '200')}" style="max-width:200px" readonly /></div>
          <div class="code-box">${esc(JSON.stringify(ep?.response || {}, null, 2))}</div>
        </div>
      </div>
      <div class="modal-foot">
        <button class="btn" data-act="close-modal">取消</button>
        <button class="btn pri" data-act="save-ep" data-id="${ep?.id || ''}">保存</button>
      </div>`,
      'wide',
    );
    buildKvEditor('fm-resp-b', ep?.response_b || {});
    endpointDraft = { ep, original: collectEndpointForm() };
    return;
  }

  /* ── 管理员和开发人员：完整配置 ── */
  openModal(
    `
    ${modalTitle(isEdit ? '编辑接口 · /' + ep.name : '添加接口')}
    <div class="modal-body">
      <div class="section">
        <div class="section-title">基础信息</div>
        <div class="row2">
          <div class="field"><label>接口名 <span class="req">*</span></label><input id="fm-name" type="text" value="${esc(ep?.name || '')}" placeholder="例如：config 或 user/info" />
            <div class="hint">${isEdit ? '修改后对外地址同步变更，旧地址立即失效' : '最终地址：/i/&lt;appid&gt;/&lt;接口名&gt;'}</div>
          </div>
          <div class="field"><label>请求类型</label>
            <select id="fm-method">
              <option value="GET"${method === 'GET' ? ' selected' : ''}>GET</option>
              <option value="POST"${method === 'POST' ? ' selected' : ''}>POST</option>
            </select>
          </div>
        </div>
      </div>

      <div class="section">
        <div class="section-title">加密设置</div>
        <div class="switch-row" style="margin-bottom:12px">
          <label class="switch"><input type="checkbox" id="fm-enc"${ep?.encrypt_enabled ? ' checked' : ''} /><span class="sl"></span></label>
          <span class="lbl" id="fm-enc-label">${
            method === 'POST'
              ? '开启加密（POST 参数解密 + 返回值 data 加密）'
              : '开启加密（仅返回值 data 加密）'
          }</span>
        </div>
        <div id="fm-enc-box" style="display:${ep?.encrypt_enabled ? 'block' : 'none'}">
          <div class="field"><label>加密方式</label>
            <select id="fm-enctype">
              <option value="base64"${ep?.encrypt_type === 'base64' ? ' selected' : ''}>Base64</option>
              <option value="aes"${!ep || ep.encrypt_type === 'aes' ? ' selected' : ''}>AES-CBC（PKCS7 + Base64）</option>
            </select>
          </div>
          <div id="fm-aes-box" style="display:${!ep || ep.encrypt_type === 'aes' ? 'block' : 'none'}">
            <div class="field"><label>AES 密钥 Key（hex，32 字节）</label>
              <input id="fm-key" class="mono" type="text" value="${esc(ep?.encrypt_key || '')}" placeholder="自动生成" />
            </div>
            <div class="field"><label>AES 初始向量 IV（hex，16 字节）</label>
              <input id="fm-iv" class="mono" type="text" value="${esc(ep?.encrypt_iv || '')}" placeholder="自动生成" />
            </div>
            <button class="btn sm ghost" data-act="gen-aes">↻ 重新生成 Key / IV</button>
          </div>
        </div>
      </div>

      <div class="section">
        <div class="section-title"><span>请求参数（可选）</span><button class="btn sm ghost" data-act="param-add">+ 添加参数</button></div>
        <div id="fm-params"></div>
        <div class="switch-row" style="margin:12px 0 6px">
          <label class="switch"><input type="checkbox" id="fm-strict"${ep && ep.strict_params === false ? '' : ' checked'} /><span class="sl"></span></label>
          <span class="lbl">严格校验：body 里出现未声明的参数就报错</span>
        </div>
        <div class="hint">POST 开启加密时，客户端需提交 <span class="mono">{"data":"&lt;密文&gt;"}</span>，服务端解密后按下列定义校验；严格校验只查 POST 家族的 body（解密后的明文对象），GET 的 query 不查（常带 <span class="mono">_t</span> 之类缓存参数）。地区参数名（默认 <span class="mono">region</span>）允许出现在 body 里。</div>
      </div>

      ${restrictionSectionHtml(ep)}

      <div class="section">
        <div class="section-title"><span>A 面返回（默认，未开启 B 面或限制未满足时返回）</span><button class="btn sm ghost" data-act="kv-add" data-target="fm-resp-a">+ 添加字段</button></div>
        <div class="field"><label>返回 code</label><input id="fm-code-a" type="text" value="${esc(ep?.response_code || '200')}" style="max-width:200px" /></div>
        <div id="fm-resp-a"></div>
      </div>

      <div class="section">
        <div class="section-title">
          <span>B 面返回（开启 B 面且限制满足时返回）</span>
          <span class="acts">
            <button class="btn sm ghost" data-act="copy-a-to-b">复制 A 面</button>
            <button class="btn sm ghost" data-act="kv-add" data-target="fm-resp-b">+ 添加字段</button>
          </span>
        </div>
        <div class="hint" style="margin-bottom:10px">留空表示未配置 B 面，此时即使 App 开启 B 面也会返回 A 面。</div>
        <div class="field"><label>返回 code</label><input id="fm-code-b" type="text" value="${esc(ep?.response_b_code || '200')}" style="max-width:200px" /></div>
        <div id="fm-resp-b"></div>
        <div class="hint">返回结构：<span class="mono">{ "code": "200", "data": { ... } }</span>；开启加密后 data 为加密字符串。</div>
      </div>
    </div>
    <div class="modal-foot">
      <button class="btn" data-act="close-modal">取消</button>
      <button class="btn pri" data-act="save-ep" data-id="${ep?.id || ''}" data-app-id="${state.app.id}">确认</button>
    </div>`,
    'wide',
  );

  buildKvEditor('fm-resp-a', ep?.response || {});
  buildKvEditor('fm-resp-b', ep?.response_b || {});

  const pbox = document.getElementById('fm-params');
  pbox.innerHTML = (ep?.params?.length ? ep.params : []).map((p) => paramRow(p)).join('');
  if (!pbox.innerHTML) pbox.innerHTML = paramRow();

  if (ep?.encrypt_enabled && (!ep.encrypt_key || !ep.encrypt_iv)) genAesInto();
  if (!ep) genAesInto();
  endpointDraft = ep ? { ep, original: collectEndpointForm() } : null;
}

function genAesInto() {
  const key = document.getElementById('fm-key');
  const iv = document.getElementById('fm-iv');
  if (!key || !iv) return;
  const hex = (n) =>
    [...crypto.getRandomValues(new Uint8Array(n))].map((b) => b.toString(16).padStart(2, '0')).join('');
  key.value = hex(32);
  iv.value = hex(16);
}

function collectEndpointForm() {
  // 普通用户：只提交 B 面返回数据（后端也只接受 response_b / response_b_code 两个字段）
  if (!canConfigure()) {
    return {
      response_b: collectKv('fm-resp-b'),
      response_b_code: document.getElementById('fm-code-b')?.value || '200',
    };
  }

  const payload = {
    response: collectKv('fm-resp-a'),
    response_code: document.getElementById('fm-code-a')?.value || '200',
    response_b: collectKv('fm-resp-b'),
    response_b_code: document.getElementById('fm-code-b')?.value || '200',
  };
  const rl = {
    ip_restrict_enabled: document.getElementById('fm-r-ip').checked,
    ip_allow_list: document.getElementById('fm-ip-allow').value,
    ip_deny_list: document.getElementById('fm-ip-deny').value,
    region_restrict_enabled: document.getElementById('fm-r-region').checked,
    region_param: document.getElementById('fm-region-param').value.trim() || 'region',
    region_allow_list: document.getElementById('fm-region-allow').value,
    region_deny_list: document.getElementById('fm-region-deny').value,
  };

  const encOn = document.getElementById('fm-enc').checked;
  return {
    ...payload,
    ...rl,
    name: document.getElementById('fm-name').value.trim(),
    method: document.getElementById('fm-method').value,
    encrypt_enabled: encOn,
    encrypt_type: encOn ? document.getElementById('fm-enctype').value : 'none',
    encrypt_key: encOn ? document.getElementById('fm-key').value.trim() : '',
    encrypt_iv: encOn ? document.getElementById('fm-iv').value.trim() : '',
    params: collectParams('fm-params'),
    strict_params: document.getElementById('fm-strict') ? document.getElementById('fm-strict').checked : true,
  };
}

function openUserModal(u) {
  const isEdit = !!u;
  const lastAdmin = u?.role === 'admin' && u.status === 'active' &&
    !state.users.some((item) => item.id !== u.id && item.role === 'admin' && item.status === 'active');
  openModal(`
    ${modalTitle(isEdit ? '编辑用户' : '创建用户')}
    <div class="modal-body">
      <div class="field"><label>用户名 <span class="req">*</span></label><input id="fm-u-name" type="text" value="${esc(u?.username || '')}" placeholder="至少 3 位" /></div>
      <div class="field"><label>密码 ${isEdit ? '<span class="muted">（留空则不修改）</span>' : '<span class="req">*</span>'}</label>
        <input id="fm-u-pass" type="text" autocomplete="new-password" placeholder="至少 6 位" /></div>
      <div class="field"><label for="fm-u-role">角色</label>
        <select id="fm-u-role"${lastAdmin ? ' disabled title="至少保留一个启用的管理员"' : ''}>
          ${['user','developer','admin'].map(role => `<option value="${role}"${(u?.role || 'user') === role ? ' selected' : ''}>${roleLabel(role)}</option>`).join('')}
        </select>
        <div class="muted">开发人员可配置已分配 App 的接口并使用接口测试。管理员可管理全部 App 和用户。角色变更后需要重新登录。</div>
      </div>
      <div class="field"><label>备注</label><input id="fm-u-remark" type="text" value="${esc(u?.remark || '')}" /></div>
      ${
        isEdit
          ? `<div class="field"><label>状态</label><select id="fm-u-status"${lastAdmin ? ' disabled title="至少需要保留一个启用的管理员"' : ''}>
              <option value="active"${u.status === 'active' ? ' selected' : ''}>正常</option>
              <option value="disabled"${u.status === 'disabled' ? ' selected' : ''}>禁用</option>
            </select></div>`
          : ''
      }
    </div>
    <div class="modal-foot">
      <button class="btn" data-act="close-modal">取消</button>
      <button class="btn pri" data-act="save-user" data-id="${u?.id || ''}">${isEdit ? '保存' : '创建'}</button>
    </div>`, 'narrow');
}

async function openAssignModal(u) {
  const seq = ++assignmentSequence;
  let assigned, apps;
  try {
    const [selection, catalog] = await Promise.all([api(`/users/${u.id}/apps`), api('/apps')]);
    if (seq !== assignmentSequence) return;
    assigned = selection.app_ids;
    apps = catalog.apps;
    if (!Array.isArray(assigned) || !Array.isArray(apps) ||
        assigned.some(id => !apps.some(app => app.id === id))) {
      throw new Error('分配列表不完整');
    }
  } catch (e) {
    if (seq === assignmentSequence) toast(`分配加载失败，请重试（${e.message}）`, 'err');
    return;
  }
  const list = apps
    .map((a) => {
      const on = assigned.includes(a.id);
      return `<label class="chk ${on ? 'on' : ''}" data-chk><input type="checkbox" value="${a.id}"${on ? ' checked' : ''} />
        <span>${esc(a.name)} <span class="muted mono" style="font-size:11px">${esc(a.appid)}</span></span></label>`;
    })
    .join('') || '<div class="muted">还没有 App</div>';

  openModal(`
    ${modalTitle('分配 App · ' + u.username)}
    <div class="modal-body">
      <div class="hint" style="margin-bottom:12px">${u.role === 'developer' ? '开发人员可管理所选 App 的全部接口，包括加密配置。' : '普通用户可切换所选 App 的 A/B 面并编辑 B 面返回。'}</div>
      <div class="chk-list" id="fm-app-list">${list}</div>
    </div>
    <div class="modal-foot">
      <button class="btn" data-act="close-modal">取消</button>
      <button class="btn pri" data-act="save-assign" data-id="${u.id}">保存</button>
    </div>`);
}

/* ── 事件处理 ─────────────────────────────────────── */
document.addEventListener('submit', async (e) => {
  if (e.target.id !== 'login-form') return;
  e.preventDefault();
  const btn = document.getElementById('lg-btn');
  btn.disabled = true;
  try {
    const r = await api('/auth/login', {
      method: 'POST',
      body: {
        username: document.getElementById('lg-user').value.trim(),
        password: document.getElementById('lg-pass').value,
      },
    });
    state.user = r.user;
    state.testerUrl = r.tester_url || '';
    toast('登录成功', 'ok');
    if (location.hash === '#/apps') await render();
    else location.hash = '#/apps';
  } catch (err) {
    toast(err.message, 'err');
  } finally {
    btn.disabled = false;
  }
});

document.addEventListener('change', async (e) => {
  const t = e.target;

  // A/B 开关：就地更新，不重绘整页
  if (t.dataset.act === 'toggle-ab') {
    const id = Number(t.dataset.id);
    const want = !!t.checked;
    t.disabled = true;
    try {
      const r = await api('/apps/' + id, { method: 'PATCH', body: { ab_enabled: want } });
      applyAbState(id, r.app.ab_enabled);
      toast(`已切换到 ${r.app.ab_side} 面`, 'ok');
    } catch (err) {
      t.checked = !want; // 失败就退回原状态，页面其余部分不动
      toast(err.message, 'err');
    } finally {
      t.disabled = false;
    }
    return;
  }

  // 「改 B 面」弹窗里的 A/B 开关（App 级，和列表行的是同一个字段）
  if (t.id === 'qb-ab') {
    const want = !!t.checked;
    t.disabled = true;
    try {
      const r = await api('/apps/' + quickB.appId, { method: 'PATCH', body: { ab_enabled: want } });
      applyAbState(quickB.appId, r.app.ab_enabled);
      const badge = document.getElementById('qb-ab-badge');
      if (badge) badge.textContent = r.app.ab_side === 'B' ? 'B 面' : 'A 面';
      toast(`已切换到 ${r.app.ab_side} 面`, 'ok');
    } catch (err) {
      t.checked = !want;
      toast(err.message, 'err');
    } finally {
      t.disabled = false;
    }
    return;
  }

  // 「改 B 面」弹窗里切换接口：有未保存修改时先确认
  if (t.id === 'qb-ep') {
    const next = Number(t.value);
    if (next === quickB.idx) return;
    if (quickBDirty() && !confirm('切换接口会丢弃当前未保存的修改，继续？')) {
      t.value = String(quickB.idx);
      return;
    }
    quickB.idx = next;
    quickBFill(quickB.eps[next]);
    return;
  }

  // 加密开关
  if (t.id === 'fm-enc') {
    document.getElementById('fm-enc-box').style.display = t.checked ? 'block' : 'none';
    if (t.checked) {
      const key = document.getElementById('fm-key');
      if (key && !key.value) genAesInto();
    }
    return;
  }
  if (t.id === 'fm-enctype') {
    document.getElementById('fm-aes-box').style.display = t.value === 'aes' ? 'block' : 'none';
    return;
  }
  if (t.id === 'fm-method') {
    const lbl = document.getElementById('fm-enc-label');
    if (lbl)
      lbl.textContent =
        t.value === 'POST'
          ? '开启加密（POST 参数解密 + 返回值 data 加密）'
          : '开启加密（仅返回值 data 加密）';
    return;
  }
  const toggleBox = (swId, boxId) => {
    if (t.id !== swId) return false;
    const box = document.getElementById(boxId);
    if (box) box.style.display = t.checked ? 'block' : 'none';
    return true;
  };
  if (toggleBox('fm-r-ip', 'fm-r-ip-box')) return;
  if (toggleBox('fm-r-region', 'fm-r-region-box')) return;

  // 系统设置：检测地区快捷勾选 → 回写输入框
  if (t.dataset.act === 'region-chip') {
    const box = document.getElementById('st-regions-text');
    const code = String(t.dataset.code || '').toLowerCase();
    const cur = new Set(
      String(box ? box.value : '')
        .toLowerCase()
        .split(/[\s,;，、]+/)
        .filter(Boolean),
    );
    if (t.checked) cur.add(code);
    else cur.delete(code);
    if (box) box.value = [...cur].join(',');
    const chip = t.closest('.chk');
    if (chip) chip.classList.toggle('on', t.checked);
    return;
  }

  // 键值类型切换 → 重建值控件
  if (t.dataset.k === 'type') {
    const row = t.closest('[data-kv]');
    const oldVal = row.querySelector('[data-k="value"]');
    const type = t.value;
    const prev = oldVal ? oldVal.value : '';
    const wrap = document.createElement('div');
    wrap.innerHTML = valueControl(type, type === 'boolean' ? prev || 'false' : prev);
    oldVal.replaceWith(wrap.firstElementChild);
    return;
  }

  // App 分配勾选
  if (t.closest('[data-chk]')) {
    t.closest('[data-chk]').classList.toggle('on', t.checked);
  }
});

/* ── App 搜索：输入防抖 200ms / Esc 清空 / Enter 立即搜 ── */
let appSearchTimer = null;
let searchSequence = 0;
let assignmentSequence = 0;

document.addEventListener('input', (e) => {
  const el = e.target;
  if (!el || el.id !== 'app-search') return;
  searchSequence++;
  state.appsQuery = el.value;
  const box = el.closest('.search');
  const clearBtn = box && box.querySelector('.search-clear');
  if (clearBtn) clearBtn.hidden = !el.value;
  clearTimeout(appSearchTimer);
  appSearchTimer = setTimeout(() => runAppSearch(), 200);
});

document.addEventListener('keydown', (e) => {
  const el = e.target;
  if (!el || el.id !== 'app-search') return;
  if (e.key === 'Escape') {
    el.value = '';
    state.appsQuery = '';
    clearTimeout(appSearchTimer);
    runAppSearch();
  } else if (e.key === 'Enter') {
    e.preventDefault();
    clearTimeout(appSearchTimer);
    runAppSearch();
  }
});

document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]');

  // 点击遮罩关闭
  if (!el && e.target.classList.contains('modal-mask')) {
    closeModal();
    return;
  }
  if (!el) return;

  const act = el.dataset.act;
  const id = Number(el.dataset.id);

  try {
    switch (act) {
      case 'close-modal':
        closeModal();
        break;

      case 'logout':
        await api('/auth/logout', { method: 'POST' });
        await logoutView();
        break;

      case 'copy': {
        const text = el.dataset.copy || '';
        let done = false;
        try {
          await navigator.clipboard.writeText(text);
          done = true;
        } catch {
          // 非安全上下文（如 http + 局域网 IP）降级
          try {
            const ta = document.createElement('textarea');
            ta.value = text;
            ta.style.cssText = 'position:fixed;top:0;left:0;opacity:0;';
            document.body.appendChild(ta);
            ta.focus();
            ta.select();
            done = document.execCommand('copy');
            ta.remove();
          } catch {
            done = false;
          }
        }
        if (done) {
          el.classList.add('copied');
          setTimeout(() => el.classList.remove('copied'), 900);
          toast('已复制：' + (text.length > 64 ? text.slice(0, 64) + '…' : text), 'ok');
        } else {
          toast('复制失败，请手动选中复制', 'err');
        }
        break;
      }

      /* App */
      case 'rebind-all': {
        el.disabled = true;
        const old = el.textContent;
        el.textContent = '绑定中…';
        try {
          const r = await api('/apps/domain/rebind', { method: 'POST' });
          if (!r.count) toast('没有需要补绑的域名', 'ok');
          else {
            const bad = (r.rebind || []).filter((x) => x.status !== 'bound').length;
            toast(bad ? `处理 ${r.count} 个，${bad} 个失败（可到详情页看原因）` : `已绑定 ${r.count} 个域名`, bad ? 'err' : 'ok');
          }
        } finally {
          el.textContent = old;
          await render();
        }
        break;
      }
      case 'new-app':
        openAppModal(null);
        break;
      case 'edit-app': {
        openAppModal(state.app);
        break;
      }
      case 'save-app': {
        const name = document.getElementById('fm-app-name').value.trim();
        const appid = document.getElementById('fm-app-appid').value.trim();
        const bundle_id = document.getElementById('fm-app-bundle').value.trim();
        const domain = document.getElementById('fm-app-domain').value.trim();
        const regionsEl = document.getElementById('fm-app-regions');
        const check_regions = regionsEl ? regionsEl.value.trim() : '';
        if (id) {
          const r = await api('/apps/' + id, { method: 'PATCH', body: { name, bundle_id, domain, check_regions } });
          toast('已保存', 'ok');
          if (r.bind && r.bind.status && r.bind.status !== 'none')
            toast(r.bind.msg, r.bind.status === 'bound' ? 'ok' : 'err');
        } else {
          const r = await api('/apps', { method: 'POST', body: { name, appid, bundle_id, domain, check_regions } });
          toast('App 创建成功', 'ok');
          if (r.bind && r.bind.status && r.bind.status !== 'none')
            toast(r.bind.msg, r.bind.status === 'bound' ? 'ok' : 'err');
          // 新建后清空搜索，确保能看到刚创建的 App
          state.appsQuery = '';
        }
        closeModal();
        await render();
        break;
      }
      case 'clear-search': {
        state.appsQuery = '';
        const box = el.closest('.search');
        const input = box && box.querySelector('#app-search');
        if (input) {
          input.value = '';
          input.focus();
        }
        clearTimeout(appSearchTimer);
        await runAppSearch();
        break;
      }
      case 'del-app': {
        if (!confirm('确定删除该 App？其下接口与请求记录会一并删除。')) break;
        await api('/apps/' + id, { method: 'DELETE' });
        toast('已删除', 'ok');
        await render();
        break;
      }
      case 'check-app': {
        el.disabled = true;
        el.textContent = '检测中…';
        try {
          const r = await api(`/apps/${id}/check`, { method: 'POST' });
          const st = r.check.status;
          const label = st === 'online' ? '在架' : st === 'offline' ? '已下架' : '未检测';
          const msg = isAdmin()
            ? r.check.msg
            : r.check.failed
              ? '检测未完成，请稍后重试'
              : `检测完成：${label}`;
          toast(msg, r.check.failed || st === 'offline' ? 'err' : 'ok');
          await render();
        } finally {
          el.disabled = false;
          el.textContent = '检测';
        }
        break;
      }
      case 'bind-domain': {
        el.disabled = true;
        el.textContent = '绑定中…';
        const r = await api(`/apps/${id}/domain/bind`, { method: 'POST' });
        toast(r.bind.msg, r.bind.status === 'bound' ? 'ok' : 'err');
        await render();
        break;
      }
      case 'unbind-domain': {
        if (!confirm('确定解除该域名与本 Worker 的绑定？解除后自定义域名将无法访问接口。')) break;
        el.disabled = true;
        const r = await api(`/apps/${id}/domain/unbind`, { method: 'POST' });
        toast(r.bind.msg || '已解绑', r.bind.status === 'none' ? 'ok' : 'err');
        await render();
        break;
      }
      case 'check-domain': {
        el.disabled = true;
        const r = await api(`/apps/${id}/domain/check`, { method: 'POST' });
        toast(r.bind.msg, r.bind.status === 'error' ? 'err' : 'ok');
        await render();
        break;
      }
      case 'edit-b': {
        // 列表页直接弹 B 面编辑，不跳详情页
        await openQuickB(id);
        break;
      }
      case 'open-app':
        location.hash = '#/app/' + id;
        break;
      case 'open-logs':
        location.hash = '#/app/' + id + '/logs';
        break;

      /* 接口 */
      case 'new-ep':
        openEndpointModal(null);
        break;
      case 'edit-ep': {
        const ep = state.endpoints.find((x) => x.id === id);
        if (!ep) break;
        openEndpointModal(ep);
        break;
      }
      case 'del-ep': {
        if (!confirm('确定删除该接口？')) break;
        await api('/endpoints/' + id, { method: 'DELETE' });
        toast('已删除', 'ok');
        await render();
        break;
      }
      case 'preview-ep': {
        const r = await api(`/endpoints/${id}/preview`, { method: 'POST' });
        const block = (title, obj) =>
          `<div class="section">
            <div class="section-title">${title}</div>
            <div class="hint" style="margin-bottom:8px">后台配置的返回结构</div>
            <div class="code-box">${esc(JSON.stringify(obj.raw, null, 2))}</div>
            <div class="hint" style="margin:12px 0 8px">接口实际返回</div>
            <div class="code-box">${esc(JSON.stringify(obj.encrypted, null, 2))}</div>
          </div>`;
        openModal(
          `${modalTitle('返回值预览')}
          <div class="modal-body">
            ${block('A 面（默认面）', r.a)}
            ${r.b ? block('B 面（开启 B 面且限制满足时）', r.b) : '<div class="section"><div class="section-title">B 面</div><div class="hint">未配置 B 面返回，该接口始终返回 A 面。</div></div>'}
          </div>
          <div class="modal-foot"><button class="btn" data-act="close-modal">关闭</button></div>`,
        );
        break;
      }
      case 'show-key': {
        const ep = state.endpoints.find((x) => x.id === id);
        if (!ep) break;
        const base = state.app.domain
          ? 'https://' + state.app.domain + '/'
          : location.origin + '/i/' + state.app.appid + '/';
        const url = base + ep.name;
        openModal(
          `${modalTitle('加密密钥 · /' + ep.name)}
          <div class="modal-body">
            <div class="section">
              <div class="section-title">加密方式</div>
              <div class="code-box">${esc(ep.encrypt_type === 'aes' ? 'AES-CBC / PKCS7 / Base64' : 'Base64')}</div>
            </div>
            ${
              ep.encrypt_type === 'aes'
                ? `<div class="section">
                    <div class="section-title"><span>AES Key（hex）</span><span class="copy-inline" data-act="copy" data-copy="${esc(ep.encrypt_key)}">复制</span></div>
                    <div class="code-box">${esc(ep.encrypt_key || '—')}</div>
                  </div>
                  <div class="section">
                    <div class="section-title"><span>AES IV（hex）</span><span class="copy-inline" data-act="copy" data-copy="${esc(ep.encrypt_iv)}">复制</span></div>
                    <div class="code-box">${esc(ep.encrypt_iv || '—')}</div>
                  </div>`
                : ''
            }
            <div class="section">
              <div class="section-title"><span>接口地址</span><span class="copy-inline" data-act="copy" data-copy="${esc(url)}">复制</span></div>
              <div class="code-box">${esc(url)}</div>
            </div>
            ${
              ep.method === 'POST' && ep.encrypt_enabled
                ? `<div class="section">
                    <div class="section-title">请求体格式</div>
                    <div class="code-box">{"data":"&lt;密文&gt;"}</div>
                  </div>`
                : ''
            }
          </div>
          <div class="modal-foot"><button class="btn" data-act="close-modal">关闭</button></div>`,
          'narrow',
        );
        break;
      }
      case 'save-ep': {
        const payload = collectEndpointForm();
        if (id) {
          const { ep, original } = endpointDraft;
          const changes = endpointChanges(original, payload);
          await api('/endpoints/' + id, { method: 'PATCH', body: { ...changes, expected_updated_at: ep.updated_at } });
        } else await api(`/apps/${el.dataset.appId}/endpoints`, { method: 'POST', body: payload });
        toast(id ? '已保存' : '接口创建成功', 'ok');
        closeModal();
        await render();
        break;
      }
      case 'gen-aes':
        genAesInto();
        toast('已重新生成 Key / IV', 'ok');
        break;
      case 'copy-a-to-b': {
        const src = document.querySelectorAll('#fm-resp-a [data-kv]');
        const dst = document.getElementById('fm-resp-b');
        if (!dst) break;
        const html = [...src]
          .map((row) =>
            kvRow(
              row.querySelector('[data-k="key"]').value,
              row.querySelector('[data-k="type"]').value,
              row.querySelector('[data-k="value"]').value,
            ),
          )
          .join('');
        dst.innerHTML = html || kvRow('', 'string', '');
        toast('已把 A 面字段复制到 B 面', 'ok');
        break;
      }
      /* 列表页「改 B 面」弹窗 */
      case 'qb-copy-a': {
        const ep = quickBEp();
        if (!ep) break;
        buildKvEditor('qb-resp', ep.response || {});
        quickB.snap = ''; // 视为有改动，避免切换接口时静默丢弃
        toast('已把 A 面字段复制到 B 面（记得保存）', 'ok');
        break;
      }
      case 'qb-save': {
        const ep = quickBEp();
        if (!ep) break;
        const payload = {
          response_b: collectKv('qb-resp'),
          response_b_code: document.getElementById('qb-code')?.value || '200',
        };
        const changes = endpointChanges({
          response_b: ep.response_b || {}, response_b_code: ep.response_b_code || '200',
        }, payload);
        await api('/endpoints/' + ep.id, { method: 'PATCH', body: { ...changes, expected_updated_at: ep.updated_at } });
        closeModal();
        toast('B 面返回已保存', 'ok');
        break;
      }
      case 'kv-add': {
        const box = document.getElementById(el.dataset.target);
        box.insertAdjacentHTML('beforeend', kvRow('', 'string', ''));
        break;
      }
      case 'kv-del':
        el.closest('[data-kv]').remove();
        break;
      case 'param-add':
        document.getElementById('fm-params').insertAdjacentHTML('beforeend', paramRow());
        break;
      case 'param-del':
        el.closest('[data-param]').remove();
        break;

      /* 日志 */
      case 'reload-logs':
        await render(state.logs.page);
        break;
      case 'log-page':
        await render(Number(el.dataset.page));
        break;
      case 'log-detail': {
        openLogDetail(id);
        break;
      }
      case 'clear-logs': {
        if (!confirm('确定清空该 App 的全部请求记录？')) break;
        await api(`/apps/${id}/logs`, { method: 'DELETE' });
        toast('已清空', 'ok');
        await render();
        break;
      }

      /* 系统设置 */
      case 'save-settings': {
        const keepEl = document.getElementById('st-log-keep');
        const regionsEl = document.getElementById('st-regions-text');
        const proxyEl = document.getElementById('st-proxy');
        const modeEl = document.getElementById('st-log-mode');
        if (!keepEl || !regionsEl) break;
        const keepRaw = keepEl.value.trim();
        const body = {
          check_regions: regionsEl.value.trim(),
          appstore_proxy: proxyEl ? proxyEl.value.trim() : '',
        };
        if (modeEl) body.log_mode = modeEl.value;
        if (keepRaw !== '') body.log_keep = Number(keepRaw);
        const r = await api('/settings', { method: 'PUT', body });
        state.settings = r.settings;
        toast(
          r.trimmed && r.trimmed.deleted
            ? `已保存，清理了 ${r.trimmed.deleted} 条历史日志`
            : '设置已保存',
          'ok',
        );
        await render();
        break;
      }
      case 'test-lookup': {
        el.disabled = true;
        const oldLabel = el.textContent;
        el.textContent = '测试中…';
        try {
          const r = await api('/settings/appstore/test', { method: 'POST', body: {} });
          toast(r.msg, r.test && r.test.ok ? 'ok' : 'err');
        } finally {
          el.disabled = false;
          el.textContent = oldLabel;
        }
        break;
      }
      case 'trim-logs': {
        const r = await api('/settings/logs/trim', { method: 'POST' });
        state.settings = r.settings;
        toast(r.trimmed && r.trimmed.deleted ? `已清理 ${r.trimmed.deleted} 条` : '没有超出上限的记录', 'ok');
        await render();
        break;
      }

      /* 用户 */
      case 'new-user':
        openUserModal(null);
        break;
      case 'edit-user': {
        const u = state.users.find((x) => x.id === id);
        if (u) openUserModal(u);
        break;
      }
      case 'save-user': {
        const username = document.getElementById('fm-u-name').value.trim();
        const password = document.getElementById('fm-u-pass').value;
        const remark = document.getElementById('fm-u-remark').value;
        const role = document.getElementById('fm-u-role').value;
        if (role === 'admin' && state.users.find(u => u.id === id)?.role !== 'admin' &&
            !confirm('该账号将获得所有 App、用户和系统的管理权限，确认授予？')) break;
        if (id) {
          const relogin = id === state.user?.id && (!!password || role !== state.user.role || document.getElementById("fm-u-status").value === "disabled");
          const body = { username, remark, role };
          if (password) body.password = password;
          const st = document.getElementById('fm-u-status');
          if (st) body.status = st.value;
          await api('/users/' + id, { method: 'PATCH', body });
          if (relogin) {
            toast('账号已更新，请重新登录', 'ok');
            await logoutView();
            break;
          }
          toast('已保存', 'ok');
        } else {
          await api('/users', { method: 'POST', body: { username, password, remark, role } });
          toast('用户创建成功', 'ok');
        }
        closeModal();
        await render();
        break;
      }
      case 'del-user': {
        if (!confirm('确定删除该用户？')) break;
        await api('/users/' + id, { method: 'DELETE' });
        toast('已删除', 'ok');
        await render();
        break;
      }
      case 'assign-apps': {
        const u = state.users.find((x) => x.id === id);
        if (u) await openAssignModal(u);
        break;
      }
      case 'save-assign': {
        const box = document.getElementById('fm-app-list');
        const app_ids = [...box.querySelectorAll('input:checked')].map((c) => Number(c.value));
        await api(`/users/${id}/apps`, { method: 'PUT', body: { app_ids } });
        toast('分配已保存', 'ok');
        closeModal();
        await render();
        break;
      }

      /* 修改密码 */
      case 'change-pw': {
        openModal(
          `${modalTitle('修改密码')}
          <div class="modal-body">
            <div class="field"><label>原密码</label><input id="pw-old" type="password" /></div>
            <div class="field"><label>新密码（至少 6 位）</label><input id="pw-new" type="password" /></div>
          </div>
          <div class="modal-foot">
            <button class="btn" data-act="close-modal">取消</button>
            <button class="btn pri" data-act="do-change-pw">确认</button>
          </div>`,
          'narrow',
        );
        break;
      }
      case 'do-change-pw': {
        await api('/auth/password', {
          method: 'POST',
          body: {
            old_password: document.getElementById('pw-old').value,
            new_password: document.getElementById('pw-new').value,
          },
        });
        toast('账号已更新，请重新登录', 'ok');
        await logoutView();
        break;
      }
    }
  } catch (err) {
    toast(err.message || '操作失败', 'err');
  }
});

/* ── 启动 ─────────────────────────────────────────── */
window.addEventListener('hashchange', () => {
  closeModal();
  render();
});

(async function boot() {
  try {
    const r = await api('/auth/me');
    state.user = r.user;
    state.surface = r.surface || 'any';
    state.hosts = { admin_host: r.admin_host || '', user_host: r.user_host || '' };
    state.testerUrl = r.tester_url || '';
    document.title = (staging ? '[测试] ' : '') + (state.surface === 'user' ? '用户中心' : 'App 管理后台');
  } catch {
    state.user = null;
  }
  state.booted = true;
  await render();
})();
