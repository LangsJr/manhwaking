'use strict';
/**
 * auth.js — password hashing (scrypt, Node crypto bawaan) + sesi.
 *
 * scrypt dipilih karena sudah ada di Node crypto (tidak butuh modul
 * native seperti bcrypt yang susah di-build di Vercel). Format hash
 * yang disimpan: "scrypt$<salt-hex>$<hash-hex>" (N=16384, r=8, p=1,
 * keylen 64). Password plain TIDAK PERNAH disimpan.
 *
 * Sesi: token acak 32 byte (hex), disimpan di tabel sessions dengan
 * masa berlaku 30 hari. Token dikirim lewat cookie HttpOnly
 * `mk_session` (dan diterima juga lewat header Authorization: Bearer
 * untuk klien API). Cookie Secure hanya di production (https).
 */
const crypto = require('crypto');
const { dbQuery, dbOne, DbUnavailable } = require('./db');
const queries = require('./queries');

const SESSION_COOKIE = 'mk_session';
const SESSION_DAYS = 30;

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
  return `scrypt$${salt.toString('hex')}$${hash.toString('hex')}`;
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored || '').split('$');
    if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
    const salt = Buffer.from(parts[1], 'hex');
    const expected = Buffer.from(parts[2], 'hex');
    const actual = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1 });
    if (actual.length !== expected.length) return false;
    return crypto.timingSafeEqual(actual, expected);
  } catch (e) {
    return false;
  }
}

function newSessionToken() {
  return crypto.randomBytes(32).toString('hex');
}

function parseCookies(req) {
  const out = {};
  const header = req.headers && req.headers.cookie;
  if (!header) return out;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function sessionTokenFromRequest(req) {
  const cookies = parseCookies(req);
  if (cookies[SESSION_COOKIE]) return cookies[SESSION_COOKIE];
  const auth = req.headers && req.headers.authorization;
  if (auth && auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return null;
}

function setSessionCookie(res, token, expiresAt) {
  const parts = [
    `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
    'HttpOnly',
    'SameSite=Lax',
    'Path=/',
    `Expires=${new Date(expiresAt).toUTCString()}`,
  ];
  if (process.env.NODE_ENV === 'production' || process.env.VERCEL) parts.push('Secure');
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  res.setHeader(
    'Set-Cookie',
    `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT`,
  );
}

async function createSession(userId) {
  const token = newSessionToken();
  const expiresAt = new Date(Date.now() + SESSION_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const query = queries.createSession({ token, userId, expiresAt });
  await dbQuery(query.text, query.values);
  return { token, expiresAt };
}

/**
 * Ambil user dari token sesi. Mengembalikan null kalau tidak ada
 * sesi / sesi kedaluwarsa / user di-banned. Melempar DbUnavailable
 * kalau database belum diatur (pemanggil mengubahnya jadi 503).
 */
async function getAuthUser(req) {
  const token = sessionTokenFromRequest(req);
  if (!token) return null;
  const query = queries.findSessionWithUser(token);
  const row = await dbOne(query.text, query.values);
  if (!row) return null;
  if (new Date(row.expires_at).getTime() < Date.now()) {
    const del = queries.deleteSession(token);
    await dbQuery(del.text, del.values).catch(() => {});
    return null;
  }
  if (row.banned) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    banned: row.banned,
  };
}

function publicUser(row) {
  if (!row) return null;
  return {
    id: row.id,
    username: row.username,
    displayName: row.display_name,
    role: row.role,
    banned: row.banned,
    createdAt: row.created_at,
  };
}

module.exports = {
  SESSION_COOKIE,
  hashPassword,
  verifyPassword,
  createSession,
  getAuthUser,
  setSessionCookie,
  clearSessionCookie,
  publicUser,
  DbUnavailable,
};
