# Deploy ManhwaKing ke Vercel

ManhwaKing jalan terpisah di Vercel — tidak perlu Nginx / PM2 / certbot.
Database akun/komentar/bookmark memakai Neon Postgres (gratis, tier Hobby).

> **Sumber data katalog: MangaDex API saja. Tidak ada scraping.**
> Judul, cover, dan chapter dari MangaDex. Tombol “Baca juga di Komiku /
> Komikindo” di halaman detail hanya tautan keluar, bukan scraping.

## 0. Yang perlu disiapkan

1. Akun GitHub (gratis) dan akun Vercel (gratis, daftar pakai GitHub).
2. Folder ini: `manhwaking-vercel/`.

## 1. Buat database gratis di Neon

1. Buka https://neon.tech — daftar (bisa pakai GitHub), buat project baru
   (mis. `manhwaking`), pilih region terdekat (Singapore).
2. Di dashboard Neon → **Connection Details** → salin connection string-nya.
   Bentuknya seperti ini:
   `postgresql://neondb_owner:xxxx@ep-xxxx.ap-southeast-1.aws.neon.tech/neondb?sslmode=require`
3. Simpan string itu baik-baik — itu `DATABASE_URL`-mu. Jangan pernah
   menaruhnya di repo / chat publik.

Alternatif kalau Neon tidak bisa: Turso (https://turso.tech) — tapi
kode di repo ini memakai driver Neon; kalau pakai Turso, `lib/db.js`
dan `scripts/migrate.js` harus diganti ke driver libSQL dulu.

## 2. Push ke GitHub

Dari laptop/PC kamu:

```bash
cd manhwaking-vercel
git init
git add .
git commit -m "ManhwaKing versi Vercel"
git branch -M main
git remote add origin https://github.com/LangsJr/manhwaking.git
git push -u origin main
```

Kalau repo `LangsJr/manhwaking` belum ada, buat dulu di github.com/new —
namanya `manhwaking`, Public, **jangan** centang “Add a README”.

## 3. Jalankan migrasi + buat admin awal

Di laptop/PC kamu (butuh Node 20+):

```bash
cd manhwaking-vercel
npm install
DATABASE_URL="postgresql://...neon.tech/...?sslmode=require" \
ADMIN_USERNAME="admin" ADMIN_PASSWORD="ganti-dengan-password-kuat-min-8-karakter" \
node scripts/migrate.js
```

Ini membuat tabel `users`, `sessions`, `comments`, `bookmarks`,
`reading_progress`, lalu membuat akun admin dari env di atas. Kalau
`ADMIN_USERNAME`/`ADMIN_PASSWORD` tidak diisi, migrasi tetap jalan —
nanti daftarkan akun biasa di `/register`, lalu promosikan di SQL Editor
Neon: `UPDATE users SET role = 'admin' WHERE username = 'namamu';`

Cek SQL-nya dulu tanpa menyentuh database: `node scripts/migrate.js --dry-run`.

## 4. Import di Vercel

1. Buka https://vercel.com/new — pilih repo `LangsJr/manhwaking` → **Import**.
2. Framework Preset: pilih **Other**.
3. Root Directory: biarkan `/` (root project ini).
4. Environment Variables — tambahkan:
   - `DATABASE_URL` = connection string Neon dari langkah 1.
   - (Opsional) `NODE_ENV` = `production`.
5. Klik **Deploy**. Tunggu 1–2 menit.

Setelah selesai, Vercel memberi URL, misalnya
`https://manhwaking.vercel.app`. Buka URL itu dan cek:
- Beranda menampilkan “ManhwaKing” dan daftar judul
- Klik satu kartu → halaman detail + daftar chapter terbuka
- Daftar di `/register`, masuk, lalu bookmark satu judul — bookmark
  harus tersimpan (cek di bagian “Bookmark Saya” di beranda)
- Buka `/admin` setelah masuk sebagai admin

## 5. Domain sendiri (opsional)

Misalnya `king.manhdes.biz.id`:

1. Di Vercel: Project → **Settings → Domains** → tambah domain itu.
2. Di Cloudflare (tempat DNS `manhdes.biz.id`): buat record **CNAME**:
   - Name: `king`
   - Target: `cname.vercel-dns.com.`
   - Proxy: matikan dulu (DNS only) saat verifikasi, setelah SSL aktif
     boleh dinyalakan lagi.
3. Tunggu 5–30 menit. SSL diurus otomatis oleh Vercel.

## 6. Refresh katalog harian

Sudah otomatis lewat GitHub Actions (`.github/workflows/refresh-catalog.yml`):
- Setiap hari jam 03:00 WIB, Action menjalankan `npm run fetch`, commit
  `data/catalog.json` kalau berubah, dan push.
- Setiap push memicu redeploy otomatis di Vercel.
- Mau refresh manual: di GitHub buka **Actions → Refresh katalog
  ManhwaKing → Run workflow**.

> **Catatan:** file workflow itu mungkin belum ikut ter-push ke GitHub
> kalau token GitHub yang dipakai tidak punya scope `workflow` (GitHub
> menolak push file `.github/workflows/` dari token itu — kejadian yang
> sama seperti repo ManhwaKunai). Kalau begitu, tambahkan manual lewat
> web GitHub: di repo buka **Add file → Create new file**, path
> `.github/workflows/refresh-catalog.yml`, salin isi file lokal itu,
> lalu **Commit**.

## Troubleshooting

- **Halaman baca jalan, tapi login/bookmark menjawab 503 “Database
  belum diatur”:** `DATABASE_URL` belum diisi di Vercel → Settings →
  Environment Variables → tambah `DATABASE_URL` → redeploy.
- **Migrasi gagal `password authentication failed`:** salin ulang
  connection string dari dashboard Neon (pastikan `sslmode=require`
  ada dan tidak ada spasi).
- **Deploy gagal / 500:** buka Vercel → Deployments → klik deployment
  yang gagal → lihat **Function Logs**. Penyebab paling umum:
  `data/catalog.json` tidak ikut ter-push.
- **Halaman 404 untuk semua rute:** pastikan `vercel.json` ada di root
  dan berisi rewrite ke `/api/index.js`.
- **Chapter tidak muncul untuk sebagian judul:** itu keterbatasan
  MangaDex (tidak semua judul punya chapter). Halaman detail tetap
  tampil dengan kotak “Chapter Tidak Tersedia di Sini” + tombol link-out.
- **Akun lama tidak bisa masuk:** benar — akun artifact Muse tidak
  pindah otomatis (lihat README.md). Daftar ulang di `/register`.
