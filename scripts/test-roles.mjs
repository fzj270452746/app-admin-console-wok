import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/index.js';

// Exercise the Worker with an isolated SQLite database and D1-shaped results.
const db = new DatabaseSync(':memory:');
const DB = {
  prepare(sql) {
    const stmt = db.prepare(sql);
    let args = [];
    return {
      bind(...values) { args = values; return this; },
      first() { return stmt.get(...args) || null; },
      all() { return { results: stmt.all(...args) }; },
      async run() {
        if (stmt.columns().length) return this.all();
        const { changes, lastInsertRowid } = stmt.run(...args);
        return { meta: { changes, last_row_id: lastInsertRowid } };
      },
    };
  },
  batch(queries) { return Promise.all(queries.map(query => query.run())); },
};
const password = crypto.randomUUID();
const env = { DB, ADMIN_HOST: 'admin.example.test', USER_HOST: 'user.example.test',
  TESTER_HOST: 'tester.example.test', INITIAL_ADMIN_PASSWORD: password };
function client(host) {
  let cookie = '';
  return async (path, method = 'GET', body, status = 200) => {
    const res = await worker.fetch(new Request('https://' + host + '.example.test/api/' + path, {
      method, headers: { cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }), env, { waitUntil() {} });
    if (res.headers.has('set-cookie')) cookie = res.headers.get('set-cookie').split(';')[0];
    const data = await res.json();
    assert([status].flat().includes(res.status), [method, path, res.status, data.error].join(' '));
    return data;
  };
}

try {
  // 模拟已有 v7 日志表，首次请求执行非破坏性增量迁移。
  db.exec(`CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
    INSERT INTO settings VALUES('schema_version','7');
    CREATE TABLE request_logs(id INTEGER PRIMARY KEY, app_id INTEGER, endpoint_id INTEGER,
      endpoint_name TEXT, method TEXT, path TEXT, ip TEXT, country TEXT, region TEXT,
      city TEXT, colo TEXT, asn TEXT, ua TEXT, status_code INTEGER, blocked INTEGER,
      ab_side TEXT, created_at TEXT);
    INSERT INTO request_logs(id,app_id,asn) VALUES(1,1,'714');`);
  const admin = client('admin'), dev = client('user'), user = client('user');
  const { user: root } = await admin('auth/login', 'POST', { username: 'appmanager', password });
  await admin('users/' + root.id, 'PATCH', { role: 'developer' }, 409);
  await admin('users', 'POST', { username: 'bad', password, role: 'bad' }, 400);
  const app = async name => (await admin('apps', 'POST', { appid: name, name, domain: name + '.example.test' })).app;
  const a = await app('assigned'), b = await app('private');
  const path = 'apps/' + a.id, other = 'apps/' + b.id;
  for (const username of ['developer', 'user']) {
    const { user: u } = await admin('users', 'POST', { username, password, role: username === 'user' ? undefined : username });
    assert.equal(u.role, username);
    await admin('users/' + u.id + '/apps', 'PUT', { app_ids: [a.id] });
  }
  const login = await dev('auth/login', 'POST', { username: 'developer', password });
  assert.equal(login.tester_url, 'https://tester.example.test/');
  assert.equal((await dev('auth/me')).tester_url, login.tester_url);
  await user('auth/login', 'POST', { username: 'user', password });
  assert.equal((await user('auth/me')).tester_url, undefined);
  assert.deepEqual((await dev('apps')).apps.map(x => x.id), [a.id]);
  for (const p of [other, 'users', 'settings', path + '/logs']) await dev(p, 'GET', undefined, 403);
  await dev(other + '/endpoints', 'POST', { name: 'config' }, 403);
  await dev(path, 'PATCH', { domain: 'new.example.test' }, 403);
  await dev(path, 'DELETE', undefined, 403);
  await dev('endpoints/genkey', 'POST', {});
  const ep = (await dev(path + '/endpoints', 'POST', { name: 'config', encrypt_enabled: true, encrypt_type: 'aes' })).endpoint;
  const req = new Request('https://assigned.example.test/config', {
    headers: { 'cf-connecting-ip': '2001:db8::2', 'user-agent': 'DemoCardH5/1 CFNetwork/3896.200.61 Darwin/27.2.0' },
  });
  req.cf = { asn: 64512, asOrganization: 'Example Network' };
  const writes = [];
  const response = await worker.fetch(req, env, { waitUntil(task) { writes.push(task); } });
  assert.equal(response.status, 200);
  await Promise.all(writes);
  const { logs } = await admin(path + '/logs');
  assert.equal(logs.length, 2);
  assert.equal(logs[0].as_organization, 'Example Network');
  assert.equal(logs[0].ip, '2001:db8::2');
  assert.equal(logs[1].asn, '714');
  assert.equal(logs[1].as_organization, '');
  console.log('旧日志迁移与新请求网络组织写入、读取测试通过');
  const e = 'endpoints/' + ep.id;
  assert(ep.encrypt_key);
  assert.equal((await dev(path)).endpoints[0].encrypt_key, ep.encrypt_key);
  assert.equal((await user(path)).endpoints[0].encrypt_key, undefined);
  await dev(e, 'PATCH', { method: 'POST' }, 428);
  const saved = await dev(e, 'PATCH', { expected_updated_at: ep.updated_at, method: 'POST', response: { demo: true } });
  assert.notEqual(saved.endpoint.updated_at, ep.updated_at);
  await dev(e + '/preview', 'POST', {});
  const version = saved.endpoint.updated_at;
  await user(e, 'PATCH', { expected_updated_at: version, response_b: { demo: false } });
  await dev(e, 'PATCH', { expected_updated_at: version, response_b: {}, response: { demo: 2 } }, 409);
  const fresh = (await dev(path)).endpoints[0];
  assert.deepEqual(fresh.response_b, { demo: false });
  const edited = await dev(e, 'PATCH', { expected_updated_at: fresh.updated_at, response: { demo: 2 } });
  assert.deepEqual(edited.endpoint.response_b, { demo: false });
  await user(e, 'PATCH', { expected_updated_at: fresh.updated_at, response_b_code: '201' }, 409);
  const race = await Promise.all([
    dev(e, 'PATCH', { expected_updated_at: edited.endpoint.updated_at, response_code: '202' }, [200, 409]),
    user(e, 'PATCH', { expected_updated_at: edited.endpoint.updated_at, response_b_code: '203' }, [200, 409]),
  ]);
  assert.equal(race.filter(r => r.ok).length, 1);
  const afterRace = (await dev(path)).endpoints[0];
  assert.notEqual(afterRace.response_code === '202', afterRace.response_b_code === '203');
  console.log('并发保存、多人编辑冲突与局部保存测试通过');
  await user(path, 'PATCH', { ab_enabled: true });
  await user(e, 'PATCH', { response: {} }, 403);
  await user(path + '/endpoints', 'POST', { name: 'config2' }, 403);
  await user(e, 'DELETE', undefined, 403);
  const uid = 'users/' + login.user.id;
  await admin(uid + '/apps', 'PUT', { app_ids: [] });
  await dev(e, 'PATCH', { name: 'changed' }, 403);
  await admin(uid + '/apps', 'PUT', { app_ids: [a.id] });
  await dev(e, 'DELETE');
  await admin(uid, 'PATCH', { role: 'user' });
  assert.equal((await dev('auth/me')).user, null);
  console.log('三角色权限测试通过');
} finally {
  db.close();
}
