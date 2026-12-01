'use strict';
/**
 * db.js — akses database ManhwaKing (Neon Postgres, serverless).
 *
 * Dipilih Neon karena driver @neondatabase/serverless memakai HTTP,
 * bukan koneksi TCP persisten — cocok untuk Vercel serverless yang
 * tidak mempertahankan koneksi antar-invokasi. Alternatif yang
 * dipertimbangkan: Turso/libSQL (juga serverless, tapi butuh driver
 * dan cara query yang berbeda); SQLite file DITOLAK karena filesystem
 * Vercel bersifat ephemeral — data akan hilang tiap deploy/instansi
 * baru. Penyimpanan di memori juga ditolak karena alasan yang sama.
 *
 * Semua akses lewat env var DATABASE_URL — tidak ada URL/kredensial
 * yang di-hardcode di repo. Kalau DATABASE_URL tidak ada, semua
 * fungsi DB melempar DbUnavailable dan endpoint API menjawab 503
 * dengan pesan yang jelas (halaman baca tetap jalan — katalog dan
 * reader tidak butuh database).
 */
let cachedSql = null;

class DbUnavailable extends Error {
  constructor(message) {
    super(message || 'Database belum diatur (DATABASE_URL kosong).');
    this.name = 'DbUnavailable';
    this.status = 503;
  }
}

function dbAvailable() {
  return Boolean(process.env.DATABASE_URL);
}

function getSql() {
  if (!process.env.DATABASE_URL) return null;
  if (!cachedSql) {
    // eslint-disable-next-line global-require
    const { neon } = require('@neondatabase/serverless');
    cachedSql = neon(process.env.DATABASE_URL);
  }
  return cachedSql;
}

/**
 * Jalankan satu query berparameter. Mengembalikan array baris
 * (seperti yang dikembalikan sql.query() milik driver Neon).
 * Melempar DbUnavailable kalau DATABASE_URL tidak diatur.
 */
async function dbQuery(text, values) {
  const sql = getSql();
  if (!sql) throw new DbUnavailable();
  return sql.query(text, values || []);
}

async function dbOne(text, values) {
  const rows = await dbQuery(text, values);
  return rows[0] || null;
}

module.exports = { dbQuery, dbOne, dbAvailable, DbUnavailable };
