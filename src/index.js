/**
 * Worker 入口
 */
import { handleApi } from './api.js';
import { handlePublic, resolveHostApp, corsHeaders, isReservedEndpoint } from './pubapi.js';
import { ensureInit, getLogKeep, trimAllLogs, primeLogKeepSync } from './db.js';
import { refreshAppStatus } from './checker.js';
import { isManagedEntryHost } from './domain.js';
import { isTesterHost } from './surface.js';
import { jsonResp, nowIso, isProbePath, isScannerUA } from './util.js';

/** App 域名上的统一 404（不暴露后台前端/API 痕迹） */
function interfaceNotFound() {
  return jsonResp({ code: '404', msg: '接口不存在' }, 404, corsHeaders());
}

/** 接口测试台页面（静态资源 + 一个探测端点，不查库、不校验登录） */
async function handleTester(request, env, url) {
  const m = request.method.toUpperCase();
  if (m === 'OPTIONS') return new Response(null, { status: 204 });
  if (m !== 'GET' && m !== 'HEAD') {
    return jsonResp({ ok: false, error: '测试台只支持 GET' }, 405);
  }
  // 页面用它判断「本地代理」是否可用：线上没有代理，直接告诉它走浏览器直连
  if (url.pathname === '/__ping') {
    return jsonResp({ ok: true, proxy: false, surface: 'tester' });
  }
  if (['/', '/index.html', '/tester', '/tester.html'].includes(url.pathname)) {
    const assetUrl = new URL(url.toString());
    assetUrl.pathname = '/tester.html';
    assetUrl.search = '';
    const res = await env.ASSETS.fetch(new Request(assetUrl.toString(), { method: m }));
    const headers = new Headers(res.headers);
    headers.set('cache-control', 'no-store');
    headers.set('x-content-type-options', 'nosniff');
    headers.set('x-robots-tag', 'noindex, nofollow');
    return new Response(res.body, { status: res.status, headers });
  }
  return interfaceNotFound();
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // 已知扫描器 UA（LeakIX / zgrab / nuclei / Censys …）：
      // 连域名解析和 D1 查询都不做，直接 404，也不落日志。
      if (isScannerUA(request.headers.get('user-agent'))) {
        return interfaceNotFound();
      }

      const isEntryHost = isManagedEntryHost(env, url.hostname);

      // 扫描器探测路径（.env / backup.sql / CLAUDE.md / wp-admin …）：
      // 直接 404，不查库也不写日志 —— 省 D1 读与写额度，日志只留真实调用。
      // 入口域名上的后台静态资源（/、/app.js、/style.css）不在此列。
      if (isProbePath(path) && (!isEntryHost || path.startsWith('/i/'))) {
        return interfaceNotFound();
      }

      if (!isEntryHost) {
        const app = await resolveHostApp(env, url.hostname);
        if (!app || path === '/' || isReservedEndpoint(path.slice(1))) {
          return interfaceNotFound();
        }
        return await handlePublic(request, env, ctx, url, app);
      }

      // 测试台域名：只发页面，后台 API / 静态资源都不在这条域名上
      if (isTesterHost(env, url.hostname)) return await handleTester(request, env, url);

      // 页面文件只在测试台域名上发，避免在 admin / user 入口被直接取到
      if (path === '/tester.html') return interfaceNotFound();

      if (path === '/health' || path === '/api/health') {
        return jsonResp({ ok: true, time: nowIso(), release: env.RELEASE_SHA || '', worker: env.WORKER_NAME });
      }

      if (path.startsWith('/api/')) return await handleApi(request, env, ctx, url);

      if (path.startsWith('/i/')) {
        return await handlePublic(request, env, ctx, url);
      }

      return env.ASSETS.fetch(request);
    } catch (e) {
      console.error('[fetch error]', e && e.stack ? e.stack : e);
      return jsonResp({ ok: false, error: '服务器内部错误' }, 500);
    }
  },

  async scheduled(event, env, ctx) {
    await ensureInit(env);
    const run = (async () => {
      try {
        await env.DB.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(Date.now()).run();
      } catch (e) {
        console.error('[cron session trim fail]', e);
      }
      const rows = await env.DB.prepare('SELECT * FROM apps').all();
      for (const app of rows.results || []) {
        try {
          await refreshAppStatus(env, app);
        } catch (e) {
          console.error('[cron check fail]', app.appid, e && e.message);
        }
      }

      // 日志保留上限：以后台设置为准（0 = 不清理）
      try {
        const keep = await getLogKeep(env);
        primeLogKeepSync(keep);
        const trimmed = await trimAllLogs(env, keep);
        if (trimmed.deleted) console.log('[cron log trim]', trimmed.deleted, 'rows /', trimmed.apps, 'apps');
      } catch (e) {
        console.error('[cron log trim fail]', e && e.message);
      }
    })();
    if (ctx && ctx.waitUntil) ctx.waitUntil(run);
    else await run;
  },
};
