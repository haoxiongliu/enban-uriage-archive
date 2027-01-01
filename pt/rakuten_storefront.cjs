'use strict';
/**
 * 0-cost Storefront Signal Poller & Syncer for Rakuten Books Anime DVD/Blu-ray.
 * Supports TWO zero-cost modes:
 *   1. Official Rakuten Books API (24/7 on qclaw, zero 403):
 *      Register free App ID at https://webservice.rakuten.co.jp/ -> /etc/uriage-pt/rakuten_appid
 *      Run: node cloud/rakuten_storefront.cjs
 *   2. Built-in Browser CUA Snapshot (no App ID required!):
 *      Run: node cloud/rakuten_storefront.cjs --from-json data/tracker/rakuten_cua_2027.json
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PT_BASE = (process.env.PT_API_BASE || 'https://enbanuriage.top').replace(/\/+$/, '');
const RAKUTEN_OPENAPI_ENDPOINT = 'https://openapi.rakuten.co.jp/services/api/BooksDVD/Search/20170404';
const RAKUTEN_LEGACY_ENDPOINT = 'https://app.rakuten.co.jp/services/api/BooksDVD/Search/20170404';
const WL_PATH = path.join(__dirname, 'anime_whitelist.json');

function sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

function readSecret(envName, fallbackPaths) {
  if (process.env[envName]) return process.env[envName].trim();
  for (const p of fallbackPaths) {
    if (p && fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
  }
  return '';
}

async function queryRakutenSales(appId, accessKey, genreId = '003206', page = 1) {
  const params = new URLSearchParams({
    applicationId: appId,
    format: 'json',
    booksGenreId: genreId, // 003206 = Anime DVD/Blu-ray, 003215 = Blu-ray
    sort: 'sales',
    hits: '30',
    page: String(page),
  });
  if (accessKey) params.set('accessKey', accessKey);
  const endpoints = accessKey
    ? [RAKUTEN_OPENAPI_ENDPOINT, RAKUTEN_LEGACY_ENDPOINT]
    : [RAKUTEN_LEGACY_ENDPOINT, RAKUTEN_OPENAPI_ENDPOINT];
  let lastErr = null;
  for (const ep of endpoints) {
    const r = await fetch(`${ep}?${params}`, {
      headers: { 'User-Agent': 'enbanuriage-pt-storefront/1.0' },
      signal: AbortSignal.timeout(15000),
    });
    if (r.ok) return r.json();
    const body = await r.text().catch(() => '');
    lastErr = new Error(`Rakuten API ${ep} HTTP ${r.status}: ${body.slice(0, 120)}`);
    if (r.status === 400 || r.status === 401 || r.status === 403 || r.status === 404) continue;
    throw lastErr;
  }
  throw lastErr;
}

function norm(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}_ー～〜]+/gu, '');
}

function cleanJpTitle(s) {
  return String(s || '')
    .replace(/【[^】]*】/g, ' ')
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\([^)]*特典[^)]*\)/g, ' ')
    .replace(/（[^）]*特典[^）]*）/g, ' ')
    .replace(/blu-?ray|ブルーレイ|dvd|初回生産限定版|完全生産限定版|特装限定版|初回限定版|初回仕様版|通常版|通常盤/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function extractVolToken(title) {
  const t = String(title || '').normalize('NFKC');
  if (/blu-?ray\s*box|dvd\s*box|disc\s*box/i.test(t)) {
    if (/上巻/.test(t)) return 'box_upper';
    if (/中巻/.test(t)) return 'box_mid';
    if (/下巻/.test(t)) return 'box_lower';
    const bm = t.match(/box\s*(?:vol\.?\s*)?(\d+)/i);
    return bm ? `box${Number(bm[1])}` : 'box';
  }
  const m = t.match(/(?:第\s*(\d+)\s*巻|vol\.?\s*(\d+)|(?<!第|season\s*|期|part\s*|chapter\s*|#\s*)(\d+)\s*(?:[\(（\[＜<【]|$))/i);
  if (m) {
    const n = Number(m[1] || m[2] || m[3]);
    if (Number.isInteger(n) && n >= 1 && n <= 30) return `v${n}`;
  }
  if (/上巻/.test(t)) return 'upper';
  if (/中巻/.test(t)) return 'mid';
  if (/下巻/.test(t)) return 'lower';
  if (/前編/.test(t)) return 'part1';
  if (/後編/.test(t)) return 'part2';
  return '';
}

function inferMedia(title) {
  const t = String(title || '');
  if (/blu-?ray|ブルーレイ|\bbd\b/i.test(t)) return 'BD';
  if (/\bdvd\b/i.test(t)) return 'DVD';
  return '';
}

function loadWhitelistMatchers() {
  if (!fs.existsSync(WL_PATH)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(WL_PATH, 'utf8'));
    return (parsed.entries || [])
      .map(entry => ({
        entry,
        keys: (entry.keys || []).map(k => norm(k)).filter(k => k.length >= 4),
      }))
      .filter(x => x.keys.length > 0);
  } catch {
    return [];
  }
}

function matchWhitelistEntry(title, matchers) {
  const nt = norm(title);
  if (!nt) return null;
  let best = null;
  for (const m of matchers) {
    for (const k of m.keys) {
      if (nt.includes(k) && (!best || k.length > best.key.length)) {
        best = { entry: m.entry, key: k };
      }
    }
  }
  return best?.entry || null;
}

function computeStoreFactor(sf = {}) {
  let factor = 1.0;
  const weights = [
    ['animateRank', 0.28, 0.18, 0.10], // Animate is the #1 anime BD specialty channel in Japan
    ['rakutenRank', 0.22, 0.14, 0.08],
    ['gamersRank',  0.20, 0.12, 0.06],
    ['hmvRank',     0.15, 0.10, 0.05],
    ['towerRank',   0.12, 0.08, 0.04],
  ];
  let rankBoost = 0;
  for (const [field, b5, b15, b30] of weights) {
    const r = sf[field];
    if (!Number.isInteger(r) || r < 1) continue;
    if (r <= 5) rankBoost += b5;
    else if (r <= 15) rankBoost += b15;
    else if (r <= 30) rankBoost += b30;
  }
  factor += Math.min(0.60, rankBoost);
  const soldCount = Array.isArray(sf.soldOutStores) ? sf.soldOutStores.length : 0;
  if (soldCount > 0) factor += Math.min(0.35, 0.15 * soldCount);
  return Math.round(factor * 100) / 100;
}

function matchDiscToRakuten(disc, rakutenItems, wlMatchers) {
  const discMedia = disc.media || inferMedia(disc.title);
  const discVol = extractVolToken(disc.title);
  const discWl = matchWhitelistEntry(disc.title, wlMatchers);
  const discClean = norm(cleanJpTitle(disc.title));

  let best = null;
  for (const rk of rakutenItems) {
    if (!Number.isInteger(rk.rank) || rk.rank < 1) continue;
    const rkMedia = inferMedia(rk.title);
    if (discMedia && rkMedia !== discMedia) continue;

    const rkVol = extractVolToken(rk.title);
    if (discVol !== rkVol) {
      // Only allow empty-vol match when BOTH have no vol token (e.g. single theatrical film)
      if (discVol || rkVol) continue;
    }

    let matched = false;
    if (discWl && rk.wlEntry) {
      // Whitelist conflict is authoritative -> never fall back to substring prefix!
      if (norm(discWl.workGroup) !== norm(rk.wlEntry.workGroup)) continue;
      matched = true;
    } else if (discClean.length >= 6 && rk.normClean.includes(discClean.slice(0, 14))) {
      matched = true;
    }
    if (!matched) continue;

    if (!best || rk.rank < best.rank) {
      best = rk;
    }
  }
  return best;
}

async function main() {
  const args = process.argv.slice(2);
  const fromIdx = args.indexOf('--from-json');
  const fromJsonPath = fromIdx >= 0 ? args[fromIdx + 1] : null;
  const dryRun = args.includes('--dry-run');

  const ptToken = readSecret('PT_INGEST_TOKEN', [
    '/srv/uriage-archive/pt_token',
    path.join(os.homedir(), '.gemini', 'config', 'pt_token'),
  ]);
  if (!dryRun && !ptToken) {
    console.error('Missing PT_INGEST_TOKEN');
    process.exit(1);
  }

  const wlMatchers = loadWhitelistMatchers();
  let rawItems = [];

  if (fromJsonPath) {
    const parsed = JSON.parse(fs.readFileSync(fromJsonPath, 'utf8'));
    if (parsed.status && parsed.status !== 'ok') {
      console.log(`Rakuten CUA snapshot status=${parsed.status}, skipping sync.`);
      process.exit(0);
    }
    rawItems = (parsed.items || []).map((it, idx) => {
      const title = String(it.title || '');
      const statusText = String(it.statusText || '');
      const rank = Number.isInteger(it.rank) && it.rank >= 1 ? it.rank : (idx + 1);
      // Only treat explicit boolean true or true out-of-stock wording as soldOut (not ambiguous ended preorders)
      const soldOut = it.soldOut === true || /在庫切れ|品切れ|ご注文できない/.test(statusText);
      return {
        rank,
        title,
        normClean: norm(cleanJpTitle(title)),
        wlEntry: matchWhitelistEntry(title, wlMatchers),
        soldOut,
        statusText,
      };
    });
  } else {
    const appId = readSecret('RAKUTEN_APP_ID', [
      '/etc/uriage-pt/rakuten_appid',
      path.join(os.homedir(), '.gemini', 'config', 'rakuten_appid'),
    ]);
    const accessKey = readSecret('RAKUTEN_ACCESS_KEY', [
      '/etc/uriage-pt/rakuten_access_key',
      path.join(os.homedir(), '.gemini', 'config', 'rakuten_access_key'),
    ]);
    if (!appId) {
      console.log('RAKUTEN_APP_ID not configured yet. Save free App ID to /etc/uriage-pt/rakuten_appid (and optional accessKey to /etc/uriage-pt/rakuten_access_key) from https://webservice.rakuten.co.jp/.');
      process.exit(0);
    }
    // Respect Rakuten's 1 req/sec rate limit: query 003206 (Anime DVD/BD p1..p2) + 003215 (Blu-ray p1)
    const p1 = await queryRakutenSales(appId, accessKey, '003206', 1);
    await sleep(1100);
    const p2 = await queryRakutenSales(appId, accessKey, '003206', 2);
    await sleep(1100);
    const bd1 = await queryRakutenSales(appId, accessKey, '003215', 1).catch(() => ({ Items: [] }));
    const combined = [...(p1.Items || []), ...(p2.Items || [])];
    const seenTitle = new Set(combined.map(w => norm((w.Item || w).title || '')));
    for (const w of bd1.Items || []) {
      const nt = norm((w.Item || w).title || '');
      if (nt && !seenTitle.has(nt)) {
        seenTitle.add(nt);
        combined.push(w);
      }
    }
    rawItems = combined.map((wrap, idx) => {
      const it = wrap.Item || wrap;
      const title = String(it.title || '');
      const avail = String(it.availability ?? '');
      // Rakuten availability: '1'=in stock, '5'=preorder, '6'=manufacturer check/out of stock. Unknown/empty != soldOut!
      const soldOut = avail === '6';
      return {
        rank: idx + 1,
        title,
        normClean: norm(cleanJpTitle(title)),
        wlEntry: matchWhitelistEntry(title, wlMatchers),
        soldOut,
        statusText: soldOut ? '切货/缺货' : (avail === '5' ? '予約受付中' : (avail === '1' ? '在庫あり' : '')),
      };
    });
  }

  const summary = await fetch(`${PT_BASE}/pt/api/summary?formula=smooth&season=all`, {
    signal: AbortSignal.timeout(15000),
  }).then(r => r.json());

  let updated = 0;
  let cleared = 0;
  const matches = [];
  const fullBoardFetched = rawItems.length >= 20;
  const nowIso = new Date().toISOString();

  for (const disc of summary.discs || []) {
    if (disc.isSeed || disc.isWatchlist) continue;
    const prevSf = disc.storefront || {};
    const otherSoldOut = (prevSf.soldOutStores || []).filter(s => s !== '乐天切货');
    const hit = matchDiscToRakuten(disc, rawItems, wlMatchers);

    if (!hit) {
      // Expire stale Rakuten rank/soldOut cleanly when full board was fetched, preserving Animate/HMV/Gamers!
      if (fullBoardFetched && (prevSf.rakutenRank != null || (prevSf.soldOutStores || []).includes('乐天切货'))) {
        const nextFactor = computeStoreFactor({
          rakutenRank: null,
          animateRank: prevSf.animateRank,
          hmvRank: prevSf.hmvRank,
          gamersRank: prevSf.gamersRank,
          towerRank: prevSf.towerRank,
          soldOutStores: otherSoldOut,
        });
        if (!dryRun) {
          await fetch(`${PT_BASE}/pt/api/disc`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${ptToken}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({
              asin: disc.asin,
              storefront: {
                rakutenRank: null,
                soldOutStores: otherSoldOut,
                storeFactor: nextFactor,
                updatedAt: nowIso,
                note: '乐天动画榜已掉出前排',
              },
            }),
            signal: AbortSignal.timeout(10000),
          });
        }
        cleared++;
      }
      continue;
    }

    const soldOutStores = hit.soldOut ? [...otherSoldOut, '乐天切货'] : otherSoldOut;
    const storeFactor = computeStoreFactor({
      rakutenRank: hit.rank,
      animateRank: prevSf.animateRank,
      hmvRank: prevSf.hmvRank,
      gamersRank: prevSf.gamersRank,
      towerRank: prevSf.towerRank,
      soldOutStores,
    });
    const note = `乐天 Books 动画榜 #${hit.rank}${hit.soldOut ? '（切货/缺货）' : ''}`;
    matches.push({ asin: disc.asin, titleCn: disc.titleCn || disc.title, rakutenRank: hit.rank, soldOut: hit.soldOut, storeFactor, rkTitle: hit.title });
    if (dryRun) {
      updated++;
      continue;
    }
    const r = await fetch(`${PT_BASE}/pt/api/disc`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${ptToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        asin: disc.asin,
        storefront: {
          rakutenRank: hit.rank,
          soldOutStores,
          storeFactor,
          updatedAt: nowIso,
          note,
        },
      }),
      signal: AbortSignal.timeout(10000),
    });
    if (r.ok) updated++;
    else console.error(`Failed storefront update for ${disc.asin}: HTTP ${r.status}`);
  }
  console.log(`Rakuten Books storefront sync done (dryRun=${dryRun}): scanned=${rawItems.length}, matched=${updated}, expiredCleared=${cleared}`);
  for (const m of matches) {
    console.log(`  MATCH ${m.asin} (${m.titleCn}) <- Rakuten #${m.rakutenRank} factor=${m.storeFactor}x soldOut=${m.soldOut} | ${m.rkTitle.slice(0, 55)}`);
  }
}

if (require.main === module) {
  main().catch(err => {
    console.error('rakuten_storefront error:', err?.message || err);
    process.exit(1);
  });
}

module.exports = { computeStoreFactor, matchDiscToRakuten, extractVolToken, cleanJpTitle, norm };
