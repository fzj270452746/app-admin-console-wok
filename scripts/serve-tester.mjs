#!/usr/bin/env node
/**
 * 接口测试台的本地静态服务 + 转发代理
 *
 *   node scripts/serve-tester.mjs          # 默认 http://127.0.0.1:8791
 *   PORT=8792 node scripts/serve-tester.mjs
 *   npm run tester                         # 同上
 *
 * 线上入口：TESTER_HOST由 Worker 直接发同一个文件
 * （public/tester.html），那条域名上没有 /__proxy，页面会自动走浏览器直连。
 *
 * 为什么需要它：
 *   1) 单个 HTML 用 file:// 打开时 localStorage / fetch 行为受限，用 http 源最稳；
 *   2) 页面默认走本地代理转发请求 —— 浏览器直连拿不到 x-ab-side 这类
 *      自定义响应头（CORS 只暴露安全列表），也改不了 User-Agent。
 *      代理转发在 Node 里发请求，响应头、Host、UA 全都能看能改。
 *
 * 只做本地调试用：监听 127.0.0.1，不做鉴权，别放到公网。
 */
import http from 'node:http';
import https from 'node:https';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const PAGE = join(HERE, '..', 'public', 'tester.html');
const PORT = Number(process.env.PORT || 8791);
const HOST = process.env.HOST || '127.0.0.1';
const MAX_BODY = 4 * 1024 * 1024;      // 4 MB 请求体上限
const DEFAULT_TIMEOUT = 20000;
// PROXY=0：模拟线上（Worker 发页面、没有本地代理）的行为，页面会自动切成浏览器直连
const PROXY_ON = String(process.env.PROXY ?? '1') !== '0';

/** 把一次请求转发到目标地址（不改写，只透传） */
function forward({ url, method = 'GET', headers = {}, body = '', timeout = DEFAULT_TIMEOUT }) {
  return new Promise((resolve, reject) => {
    let target;
    try { target = new URL(url); } catch { return reject(new Error('目标 URL 无效')); }
    if (!/^https?:$/.test(target.protocol)) return reject(new Error('只支持 http / https'));

    const lib = target.protocol === 'https:' ? https : http;
    const outHeaders = {};
    for (const [k, v] of Object.entries(headers || {})) outHeaders[k] = String(v);
    const payload = body ? Buffer.from(body, 'utf8') : null;
    if (payload) outHeaders['content-length'] = String(payload.length);

    const req = lib.request(
      {
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || undefined,
        path: target.pathname + target.search,
        method: String(method || 'GET').toUpperCase(),
        headers: outHeaders,
        timeout: Math.min(Math.max(Number(timeout) || DEFAULT_TIMEOUT, 500), 60000),
      },
      (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (c) => {
          size += c.length;
          if (size > MAX_BODY) { req.destroy(new Error('响应超过 4 MB')); return; }
          chunks.push(c);
        });
        res.on('end', () => resolve({
          status: res.statusCode || 0,
          statusText: res.statusMessage || '',
          headers: res.headers,
          rawHeaders: res.rawHeaders,
          body: Buffer.concat(chunks).toString('utf8'),
        }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('请求超时')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

function sendJson(res, code, obj) {
  const text = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    'cache-control': 'no-store',
  });
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('请求体超过 4 MB')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || `${HOST}:${PORT}`}`);

  try {
    // 健康检查：页面用它判断代理是否可用
    if (url.pathname === '/__ping') {
      return sendJson(res, 200, { ok: true, proxy: PROXY_ON, node: process.version, version: 1 });
    }

    // 转发代理
    if (url.pathname === '/__proxy' && req.method === 'POST') {
      if (!PROXY_ON) return sendJson(res, 200, { ok: false, error: '本地代理已关闭（PROXY=0）' });
      let payload;
      try {
        payload = JSON.parse(await readBody(req));
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: '代理入参不是合法 JSON：' + e.message });
      }
      try {
        const out = await forward(payload || {});
        return sendJson(res, 200, { ok: true, ...out });
      } catch (e) {
        return sendJson(res, 200, { ok: false, error: e.message || '转发失败' });
      }
    }

    if (url.pathname === '/' || url.pathname === '/index.html') {
      const html = await readFile(PAGE, 'utf8');
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'content-length': Buffer.byteLength(html),
        'cache-control': 'no-store',
      });
      return res.end(html);
    }

    if (url.pathname === '/favicon.ico') { res.writeHead(204); return res.end(); }

    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Not Found');
  } catch (e) {
    sendJson(res, 500, { ok: false, error: e.message });
  }
});

server.listen(PORT, HOST, () => {
  console.log(`\n  接口测试台  →  http://${HOST}:${PORT}\n`);
  console.log(`  页面文件    →  ${PAGE}`);
  console.log(PROXY_ON
    ? `  本地代理    →  POST /__proxy（转发任意 http/https 目标，可自定义 UA / Host）`
    : `  本地代理    →  已关闭（PROXY=0），页面走浏览器直连`);
  console.log(`  Ctrl+C 退出\n`);
});
