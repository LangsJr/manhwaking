# ManhwaKing — versi Vercel

Situs baca manhwa berbahasa Indonesia, versi Vercel (serverless) dari
artifact ManhwaKing. Aksen biru muda (#38bdf8 / #7dd3fc) di atas navy gelap.

- **Katalog:** 153 judul dari MangaDex — 120 judul seed ManhwaKing asli
  (`data/seed.json`) + 33 judul perluasan paling banyak diikuti, dan 2
  judul eksternal-only (Solo Leveling, Beware the Villainess!). Cover,
  rating, dan deskripsi dari MangaDex. Direfresh harian lewat GitHub
  Actions (`.github/workflows/refresh-catalog.yml`).
- **Chapter:** daftar chapter diambil server-side dari MangaDex dalam
  **semua bahasa, paginasi sampai tuntas** (bukan cuma ID/EN, bukan cuma
  100 pertama). Contoh yang sudah diperbaiki: Eleceed 427 chapter, Nano
  Machine 151, Omniscient Reader 77. Deduplikasi per nomor chapter:
  utamakan yang punya halaman hosted, lalu bahasa id > ms > en > es-la >
  pt-br > es > fr > lainnya. Reader mengambil URL gambar dari MangaDex
  at-home API di server (kualitas penuh, fallback data-saver) — inilah
  yang membuat reader jalan, sementara versi statis/artifact gagal
  karena browser diblokir saat mengambil data chapter langsung.
- **Akun & database (baru di versi Vercel ini):** akun pengguna, admin,
  komentar, bookmark, dan reading progress memakai **Neon Postgres**
  (driver serverless `@neondatabase/serverless`, tanpa koneksi TCP
  persisten — cocok untuk Vercel serverless). Alternatif yang
  dipertimbangkan: Turso/libSQL (juga serverless, tapi driver dan cara
  query berbeda). SQLite file DITOLAK karena filesystem Vercel
  ephemeral — data akan hilang tiap deploy. Penyimpanan memori juga
  ditolak karena alasan yang sama.
- **Yang ADA di versi ini:** register, login (cookie sesi HttpOnly),
  logout, getme, ganti password, toggle bookmark, library (bookmark +
  progress/riwayat), simpan progress baca, komentar (tulis/edit/hapus,
  pemilik atau admin), admin (statistik, daftar user, daftar komentar,
  ubah role, blokir/buka blokir, hapus user). Password di-hash dengan
  Node crypto scrypt — tidak pernah disimpan plain.
- **Yang TIDAK ADA (beda dari artifact fullstack):** tidak ada sistem
  akun di dalam artifact Muse — akun di sini terpisah. Tidak ada
  notifikasi, tidak ada panel analitik, tidak ada rate limiting
  (tier Hobby v1). Tamu tetap bisa membaca; bookmark & riwayat tamu
  disimpan di localStorage perangkat sebagai cadangan.

## Data lama — jujur saja

- **Katalog (judul/cover) ikut pindah:** diambil ulang dari MangaDex,
  jadi sama dengan ManhwaKing asli.
- **Akun pengguna lama dari artifact Muse TIDAK bisa dipindahkan
  otomatis.** Password mereka ter-hash di dalam runtime Muse dan tidak
  ada ekspor admin yang bisa diakses dari sini. Pengguna lama harus
  **daftar ulang** sekali di versi Vercel. Tidak ada data user lama yang
  dikarang atau disalin ke sini. Kalau user nanti memberikan akses admin
  untuk mengekspor daftar user-nya, migrasi bisa dibantu manual —
  itupun hanya username/display name, password tetap harus dibuat ulang.

## Struktur

- `api/index.js` — aplikasi Express serverless (halaman + API JSON).
- `lib/db.js` — koneksi Neon lewat `DATABASE_URL` (503 rapi kalau kosong).
- `lib/auth.js` — hash scrypt + sesi (cookie `mk_session`, 30 hari).
- `lib/queries.js` — SEMUA SQL di satu tempat (dipakai app + migrate).
- `scripts/fetch-catalog.js` — bangun `data/catalog.json` dari MangaDex.
- `scripts/migrate.js` — buat tabel + seed admin awal.
- `data/catalog.json` — 153 judul (dibangun 2026-12-01).
- `data/seed.json` — 120 judul seed ManhwaKing asli.
- `.github/workflows/refresh-catalog.yml` — refresh katalog harian.

## Jalankan lokal

```bash
npm install
npm start          # http://localhost:3000
```

Tanpa `DATABASE_URL`, halaman baca tetap jalan; endpoint akun/komentar/
bookmark menjawab 503 dengan pesan yang jelas. Dengan database (lihat
DEPLOY-VERCEL.md), semua fitur akun jalan.

## Deploy

Lihat [DEPLOY-VERCEL.md](DEPLOY-VERCEL.md).
