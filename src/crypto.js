/**
 * 密码哈希 / 会话签名 / AES 加解密
 */
import {
  te,
  td,
  bytesToB64,
  b64ToBytes,
  bytesToHex,
  hexToBytes,
  tryB64ToBytes,
  b64urlEncode,
  randomHex,
} from './util.js';

/* ── 密码：PBKDF2-SHA256 ─────────────────────────────── */
// Cloudflare Workers 的 WebCrypto 限制 PBKDF2 迭代次数上限为 100000，超过会直接抛错
export const PBKDF2_ITER = 100000;

export async function hashPassword(password, saltHex) {
  const key = await crypto.subtle.importKey(
    'raw',
    te.encode(String(password)),
    'PBKDF2',
    false,
    ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    {
      name: 'PBKDF2',
      salt: hexToBytes(saltHex),
      iterations: PBKDF2_ITER,
      hash: 'SHA-256',
    },
    key,
    256,
  );
  return bytesToHex(new Uint8Array(bits));
}

export function newSalt() {
  return randomHex(16);
}

export async function verifyPassword(password, saltHex, expectedHex) {
  const got = await hashPassword(password, saltHex);
  if (got.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < got.length; i++) diff |= got.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  return diff === 0;
}

/* ── HMAC 签名 ───────────────────────────────────────── */
export async function hmacB64url(secret, data) {
  const key = await crypto.subtle.importKey(
    'raw',
    te.encode(String(secret)),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, te.encode(String(data)));
  return b64urlEncode(new Uint8Array(sig));
}

export async function signSession(payload, secret) {
  const body = b64urlEncode(te.encode(JSON.stringify(payload)));
  const sig = await hmacB64url(secret, body);
  return `${body}.${sig}`;
}

export async function verifySession(token, secret) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return null;
  const idx = token.lastIndexOf('.');
  const body = token.slice(0, idx);
  const sig = token.slice(idx + 1);
  let expect;
  try {
    expect = await hmacB64url(secret, body);
  } catch {
    return null;
  }
  if (expect !== sig) return null;
  try {
    const json = JSON.parse(td.decode(b64ToBytes(body)));
    if (json.exp && Number(json.exp) < Date.now()) return null;
    return json;
  } catch {
    return null;
  }
}

/* ── AES-CBC ─────────────────────────────────────────── */
function fitBytes(str, len) {
  const raw = te.encode(String(str ?? ''));
  const out = new Uint8Array(len);
  if (raw.length === 0) return out;
  for (let i = 0; i < len; i++) out[i] = raw[i % raw.length];
  return out;
}

/** 支持 16/24/32 字节：hex(32/48/64) 或 base64，否则用原串循环填充 */
export function parseKeyBytes(str) {
  const s = String(str ?? '').trim();
  if (/^[0-9a-fA-F]+$/.test(s) && [32, 48, 64].includes(s.length)) return hexToBytes(s);
  const b = tryB64ToBytes(s);
  if (b && [16, 24, 32].includes(b.length)) return b;
  return fitBytes(s, 32);
}

/** IV 固定 16 字节 */
export function parseIvBytes(str) {
  const s = String(str ?? '').trim();
  if (/^[0-9a-fA-F]+$/.test(s) && s.length === 32) return hexToBytes(s);
  const b = tryB64ToBytes(s);
  if (b && b.length === 16) return b;
  return fitBytes(s, 16);
}

export async function aesEncrypt(plainText, keyStr, ivStr) {
  const keyBytes = parseKeyBytes(keyStr);
  const iv = parseIvBytes(ivStr);
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['encrypt']);
  const ct = await crypto.subtle.encrypt({ name: 'AES-CBC', iv }, key, te.encode(String(plainText)));
  return bytesToB64(new Uint8Array(ct));
}

export async function aesDecrypt(cipherB64, keyStr, ivStr) {
  const keyBytes = parseKeyBytes(keyStr);
  const iv = parseIvBytes(ivStr);
  const key = await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-CBC' }, false, ['decrypt']);
  const pt = await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv },
    key,
    b64ToBytes(String(cipherB64)),
  );
  return td.decode(pt);
}

/** 生成随机 AES-256 key（hex 64）与 16 字节 IV（hex 32） */
export function generateAesMaterial() {
  return { key: randomHex(32), iv: randomHex(16) };
}

/* ── 业务加解密封装（供对外接口使用） ─────────────────── */
export async function encryptPayload(plainObj, type, keyStr, ivStr) {
  const jsonStr = JSON.stringify(plainObj);
  if (type === 'base64') {
    return bytesToB64(te.encode(jsonStr));
  }
  if (type === 'aes') {
    return aesEncrypt(jsonStr, keyStr, ivStr);
  }
  return plainObj;
}

export async function decryptPayload(cipherStr, type, keyStr, ivStr) {
  const raw = String(cipherStr ?? '');
  if (type === 'base64') {
    try {
      return JSON.parse(td.decode(b64ToBytes(raw)));
    } catch {
      throw new Error('base64 参数解析失败');
    }
  }
  if (type === 'aes') {
    try {
      const plain = await aesDecrypt(raw, keyStr, ivStr);
      return JSON.parse(plain);
    } catch {
      throw new Error('AES 参数解密失败');
    }
  }
  try {
    return JSON.parse(raw);
  } catch {
    return {};
  }
}
