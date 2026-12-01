#!/usr/bin/env node
/**
 * fetch-catalog.js — bangun data/catalog.json ManhwaKing dari MangaDex API.
 * TIDAK scraping situs mana pun. Hanya memakai MangaDex API publik.
 * Jalankan:  npm run fetch
 * Dijadwalkan harian lewat .github/workflows/refresh-catalog.yml.
 *
 * Sumber judul (dipilih sesuai instruksi build):
 *  1. data/seed.json — 120 judul katalog ManhwaKing asli (dari artifact
 *     ManhwaKing; judul/deskripsi Bahasa Indonesia, rating, follows).
 *     Metadata seed dipakai sebagai sumber utama supaya refresh tidak
 *     menimpa deskripsi Indonesia dengan deskripsi Inggris dari API.
 *  2. Perluasan — manhwa Korea paling banyak diikuti dari MangaDex
 *     (offset 100, lalu 200 bila perlu) sampai total katalog = 153 judul.
 *     Judul perluasan memakai metadata segar dari API (seperti Kunai).
 *  3. Judul berlisensi tanpa chapter hosted di MangaDex ditandai
 *     externalOnly dan HANYA ditautkan ke penerbit resmi — tidak ada
 *     chapter, tidak ada gambar chapter, tidak ada scraping:
 *       - Solo Leveling (32d76d19-...) — Tapas / KakaoPage / Yen Press.
 *         (Feed live sempat menunjukkan beberapa chapter hosted dalam
 *         bahasa lain, tapi sebagai judul berlisensi ia tetap hanya
 *         ditautkan ke resmi, sesuai kebijakan ManhwaKing.)
 *       - Beware the Villainess! (85b51b37-...) — feed MangaDex total 0
 *         di semua bahasa, jadi memang tidak ada chapter yang bisa
 *         ditampilkan; hanya tautan ke halaman MangaDex-nya.
 *     A Returner's Magic Should Be Special (6a468761-...) sempat
 *     ditandai hosted:false di katalog lama, tapi feed live menunjukkan
 *     chapter hosted (mis. ch 234, 18 halaman, bahasa Prancis) — jadi
 *     ia judul normal di build ini.
 *
 * Model per judul:
 * { id, title, altTitle, description, status, year, tags[], rating,
 *   followedCount, coverUrl, updatedAt, externalOnly?, externalLinks? }
 */
'use strict';
const fs = require('fs');
const path = require('path');

const SEED_PATH = path.join(__dirname, '..', 'data', 'seed.json');
const OUT = path.join(__dirname, '..', 'data', 'catalog.json');
const API = 'https://api.mangadex.org';
const UA = { 'User-Agent': 'ManhwaKing/1.0 (catalog fetcher; contact: admin@manhwaking.example.com)' };

const TARGET_NORMAL = 151; // + 2 externalOnly = 153 total
const EXTERNAL_ONLY = {
  '32d76d19-8a05-4db0-9fc2-e0b0648fe9d0': [
    { label: 'Baca resmi di Tapas', url: 'https://tapas.io/series/solo-leveling' },
    { label: 'KakaoPage (resmi)', url: 'https://page.kakao.com/' },
    { label: 'Yen Press (edisi cetak / digital)', url: 'https://yenpress.com/series/solo-leveling' },
  ],
  '85b51b37-0ce6-4144-a19b-6b064bc2c2ae': [
    { label: 'Lihat di MangaDex', url: 'https://mangadex.org/title/85b51b37-0ce6-4144-a19b-6b064bc2c2ae' },
  ],
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchJson(url) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(30000) });
  if (!res.ok) throw new Error(`MangaDex ${res.status} untuk ${url}`);
  return res.json();
}

function pickTitle(attr) {
  const t = attr.title || {};
  return t.id || t.en || Object.values(t)[0] || 'Tanpa Judul';
}
function pickDescription(attr) {
  const d = attr.description || {};
  return d.id || d.en || Object.values(d)[0] || '';
}
function coverUrlFor(item) {
  const coverRel = (item.relationships || []).find((r) => r.type === 'cover_art');
  const fileName = coverRel && coverRel.attributes ? coverRel.attributes.fileName : '';
  return fileName ? `https://uploads.mangadex.org/covers/${item.id}/${fileName}.256.jpg` : '';
}

// Ambil metadata + cover untuk sekumpulan ID (batch max 100).
async function fetchMangaByIds(ids) {
  const out = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    const qs = batch.map((id) => `ids[]=${encodeURIComponent(id)}`).join('&')
      + '&limit=100&includes[]=cover_art';
    const json = await fetchJson(`${API}/manga?${qs}`);
    for (const item of json.data || []) out.set(item.id, item);
    await sleep(300);
  }
  return out;
}

async function fetchStats(ids) {
  const stats = new Map();
  for (let i = 0; i < ids.length; i += 100) {
    const batch = ids.slice(i, i + 100);
    const qs = batch.map((id) => `manga[]=${encodeURIComponent(id)}`).join('&');
    try {
      const json = await fetchJson(`${API}/statistics/manga?${qs}`);
      for (const [id, s] of Object.entries(json.statistics || {})) stats.set(id, s);
    } catch (e) {
      console.warn('Statistik MangaDex gagal untuk satu batch, lanjut tanpa rating:', e.message);
    }
    await sleep(300);
  }
  return stats;
}

// Satu halaman manhwa Korea paling banyak diikuti (untuk perluasan).
async function fetchTopFollowed(offset) {
  const qs = [
    'limit=100', `offset=${offset}`,
    'originalLanguage[]=ko',
    'contentRating[]=safe', 'contentRating[]=suggestive',
    'order[followedCount]=desc',
    'includes[]=cover_art',
  ].join('&');
  const json = await fetchJson(`${API}/manga?${qs}`);
  await sleep(300);
  return json.data || [];
}

async function main() {
  const seed = JSON.parse(fs.readFileSync(SEED_PATH, 'utf8'));
  console.log(`Seed ManhwaKing: ${seed.length} judul`);

  const byId = new Map(); // id -> judul katalog (normal)
  const external = [];
  for (const s of seed) {
    if (EXTERNAL_ONLY[s.id]) {
      external.push({
        id: s.id,
        title: s.title,
        altTitle: (s.alts || [])[0] || '',
        description: s.desc || '',
        status: s.status || 'unknown',
        year: s.year || null,
        tags: (s.genres || []).slice(0, 8),
        rating: s.rating ?? null,
        followedCount: s.follows || 0,
        coverUrl: '',
        updatedAt: '',
        externalOnly: true,
        externalLinks: EXTERNAL_ONLY[s.id],
      });
    } else {
      byId.set(s.id, {
        id: s.id,
        title: s.title,
        altTitle: (s.alts || [])[0] || '',
        description: (s.desc || '').slice(0, 1200),
        status: s.status || 'unknown',
        year: s.year || null,
        tags: (s.genres || []).slice(0, 8),
        rating: s.rating ?? null,
        followedCount: s.follows || 0,
        coverUrl: '',
        updatedAt: '',
        externalOnly: false,
        _seed: s,
      });
    }
  }

  // Perluasan sampai TARGET_NORMAL judul normal.
  for (const offset of [100, 200, 300]) {
    if (byId.size >= TARGET_NORMAL) break;
    const page = await fetchTopFollowed(offset);
    for (const item of page) {
      if (byId.size >= TARGET_NORMAL) break;
      if (byId.has(item.id) || EXTERNAL_ONLY[item.id]) continue;
      const a = item.attributes || {};
      byId.set(item.id, {
        id: item.id,
        title: pickTitle(a),
        altTitle: ((a.altTitles || []).map((o) => Object.values(o)[0]).filter(Boolean)[0]) || '',
        description: pickDescription(a).slice(0, 1200),
        status: a.status || 'unknown',
        year: a.year || null,
        tags: (a.tags || []).map((t) => (t.attributes && t.attributes.name && t.attributes.name.en) || '').filter(Boolean).slice(0, 8),
        rating: null,
        followedCount: 0,
        coverUrl: coverUrlFor(item),
        updatedAt: a.updatedAt || '',
        externalOnly: false,
        _fresh: item,
      });
    }
    console.log(`Perluasan offset ${offset}: judul normal sekarang ${byId.size}/${TARGET_NORMAL}`);
  }

  // Cover segar untuk judul seed + statistik segar untuk semua judul.
  const allIds = [...byId.keys(), ...external.map((t) => t.id)];
  const meta = await fetchMangaByIds(allIds);
  for (const t of [...byId.values(), ...external]) {
    const item = meta.get(t.id);
    if (item) {
      const url = coverUrlFor(item);
      if (url) t.coverUrl = url;
      const a = item.attributes || {};
      if (a.updatedAt) t.updatedAt = a.updatedAt;
    }
  }
  const stats = await fetchStats(allIds);
  for (const t of [...byId.values(), ...external]) {
    const s = stats.get(t.id);
    if (s) {
      if (s.rating) t.rating = Math.round(s.rating.bayesian * 10) / 10;
      if (s.follows) t.followedCount = s.follows;
    }
  }

  const normal = [...byId.values()]
    .sort((a, b) => (b.followedCount || 0) - (a.followedCount || 0))
    .map(({ _seed, _fresh, ...t }) => t);
  const ext = external.map((t) => t);
  const titles = [...ext, ...normal];
  const out = {
    generatedAt: new Date().toISOString(),
    source: 'MangaDex API (https://api.mangadex.org) — tanpa scraping; seed 120 judul ManhwaKing + perluasan top-followed',
    count: titles.length,
    titles,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 2));
  console.log(`Tersimpan: ${OUT} — ${out.count} judul (${normal.length} normal + ${ext.length} tautan eksternal)`);
  if (out.count !== 153) console.warn('PERINGATAN: jumlah judul bukan 153 — periksa log perluasan di atas.');
}

main().catch((err) => {
  console.error('GAGAL mengambil katalog:', err.message);
  if (fs.existsSync(OUT)) {
    console.log('Katalog lama dipertahankan, situs tetap bisa jalan.');
    process.exit(0);
  }
  process.exit(1);
});
