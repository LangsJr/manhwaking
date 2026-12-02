'use strict';
/**
 * ManhwaKing — versi Vercel (serverless).
 * Diadaptasi dari pola ManhwaKunai (Express, Node 22, serverless).
 * Vercel memanggil app ini sebagai serverless function via api/index.js.
 *
 * Sumber data katalog: MangaDex API publik + katalog lokal
 * data/catalog.json (153 judul: 120 seed ManhwaKing + perluasan).
 * TIDAK scraping komiku.org / komikindo.ch / situs lain.
 * Gambar chapter dimuat dari CDN MangaDex (at-home server).
 *
 * PERBAIKAN FEED CHAPTER (dari artifact ManhwaKing, wajib ada di sini):
 * daftar chapter diambil dari MangaDex dalam SEMUA bahasa dengan
 * paginasi sampai tuntas — mis. Eleceed 427 chapter, Nano Machine 151,
 * Omniscient Reader 77. Jangan berhenti di limit 100 atau satu bahasa.
 * Deduplikasi per nomor chapter: utamakan yang punya halaman hosted,
 * lalu bahasa id > ms > en > es-la > pt-br > es > fr > lainnya.
 * Chapter tanpa halaman DAN tanpa tautan eksternal dibuang.
 *
 * DATABASE (baru di versi Vercel ini): akun pengguna, admin, komentar,
 * bookmark, dan reading progress memakai Neon Postgres (serverless
 * driver, lewat env DATABASE_URL). Lihat lib/db.js. Tanpa DATABASE_URL,
 * halaman baca tetap jalan; endpoint akun/komentar/bookmark menjawab
 * 503 dengan pesan yang jelas, dan tamu memakai localStorage sebagai
 * cadangan (bookmark & riwayat perangkat). Akun lama dari artifact
 * Muse TIDAK bisa dipindahkan otomatis (lihat README.md).
 */
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { dbQuery, dbOne, dbAvailable, DbUnavailable } = require('../lib/db');
const auth = require('../lib/auth');
const queries = require('../lib/queries');

const PORT = 'vercel';
const CATALOG_PATH = path.join(__dirname, '..', 'data', 'catalog.json');
const MD_API = 'https://api.mangadex.org';
const UA = { 'User-Agent': 'ManhwaKing/1.0 (manhwaking.vercel.app)' };

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '100kb' }));

// ---------- katalog lokal (cache) ----------
let catalogCache = { mtimeMs: 0, data: { titles: [], count: 0, generatedAt: '' } };
function loadCatalog() {
  try {
    const st = fs.statSync(CATALOG_PATH);
    if (st.mtimeMs !== catalogCache.mtimeMs) {
      const raw = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
      catalogCache = { mtimeMs: st.mtimeMs, data: raw };
    }
  } catch (e) {
    catalogCache.data = catalogCache.data.titles.length ? catalogCache.data : { titles: [], count: 0, generatedAt: '' };
  }
  return catalogCache.data;
}
function findTitle(id) {
  return loadCatalog().titles.find((t) => t.id === id);
}

// ---------- cache MangaDex (in-memory, TTL 10 menit) ----------
const mdCache = new Map();
function mdGet(key) {
  const e = mdCache.get(key);
  if (e && Date.now() - e.at < 10 * 60 * 1000) return e.value;
  mdCache.delete(key);
  return null;
}
function mdSet(key, value) { mdCache.set(key, { at: Date.now(), value }); }

async function mdFetch(url) {
  const res = await fetch(url, { headers: UA, signal: AbortSignal.timeout(20000) });
  if (!res.ok) throw new Error(`MangaDex ${res.status}`);
  return res.json();
}

// ---------- chapter feed: SEMUA bahasa, paginasi sampai tuntas ----------
const LANG_RANK = { id: 0, ms: 1, en: 2, 'es-la': 3, 'pt-br': 4, es: 5, fr: 6 };
function langRank(l) {
  return Object.prototype.hasOwnProperty.call(LANG_RANK, l) ? LANG_RANK[l] : 10;
}
function langName(l) {
  const names = {
    id: 'Indonesia', en: 'Inggris', ms: 'Melayu', 'es-la': 'Spanyol (LatAm)',
    'pt-br': 'Portugis (BR)', es: 'Spanyol', fr: 'Prancis', ru: 'Rusia',
    tr: 'Turki', de: 'Jerman', it: 'Italia', ja: 'Jepang', ko: 'Korea',
    zh: 'Mandarin', 'zh-hk': 'Mandarin (HK)', vi: 'Vietnam', th: 'Thai',
    ar: 'Arab', pt: 'Portugis', uk: 'Ukraina', pl: 'Polandia', nl: 'Belanda',
    he: 'Ibrani', hi: 'Hindi', ka: 'Georgia', fa: 'Persia', ro: 'Rumania',
    hu: 'Hungaria', cs: 'Ceko', el: 'Yunani', fi: 'Finlandia', sv: 'Swedia',
    da: 'Denmark', no: 'Norwegia', bg: 'Bulgaria', hr: 'Kroasia', sr: 'Serbia',
    lt: 'Lituania', lv: 'Latvia', et: 'Estonia', tl: 'Tagalog', mn: 'Mongolia',
    my: 'Burma', ne: 'Nepal', bn: 'Bengali', ta: 'Tamil', te: 'Telugu',
    ur: 'Urdu', la: 'Latin', 'pt': 'Portugis',
  };
  return names[l] || String(l || '??').toUpperCase();
}
// "01" = "1" = "1.0" — samakan nomor chapter sebelum deduplikasi.
function normChapter(n) {
  const s = String(n == null ? '' : n).trim();
  if (!s) return '';
  const m = s.match(/^(\d+)(?:\.(\d+))?$/);
  if (!m) return s;
  const intPart = String(parseInt(m[1], 10));
  if (!m[2]) return intPart;
  const frac = m[2].replace(/0+$/, '');
  return frac ? `${intPart}.${frac}` : intPart;
}
function chapterNumValue(n) {
  const v = parseFloat(n);
  return Number.isFinite(v) ? v : -1;
}

// Mengembalikan [{ id, chapter, title, language, publishAt, group,
//                    pages, externalUrl, hosted }]
async function getChapters(mangaId) {
  const key = 'feed:' + mangaId;
  const hit = mdGet(key);
  if (hit) return hit;
  const LIMIT = 500;
  const CEIL = 10000; // batas pengaman (Eleceed ~1.783 entri mentah)
  const base = `${MD_API}/manga/${encodeURIComponent(mangaId)}/feed`
    + `?limit=${LIMIT}&order[chapter]=desc&order[publishAt]=desc&includes[]=scanlation_group`;
  const first = await mdFetch(`${base}&offset=0`);
  const total = Math.min(first.total || 0, CEIL);
  const all = [...(first.data || [])];
  const offsets = [];
  for (let off = LIMIT; off < total; off += LIMIT) offsets.push(off);
  for (let i = 0; i < offsets.length; i += 4) {
    const batch = offsets.slice(i, i + 4);
    const results = await Promise.all(
      batch.map((off) => mdFetch(`${base}&offset=${off}`).catch(() => ({ data: [] }))),
    );
    for (const r of results) all.push(...(r.data || []));
  }
  // Deduplikasi per nomor chapter (versi terbaik menang).
  const best = new Map();
  for (const c of all) {
    const a = c.attributes || {};
    const num = normChapter(a.chapter);
    const lang = a.translatedLanguage || 'en';
    const pages = Number(a.pages || 0);
    const entry = {
      id: c.id,
      chapter: num,
      title: a.title || '',
      language: lang,
      publishAt: a.publishAt || '',
      group: ((c.relationships || []).find((r) => r.type === 'scanlation_group') || {}).attributes?.name || '',
      pages,
      externalUrl: a.externalUrl || null,
      hosted: pages > 0,
    };
    // Buang stub mati: tidak ada halaman dan tidak ada tautan keluar.
    if (!entry.hosted && !entry.externalUrl) continue;
    const k = num || c.id;
    const prev = best.get(k);
    if (!prev) { best.set(k, entry); continue; }
    const better =
      (entry.hosted && !prev.hosted) ||
      (entry.hosted === prev.hosted && langRank(entry.language) < langRank(prev.language)) ||
      (entry.hosted === prev.hosted && langRank(entry.language) === langRank(prev.language)
        && new Date(entry.publishAt) > new Date(prev.publishAt));
    if (better) best.set(k, entry);
  }
  const list = [...best.values()];
  list.sort((a, b) => chapterNumValue(b.chapter) - chapterNumValue(a.chapter)
    || new Date(b.publishAt) - new Date(a.publishAt));
  mdSet(key, list);
  return list;
}

async function getChapterPages(chapterId) {
  const key = 'pages:' + chapterId;
  const hit = mdGet(key);
  if (hit) return hit;
  const json = await mdFetch(`${MD_API}/at-home/server/${encodeURIComponent(chapterId)}`);
  const ch = json.chapter || {};
  // Kualitas penuh (/data/) dan hemat (/data-saver/) punya nama file BERBEDA
  // (saver adalah .jpg terkompresi, ~8x lebih kecil) — jangan tukar path-nya.
  // Kalau data kosong, pakai data-saver sebagai pengganti.
  const full = (ch.data && ch.data.length ? ch.data : ch.dataSaver || [])
    .map((f) => `${json.baseUrl}/data/${ch.hash}/${f}`);
  const saver = (ch.dataSaver && ch.dataSaver.length ? ch.dataSaver : ch.data || [])
    .map((f) => `${json.baseUrl}/data-saver/${ch.hash}/${f}`);
  const out = { pages: full, saverPages: saver, hash: ch.hash || '' };
  mdSet(key, out);
  return out;
}

// ---------- helpers HTML ----------
function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function statusLabel(s) {
  return { ongoing: 'Ongoing', completed: 'Completed', hiatus: 'Hiatus', cancelled: 'Dibatalkan' }[s] || (s || '-');
}
function coverImg(t, cls) {
  if (t.coverUrl) return `<img class="${cls}" src="${esc(t.coverUrl)}" alt="Cover ${esc(t.title)}" loading="lazy" onerror="this.style.display='none'">`;
  return `<div class="${cls} cover-kosong">📖<span>${esc(t.title)}</span></div>`;
}
// Tombol link-out ke Komiku / Komikindo — HANYA tautan keluar biasa.
// BUKAN scraping, BUKAN crawler, BUKAN fetch konten dari situs itu.
function linkOutBox(t) {
  const q = encodeURIComponent(t.title);
  return `<div class="kotak"><h2>🔗 Baca Juga di Situs Lain</h2>
<p class="sub">Tautan keluar — dibuka di tab baru. Konten di situs tersebut milik situs tersebut, bukan ManhwaKing. ManhwaKing tidak mengambil atau menyalin konten dari situs-situs ini.</p>
<p><a class="tombol tombol-gelap" href="https://komiku.org/?s=${q}" target="_blank" rel="noopener">Baca juga di Komiku ↗</a>
<a class="tombol tombol-gelap" href="https://komikindo.ch/?s=${q}" target="_blank" rel="noopener">Baca juga di Komikindo ↗</a></p></div>`;
}
function card(t) {
  const badge = t.externalOnly
    ? `<span class="badge badge-eksternal">Tautan Resmi</span>`
    : `<span class="badge">${esc(statusLabel(t.status))}</span>`;
  return `<a class="kartu" href="/judul/${esc(t.id)}">
    ${coverImg(t, 'kartu-cover')}
    <div class="kartu-info">${badge}
      <h3>${esc(t.title)}</h3>
      <p class="kartu-meta">${t.year ? esc(t.year) + ' · ' : ''}${esc((t.tags || []).slice(0, 3).join(', '))}</p>
      ${t.rating ? `<p class="kartu-rating">★ ${esc(t.rating)}</p>` : ''}
    </div></a>`;
}
const CSS = `
*{box-sizing:border-box;margin:0;padding:0}
body{background:#081120;color:#e8f4fd;font-family:system-ui,-apple-system,"Segoe UI",Roboto,Arial,sans-serif;line-height:1.5}
a{color:inherit;text-decoration:none}
header{position:sticky;top:0;z-index:20;background:#0b1a30;border-bottom:1px solid #1d3a58}
.nav{max-width:1180px;margin:0 auto;display:flex;gap:16px;align-items:center;padding:12px 16px;flex-wrap:wrap}
.logo{font-size:22px;font-weight:800;color:#fff}.logo span{color:#38bdf8}
.nav a.menu{color:#a9c8de;font-size:14px}.nav a.menu:hover{color:#fff}
.cari{margin-left:auto;display:flex;gap:8px}
.cari input{background:#122a47;border:1px solid #1d3a58;color:#fff;border-radius:8px;padding:8px 10px;min-width:200px}
.cari button{background:#38bdf8;border:0;border-radius:8px;padding:8px 14px;font-weight:700;cursor:pointer;color:#06263c}
main{max-width:1180px;margin:0 auto;padding:20px 16px 48px}
h1{font-size:24px;margin:4px 0 12px}h2{font-size:20px;margin:28px 0 12px}
.sub{color:#a9c8de;font-size:14px;margin-bottom:16px}
.fitur{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:12px}
.fitur .kartu:first-child{grid-column:span 2;grid-row:span 2}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(170px,1fr));gap:14px}
.kartu{display:block;background:#0e2038;border:1px solid #1d3a58;border-radius:12px;overflow:hidden}
.kartu:hover{border-color:#38bdf8}
.kartu-cover{width:100%;height:230px;object-fit:cover;display:block;background:#122a47}
.cover-kosong{height:230px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;background:#122a47;color:#a9c8de;text-align:center;padding:12px;font-size:13px}
.kartu-info{padding:10px}
.kartu-info h3{font-size:14px;line-height:1.35;min-height:38px}
.kartu-meta{color:#a9c8de;font-size:12px;margin-top:4px}
.kartu-rating{color:#7dd3fc;font-size:13px;font-weight:700;margin-top:4px}
.badge{display:inline-block;background:#14314f;color:#bae6fd;font-size:11px;border-radius:999px;padding:2px 8px;margin-bottom:6px}
.badge-eksternal{background:#123a56;color:#7dd3fc}
.top10{list-style:none;background:#0e2038;border:1px solid #1d3a58;border-radius:12px;overflow:hidden}
.top10 li{display:flex;gap:12px;align-items:center;padding:10px 12px;border-bottom:1px solid #1d3a58}
.top10 li:last-child{border-bottom:0}
.ranking{font-size:22px;font-weight:800;color:#38bdf8;width:32px;text-align:center;flex:none}
.top10 img{width:48px;height:64px;object-fit:cover;border-radius:6px}
.top10 .t-judul{font-weight:700;font-size:14px}
.top10 .t-meta{color:#a9c8de;font-size:12px}
.tab{display:inline-block;background:#122a47;border:1px solid #1d3a58;border-radius:999px;padding:6px 14px;margin:0 6px 8px 0;font-size:13px;color:#a9c8de}
.tab.aktif{background:#38bdf8;color:#06263c;border-color:#38bdf8;font-weight:700}
.detail{display:grid;grid-template-columns:220px 1fr;gap:20px}
.detail-cover{width:220px;border-radius:12px}
.kotak{background:#0e2038;border:1px solid #1d3a58;border-radius:12px;padding:16px;margin-top:16px}
.kotak-eksternal{border-color:#1d4a68;background:#0b2237}
.tombol{display:inline-block;background:#38bdf8;color:#06263c;font-weight:700;border-radius:8px;padding:10px 16px;margin:6px 8px 0 0;border:0;cursor:pointer}
.tombol-gelap{background:#122a47;color:#fff;border:1px solid #1d3a58}
.tombol-kecil{padding:6px 10px;font-size:13px;margin:2px 4px 2px 0}
.chapter{display:flex;justify-content:space-between;gap:10px;padding:10px 12px;border-bottom:1px solid #1d3a58;font-size:14px}
.chapter:hover{background:#122a47}
.bahasa{font-size:11px;background:#14314f;color:#bae6fd;border-radius:999px;padding:2px 8px;white-space:nowrap}
.bahasa-eksternal{background:#123a56;color:#7dd3fc}
.reader{max-width:760px;margin:0 auto}
.reader img{width:100%;display:block;margin-bottom:4px;background:#0e2038}
.nav-chapter{display:flex;justify-content:space-between;gap:10px;margin:16px 0;flex-wrap:wrap}
footer{border-top:1px solid #1d3a58;color:#a9c8de;text-align:center;padding:20px;font-size:13px}
.pesan{background:#0b2237;border:1px solid #1d4a68;border-radius:12px;padding:16px;margin:16px 0}
.form-auth{max-width:420px;margin:0 auto;background:#0e2038;border:1px solid #1d3a58;border-radius:12px;padding:20px}
.form-auth label{display:block;font-size:13px;color:#a9c8de;margin:12px 0 4px}
.form-auth input{width:100%;background:#122a47;border:1px solid #1d3a58;color:#fff;border-radius:8px;padding:10px}
.form-auth .tombol{width:100%;margin-top:16px}
.err{color:#fda4af;font-size:13px;margin-top:8px;min-height:18px}
.komentar-item{background:#0e2038;border:1px solid #1d3a58;border-radius:10px;padding:12px;margin-bottom:10px}
.komentar-item .k-meta{color:#a9c8de;font-size:12px;margin-bottom:4px}
.komentar-item textarea{width:100%;background:#122a47;border:1px solid #1d3a58;color:#fff;border-radius:8px;padding:10px;font:inherit}
.tabel{width:100%;border-collapse:collapse;font-size:13px}
.tabel th,.tabel td{border-bottom:1px solid #1d3a58;padding:8px;text-align:left;vertical-align:top}
.tabel th{color:#a9c8de}
select,input[type=text]{background:#122a47;border:1px solid #1d3a58;color:#fff;border-radius:8px;padding:6px 8px}
@media(max-width:640px){.detail{grid-template-columns:1fr}.detail-cover{width:160px}.cari{margin-left:0;width:100%}.cari input{flex:1}}
`;
function layout(title, body) {
  return `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} — ManhwaKing</title>
<meta name="description" content="ManhwaKing — baca manhwa berbahasa Indonesia. Data dari MangaDex.">
<style>${CSS}</style></head><body>
<header><nav class="nav">
<a class="logo" href="/">Manhwa<span>King</span></a>
<a class="menu" href="/">Beranda</a>
<a class="menu" href="/daftar">Daftar Manhwa</a>
<a class="menu" href="/daftar?sort=populer">Populer</a>
<a class="menu" href="/daftar?sort=terbaru">Terbaru</a>
<a class="menu" href="/#bookmark">Bookmark</a>
<form class="cari" action="/daftar" method="get"><input name="q" placeholder="Cari judul…" aria-label="Cari judul"><button type="submit">Cari</button></form>
<span id="auth-area" style="margin-left:auto"><a class="menu" href="/login">Masuk</a> · <a class="menu" href="/register">Daftar</a></span>
</nav></header>
<main>${body}</main>
<footer>ManhwaKing — baca manhwa berbahasa Indonesia.<br>
Data judul, cover, dan chapter dari <a href="https://mangadex.org" style="text-decoration:underline">MangaDex</a>.
Judul berlisensi hanya ditautkan ke penerbit resmi. Bukan situs scraping.</footer>
<script>
(function () {
  var LS_BM = 'manhwaking:bookmarks', LS_HIST = 'manhwaking:history';
  function lsGet(k) { try { return JSON.parse(localStorage.getItem(k) || '[]'); } catch (e) { return []; } }
  function lsSet(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) {} }
  function escHtml(s) { return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
  function api(path, opts) {
    return fetch(path, Object.assign({ headers: { 'Content-Type': 'application/json' } }, opts || {}))
      .then(function (r) { return r.json().then(function (d) { return { status: r.status, data: d }; }).catch(function () { return { status: r.status, data: {} }; }); });
  }
  // ---- header auth ----
  var authArea = document.getElementById('auth-area');
  var me = null;
  api('/api/auth/me').then(function (r) {
    if (r.status === 200 && r.data.user) {
      me = r.data.user;
      authArea.innerHTML = '<span style="font-size:14px">👤 ' + escHtml(me.displayName || me.username) + (me.role === 'admin' ? ' · <a class="menu" href="/admin">Admin</a>' : '') + ' · <a class="menu" href="#" id="btn-logout">Keluar</a></span>';
      var lo = document.getElementById('btn-logout');
      if (lo) lo.addEventListener('click', function (e) { e.preventDefault(); api('/api/auth/logout', { method: 'POST' }).then(function () { location.reload(); }); });
    }
  });
  // ---- bookmark di halaman detail ----
  var bmBtn = document.getElementById('btn-bookmark');
  if (bmBtn) {
    var titleId = bmBtn.getAttribute('data-title-id');
    var titleName = bmBtn.getAttribute('data-title-name');
    function renderBm(on) { bmBtn.textContent = on ? '🔖 Tersimpan di Bookmark' : '🔖 Bookmark'; }
    renderBm(lsGet(LS_BM).indexOf(titleId) !== -1);
    // Kalau login, samakan dengan bookmark server.
    api('/api/library').then(function (r) {
      if (r.status === 200 && r.data.bookmarks) {
        renderBm(r.data.bookmarks.some(function (b) { return b.titleId === titleId; }));
      }
    });
    bmBtn.addEventListener('click', function () {
      api('/api/bookmarks/toggle', { method: 'POST', body: JSON.stringify({ titleId: titleId }) }).then(function (r) {
        if (r.status === 200) { renderBm(r.data.bookmarked); return; }
        var list = lsGet(LS_BM);
        var i = list.indexOf(titleId);
        if (i === -1) { list.push(titleId); alert('Bookmark tersimpan di perangkat ini (tamu). Daftar/masuk untuk menyimpan di akun.'); }
        else list.splice(i, 1);
        lsSet(LS_BM, list); renderBm(i === -1);
      });
    });
  }
  // ---- progress di halaman reader ----
  var readerMain = document.querySelector('[data-reader]');
  if (readerMain) {
    var prog = {
      titleId: readerMain.getAttribute('data-manga-id'),
      chapterId: readerMain.getAttribute('data-chapter-id'),
      chapterNumber: readerMain.getAttribute('data-chapter-num'),
      title: readerMain.getAttribute('data-title'),
      cover: readerMain.getAttribute('data-cover') || '',
    };
    var hist = lsGet(LS_HIST).filter(function (h) { return h.titleId !== prog.titleId; });
    hist.unshift({ titleId: prog.titleId, chapterId: prog.chapterId, chapterNumber: prog.chapterNumber, title: prog.title, cover: prog.cover, at: new Date().toISOString() });
    lsSet(LS_HIST, hist.slice(0, 20));
    api('/api/progress', { method: 'POST', body: JSON.stringify(prog) }).catch(function () {});
    // Toggle kualitas: Hemat (data-saver, default) <-> Penuh.
    var btnKualitas = document.getElementById('btn-kualitas');
    if (btnKualitas) {
      btnKualitas.addEventListener('click', function () {
        var imgs = document.querySelectorAll('.reader img');
        var toFull = btnKualitas.dataset.mode !== 'full';
        imgs.forEach(function (img) {
          img.src = toFull ? (img.getAttribute('data-full') || img.src) : (img.getAttribute('data-saver') || img.src);
          img.dataset.mode = toFull ? 'full' : 'saver';
          img.style.display = '';
        });
        btnKualitas.dataset.mode = toFull ? 'full' : 'saver';
        btnKualitas.textContent = toFull ? '🖼️ Kualitas Penuh aktif — tap untuk Mode Hemat' : '📶 Mode Hemat aktif — tap untuk Kualitas Penuh';
      });
    }
    // Gambar gagal muat -> coba versi hemat dulu, baru tombol muat ulang.
    document.querySelectorAll('.reader img').forEach(function (img) {
      img.addEventListener('error', function () {
        var saver = img.getAttribute('data-saver');
        if (img.dataset.mode === 'full' && saver && img.src !== saver && !img.dataset.fellBack) {
          img.dataset.fellBack = '1'; img.dataset.mode = 'saver'; img.src = saver; return;
        }
        if (img.dataset.retried) return;
        var btn = document.createElement('button');
        btn.className = 'tombol tombol-gelap'; btn.textContent = '🔄 Gambar gagal dimuat — coba lagi';
        btn.onclick = function () { img.dataset.retried = '1'; img.src = img.src.split('?')[0] + '?retry=1'; btn.remove(); img.style.display = ''; };
        img.style.display = 'none'; img.parentNode.insertBefore(btn, img.nextSibling);
      });
    });
  }
  // ---- bagian Lanjutkan Membaca + Bookmark di beranda ----
  function fillHomeSections() {
    var lanjutEl = document.getElementById('lanjutkan-list');
    var bmEl = document.getElementById('bookmark-list');
    if (!lanjutEl && !bmEl) return;
    api('/api/catalog').then(function (r) {
      var titles = (r.data && r.data.titles) || [];
      var byId = {}; titles.forEach(function (t) { byId[t.id] = t; });
      function cardHtml(t, extra) {
        if (!t) return '';
        var cover = t.coverUrl ? '<img class="kartu-cover" src="' + escHtml(t.coverUrl) + '" alt="" loading="lazy" onerror="this.style.display=\'none\'">' : '';
        return '<a class="kartu" href="/judul/' + escHtml(t.id) + '">' + cover +
          '<div class="kartu-info"><h3>' + escHtml(t.title) + '</h3><p class="kartu-meta">' + escHtml(extra || '') + '</p></div></a>';
      }
      api('/api/library').then(function (lib) {
        var serverOk = lib.status === 200 && lib.data;
        if (lanjutEl) {
          var items = [];
          if (serverOk && lib.data.progress) {
            items = lib.data.progress.map(function (p) { return { t: byId[p.titleId], extra: 'Lanjutkan Ch. ' + p.chapterNumber }; }).filter(function (x) { return x.t; });
          }
          if (!items.length) {
            items = lsGet(LS_HIST).map(function (h) { return { t: byId[h.titleId], extra: 'Terakhir dibaca Ch. ' + h.chapterNumber }; }).filter(function (x) { return x.t; }).slice(0, 10);
          }
          lanjutEl.innerHTML = items.length ? items.map(function (x) { return cardHtml(x.t, x.extra); }).join('') : '<p class="sub">Belum ada riwayat baca di perangkat ini. Buka satu chapter untuk mulai.</p>';
        }
        if (bmEl) {
          var bms = [];
          if (serverOk && lib.data.bookmarks) bms = lib.data.bookmarks.map(function (b) { return byId[b.titleId]; }).filter(Boolean);
          if (!bms.length) bms = lsGet(LS_BM).map(function (id) { return byId[id]; }).filter(Boolean);
          bmEl.innerHTML = bms.length ? bms.map(function (t) { return cardHtml(t, 'Bookmark'); }).join('') : '<p class="sub">Belum ada bookmark. Buka detail judul lalu tekan tombol Bookmark.</p>';
        }
      });
    });
  }
  fillHomeSections();
  // ---- komentar di halaman detail ----
  var komBox = document.getElementById('komentar-list');
  if (komBox) {
    var tId = komBox.getAttribute('data-title-id');
    function loadComments() {
      api('/api/comments?titleId=' + encodeURIComponent(tId)).then(function (r) {
        var list = (r.data && r.data.comments) || [];
        komBox.innerHTML = list.length ? list.map(function (c) {
          var mine = me && me.id === c.userId;
          var canMod = mine || (me && me.role === 'admin');
          return '<div class="komentar-item"><div class="k-meta"><b>' + escHtml(c.displayName || c.username) + '</b> · ' + escHtml(new Date(c.createdAt).toLocaleString('id-ID')) + '</div><div>' + escHtml(c.body) + '</div>' +
            (canMod ? '<div style="margin-top:6px"><button class="tombol tombol-kecil tombol-gelap" data-del="' + c.id + '">Hapus</button></div>' : '') + '</div>';
        }).join('') : '<p class="sub">Belum ada komentar. Jadilah yang pertama.</p>';
        komBox.querySelectorAll('[data-del]').forEach(function (b) {
          b.addEventListener('click', function () {
            if (!confirm('Hapus komentar ini?')) return;
            api('/api/comments/' + b.getAttribute('data-del'), { method: 'DELETE' }).then(loadComments);
          });
        });
      });
    }
    loadComments();
    var komForm = document.getElementById('komentar-form');
    if (komForm) komForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var ta = document.getElementById('komentar-body');
      var err = document.getElementById('komentar-err');
      api('/api/comments', { method: 'POST', body: JSON.stringify({ titleId: tId, body: ta.value }) }).then(function (r) {
        if (r.status === 201) { ta.value = ''; err.textContent = ''; loadComments(); }
        else if (r.status === 401) err.textContent = 'Masuk dulu untuk berkomentar.';
        else err.textContent = (r.data && r.data.error) || 'Gagal mengirim komentar.';
      });
    });
  }
  // ---- form login / register ----
  var authForm = document.getElementById('auth-form');
  if (authForm) {
    authForm.addEventListener('submit', function (e) {
      e.preventDefault();
      var err = document.getElementById('auth-err');
      var body = {};
      new FormData(authForm).forEach(function (v, k) { body[k] = String(v); });
      api(authForm.getAttribute('data-endpoint'), { method: 'POST', body: JSON.stringify(body) }).then(function (r) {
        if (r.status === 200 || r.status === 201) { location.href = '/'; }
        else err.textContent = (r.data && r.data.error) || 'Gagal. Coba lagi.';
      });
    });
  }
  // ---- panel admin ----
  var adminBox = document.getElementById('admin-box');
  if (adminBox) {
    api('/api/admin/stats').then(function (r) {
      if (r.status !== 200) { adminBox.innerHTML = '<div class="pesan">Panel admin membutuhkan akun admin yang sudah masuk. ' + escHtml((r.data && r.data.error) || '') + '</div>'; return; }
      var s = r.data.stats;
      var html = '<div class="kotak"><h2>Statistik</h2><p>Pengguna: <b>' + s.users + '</b> (admin: ' + s.admins + ') · Komentar: <b>' + s.comments + '</b> · Bookmark: <b>' + s.bookmarks + '</b> · Progress: <b>' + s.progress_rows + '</b></p></div>';
      html += '<div class="kotak"><h2>Pengguna</h2><div id="admin-users">Memuat…</div></div>';
      html += '<div class="kotak"><h2>Komentar Terbaru</h2><div id="admin-comments">Memuat…</div></div>';
      adminBox.innerHTML = html;
      api('/api/admin/users').then(function (ru) {
        var users = (ru.data && ru.data.users) || [];
        document.getElementById('admin-users').innerHTML = '<table class="tabel"><tr><th>Username</th><th>Nama</th><th>Role</th><th>Blokir</th><th>Dibuat</th><th>Aksi</th></tr>' + users.map(function (u) {
          return '<tr><td>' + escHtml(u.username) + '</td><td>' + escHtml(u.displayName) + '</td><td>' + escHtml(u.role) + ' (' + (u.commentCount || 0) + ' komentar)</td><td>' + (u.banned ? 'Ya' : 'Tidak') + '</td><td>' + escHtml(new Date(u.createdAt).toLocaleDateString('id-ID')) + '</td><td>' +
            '<button class="tombol tombol-kecil" data-role="' + u.id + '" data-cur="' + u.role + '">' + (u.role === 'admin' ? 'Jadikan User' : 'Jadikan Admin') + '</button>' +
            '<button class="tombol tombol-kecil tombol-gelap" data-ban="' + u.id + '" data-cur="' + (u.banned ? '1' : '0') + '">' + (u.banned ? 'Buka Blokir' : 'Blokir') + '</button>' +
            '<button class="tombol tombol-kecil tombol-gelap" data-deluser="' + u.id + '">Hapus</button></td></tr>';
        }).join('') + '</table>';
        adminBox.querySelectorAll('[data-role]').forEach(function (b) { b.addEventListener('click', function () { api('/api/admin/users/' + b.getAttribute('data-role') + '/role', { method: 'POST', body: JSON.stringify({ role: b.getAttribute('data-cur') === 'admin' ? 'user' : 'admin' }) }).then(function () { location.reload(); }); }); });
        adminBox.querySelectorAll('[data-ban]').forEach(function (b) { b.addEventListener('click', function () { api('/api/admin/users/' + b.getAttribute('data-ban') + '/banned', { method: 'POST', body: JSON.stringify({ banned: b.getAttribute('data-cur') !== '1' }) }).then(function () { location.reload(); }); }); });
        adminBox.querySelectorAll('[data-deluser]').forEach(function (b) { b.addEventListener('click', function () { if (!confirm('Hapus pengguna ini beserta semua datanya?')) return; api('/api/admin/users/' + b.getAttribute('data-deluser'), { method: 'DELETE' }).then(function (r) { if (r.status !== 200) alert((r.data && r.data.error) || 'Gagal menghapus.'); location.reload(); }); }); });
      });
      api('/api/admin/comments').then(function (rc) {
        var list = (rc.data && rc.data.comments) || [];
        document.getElementById('admin-comments').innerHTML = list.length ? list.map(function (c) {
          return '<div class="komentar-item"><div class="k-meta"><b>' + escHtml(c.displayName || c.username) + '</b> · ' + escHtml(c.titleId) + ' · ' + escHtml(new Date(c.createdAt).toLocaleString('id-ID')) + ' <button class="tombol tombol-kecil tombol-gelap" data-delc="' + c.id + '">Hapus</button></div><div>' + escHtml(c.body) + '</div></div>';
        }).join('') : '<p class="sub">Belum ada komentar.</p>';
        adminBox.querySelectorAll('[data-delc]').forEach(function (b) { b.addEventListener('click', function () { if (!confirm('Hapus komentar ini?')) return; api('/api/comments/' + b.getAttribute('data-delc'), { method: 'DELETE' }).then(function () { location.reload(); }); }); });
      });
    });
  }
})();
</script>
</body></html>`;
}

// ---------- helpers API ----------
function jsonError(res, status, message) {
  return res.status(status).json({ error: message });
}
function dbFail(res, err) {
  if (err && err.name === 'DbUnavailable') {
    return jsonError(res, 503, 'Database belum diatur (DATABASE_URL kosong). Pasang database Neon lalu isi DATABASE_URL di Vercel — lihat DEPLOY-VERCEL.md.');
  }
  console.error('DB/API error:', err && err.message ? err.message : err);
  return jsonError(res, 500, 'Terjadi kesalahan server. Coba lagi nanti.');
}
function asyncHandler(fn) {
  return (req, res, next) => { Promise.resolve(fn(req, res, next)).catch(next); };
}
async function requireUser(req, res) {
  let user;
  try {
    user = await auth.getAuthUser(req);
  } catch (e) {
    if (e && e.name === 'DbUnavailable') { jsonError(res, 503, 'Database belum diatur (DATABASE_URL kosong).'); return null; }
    throw e;
  }
  if (!user) { jsonError(res, 401, 'Masuk dulu untuk fitur ini.'); return null; }
  return user;
}
async function requireAdmin(req, res) {
  const user = await requireUser(req, res);
  if (!user) return null;
  if (user.role !== 'admin') { jsonError(res, 403, 'Hanya admin yang bisa mengakses ini.'); return null; }
  return user;
}
function validUsername(u) { return typeof u === 'string' && /^[a-zA-Z0-9_]{3,20}$/.test(u); }
function validPassword(p) { return typeof p === 'string' && p.length >= 6; }

// ---------- rute dasar ----------
app.get('/healthz', (req, res) => res.json({ ok: true, app: 'manhwaking', port: PORT, db: dbAvailable() }));

app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send('User-agent: *\nAllow: /\nSitemap: /sitemap.xml\n');
});

app.get('/sitemap.xml', (req, res) => {
  const { titles } = loadCatalog();
  const host = req.get('host') || 'manhwaking.example.com';
  const proto = req.get('x-forwarded-proto') || 'https';
  const urls = titles.filter((t) => !t.externalOnly).slice(0, 300)
    .map((t) => `  <url><loc>${proto}://${host}/judul/${esc(t.id)}</loc></url>`).join('\n');
  res.type('application/xml').send(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>`);
});

app.get('/api/catalog', (req, res) => res.json(loadCatalog()));

app.get('/api/manga/:id/chapters', asyncHandler(async (req, res) => {
  const t = findTitle(req.params.id);
  if (!t) return jsonError(res, 404, 'Judul tidak ditemukan');
  if (t.externalOnly) return res.json({ id: t.id, externalOnly: true, chapters: [] });
  try {
    const chapters = await getChapters(t.id);
    res.json({ id: t.id, chapters });
  } catch (e) {
    jsonError(res, 502, 'MangaDex sedang tidak bisa dihubungi, coba lagi nanti.');
  }
}));

// ---------- halaman ----------
app.get('/', (req, res) => {
  const { titles, generatedAt } = loadCatalog();
  const biasa = titles.filter((t) => !t.externalOnly);
  const populer = [...biasa].sort((a, b) => (b.followedCount || 0) - (a.followedCount || 0));
  const terbaru = [...biasa].sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  const semuaGenre = [...new Set(biasa.flatMap((t) => t.tags || []))].sort();
  const genrePopuler = ['Action', 'Fantasy', 'Romance', 'Adventure', 'Comedy', 'Drama', 'Supernatural', 'Mystery']
    .filter((g) => semuaGenre.includes(g));
  const kosong = titles.length === 0;
  const body = `
<h1>Baca Manhwa Bahasa Indonesia</h1>
<p class="sub">${kosong
    ? 'Katalog belum dibuat — jalankan <code>npm run fetch</code>, lalu refresh halaman ini.'
    : `${titles.length} judul dari MangaDex · diperbarui ${esc(generatedAt ? new Date(generatedAt).toLocaleString('id-ID') : '-')}. Chapter dalam semua bahasa, Bahasa Indonesia diutamakan.`}</p>

<h2 id="riwayat">📖 Lanjutkan Membaca</h2>
<div class="grid" id="lanjutkan-list"><p class="sub">Memuat riwayat…</p></div>

<h2 id="bookmark">🔖 Bookmark Saya</h2>
<div class="grid" id="bookmark-list"><p class="sub">Memuat bookmark…</p></div>

<h2>⭐ Featured</h2>
<div class="grid fitur">${populer.slice(0, 5).map(card).join('') || '<p>Belum ada data.</p>'}</div>

<h2>🔥 Top 10 Populer</h2>
<ol class="top10">${populer.slice(0, 10).map((t, i) => `<li><span class="ranking">${i + 1}</span>
  ${t.coverUrl ? `<img src="${esc(t.coverUrl)}" alt="" loading="lazy">` : ''}
  <div><a class="t-judul" href="/judul/${esc(t.id)}">${esc(t.title)}</a>
  <div class="t-meta">${t.rating ? '★ ' + esc(t.rating) + ' · ' : ''}${esc(statusLabel(t.status))}${t.year ? ' · ' + esc(t.year) : ''}</div></div></li>`).join('')}</ol>

<h2>🏷️ Genre</h2>
<div>${genrePopuler.map((g) => `<a class="tab" href="/daftar?genre=${encodeURIComponent(g)}">${esc(g)}</a>`).join('')}
<a class="tab" href="/daftar">Semua Genre →</a></div>

<h2>🆕 Terbaru Diperbarui</h2>
<div class="grid">${terbaru.slice(0, 18).map(card).join('') || '<p>Belum ada data.</p>'}</div>
<p style="margin-top:16px"><a class="tombol" href="/daftar">Lihat Semua Manhwa →</a></p>`;
  res.send(layout('Beranda', body));
});

app.get('/daftar', (req, res) => {
  const q = String(req.query.q || '').trim().toLowerCase();
  const genre = String(req.query.genre || '');
  const status = String(req.query.status || '');
  const sort = String(req.query.sort || 'populer');
  let list = loadCatalog().titles.slice();
  if (q) list = list.filter((t) => (t.title + ' ' + (t.altTitle || '') + ' ' + (t.tags || []).join(' ')).toLowerCase().includes(q));
  if (genre) list = list.filter((t) => (t.tags || []).includes(genre));
  if (status) list = list.filter((t) => t.status === status);
  if (sort === 'terbaru') list = [...list].sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
  else if (sort === 'judul') list = [...list].sort((a, b) => a.title.localeCompare(b.title));
  else if (sort === 'rating') list = [...list].sort((a, b) => (b.rating || 0) - (a.rating || 0));
  else list = [...list].sort((a, b) => (b.followedCount || 0) - (a.followedCount || 0));
  const semuaGenre = [...new Set(loadCatalog().titles.flatMap((t) => t.tags || []))].sort();
  const body = `
<h1>Daftar Manhwa</h1>
<p class="sub">${list.length} judul ditemukan${q ? ` untuk “${esc(q)}”` : ''}${genre ? ` · genre ${esc(genre)}` : ''}.</p>
<div>
  <a class="tab ${!genre ? 'aktif' : ''}" href="/daftar">Semua</a>
  ${['Action', 'Fantasy', 'Romance', 'Adventure', 'Comedy', 'Drama', 'Supernatural', 'Mystery', 'Horror', 'Thriller', 'Slice of Life'].filter((g) => semuaGenre.includes(g)).map((g) => `<a class="tab ${genre === g ? 'aktif' : ''}" href="/daftar?genre=${encodeURIComponent(g)}${q ? '&q=' + encodeURIComponent(q) : ''}">${esc(g)}</a>`).join('')}
</div>
<div style="margin:8px 0 16px">
  <a class="tab ${sort === 'populer' ? 'aktif' : ''}" href="/daftar?sort=populer">Populer</a>
  <a class="tab ${sort === 'terbaru' ? 'aktif' : ''}" href="/daftar?sort=terbaru">Terbaru</a>
  <a class="tab ${sort === 'rating' ? 'aktif' : ''}" href="/daftar?sort=rating">Rating</a>
  <a class="tab ${sort === 'judul' ? 'aktif' : ''}" href="/daftar?sort=judul">A–Z</a>
  <a class="tab ${status === 'ongoing' ? 'aktif' : ''}" href="/daftar?status=ongoing">Ongoing</a>
  <a class="tab ${status === 'completed' ? 'aktif' : ''}" href="/daftar?status=completed">Completed</a>
</div>
<div class="grid">${list.map(card).join('') || '<p>Tidak ada hasil. Coba kata kunci lain.</p>'}</div>`;
  res.send(layout('Daftar Manhwa', body));
});

app.get('/judul/:id', asyncHandler(async (req, res) => {
  const t = findTitle(req.params.id);
  if (!t) return res.status(404).send(layout('Tidak Ditemukan', '<h1>Judul tidak ditemukan</h1><p><a href="/daftar">← Kembali ke daftar</a></p>'));
  if (t.externalOnly) {
    const body = `<p><a href="/">← Beranda</a></p>
<div class="detail"><div>${coverImg(t, 'detail-cover')}</div>
<div><h1>${esc(t.title)}</h1><p class="sub">${esc(t.altTitle || '')}</p>
<p>${esc(statusLabel(t.status))}${t.year ? ' · ' + esc(t.year) : ''} · ${esc((t.tags || []).join(', '))}</p>
<p style="margin-top:10px">${esc(t.description)}</p>
<p><button class="tombol tombol-gelap" id="btn-bookmark" data-title-id="${esc(t.id)}" data-title-name="${esc(t.title)}">🔖 Bookmark</button></p></div></div>
<div class="kotak kotak-eksternal"><h2>🔗 Hanya Tautan Resmi</h2>
<p>Judul ini berlisensi dan tidak menyediakan chapter yang bisa dibaca di MangaDex, jadi ManhwaKing <b>tidak menampilkannya sebagai bacaan di sini</b>. Silakan baca lewat penerbit resmi:</p>
<p>${(t.externalLinks || []).map((l) => `<a class="tombol" href="${esc(l.url)}" target="_blank" rel="noopener">${esc(l.label)} ↗</a>`).join('')}</p></div>
${linkOutBox(t)}
<div class="kotak"><h2>💬 Komentar</h2><div id="komentar-list" data-title-id="${esc(t.id)}"><p class="sub">Memuat komentar…</p></div>
<form id="komentar-form"><textarea id="komentar-body" rows="3" maxlength="1000" placeholder="Tulis komentarmu (maks 1000 karakter)…"></textarea><div class="err" id="komentar-err"></div><button class="tombol" type="submit">Kirim Komentar</button></form></div>`;
    return res.send(layout(t.title, body));
  }
  let chapters = [];
  let mdError = '';
  try {
    chapters = await getChapters(t.id);
  } catch (e) {
    mdError = 'Daftar chapter sedang tidak bisa dimuat dari MangaDex. Coba lagi beberapa menit lagi.';
  }
  const hosted = chapters.filter((c) => c.hosted);
  const langs = [...new Set(chapters.map((c) => c.language))];
  const firstHosted = hosted.length ? hosted[hosted.length - 1] : null;
  const latest = chapters[0] || null;
  const chapterRow = (c) => {
    const inner = `<span>Chapter ${esc(c.chapter || '?')}${c.title ? ' — ' + esc(c.title) : ''}</span>
    <span><span class="bahasa" title="${esc(langName(c.language))}">${esc(c.language.toUpperCase())}</span>${c.hosted ? '' : ' <span class="bahasa bahasa-eksternal">↗ Tautan</span>'} ${c.publishAt ? esc(new Date(c.publishAt).toLocaleDateString('id-ID')) : ''}</span>`;
    return c.hosted
      ? `<a class="chapter" href="/baca/${esc(t.id)}/${esc(c.id)}">${inner}</a>`
      : `<a class="chapter" href="${esc(c.externalUrl)}" target="_blank" rel="noopener">${inner}</a>`;
  };
  const body = `<p><a href="/">← Beranda</a> · <a href="/daftar">Daftar</a></p>
<div class="detail"><div>${coverImg(t, 'detail-cover')}</div>
<div><h1>${esc(t.title)}</h1><p class="sub">${esc(t.altTitle || '')}</p>
<p>${t.rating ? '★ ' + esc(t.rating) + ' · ' : ''}${esc(statusLabel(t.status))}${t.year ? ' · ' + esc(t.year) : ''}${t.followedCount ? ' · ' + Number(t.followedCount).toLocaleString('id-ID') + ' pengikut' : ''}</p>
<p style="margin-top:8px">${esc((t.tags || []).join(' · '))}</p>
<p style="margin-top:10px">${esc(t.description)}</p>
<p><button class="tombol tombol-gelap" id="btn-bookmark" data-title-id="${esc(t.id)}" data-title-name="${esc(t.title)}">🔖 Bookmark</button>
<span id="lanjutkan-link"></span></p>
<p>${latest && latest.hosted ? `<a class="tombol" href="/baca/${esc(t.id)}/${esc(latest.id)}">Baca Chapter ${esc(latest.chapter)} (Terbaru)</a>` : ''}
${firstHosted ? `<a class="tombol tombol-gelap" href="/baca/${esc(t.id)}/${esc(firstHosted.id)}">Mulai dari Chapter ${esc(firstHosted.chapter)}</a>` : ''}
${!firstHosted && chapters.length ? `<span class="tombol tombol-gelap">Tidak ada chapter yang bisa dibaca di sini</span>` : ''}</p>
</div></div>
${mdError ? `<div class="pesan">${esc(mdError)}</div>` : ''}
${linkOutBox(t)}
${chapters.length === 0 && !mdError ? `<div class="kotak kotak-eksternal"><h2>🔗 Chapter Tidak Tersedia di Sini</h2>
<p>Judul ini tidak menyediakan chapter di MangaDex (kemungkinan berlisensi). ManhwaKing tidak menampilkan chapter bajakan — silakan baca lewat penerbit resmi atau cari judul lain.</p>
<p><a class="tombol" href="https://mangadex.org/title/${esc(t.id)}" target="_blank" rel="noopener">Lihat di MangaDex ↗</a></p></div>` : ''}
${chapters.length ? `<div class="kotak"><h2>Daftar Chapter (${chapters.length})</h2>
<p class="sub">Semua bahasa (Indonesia diutamakan). Bahasa yang tersedia: ${langs.map((l) => esc(langName(l))).join(', ')}.
Chapter bertanda ↗ hanya tersedia sebagai tautan keluar.</p>
${chapters.map(chapterRow).join('')}</div>` : ''}
<div class="kotak"><h2>💬 Komentar</h2><div id="komentar-list" data-title-id="${esc(t.id)}"><p class="sub">Memuat komentar…</p></div>
<form id="komentar-form"><textarea id="komentar-body" rows="3" maxlength="1000" placeholder="Tulis komentarmu (maks 1000 karakter)…"></textarea><div class="err" id="komentar-err"></div><button class="tombol" type="submit">Kirim Komentar</button></form></div>`;
  res.send(layout(t.title, body));
}));

app.get('/baca/:mangaId/:chapterId', asyncHandler(async (req, res) => {
  const t = findTitle(req.params.mangaId);
  if (!t || t.externalOnly) return res.status(404).send(layout('Tidak Ditemukan', '<h1>Chapter tidak tersedia</h1><p>Judul ini hanya ditautkan ke penerbit resmi.</p><p><a href="/">← Beranda</a></p>'));
  let chapters = [];
  try { chapters = await getChapters(t.id); } catch (e) { /* tetap coba muat halaman */ }
  const cur = chapters.find((c) => c.id === req.params.chapterId);
  const idx = chapters.findIndex((c) => c.id === req.params.chapterId);
  const next = idx > 0 ? chapters[idx - 1] : null;
  const prev = idx >= 0 && idx < chapters.length - 1 ? chapters[idx + 1] : null;
  if (cur && !cur.hosted && cur.externalUrl) {
    return res.send(layout(`${t.title} Chapter ${cur.chapter || ''}`,
      `<p><a href="/judul/${esc(t.id)}">← ${esc(t.title)}</a></p>
       <h1>${esc(t.title)} — Chapter ${esc(cur.chapter || '?')}</h1>
       <div class="pesan">Chapter ini tidak menyediakan gambar di MangaDex — hanya tersedia sebagai tautan keluar.</div>
       <p><a class="tombol" href="${esc(cur.externalUrl)}" target="_blank" rel="noopener">Buka Tautan Resmi ↗</a>
       <a class="tombol tombol-gelap" href="/judul/${esc(t.id)}">← Kembali ke Detail</a></p>`));
  }
  let pages = [];
  let saverPages = [];
  try {
    ({ pages, saverPages } = await getChapterPages(req.params.chapterId));
  } catch (e) {
    return res.status(502).send(layout('Chapter Gagal Dimuat',
      `<h1>${esc(t.title)} — Chapter ${esc(cur ? cur.chapter : '?')}</h1>
       <div class="pesan">Gambar chapter sedang tidak bisa dimuat dari MangaDex. Coba lagi beberapa menit lagi.</div>
       <p><a href="/judul/${esc(t.id)}">← Kembali ke detail</a></p>`));
  }
  if (!pages.length) {
    return res.send(layout(`${t.title} Chapter ${cur ? cur.chapter : ''}`,
      `<p><a href="/judul/${esc(t.id)}">← ${esc(t.title)}</a></p>
       <h1>${esc(t.title)} — Chapter ${esc(cur ? cur.chapter : '?')}</h1>
       <div class="pesan">Chapter ini tidak punya gambar di MangaDex (kemungkinan sudah dihapus). Coba chapter lain, atau baca lewat tautan di halaman detail.</div>
       <p><a class="tombol tombol-gelap" href="/judul/${esc(t.id)}">← Kembali ke Detail</a></p>`));
  }
  const body = `<div data-reader data-manga-id="${esc(t.id)}" data-chapter-id="${esc(req.params.chapterId)}" data-chapter-num="${esc(cur ? cur.chapter : '')}" data-title="${esc(t.title)}" data-cover="${esc(t.coverUrl || '')}">
<p><a href="/judul/${esc(t.id)}">← ${esc(t.title)}</a></p>
<h1>${esc(t.title)} — Chapter ${esc(cur ? cur.chapter : '?')}${cur && cur.title ? ' — ' + esc(cur.title) : ''}</h1>
<p class="sub">${cur ? `Bahasa: ${esc(langName(cur.language))}${cur.group ? ' · ' + esc(cur.group) : ''} · ` : ''}Gambar dimuat dari CDN MangaDex.</p>
<p><button class="tombol tombol-gelap" id="btn-kualitas" type="button">📶 Mode Hemat aktif — tap untuk Kualitas Penuh</button>
<span class="sub"> Mode Hemat memuat gambar terkompresi (~8x lebih kecil), jauh lebih cepat di koneksi lambat. Kalau gambar gagal dimuat, reader otomatis mencoba versi hemat dulu sebelum menampilkan tombol coba lagi.</span></p>
<div class="nav-chapter">
  ${prev && prev.hosted ? `<a class="tombol tombol-gelap" href="/baca/${esc(t.id)}/${esc(prev.id)}">← Chapter ${esc(prev.chapter)}</a>` : '<span></span>'}
  ${next && next.hosted ? `<a class="tombol" href="/baca/${esc(t.id)}/${esc(next.id)}">Chapter ${esc(next.chapter)} →</a>` : `<a class="tombol" href="/judul/${esc(t.id)}">Kembali ke Detail</a>`}
</div>
<div class="reader">${pages.map((p, i) => { const s = saverPages[i] || p; return `<img src="${esc(s)}" data-full="${esc(p)}" data-saver="${esc(s)}" data-mode="saver" alt="Halaman ${i + 1}" loading="lazy" referrerpolicy="no-referrer">`; }).join('')}</div>
<div class="nav-chapter">
  ${prev && prev.hosted ? `<a class="tombol tombol-gelap" href="/baca/${esc(t.id)}/${esc(prev.id)}">← Chapter ${esc(prev.chapter)}</a>` : '<span></span>'}
  ${next && next.hosted ? `<a class="tombol" href="/baca/${esc(t.id)}/${esc(next.id)}">Chapter ${esc(next.chapter)} →</a>` : `<a class="tombol" href="/judul/${esc(t.id)}">Kembali ke Detail</a>`}
</div></div>`;
  res.send(layout(`${t.title} Chapter ${cur ? cur.chapter : ''}`, body));
}));

// ---------- halaman auth & admin ----------
function authPage(kind) {
  const isLogin = kind === 'login';
  const body = `<div class="form-auth"><h1>${isLogin ? 'Masuk' : 'Daftar Akun'}</h1>
<p class="sub">${isLogin ? 'Masuk dengan akun ManhwaKing kamu.' : 'Buat akun untuk bookmark, riwayat baca, dan komentar yang tersimpan di server.'}</p>
<form id="auth-form" data-endpoint="/api/auth/${kind}">
${isLogin ? '' : '<label>Nama tampilan (opsional)</label><input name="displayName" type="text" maxlength="50" placeholder="Nama tampilan">'}
<label>Username (3–20 karakter, huruf/angka/_)</label><input name="username" type="text" required minlength="3" maxlength="20" autocomplete="username">
<label>Password (minimal 6 karakter)</label><input name="password" type="password" required minlength="6" autocomplete="${isLogin ? 'current-password' : 'new-password'}">
<div class="err" id="auth-err"></div>
<button class="tombol" type="submit">${isLogin ? 'Masuk' : 'Buat Akun'}</button>
</form>
<p class="sub" style="margin-top:12px">${isLogin ? 'Belum punya akun? <a href="/register" style="text-decoration:underline">Daftar di sini</a>.' : 'Sudah punya akun? <a href="/login" style="text-decoration:underline">Masuk di sini</a>.'}</p>
<p class="sub">Akun lama dari artifact Muse tidak bisa dipakai di sini — daftar ulang sekali saja (lihat README.md).</p>
</div>`;
  return layout(isLogin ? 'Masuk' : 'Daftar', body);
}
app.get('/login', (req, res) => res.send(authPage('login')));
app.get('/register', (req, res) => res.send(authPage('register')));
app.get('/admin', (req, res) => res.send(layout('Admin', '<h1>Panel Admin</h1><div id="admin-box"><p class="sub">Memuat…</p></div>')));

// ---------- API auth ----------
app.post('/api/auth/register', asyncHandler(async (req, res) => {
  const { username, password } = req.body || {};
  let { displayName } = req.body || {};
  if (!validUsername(username)) return jsonError(res, 400, 'Username harus 3–20 karakter (huruf, angka, garis bawah).');
  if (!validPassword(password)) return jsonError(res, 400, 'Password minimal 6 karakter.');
  displayName = String(displayName || username).trim().slice(0, 50) || username;
  try {
    const exists = await dbOne(queries.findUserByUsername(username).text, [username]);
    if (exists) return jsonError(res, 409, 'Username sudah dipakai.');
    const id = crypto.randomUUID();
    const ins = queries.createUser({ id, username, passwordHash: auth.hashPassword(password), displayName, role: 'user' });
    const rows = await dbQuery(ins.text, ins.values);
    const user = auth.publicUser(rows[0]);
    const session = await auth.createSession(user.id);
    auth.setSessionCookie(res, session.token, session.expiresAt);
    res.status(201).json({ user });
  } catch (e) { dbFail(res, e); }
}));

app.post('/api/auth/login', asyncHandler(async (req, res) => {
  const { username, password } = req.body || {};
  if (!username || !password) return jsonError(res, 400, 'Username dan password wajib diisi.');
  try {
    const row = await dbOne(queries.findUserByUsername(username).text, [username]);
    if (!row || !auth.verifyPassword(password, row.password_hash)) {
      return jsonError(res, 401, 'Username atau password salah.');
    }
    if (row.banned) return jsonError(res, 403, 'Akun ini diblokir oleh admin.');
    const session = await auth.createSession(row.id);
    auth.setSessionCookie(res, session.token, session.expiresAt);
    res.json({ user: auth.publicUser(row) });
  } catch (e) { dbFail(res, e); }
}));

app.post('/api/auth/logout', asyncHandler(async (req, res) => {
  try {
    const user = await auth.getAuthUser(req);
    if (user) {
      const token = (req.headers.cookie || '').match(/mk_session=([^;]+)/);
      if (token) { const del = queries.deleteSession(decodeURIComponent(token[1])); await dbQuery(del.text, del.values); }
    }
  } catch (e) { /* logout tetap berhasil walau DB bermasalah */ }
  auth.clearSessionCookie(res);
  res.json({ ok: true });
}));

app.get('/api/auth/me', asyncHandler(async (req, res) => {
  try {
    const user = await auth.getAuthUser(req);
    if (!user) return jsonError(res, 401, 'Belum masuk.');
    res.json({ user });
  } catch (e) { dbFail(res, e); }
}));

app.post('/api/auth/change-password', asyncHandler(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const { currentPassword, newPassword } = req.body || {};
  if (!validPassword(newPassword)) return jsonError(res, 400, 'Password baru minimal 6 karakter.');
  try {
    const row = await dbOne(queries.findUserByUsername(user.username).text, [user.username]);
    if (!row || !auth.verifyPassword(currentPassword, row.password_hash)) {
      return jsonError(res, 401, 'Password lama salah.');
    }
    const upd = queries.updatePassword(user.id, auth.hashPassword(newPassword));
    await dbQuery(upd.text, upd.values);
    const del = queries.deleteSessionsByUser(user.id);
    await dbQuery(del.text, del.values);
    const session = await auth.createSession(user.id);
    auth.setSessionCookie(res, session.token, session.expiresAt);
    res.json({ ok: true });
  } catch (e) { dbFail(res, e); }
}));

// ---------- API bookmark / progress / library ----------
app.post('/api/bookmarks/toggle', asyncHandler(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const { titleId } = req.body || {};
  if (!titleId || !findTitle(titleId)) return jsonError(res, 400, 'Judul tidak ditemukan.');
  try {
    const found = await dbOne(queries.findBookmark(user.id, titleId).text, [user.id, titleId]);
    if (found) {
      const del = queries.deleteBookmark(user.id, titleId);
      await dbQuery(del.text, del.values);
      return res.json({ bookmarked: false });
    }
    const ins = queries.insertBookmark(user.id, titleId);
    await dbQuery(ins.text, ins.values);
    res.json({ bookmarked: true });
  } catch (e) { dbFail(res, e); }
}));

app.post('/api/progress', asyncHandler(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const { titleId, chapterId, chapterNumber } = req.body || {};
  if (!titleId || !findTitle(titleId) || !chapterId) return jsonError(res, 400, 'Data progress tidak lengkap.');
  try {
    const up = queries.upsertProgress({ userId: user.id, titleId, chapterId, chapterNumber: String(chapterNumber || '') });
    await dbQuery(up.text, up.values);
    res.json({ ok: true });
  } catch (e) { dbFail(res, e); }
}));

app.get('/api/library', asyncHandler(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  try {
    const bm = await dbQuery(queries.listBookmarks(user.id).text, [user.id]);
    const pr = await dbQuery(queries.listProgress(user.id).text, [user.id]);
    const enrich = (rows) => rows.map((r) => {
      const t = findTitle(r.title_id);
      return {
        titleId: r.title_id,
        title: t ? t.title : r.title_id,
        coverUrl: t ? t.coverUrl : '',
        chapterId: r.chapter_id || null,
        chapterNumber: r.chapter_number || '',
        updatedAt: r.updated_at || r.created_at,
      };
    });
    res.json({ bookmarks: enrich(bm), progress: enrich(pr) });
  } catch (e) { dbFail(res, e); }
}));

// ---------- API komentar ----------
app.get('/api/comments', asyncHandler(async (req, res) => {
  const { titleId, chapterId } = req.query || {};
  if (!titleId || !findTitle(titleId)) return jsonError(res, 400, 'Judul tidak ditemukan.');
  try {
    const query = queries.listComments(titleId, chapterId || null);
    const rows = await dbQuery(query.text, query.values);
    res.json({
      comments: rows.map((c) => ({
        id: c.id, titleId: c.title_id, chapterId: c.chapter_id, userId: c.user_id,
        body: c.body, createdAt: c.created_at, updatedAt: c.updated_at,
        username: c.username, displayName: c.display_name,
      })),
    });
  } catch (e) { dbFail(res, e); }
}));

app.post('/api/comments', asyncHandler(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const { titleId, chapterId, body } = req.body || {};
  const text = String(body || '').trim();
  if (!titleId || !findTitle(titleId)) return jsonError(res, 400, 'Judul tidak ditemukan.');
  if (!text || text.length > 1000) return jsonError(res, 400, 'Komentar 1–1000 karakter.');
  try {
    const ins = queries.createComment({ titleId, chapterId: chapterId || null, userId: user.id, body: text });
    const rows = await dbQuery(ins.text, ins.values);
    res.status(201).json({ comment: rows[0] });
  } catch (e) { dbFail(res, e); }
}));

app.patch('/api/comments/:id', asyncHandler(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  const { body } = req.body || {};
  const text = String(body || '').trim();
  if (!text || text.length > 1000) return jsonError(res, 400, 'Komentar 1–1000 karakter.');
  try {
    const row = await dbOne(queries.findCommentById(req.params.id).text, [req.params.id]);
    if (!row) return jsonError(res, 404, 'Komentar tidak ditemukan.');
    if (row.user_id !== user.id && user.role !== 'admin') return jsonError(res, 403, 'Bukan komentarmu.');
    const upd = queries.updateComment(req.params.id, text);
    const rows = await dbQuery(upd.text, upd.values);
    res.json({ comment: rows[0] });
  } catch (e) { dbFail(res, e); }
}));

app.delete('/api/comments/:id', asyncHandler(async (req, res) => {
  const user = await requireUser(req, res);
  if (!user) return;
  try {
    const row = await dbOne(queries.findCommentById(req.params.id).text, [req.params.id]);
    if (!row) return jsonError(res, 404, 'Komentar tidak ditemukan.');
    if (row.user_id !== user.id && user.role !== 'admin') return jsonError(res, 403, 'Bukan komentarmu.');
    const del = queries.deleteComment(req.params.id);
    await dbQuery(del.text, del.values);
    res.json({ ok: true });
  } catch (e) { dbFail(res, e); }
}));

// ---------- API admin ----------
app.get('/api/admin/stats', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  try {
    const rows = await dbQuery(queries.adminStats().text, []);
    res.json({ stats: rows[0] });
  } catch (e) { dbFail(res, e); }
}));

app.get('/api/admin/users', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  try {
    const rows = await dbQuery(queries.listUsersAdmin().text, []);
    res.json({
      users: rows.map((u) => ({
        id: u.id, username: u.username, displayName: u.display_name,
        role: u.role, banned: u.banned, createdAt: u.created_at,
        commentCount: Number(u.comment_count || 0),
      })),
    });
  } catch (e) { dbFail(res, e); }
}));

app.get('/api/admin/comments', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  try {
    const query = queries.listCommentsAdmin(100);
    const rows = await dbQuery(query.text, query.values);
    res.json({
      comments: rows.map((c) => ({
        id: c.id, titleId: c.title_id, chapterId: c.chapter_id, body: c.body,
        createdAt: c.created_at, username: c.username, displayName: c.display_name,
      })),
    });
  } catch (e) { dbFail(res, e); }
}));

app.post('/api/admin/users/:id/role', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const { role } = req.body || {};
  if (role !== 'user' && role !== 'admin') return jsonError(res, 400, "Role harus 'user' atau 'admin'.");
  if (req.params.id === admin.id && role !== 'admin') return jsonError(res, 400, 'Admin tidak bisa menurunkan role dirinya sendiri.');
  try {
    const upd = queries.setUserRole(req.params.id, role);
    const rows = await dbQuery(upd.text, upd.values);
    if (!rows[0]) return jsonError(res, 404, 'Pengguna tidak ditemukan.');
    res.json({ user: rows[0] });
  } catch (e) { dbFail(res, e); }
}));

app.post('/api/admin/users/:id/banned', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  const { banned } = req.body || {};
  if (typeof banned !== 'boolean') return jsonError(res, 400, 'banned harus boolean.');
  if (req.params.id === admin.id && banned) return jsonError(res, 400, 'Admin tidak bisa memblokir dirinya sendiri.');
  try {
    const upd = queries.setUserBanned(req.params.id, banned);
    const rows = await dbQuery(upd.text, upd.values);
    if (!rows[0]) return jsonError(res, 404, 'Pengguna tidak ditemukan.');
    if (banned) { const del = queries.deleteSessionsByUser(req.params.id); await dbQuery(del.text, del.values); }
    res.json({ user: rows[0] });
  } catch (e) { dbFail(res, e); }
}));

app.delete('/api/admin/users/:id', asyncHandler(async (req, res) => {
  const admin = await requireAdmin(req, res);
  if (!admin) return;
  if (req.params.id === admin.id) return jsonError(res, 400, 'Admin tidak bisa menghapus dirinya sendiri.');
  try {
    const target = await dbOne(queries.findUserById(req.params.id).text, [req.params.id]);
    if (!target) return jsonError(res, 404, 'Pengguna tidak ditemukan.');
    if (target.role === 'admin') {
      const stats = await dbQuery(queries.adminStats().text, []);
      if (Number(stats[0].admins) <= 1) return jsonError(res, 400, 'Tidak bisa menghapus satu-satunya admin.');
    }
    const del = queries.deleteUser(req.params.id);
    await dbQuery(del.text, del.values);
    res.json({ ok: true });
  } catch (e) { dbFail(res, e); }
}));

// ---------- 404 & error ----------
app.use((req, res) => res.status(404).send(layout('Tidak Ditemukan', '<h1>Halaman tidak ditemukan</h1><p><a href="/">← Kembali ke Beranda</a></p>')));

app.use((err, req, res, next) => {
  console.error('Unhandled error:', err && err.message ? err.message : err);
  if (res.headersSent) return next(err);
  if (String(req.path || '').startsWith('/api/')) return jsonError(res, 500, 'Terjadi kesalahan server.');
  res.status(500).send(layout('Kesalahan Server', '<h1>Terjadi kesalahan</h1><p>Coba lagi beberapa saat lagi.</p><p><a href="/">← Beranda</a></p>'));
});

// Vercel serverless: jangan listen(). Vercel memanggil app ini.
// Kalau dijalankan langsung dengan `node api/index.js` untuk tes lokal, baru listen.
if (require.main === module) {
  const port = parseInt(process.env.PORT || '3000', 10);
  app.listen(port, () => console.log(`ManhwaKing (Vercel dev) jalan di http://localhost:${port} (katalog: ${loadCatalog().count} judul, db: ${dbAvailable() ? 'terhubung' : 'tidak diatur'})`));
}
module.exports = app;
