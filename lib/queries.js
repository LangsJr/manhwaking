'use strict';
/**
 * queries.js — SEMUA SQL ManhwaKing di satu tempat.
 *
 * Tujuannya: satu sumber kebenaran untuk SQL, dipakai oleh api/index.js
 * (lewat lib/db.js, driver Neon) dan oleh scripts/migrate.js. File ini
 * TIDAK mengimpor driver database apa pun, jadi SQL-nya bisa diuji
 * dengan Postgres apa saja (mis. pg-mem di /tmp) tanpa kredensial Neon.
 *
 * Aturan: semua nilai lewat placeholder $1, $2, ... — JANGAN pernah
 * menempelkan input user ke string SQL.
 */

// ---------------------------------------------------------------- migrasi
const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  username TEXT NOT NULL UNIQUE,
  password_hash TEXT NOT NULL,
  display_name TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'admin')),
  banned BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS sessions (
  token TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at TIMESTAMPTZ NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS comments (
  id BIGSERIAL PRIMARY KEY,
  title_id TEXT NOT NULL,
  chapter_id TEXT,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  body TEXT NOT NULL CHECK (char_length(body) <= 1000),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS bookmarks (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, title_id)
);
CREATE TABLE IF NOT EXISTS reading_progress (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title_id TEXT NOT NULL,
  chapter_id TEXT NOT NULL,
  chapter_number TEXT NOT NULL DEFAULT '',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, title_id)
);
CREATE INDEX IF NOT EXISTS idx_comments_title ON comments (title_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id);
CREATE INDEX IF NOT EXISTS idx_progress_user ON reading_progress (user_id, updated_at DESC);
`;

// Membagi MIGRATION_SQL menjadi statement-statement tunggal (untuk
// driver yang tidak menerima multi-statement sekaligus).
function migrationStatements() {
  return MIGRATION_SQL.split(';')
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// ------------------------------------------------------------------ users
const q = (text, values) => ({ text, values: values || [] });

function createUser({ id, username, passwordHash, displayName, role }) {
  return q(
    `INSERT INTO users (id, username, password_hash, display_name, role)
     VALUES ($1, $2, $3, $4, $5)
     RETURNING id, username, display_name, role, banned, created_at`,
    [id, username, passwordHash, displayName, role || 'user'],
  );
}
function findUserByUsername(username) {
  return q(
    `SELECT id, username, password_hash, display_name, role, banned, created_at
     FROM users WHERE username = $1`,
    [username],
  );
}
function findUserById(id) {
  return q(
    `SELECT id, username, display_name, role, banned, created_at
     FROM users WHERE id = $1`,
    [id],
  );
}
function updatePassword(userId, passwordHash) {
  return q(
    `UPDATE users SET password_hash = $2, updated_at = now() WHERE id = $1`,
    [userId, passwordHash],
  );
}
function listUsersAdmin() {
  return q(
    `SELECT u.id, u.username, u.display_name, u.role, u.banned, u.created_at,
            (SELECT COUNT(*) FROM comments c WHERE c.user_id = u.id) AS comment_count
     FROM users u ORDER BY u.created_at DESC`,
    [],
  );
}
function setUserRole(userId, role) {
  return q(
    `UPDATE users SET role = $2, updated_at = now() WHERE id = $1
     RETURNING id, username, display_name, role, banned`,
    [userId, role],
  );
}
function setUserBanned(userId, banned) {
  return q(
    `UPDATE users SET banned = $2, updated_at = now() WHERE id = $1
     RETURNING id, username, display_name, role, banned`,
    [userId, banned],
  );
}
function deleteUser(userId) {
  return q(`DELETE FROM users WHERE id = $1`, [userId]);
}
function countUsers() {
  return q(`SELECT COUNT(*)::int AS n FROM users`, []);
}

// --------------------------------------------------------------- sessions
function createSession({ token, userId, expiresAt }) {
  return q(
    `INSERT INTO sessions (token, user_id, expires_at) VALUES ($1, $2, $3)`,
    [token, userId, expiresAt],
  );
}
function findSessionWithUser(token) {
  return q(
    `SELECT s.token, s.expires_at,
            u.id, u.username, u.display_name, u.role, u.banned
     FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.token = $1`,
    [token],
  );
}
function deleteSession(token) {
  return q(`DELETE FROM sessions WHERE token = $1`, [token]);
}
function deleteSessionsByUser(userId) {
  return q(`DELETE FROM sessions WHERE user_id = $1`, [userId]);
}

// --------------------------------------------------------------- comments
function createComment({ titleId, chapterId, userId, body }) {
  return q(
    `INSERT INTO comments (title_id, chapter_id, user_id, body)
     VALUES ($1, $2, $3, $4)
     RETURNING id, title_id, chapter_id, user_id, body, created_at`,
    [titleId, chapterId || null, userId, body],
  );
}
function listComments(titleId, chapterId) {
  if (chapterId) {
    return q(
      `SELECT c.id, c.title_id, c.chapter_id, c.body, c.created_at, c.updated_at,
              u.username, u.display_name
       FROM comments c JOIN users u ON u.id = c.user_id
       WHERE c.title_id = $1 AND c.chapter_id = $2
       ORDER BY c.created_at DESC LIMIT 200`,
      [titleId, chapterId],
    );
  }
  return q(
    `SELECT c.id, c.title_id, c.chapter_id, c.body, c.created_at, c.updated_at,
            u.username, u.display_name
     FROM comments c JOIN users u ON u.id = c.user_id
     WHERE c.title_id = $1 AND c.chapter_id IS NULL
     ORDER BY c.created_at DESC LIMIT 200`,
    [titleId],
  );
}
function findCommentById(id) {
  return q(
    `SELECT id, title_id, chapter_id, user_id, body, created_at FROM comments WHERE id = $1`,
    [id],
  );
}
function updateComment(id, body) {
  return q(
    `UPDATE comments SET body = $2, updated_at = now() WHERE id = $1
     RETURNING id, title_id, chapter_id, user_id, body, created_at, updated_at`,
    [id, body],
  );
}
function deleteComment(id) {
  return q(`DELETE FROM comments WHERE id = $1`, [id]);
}
function listCommentsAdmin(limit) {
  return q(
    `SELECT c.id, c.title_id, c.chapter_id, c.body, c.created_at,
            u.username, u.display_name
     FROM comments c JOIN users u ON u.id = c.user_id
     ORDER BY c.created_at DESC LIMIT $1`,
    [limit || 100],
  );
}

// -------------------------------------------------------------- bookmarks
function findBookmark(userId, titleId) {
  return q(
    `SELECT user_id, title_id FROM bookmarks WHERE user_id = $1 AND title_id = $2`,
    [userId, titleId],
  );
}
function insertBookmark(userId, titleId) {
  return q(
    `INSERT INTO bookmarks (user_id, title_id) VALUES ($1, $2)
     ON CONFLICT (user_id, title_id) DO NOTHING`,
    [userId, titleId],
  );
}
function deleteBookmark(userId, titleId) {
  return q(
    `DELETE FROM bookmarks WHERE user_id = $1 AND title_id = $2`,
    [userId, titleId],
  );
}
function listBookmarks(userId) {
  return q(
    `SELECT title_id, created_at FROM bookmarks
     WHERE user_id = $1 ORDER BY created_at DESC`,
    [userId],
  );
}

// -------------------------------------------------------- reading progress
function upsertProgress({ userId, titleId, chapterId, chapterNumber }) {
  return q(
    `INSERT INTO reading_progress (user_id, title_id, chapter_id, chapter_number, updated_at)
     VALUES ($1, $2, $3, $4, now())
     ON CONFLICT (user_id, title_id) DO UPDATE
     SET chapter_id = EXCLUDED.chapter_id,
         chapter_number = EXCLUDED.chapter_number,
         updated_at = now()`,
    [userId, titleId, chapterId, chapterNumber || ''],
  );
}
function listProgress(userId) {
  return q(
    `SELECT title_id, chapter_id, chapter_number, updated_at
     FROM reading_progress WHERE user_id = $1 ORDER BY updated_at DESC LIMIT 50`,
    [userId],
  );
}
function getProgress(userId, titleId) {
  return q(
    `SELECT title_id, chapter_id, chapter_number, updated_at
     FROM reading_progress WHERE user_id = $1 AND title_id = $2`,
    [userId, titleId],
  );
}

// ------------------------------------------------------------------- admin
function adminStats() {
  return q(
    `SELECT
       (SELECT COUNT(*)::int FROM users) AS users,
       (SELECT COUNT(*)::int FROM comments) AS comments,
       (SELECT COUNT(*)::int FROM bookmarks) AS bookmarks,
       (SELECT COUNT(*)::int FROM reading_progress) AS progress_rows,
       (SELECT COUNT(*)::int FROM users WHERE role = 'admin') AS admins`,
    [],
  );
}

module.exports = {
  MIGRATION_SQL,
  migrationStatements,
  createUser,
  findUserByUsername,
  findUserById,
  updatePassword,
  listUsersAdmin,
  setUserRole,
  setUserBanned,
  deleteUser,
  countUsers,
  createSession,
  findSessionWithUser,
  deleteSession,
  deleteSessionsByUser,
  createComment,
  listComments,
  findCommentById,
  updateComment,
  deleteComment,
  listCommentsAdmin,
  findBookmark,
  insertBookmark,
  deleteBookmark,
  listBookmarks,
  upsertProgress,
  listProgress,
  getProgress,
  adminStats,
};
