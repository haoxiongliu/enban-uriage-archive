'use strict';
/**
 * Multi-storefront (Animate / Gamers / HMV / Tower / Rakuten) CUA snapshot syncer.
 * Reuses hardened Japanese title + whitelist + volume + media guards from rakuten_storefront.cjs.
 * Usage: node cloud/storefront_sync.cjs <snapshot.json> [--dry-run]
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { computeStoreFactor, matchDiscToRakuten, cleanJpTitle, norm } = require('./rakuten_storefront.cjs');

const PT_BASE = (process.env.PT_API_BASE || 'https://enbanuriage.top').replace(/\/+$/, '');
const WL_PATH = path.join(__dirname, 'anime_whitelist.json');

const STORE_META = {
  animate: { rankField: 'animateRank', label: 'A店', soldOutTag: 'A店切货' },
  gamers:  { rankField: 'gamersRank',  label: 'G店', soldOutTag: 'G店切货' },
  hmv:     { rankField: 'hmvRank',     label: 'HMV', soldOutTag: 'HMV切货' },
  tower:   { rankField: 'towerRank',   label: 'Tower', soldOutTag: 'Tower切货' },
  rakuten: { rankField: 'rakutenRank', label: '乐天', soldOutTag: '乐天切货' },
};

function readToken() {
  if (process.env.PT_INGEST_TOKEN) return process.env.PT_INGEST_TOKEN.trim();
  for (const p of ['/srv/uriage-archive/pt_token', path.join(os.homedir(), '.gemini', 'config', 'pt_token')]) {
    if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
  }
  return '';
}

function loadWhitelistMatchers() {
  if (!fs.existsSync(WL_PATH)) return [];
  const parsed = JSON.parse(fs.readFileSync(WL_PATH, 'utf8'));
  return (parsed.entries || [])
    .map(entry => ({ entry, keys: (entry.keys || []).map(k => norm(k)).filter(k => k.length >= 4) }))
    .filter(x => x.keys.length > 0);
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

// Single canonical multi-storefront factor shared with rakuten_storefront.cjs (order-independent)
const computeMultiStoreFactor = computeStoreFactor;

async function main() {
  const args = process.argv.slice(2);
  const filePath = args.find(a => !a.startsWith('--'));
  const dryRun = args.includes('--dry-run');
  if (!filePath || !fs.existsSync(filePath)) {
    console.error('Usage: node cloud/storefront_sync.cjs <snapshot.json> [--dry-run]');
    process.exit(1);
  }
  const token = readToken();
  if (!dryRun && !token) {
    console.error('Missing PT_INGEST_TOKEN');
    process.exit(1);
  }

  const snap = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  const wlMatchers = loadWhitelistMatchers();
  const summary = await fetch(`${PT_BASE}/pt/api/summary?formula=smooth&season=all`, {
    signal: AbortSignal.timeout(15000),
  }).then(r => r.json());

  // Prepare normalized items per store (only status === 'ok')
  const storeBoards = {};
  for (const [storeKey, meta] of Object.entries(STORE_META)) {
    const board = snap[storeKey];
    if (!board || board.status !== 'ok' || !Array.isArray(board.items)) continue;
    storeBoards[storeKey] = board.items.map((it, idx) => {
      const title = String(it.title || '');
      const statusText = String(it.statusText || '');
      const rank = Number.isInteger(it.rank) && it.rank >= 1 ? it.rank : (idx + 1);
      const soldOut = it.soldOut === true || /在庫切れ|在庫なし|品切れ|完売|ご注文できない/.test(statusText);
      return {
        rank,
        title,
        normClean: norm(cleanJpTitle(title)),
        wlEntry: matchWhitelistEntry(title, wlMatchers),
        soldOut,
        statusText,
      };
    });
  }

  const activeStores = Object.keys(storeBoards);
  console.log('Active OK stores in snapshot:', activeStores.map(k => `${k}(${storeBoards[k].length})`).join(', ') || 'none');
  if (!activeStores.length) return;

  let updated = 0;
  const nowIso = new Date().toISOString();

  for (const disc of summary.discs || []) {
    if (disc.isSeed || disc.isWatchlist) continue;
    const prev = disc.storefront || {};
    const next = {
      animateRank: prev.animateRank ?? null,
      rakutenRank: prev.rakutenRank ?? null,
      gamersRank: prev.gamersRank ?? null,
      hmvRank: prev.hmvRank ?? null,
      towerRank: prev.towerRank ?? null,
    };
    const soldSet = new Set(Array.isArray(prev.soldOutStores) ? prev.soldOutStores : []);
    const hitNotes = [];
    let touched = false;

    for (const storeKey of activeStores) {
      const meta = STORE_META[storeKey];
      const items = storeBoards[storeKey];
      const hit = matchDiscToRakuten(disc, items, wlMatchers);
      if (hit) {
        next[meta.rankField] = hit.rank;
        if (hit.soldOut) soldSet.add(meta.soldOutTag);
        else soldSet.delete(meta.soldOutTag);
        hitNotes.push(`${meta.label}#${hit.rank}${hit.soldOut ? '(切)' : ''}`);
        touched = true;
      } else if (items.length >= 20 && (prev[meta.rankField] != null || soldSet.has(meta.soldOutTag))) {
        next[meta.rankField] = null;
        soldSet.delete(meta.soldOutTag);
        touched = true;
      }
    }

    if (!touched) continue;
    next.soldOutStores = [...soldSet];
    next.storeFactor = computeMultiStoreFactor(next);
    next.updatedAt = nowIso;
    next.note = hitNotes.join(' · ') || '店头已掉出前排';

    console.log(`  SYNC ${disc.asin} (${disc.titleCn || disc.title}) => factor=${next.storeFactor}x | ${next.note}`);
    if (!dryRun) {
      const r = await fetch(`${PT_BASE}/pt/api/disc`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ asin: disc.asin, storefront: next }),
        signal: AbortSignal.timeout(10000),
      });
      if (r.ok) updated++;
      else console.error(`  FAIL ${disc.asin}: HTTP ${r.status}`);
    } else {
      updated++;
    }
  }

  console.log(`Multi-storefront sync complete (dryRun=${dryRun}): updated=${updated}`);
}

if (require.main === module) {
  main().catch(err => {
    console.error('storefront_sync error:', err?.message || err);
    process.exit(1);
  });
}

module.exports = { computeMultiStoreFactor };
