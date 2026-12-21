#!/usr/bin/env node
/**
 * App Store 查询中转（极简版，零依赖）
 *
 * 为什么需要它：
 *   Cloudflare Workers 的出口 IP 是共享的，itunes.apple.com 的 lookup 接口
 *   对这类 IP 经常直接回 403（不是你的配置问题）。把本脚本跑在任何「非 Cloudflare」
 *   的机器上（VPS / 群晖 / Deno Deploy / 家里的旧电脑都行），然后在后台
 *   「系统设置 → 查询中转」里填它的地址即可绕过去。
 *
 * 启动：
 *   node scripts/appstore-relay.mjs            # 默认监听 0.0.0.0:8799
 *   PORT=9000 node scripts/appstore-relay.mjs
 *
 * 后台里填（两种写法都支持）：
 *   https://relay.example.com/?url={url}
 *   https://relay.example.com/
 *
 * 手动验证：
 *   curl 'http://127.0.0.1:8799/?url=https%3A%2F%2Fitunes.apple.com%2Flookup%3Fid%3D284882215%26country%3Dus'
 *
 * 安全：只允许中转 itunes.apple.com / apps.apple.com，避免变成开放代理。
 */
import http from 'node:http';

const PORT = Number(process.env.PORT || 8799);
const HOST = process.env.HOST || '0.0.0.0';
const ALLOWED = new Set(['itunes.apple.com', 'apps.apple.com']);
const TIMEOUT_MS = 10_000;

function pickTarget(rawUrl) {
  const u = new URL(rawUrl, 'http://localhost');
  const fromQuery = u.searchParams.get('url');
  if (fromQuery) return fromQuery;
  // 前缀式：/?… 之外，/https://itunes.apple.com/… 也吃
  const rest = rawUrl.replace(/^\/+/, '');
  if (/^https?:\/\//i.test(rest)) return decodeURIComponent(rest);
  return '';
}

async function handle(rawUrl) {
  const target = pickTarget(rawUrl);
  if (!target) return { status: 400, body: { error: 'missing url' } };

  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return { status: 400, body: { error: 'bad url' } };
  }
  if (!/^https?:$/.test(parsed.protocol) || !ALLOWED.has(parsed.hostname)) {
    return { status: 403, body: { error: 'host not allowed: ' + parsed.hostname } };
  }

  const res = await fetch(parsed.toString(), {
    headers: {
      accept: 'application/json',
      'user-agent': 'AppAdminConsole-Relay/1.0',
    },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  return { status: res.status, body: text };
}

const server = http.createServer(async (req, res) => {
  const cors = {
    'access-control-allow-origin': '*',
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
  };
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { ...cors, 'access-control-allow-methods': 'GET,OPTIONS' });
    res.end();
    return;
  }
  if (req.method !== 'GET') {
    res.writeHead(405, cors);
    res.end(JSON.stringify({ error: 'method not allowed' }));
    return;
  }
  const t0 = Date.now();
  try {
    const r = await handle(req.url || '');
    res.writeHead(r.status, cors);
    res.end(typeof r.body === 'string' ? r.body : JSON.stringify(r.body));
    console.log(`${new Date().toISOString()} ${r.status} ${Date.now() - t0}ms ${(req.url || '').slice(0, 120)}`);
  } catch (e) {
    res.writeHead(502, cors);
    res.end(JSON.stringify({ error: String((e && e.message) || e) }));
    console.log(`${new Date().toISOString()} 502 ${Date.now() - t0}ms ${String(e && e.message)}`);
  }
});

server.listen(PORT, HOST, () => {
  console.log(`App Store relay listening on http://${HOST}:${PORT}`);
  console.log(`后台填： http://<这台机器的地址>:${PORT}/?url={url}`);
});
