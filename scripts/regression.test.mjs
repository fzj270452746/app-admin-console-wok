import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { promote } from './promotion.mjs';

const source = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
function ui() {
  const nodes = { 'apps-body': {}, 'modal-root': {}, 'qb-code': {}, 'qb-resp': { querySelectorAll: () => [] } };
  const events = {};
  const context = vm.createContext({
    location: { hostname: 'localhost' }, window: { addEventListener() {} },
    document: {
      getElementById: id => nodes[id], body: { style: {} }, querySelector: () => null,
      addEventListener: (name, fn) => { events[name] = fn; },
    },
    URL, setTimeout, clearTimeout, confirm: () => false,
  });
  vm.runInContext(source.slice(0, source.indexOf('(async function boot()')) +
    '\nglobalThis.model = state; globalThis.quick = quickB;', context);
  context.toast = msg => { context.message = msg; };
  return { context, nodes, events };
}

test('加载失败或分配不完整时禁止保存，成功重试加载全量列表', async () => {
  const { context: c, nodes } = ui();
  const u = { id: 3, username: 'dev' };
  c.model.apps = [{ id: 1 }];
  c.api = async () => { throw Error('offline'); };
  await c.openAssignModal(u);
  assert.match(c.message, /重试/);
  assert(!nodes['modal-root'].innerHTML);
  const apps = [{ id: 1 }, { id: 2 }];
  c.api = async path => path === '/apps' ? { apps } : { app_ids: [3] };
  await c.openAssignModal(u);
  assert(!nodes['modal-root'].innerHTML);
  c.api = async path => path === '/apps' ? { apps } : { app_ids: [2] };
  await c.openAssignModal(u);
  assert.match(nodes['modal-root'].innerHTML, /value="2" checked/);
});

test('过期搜索和离开页面后的搜索均不回写', async () => {
  const { context: c, nodes } = ui();
  const pending = [];
  c.api = () => new Promise(resolve => pending.push(resolve));
  c.model.appsQuery = 'one';
  const old = c.runAppSearch();
  c.model.appsQuery = 'two';
  const fresh = c.runAppSearch();
  pending[1]({ apps: [{ id: 2, name: 'two' }] });
  await fresh;
  pending[0]({ apps: [{ id: 1 }] });
  await old;
  assert.equal(c.model.apps[0].id, 2);
  assert.match(nodes['apps-body'].innerHTML, /two/);
  const late = c.runAppSearch();
  delete nodes['apps-body'];
  pending[2]({ apps: [] });
  await late;
  assert.equal(c.model.apps[0].id, 2);
});

test('仅修改返回 code 切换接口也要确认，取消时保留输入', async () => {
  const { context: c, nodes, events } = ui();
  c.quick.eps = [{ response_b_code: '200' }, { response_b_code: '202' }];
  c.quickBFill(c.quick.eps[0]);
  assert(!c.quickBDirty());
  nodes['qb-code'].value = '201';
  assert(c.quickBDirty());
  const target = { id: 'qb-ep', value: '1', dataset: {} };
  await events.change({ target });
  assert.equal(target.value, '0');
  assert.equal(nodes['qb-code'].value, '201');
});

test('返回字段去空格后重名应阻止保存', () => {
  const { context: c, nodes } = ui();
  const row = key => ({ querySelector: sel => ({ value: sel.includes('key') ? key : 'string' }) });
  nodes['qb-resp'].querySelectorAll = () => [row('name'), row(' name ')];
  assert.throws(() => c.collectKv('qb-resp'), /重复/);
});

test('接口编辑仅提交变化字段，允许主动清空 B 面', () => {
  const { context: c } = ui();
  const before = { response: { a: 1 }, response_b: { b: 1 } };
  const patch = c.endpointChanges(before, { response: { a: 1 }, response_b: {} });
  assert.equal(JSON.stringify(patch), '{"response_b":{}}');
  assert.throws(() => c.endpointChanges(before, before), /没有修改/);
});

test('正式部署后推送失败，校验版本后仅恢复 Git 同步', async () => {
  let main = 'old', pending, deployments = 0;
  const options = {
    sha: 'new', main: () => main, deploy: () => deployments++,
    record: entry => { pending = entry; }, verify: async () => {},
    push: () => { throw Error('offline'); },
  };
  await assert.rejects(promote(options), /offline/);
  assert.equal(pending.previous, 'old');
  await assert.rejects(promote({ ...options, pending }), /未完成/);
  const resume = { ...options, resume: true, pending, push: () => { main = 'new'; } };
  await assert.rejects(promote({ ...resume, verify: async () => { throw Error('mismatch'); } }), /mismatch/);
  assert.equal(main, 'old');
  await promote(resume);
  assert.equal(main, 'new');
  assert.equal(pending, null);
  assert.equal(deployments, 1);
});

test('推送回执丢失时以远端实际版本为准', async () => {
  let remote = 'old', pending;
  await promote({
    sha: 'new', main: () => remote, record: data => { pending = data; },
    deploy() {}, verify() {}, push() { remote = 'new'; throw Error('timeout'); },
  });
  assert.equal(pending, null);
});

test('请求列表和详情按 ASN 展示 Apple，保留原始 IP、机房和 ASN', () => {
  const { context: c, nodes } = ui();
  c.model.app = { id: 1, name: 'demo' };
  for (const asn of ['714', 714, 'AS714', '7140', '', null]) {
    c.model.logs.rows = [{ id: 9, ip: '139.178.129.14', colo: 'PHX', asn, ua: 'CFNetwork' }];
    const list = c.viewLogs();
    c.openLogDetail(9);
    const detail = nodes['modal-root'].innerHTML;
    const apple = ['714', 714, 'AS714'].includes(asn);
    for (const html of [list, detail]) {
      assert.match(html, /139\.178\.129\.14/);
      assert.equal(html.includes('>Apple<'), apple);
    }
    assert.equal(detail.includes('网络归属'), apple);
    if (apple) assert.match(detail, /机房 PHX · AS714</);
    if (asn === '7140') assert.match(detail, /机房 PHX · AS7140</);
  }
});

test('请求详情解析 IPv6、网络组织、客户端与秒级时间，保留原始 UA', () => {
  const { context: c, nodes } = ui();
  c.model.app = { id: 1, name: 'demo' };
  const ua = 'DemoCardH5/1 CFNetwork/3896.200.61 Darwin/27.2.0';
  c.model.logs.rows = [{ id: 7, ip: '2407:d840:20:0:be24:11ff:fe6d:b2ea',
    asn: '151338', ua, created_at: '2026-12-22T10:37:05.607' }];
  c.openLogDetail(7);
  const detail = nodes['modal-root'].innerHTML;
  for (const html of [detail, c.viewLogs()]) {
    for (const value of ['IPv6', 'POLONETWORK LIMITED', 'DemoCardH5', '10:37:05', ua]) assert(html.includes(value));
  }
  for (const value of ['>1<', 'CFNetwork 3896.200.61', 'Darwin 27.2.0']) assert(detail.includes(value));
  assert.equal(c.logNetwork({ ip: '203.0.113.2' }).family, 'IPv4');
  assert.equal(c.logNetwork({ ip: '::1' }).family, 'IPv6');
  assert.equal(c.logNetwork({ ip: 'unknown' }).family, '');
  assert.equal(c.logNetwork({ asn: '151338', as_organization: 'New Network' }).organization, 'New Network');
  assert.equal(c.parseLogUA('Mozilla/5.0 Chrome/120.0 Edg/121.0').name, 'Edge');
  assert.equal(c.parseLogUA('okhttp/4.1').framework, 'okhttp 4.1');
  assert.equal(c.parseLogUA('').name, '');
  c.model.logs.rows[0].as_organization = 'Org <one>';
  assert(c.viewLogs().includes('Org &lt;one&gt;'));
});
