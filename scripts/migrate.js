#!/usr/bin/env node
/**
 * migrate.js — buat tabel ManhwaKing di Neon Postgres + seed admin awal.
 *
 * Cara pakai:
 *   # 1. Buat database gratis di Neon (lihat DEPLOY-VERCEL.md), lalu:
 *   DATABASE_URL="postgresql://user:pass@ep-xxx.neon.tech/db?sslmode=require" \
 *   ADMIN_USERNAME="admin" ADMIN_PASSWORD="ganti-password-yang-kuat" \
 *   node scripts/migrate.js
 *
 *   # Hanya tampilkan SQL tanpa menyentuh database:
 *   node scripts/migrate.js --dry-run
 *
 * Tabel yang dibuat (lihat lib/queries.js MIGRATION_SQL):
 * users, sessions, comments, bookmarks, reading_progress.
 * Admin awal dibuat dari env ADMIN_USERNAME / ADMIN_PASSWORD kalau
 * keduanya diisi dan username itu belum ada. Kalau env tidak diisi,
 * migrasi tetap jalan — admin bisa dibuat nanti dengan mendaftarkan
 * akun biasa lalu menjalankan:
 *   UPDATE users SET role = 'admin' WHERE username = 'namamu';
 * di SQL Editor Neon.
 */
'use strict';

const { migrationStatements } = require('../lib/queries');
const { hashPassword } = require('../lib/auth');
const crypto = require('crypto');

async function main() {
  const dryRun = process.argv.includes('--dry-run');
  const statements = migrationStatements();

  if (dryRun) {
    console.log('-- DRY RUN: SQL migrasi ManhwaKing (tidak ada koneksi DB) --');
    for (const s of statements) console.log(`${s};\n`);
    console.log('-- akhir DDL --');
    return;
  }

  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('ERROR: DATABASE_URL belum diatur.');
    console.error('Isi dengan connection string Neon, contoh:');
    console.error('  DATABASE_URL="postgresql://user:pass@ep-xxx.neon.tech/dbname?sslmode=require" node scripts/migrate.js');
    console.error('Atau jalankan dengan --dry-run untuk melihat SQL-nya saja.');
    process.exit(1);
  }

  const { neon } = require('@neondatabase/serverless');
  const sql = neon(url);
  console.log('Menjalankan migrasi...');
  for (const statement of statements) {
    await sql.query(statement);
  }
  console.log(`OK: ${statements.length} statement DDL berhasil.`);

  const adminUser = process.env.ADMIN_USERNAME;
  const adminPass = process.env.ADMIN_PASSWORD;
  if (adminUser && adminPass) {
    if (adminPass.length < 8) {
      console.error('ERROR: ADMIN_PASSWORD minimal 8 karakter.');
      process.exit(1);
    }
    const existing = await sql.query('SELECT id, role FROM users WHERE username = $1', [adminUser]);
    if (existing.length > 0) {
      if (existing[0].role !== 'admin') {
        await sql.query("UPDATE users SET role = 'admin', updated_at = now() WHERE username = $1", [adminUser]);
        console.log(`OK: user "${adminUser}" dipromosikan menjadi admin.`);
      } else {
        console.log(`OK: admin "${adminUser}" sudah ada, tidak dibuat ulang.`);
      }
    } else {
      const id = crypto.randomUUID();
      await sql.query(
        'INSERT INTO users (id, username, password_hash, display_name, role) VALUES ($1, $2, $3, $4, $5)',
        [id, adminUser, hashPassword(adminPass), adminUser, 'admin'],
      );
      console.log(`OK: admin "${adminUser}" dibuat. Segera ganti password-nya setelah login pertama.`);
    }
  } else {
    console.log('Catatan: ADMIN_USERNAME/ADMIN_PASSWORD tidak diisi — admin awal tidak dibuat.');
    console.log("Daftarkan akun biasa di /register, lalu promosikan di SQL Editor Neon:");
    console.log("  UPDATE users SET role = 'admin' WHERE username = 'namamu';");
  }
  console.log('Migrasi selesai.');
}

main().catch((err) => {
  console.error('GAGAL migrasi:', err && err.message ? err.message : err);
  process.exit(1);
});
