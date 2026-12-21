import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promote } from './promotion.mjs';
import { existsSync, writeFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { resolve } from 'node:path';
import { tmpdir } from 'node:os';

const [action, approval] = process.argv.slice(2);
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim();
const sha = git('rev-parse', 'HEAD');
const remote = branch => git('ls-remote', 'origin', 'refs/heads/' + branch).split(/\s/)[0];
const stage = ['test', 'test-user', 'test-api'];
const production = ['admin', 'user', 'testapi'];

function deploy(prod) {
  // 只打包提交中的文件，避免本地未跟踪文件或密码进入静态资源。
  const dir = mkdtempSync(resolve(tmpdir(), 'appsmanagers-'));
  try {
    const config = prod ? 'wrangler.production.toml' : 'wrangler.toml';
    const archive = execFileSync('git', ['archive', sha, config, 'src', 'public', 'package.json'],
      { maxBuffer: 64 * 1024 * 1024 });
    execFileSync('tar', ['-xf', '-', '-C', dir], { input: archive });
    const toml = readFileSync(resolve(dir, config), 'utf8');
    const name = prod ? 'app-server' : 'app-server-test';
    const db = prod ? '733ee291-7294-497a-9a29-3392f0d5a23f' : '2125a4d5-694a-4318-a531-e845d1f370e5';
    for (const line of ['name = "' + name + '"', 'database_id = "' + db + '"',
      'account_id = "9a52c7d856566b65c298366118dc1e4e"']) assert(toml.split('\n').includes(line), line);
    const args = ['deploy', '--config', config, '--var', 'RELEASE_SHA:' + sha];
    if (!prod && approval === '--init') args.push('--secrets-file', resolve('.dev.vars.staging'));
    execFileSync(resolve('node_modules/.bin/wrangler'), args, { cwd: dir, stdio: 'inherit' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function check(prod = false) {
  const [admin, user, tester] = (prod ? production : stage).map(h => 'https://' + h + '.appsmanagers.com');
  async function get(url) {
    for (let attempt = 1; ; attempt++) {
      try {
        const response = await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(15000) });
        assert.equal(response.status, 200, url);
        return response;
      } catch (error) {
        const code = error.cause?.code || error.name;
        if (attempt >= 4 || !['UND_ERR_CONNECT_TIMEOUT', 'TimeoutError', 'ECONNRESET', 'EAI_AGAIN', 'UND_ERR_SOCKET'].includes(code)) {
          throw new Error('检查失败 ' + url, { cause: error });
        }
        console.warn('网络暂时不可用，重试', url, attempt, code);
        await new Promise(resolve => setTimeout(resolve, 1000 * attempt));
      }
    }
  }
  await Promise.all([admin, user].map(async base => {
    const health = await (await get(base + '/health')).json();
    assert.equal(health.release, sha, '线上版本与当前提交不同');
    assert.equal(health.worker, prod ? 'app-server' : 'app-server-test');
    const me = await (await get(base + '/api/auth/me')).json();
    assert.equal(me.surface, base === admin ? 'admin' : 'user');
    assert.equal('https://' + me.admin_host, admin);
    assert.equal('https://' + me.user_host, user);
    assert.equal(me.user, null);
    assert((await (await get(base)).text()).includes('/app.js'));
  }));
  assert.equal((await (await get(tester + '/__ping')).json()).surface, 'tester');
  assert((await (await get(tester)).text()).includes('接口测试台'));
  console.log(prod ? '正式环境检查通过' : '测试环境检查通过', sha);
}

assert.equal(git('status', '--porcelain'), '', '请先提交或清理工作区改动');
assert.equal(git('branch', '--show-current'), 'staging', '请从 staging 分支发布');
if (action === 'stage' || action === 'promote') execFileSync('npm', ['test'], { stdio: 'inherit' });
if (action === 'stage') {
  execFileSync('git', ['push', '-u', 'origin', 'HEAD:staging'], { stdio: 'inherit' });
  deploy(false);
  if (approval !== '--init') await check();
} else if (action === 'check') {
  await check();
} else if (action === 'promote' || action === 'resume') {
  const resume = action === 'resume';
  assert.equal(approval, sha, '请提供验收通过的完整提交 SHA');
  const journal = git('rev-parse', '--git-path', 'pending-production.json');
  const pending = existsSync(journal) ? JSON.parse(readFileSync(journal, 'utf8')) : null;
  const main = () => remote('main');
  if (!resume) {
    assert.equal(remote('staging'), sha, '远端测试分支已变化');
    await check();
  }
  execFileSync('git', ['merge-base', '--is-ancestor', main(), sha]);
  try {
    await promote({
      sha, resume, pending, main,
      record: data => data
        ? writeFileSync(journal, JSON.stringify(data), { flag: 'wx' })
        : rmSync(journal),
      deploy: () => deploy(true),
      verify: () => check(true),
      push: () => execFileSync('git', ['push', 'origin', sha + ':refs/heads/main'], { stdio: 'inherit' }),
    });
  } catch (error) {
    if (existsSync(journal)) console.error('发布未完成，记录位于', journal, '。核对版本后运行 npm run release:resume -- <原提交SHA>');
    throw error;
  }
} else throw Error('未知发布操作');
