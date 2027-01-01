'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const MAX_BODY_BYTES = 512 * 1024;
const MAX_DISCS = 2000;
const MAX_ACTUALS = 2000;
const MAX_DAYS_PER_DISC = 365;
const MAX_BOUGHT_HISTORY = 200;
const ASIN_RE = /^[A-Z0-9]{10}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// --- Exact mzzb-server (RecordCompute.java) & Smooth PT Formulas ---
function mzzbBase(media, rank) {
  if (media === 'DVD') return { div: 2400, base: 4.2 };
  if (media === 'CD') return { div: 3600, base: 5.25 };
  // Bluray / Auto default
  let base = 3.9;
  if (rank <= 10) base = 3.2;
  else if (rank <= 20) base = 3.3;
  else if (rank <= 50) base = 3.4;
  else if (rank <= 100) base = 3.6;
  else if (rank <= 300) base = 3.8;
  return { div: 2400, base };
}

function smoothBase(media, rank) {
  if (media === 'DVD') return { div: 2400, base: 4.2 };
  if (media === 'CD') return { div: 3600, base: 5.25 };
  const pts = [
    [1, 3.2], [10, 3.2], [20, 3.3], [50, 3.4], [100, 3.6], [300, 3.8], [1000, 3.9],
  ];
  if (rank <= 10) return { div: 2400, base: 3.2 };
  if (rank >= 1000) return { div: 2400, base: 3.9 };
  const lr = Math.log(rank);
  for (let i = 0; i < pts.length - 1; i++) {
    const [r0, b0] = pts[i];
    const [r1, b1] = pts[i + 1];
    if (rank >= r0 && rank <= r1) {
      const t = (lr - Math.log(r0)) / (Math.log(r1) - Math.log(r0));
      return { div: 2400, base: b0 + t * (b1 - b0) };
    }
  }
  return { div: 2400, base: 3.9 };
}

function computeDailyPt(media, rank, mode = 'mzzb') {
  if (rank == null || !Number.isFinite(rank) || rank < 1) return null;
  if (media === 'OTHER') return 0;
  const { div, base } = mode === 'smooth' ? smoothBase(media, rank) : mzzbBase(media, rank);
  return div / Math.exp(Math.log(rank) / Math.log(base));
}

function toJstParts(isoOrMs, strict = false) {
  let validMs;
  if (isoOrMs == null || isoOrMs === '') {
    validMs = Date.now();
  } else if (typeof isoOrMs === 'number' && Number.isFinite(isoOrMs)) {
    validMs = isoOrMs;
  } else if (typeof isoOrMs === 'string' && /(?:Z|[+-]\d{2}:?\d{2})$/.test(isoOrMs.trim())) {
    const parsed = Date.parse(isoOrMs.trim());
    if (!Number.isFinite(parsed)) throw Object.assign(new Error('Invalid timestamp_iso'), { status: 400 });
    validMs = parsed;
  } else if (strict) {
    throw Object.assign(new Error('timestamp_iso must be ISO-8601 with explicit timezone (e.g. Z or +08:00)'), { status: 400 });
  } else {
    const parsed = Date.parse(String(isoOrMs));
    validMs = Number.isFinite(parsed) ? parsed : Date.now();
  }
  const jst = new Date(validMs + 9 * 3600_000);
  const date = jst.toISOString().slice(0, 10);
  const hour = jst.getUTCHours();
  return { date, hour, iso: new Date(validMs).toISOString() };
}

function epochDay(dateStr) {
  if (!DATE_RE.test(dateStr || '')) return null;
  const ms = Date.parse(dateStr + 'T00:00:00Z');
  if (!Number.isFinite(ms)) return null;
  if (new Date(ms).toISOString().slice(0, 10) !== dateStr) return null;
  return Math.floor(ms / 86400_000);
}

function addDays(dateStr, delta) {
  const d = epochDay(dateStr);
  if (d == null) return null;
  return new Date((d + delta) * 86400_000).toISOString().slice(0, 10);
}

function inferMedia(title, explicit) {
  const e = String(explicit || '').toUpperCase().trim();
  if (['BD', 'DVD', 'CD', 'OTHER'].includes(e)) return e;
  const t = String(title || '');
  if (/blu-?ray|ブルーレイ|\bbd\b/i.test(t)) return 'BD';
  if (/\bdvd\b/i.test(t)) return 'DVD';
  if (/\bcd\b|サウンドトラック|主題歌/i.test(t)) return 'CD';
  return 'BD';
}

function avgHourly(hoursObj) {
  const vals = Object.values(hoursObj || {}).filter(v => Number.isFinite(v) && v >= 1);
  if (!vals.length) return null;
  return vals.reduce((a, b) => a + b, 0) / vals.length;
}

function recomputeDisc(disc) {
  if (!disc.prunedBase) disc.prunedBase = { mzzb: 0, smooth: 0 };
  const relDay = epochDay(disc.releaseDate);
  let sorted = Object.keys(disc.days || {}).sort();

  // Compute first so if pruning occurs, we fold trimmed days' exact PT into prunedBase (never shrinking totalPt/frozen value)
  const runPass = (keys) => {
    const out = { mzzb: [], smooth: [] };
    for (const mode of ['mzzb', 'smooth']) {
      let prevTotal = Number(disc.prunedBase[mode] || 0);
      const byDate = new Map();
      for (const dStr of keys) {
        const rec = disc.days[dStr];
        const avg = avgHourly(rec.hours);
        const curDay = epochDay(dStr);
        const beforeRel = relDay == null || (curDay != null && curDay < relDay);

        let todayPt = null;
        let totalPt = prevTotal;
        let guessPt = null;

        if (beforeRel) {
          todayPt = avg != null ? computeDailyPt(disc.media, avg, mode) : null;
          if (todayPt != null) totalPt = prevTotal + todayPt;
          const target7 = addDays(dStr, -7);
          let rec7 = null;
          let rec7Day = null;
          for (let i = keys.length - 1; i >= 0; i--) {
            if (keys[i] <= target7 && byDate.has(keys[i])) {
              rec7 = byDate.get(keys[i]);
              rec7Day = epochDay(keys[i]);
              break;
            }
          }
          if (rec7 != null && relDay != null && curDay != null) {
            const span = mode === 'smooth' && rec7Day != null ? Math.max(1, curDay - rec7Day) : 7.0;
            const addPt = (totalPt - rec7.totalPt) / span;
            const daysLeft = Math.max(0, (relDay - curDay) - 1);
            guessPt = totalPt + addPt * daysLeft;
          }
        } else {
          const prev = [...byDate.values()].pop();
          todayPt = null;
          totalPt = prev ? prev.totalPt : prevTotal;
          guessPt = prev ? prev.guessPt : null;
        }

        prevTotal = totalPt;
        const entry = {
          date: dStr,
          averRank: avg != null ? (avg < 10 ? Math.round(avg * 10) / 10 : Math.trunc(avg)) : null,
          todayPt: todayPt != null ? Math.trunc(todayPt) : null,
          totalPt: Math.trunc(totalPt),
          guessPt: guessPt != null ? Math.trunc(guessPt) : null,
        };
        byDate.set(dStr, { totalPt, guessPt, todayPtRaw: todayPt || 0 });
        rec[mode] = entry;
        out[mode].push(entry);
      }
      const lastDate = keys.length ? keys[keys.length - 1] : null;
      const last = lastDate ? disc.days[lastDate][mode] : null;
      disc[mode] = {
        lastDate,
        averRank: last?.averRank ?? null,
        todayPt: last?.todayPt ?? null,
        totalPt: last?.totalPt ?? Math.trunc(disc.prunedBase[mode] || 0),
        guessPt: last?.guessPt ?? null,
      };
    }
    return out;
  };

  if (sorted.length > MAX_DAYS_PER_DISC) {
    runPass(sorted);
    const trimCount = sorted.length - MAX_DAYS_PER_DISC;
    for (const old of sorted.slice(0, trimCount)) {
      const oldDay = epochDay(old);
      if (relDay == null || (oldDay != null && oldDay < relDay)) {
        const avg = avgHourly(disc.days[old].hours);
        if (avg != null) {
          disc.prunedBase.mzzb += computeDailyPt(disc.media, avg, 'mzzb') || 0;
          disc.prunedBase.smooth += computeDailyPt(disc.media, avg, 'smooth') || 0;
        }
      }
      delete disc.days[old];
    }
    sorted = Object.keys(disc.days).sort();
  }
  const res = runPass(sorted).mzzb;
  // Keep table thisRank / prevRank strictly synced to the latest two hourly chart slots
  const slots = [];
  for (const dStr of sorted) {
    const hrs = disc.days[dStr]?.hours || {};
    for (const hKey of Object.keys(hrs).sort()) {
      const v = Number(hrs[hKey]);
      if (Number.isFinite(v) && v >= 1) slots.push(v);
    }
  }
  if (slots.length) {
    disc.thisRank = slots[slots.length - 1];
    disc.prevRank = slots.length >= 2 ? slots[slots.length - 2] : null;
  }
  return res;
}

const DEFAULT_SEEDS = [
  {
    asin: 'SEED26A001',
    title: '薬屋のひとりごと 第3期 第1巻（Blu-ray · 待绑定真实 ASIN）',
    titleCn: '药屋少女的呢喃 第三季 Vol.1',
    workGroup: '药屋少女的呢喃 第三季',
    season: '2026秋',
    media: 'BD',
    releaseDate: '2027-02-17',
    isSeed: true,
    isWatchlist: true,
  },
  {
    asin: 'SEED26A002',
    title: 'アオのハコ Season2 Vol.1（Blu-ray · 待绑定真实 ASIN）',
    titleCn: '青之箱 第二季 Vol.1',
    workGroup: '青之箱 第二季',
    season: '2026秋',
    media: 'BD',
    releaseDate: '2027-01-20',
    isSeed: true,
    isWatchlist: true,
  },
  {
    asin: 'SEED26A003',
    title: '探偵はもう、死んでいる。Season2 第1巻（Blu-ray · 待绑定真实 ASIN）',
    titleCn: '侦探已经死了。 第二季 Vol.1',
    workGroup: '侦探已经死了。 第二季',
    season: '2026秋',
    media: 'BD',
    releaseDate: '2027-01-27',
    isSeed: true,
    isWatchlist: true,
  },
  {
    asin: 'SEED26A004',
    title: '佐々木とピーちゃん Season2 第1巻（Blu-ray · 待绑定真实 ASIN）',
    titleCn: '佐佐木与文鸟小哔 第二季 Vol.1',
    workGroup: '佐佐木与文鸟小哔 第二季',
    season: '2026秋',
    media: 'BD',
    releaseDate: '2027-01-27',
    isSeed: true,
    isWatchlist: true,
  },
];

const NOISE_TITLE_RE = /(?:live\s+tour|dome\s+tour|arena\s+tour|world\s+tour|concert\s+20\d\d|premium\s+concert|special\s+live|special\s+event|anniversary\s+live|cast\s+live|colorful\s+live|stadium\s+live|love\s*[?？♥♡]\s*live|\d+(?:st|nd|rd|th)\s*live\b|周年記念\s*live|live\s+blu-?ray|live\s+dvd|festival\s+20\d\d|fes\.?\s*20\d\d|animelo\s+summer\s+live|マジカルミライ|the\s+stage|mankai\s+stage|stage\s+episode|the\s+dramalogue|舞台『|舞台「|ミュージカル|朗読劇|旅猿|ゲームセンターcx|おかあさんといっしょ|クリスマスの約束|birthday\s+celebration|ライヴ・アット・武道館|声優.*イベント|ファンミーティング|この商品はdvdではございません|アニバーサリーブック)/i;
const NON_JP_ANIME_RE = /(?:ディズニー|disney|ピクサー|pixar|ドリームワークス|dreamworks|イルミネーション|illumination|マーベル|marvel|ミニオンズ?|minions|ズートピア|zootopia|アナと雪の女王|トイ・?ストーリー|ファインディング・?ニモ|インサイド・?ヘッド|モアナ|リメンバー・?ミー|ベイマックス|スパイダーバース|シュレック|カンフー・?パンダ|パウ・?パトロール|paw\s*patrol|おさるのジョージ|きかんしゃトーマス|トムとジェリー|スポンジ・?ボブ|ペッパピッグ|ブルーイ|bluey|スヌーピー|セサミストリート|バービー|トランスフォーマー\/one|野生の島のロズ|星つなぎのエリオ|長ぐつをはいたネコ|怪盗グルー|ザ・?スーパーマリオ(?:ブラザーズ|ギャラクシー)・?ムービー|ロボット・?ドリームズ)/i;
const VOL1_OR_BOX_RE = /(?:第?\s*0?1\s*巻|vol\.?\s*0?1(?:\b|[^\d])|(?<![\d.])1\s*[\(（\[]|上巻|blu-?ray\s*box(?!\s*[2-9])|dvd\s*box(?!\s*[2-9])|box\s*0?1(?:\b|[^\d]))/i;
const LATER_VOL_RE = /(?:第?\s*[2-9]\s*巻|第?\s*1\d\s*巻|vol\.?\s*[2-9]\b|vol\.?\s*1\d\b|下巻|中巻|box\s*[2-9]\b)/i;

function looksLikeVol1OrSingleBox(title) {
  const t = String(title || '');
  if (LATER_VOL_RE.test(t)) return false;
  return VOL1_OR_BOX_RE.test(t);
}

function normTitle(s) {
  return String(s || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}_ー～〜]+/gu, '');
}

function parseBoughtMinUnits(text) {
  const s = String(text || '').normalize('NFKC').replace(/[,，]/g, '');
  // Strip window duration like "過去1か月" / "过去1个月" / "past 1 month" before extracting sales count
  const cleaned = s
    .replace(/過去\s*\d+\s*(?:か|ヶ|ケ|カ)?\s*月(?:間|で|内)?/g, ' ')
    .replace(/过去\s*(?:\d+|一)\s*个?\s*月(?:内|有)?/g, ' ')
    .replace(/past\s+\d+\s+months?/gi, ' ');
  const m = cleaned.match(/(\d+(?:\.\d+)?)\s*(万|[kK])?/);
  if (!m) return null;
  let val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  if (m[2] === '万') val *= 10000;
  else if (m[2] && m[2].toLowerCase() === 'k') val *= 1000;
  return Math.round(val);
}

function normalizeBoughtPastMonth(raw, isoNow) {
  if (raw === null || raw === '') return null;
  if (typeof raw === 'object') {
    const text = String(raw.text || '').trim().slice(0, 60);
    if (!text) return null;
    const explicitMin = Number(raw.minUnits);
    const minUnits = Number.isInteger(explicitMin) && explicitMin > 0 ? explicitMin : parseBoughtMinUnits(text);
    return {
      text,
      minUnits,
      updatedAt: String(raw.updatedAt || isoNow).slice(0, 40),
    };
  }
  const text = String(raw).trim().slice(0, 60);
  if (!text) return null;
  return {
    text,
    minUnits: parseBoughtMinUnits(text),
    updatedAt: String(isoNow).slice(0, 40),
  };
}

function applyBoughtPastMonth(disc, raw, isoNow) {
  const next = normalizeBoughtPastMonth(raw, isoNow);
  if (!Array.isArray(disc.boughtHistory)) disc.boughtHistory = [];
  const prev = disc.boughtPastMonth || null;
  const lastHist = disc.boughtHistory.length ? disc.boughtHistory[disc.boughtHistory.length - 1] : null;
  const prevMin = lastHist ? (lastHist.minUnits ?? null) : (prev?.minUnits ?? null);
  const prevText = lastHist ? (lastHist.text ?? null) : (prev?.text ?? null);
  const nextMin = next ? (next.minUnits ?? null) : null;
  const nextText = next ? (next.text ?? null) : null;

  disc.boughtPastMonth = next;
  const minChanged = nextMin !== prevMin;
  const bothNullTextChanged = nextMin === null && prevMin === null && nextText !== prevText;
  if (minChanged || bothNullTextChanged) {
    // Avoid recording a spurious null->null entry
    if (nextText !== null || lastHist !== null) {
      const { date, iso } = toJstParts(next?.updatedAt || isoNow);
      disc.boughtHistory.push({
        at: iso,
        jstDate: date,
        minUnits: nextMin,
        prevMinUnits: prevMin,
        text: nextText,
      });
      if (disc.boughtHistory.length > MAX_BOUGHT_HISTORY) {
        disc.boughtHistory = disc.boughtHistory.slice(-MAX_BOUGHT_HISTORY);
      }
    }
  } else if (lastHist && nextText && lastHist.text !== nextText) {
    // Same numeric threshold across locale switch (e.g. ZH -> JA): keep single history entry with latest native text
    lastHist.text = nextText;
  }
}

function createPtService(options = {}) {
  const dataDir = options.dataDir
    || process.env.STATE_DIRECTORY
    || path.join(__dirname, '..', 'data', 'tracker');
  const storePath = path.join(dataDir, 'pt-store.json');
  const htmlPath = path.join(__dirname, 'pt.html');
  const calPath = path.join(__dirname, 'pt_calibration.json');
  const wlPath = options.whitelistPath || path.join(__dirname, 'anime_whitelist.json');

  let calibration = null;
  try {
    if (fs.existsSync(calPath)) {
      calibration = JSON.parse(fs.readFileSync(calPath, 'utf8'));
    }
  } catch (e) {
    console.error('[pt] failed to load pt_calibration.json:', e.message);
  }

  let whitelist = null;
  let whitelistMatchers = [];
  let whitelistLoadFailed = false;
  try {
    if (fs.existsSync(wlPath)) {
      const parsedWl = JSON.parse(fs.readFileSync(wlPath, 'utf8'));
      const staged = [];
      for (const entry of parsedWl?.entries || []) {
        const keys = (entry.keys || []).map(k => normTitle(k)).filter(k => k.length >= 4);
        if (keys.length) staged.push({ entry, keys });
      }
      if (!staged.length) throw new Error('Empty anime whitelist');
      whitelist = parsedWl;
      whitelistMatchers = staged;
    } else {
      whitelistLoadFailed = true;
      console.error('[pt] anime_whitelist.json missing; strict whitelist fail-closed enabled');
    }
  } catch (e) {
    whitelistLoadFailed = true;
    whitelist = null;
    whitelistMatchers = [];
    console.error('[pt] failed to load anime_whitelist.json (fail-closed):', e.message);
  }

  function matchWhitelist(title) {
    if (!whitelistMatchers.length || !title) return null;
    if (NOISE_TITLE_RE.test(title)) return null;
    const nt = normTitle(title);
    if (!nt) return null;
    let best = null;
    for (const m of whitelistMatchers) {
      for (const k of m.keys) {
        if (nt.includes(k)) {
          if (!best || k.length > best.key.length) {
            best = { entry: m.entry, key: k };
          }
        }
      }
    }
    return best;
  }

  function retireWatchPlaceholders(workGroup, season, realAsin) {
    if (!workGroup) return;
    const target = normTitle(workGroup);
    if (!target) return;
    for (const [k, d] of Object.entries(state.discs)) {
      if (
        k !== realAsin
        && (d.isSeed || d.isWatchlist)
        && !d.updatedAt
        && normTitle(d.workGroup) === target
        && (!season || !d.season || d.season === season)
      ) {
        delete state.discs[k];
      }
    }
  }

  function eraIndexFor(media) {
    const m = media === 'DVD' ? 'DVD' : 'BD';
    return calibration?.media?.[m]?.eraFactor2026vs2013 ?? (m === 'DVD' ? 0.161 : 0.171);
  }

  const PRIOR_STRENGTH_M = 5;
  const WEEKLY_DECAY = 0.85;
  const MIN_PT_FOR_CALIBRATION = 20;
  const HUBER_LOW_MULT = 0.2;
  const HUBER_HIGH_MULT = 5.0;

  function medianNum(arr) {
    if (!arr.length) return null;
    const s = [...arr].sort((a, b) => a - b);
    const mid = Math.floor(s.length / 2);
    return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
  }

  function computeLiveCalibration(media, asOfDateStr = null) {
    const m = media === 'DVD' ? 'DVD' : 'BD';
    const priorK = eraIndexFor(m);
    const todayStr = asOfDateStr || toJstParts(Date.now()).date;
    const todayDay = epochDay(todayStr);
    const actuals = Object.values(state.actuals || {}).filter(a => a && a.media === m && !a.excluded);

    // Pass 1: collect eligible, already-released observations (zero future leakage, storeFactor-adjusted)
    const eligible = [];
    for (const a of actuals) {
      const units = Number(a.actualUnits);
      const pt = Number(a.ptAtFreeze);
      const sf = Number.isFinite(Number(a.storeFactorAtFreeze)) && Number(a.storeFactorAtFreeze) >= 0.3 && Number(a.storeFactorAtFreeze) <= 5.0
        ? Number(a.storeFactorAtFreeze)
        : 1.0;
      if (!Number.isFinite(units) || units <= 0 || !Number.isFinite(pt) || pt < MIN_PT_FOR_CALIBRATION) continue;
      const obsDate = epochDay(a.releaseDate) != null
        ? a.releaseDate
        : (a.recordedAt ? toJstParts(a.recordedAt).date : null);
      const obsDay = epochDay(obsDate);
      if (todayDay != null && obsDay != null && obsDay > todayDay) continue; // exclude future releases
      const ageDays = (todayDay != null && obsDay != null) ? Math.max(0, todayDay - obsDay) : 0;
      const w = Math.pow(WEEKLY_DECAY, ageDays / 7);
      const rawRatio = units / (pt * sf);
      eligible.push({ a, units, pt, sf, w, rawRatio });
    }

    // Dynamic Huber anchor: use cohort median once >= 3 real 2027 samples exist so K_live is never trapped by priorK ceiling
    const cohortAnchor = eligible.length >= 3
      ? medianNum(eligible.map(x => x.rawRatio))
      : priorK;
    const lo = HUBER_LOW_MULT * cohortAnchor;
    const hi = HUBER_HIGH_MULT * cohortAnchor;

    let sumW = 0;
    let sumWLogR = 0;
    let clippedCount = 0;
    const recent = [];

    for (const { a, units, pt, sf, w, rawRatio } of eligible) {
      const clippedRatio = Math.min(hi, Math.max(lo, rawRatio));
      const wasClipped = clippedRatio !== rawRatio;
      if (wasClipped) clippedCount++;
      sumW += w;
      sumWLogR += w * Math.log(clippedRatio);
      recent.push({
        asin: a.asin,
        title: a.title || '',
        releaseDate: a.releaseDate || null,
        actualUnits: units,
        ptAtFreeze: Math.round(pt),
        storeFactorAtFreeze: sf,
        rawRatio: Math.round(rawRatio * 1000) / 1000,
        clippedRatio: Math.round(clippedRatio * 1000) / 1000,
        wasClipped,
        weight: Math.round(w * 1000) / 1000,
      });
    }

    const logPost = (PRIOR_STRENGTH_M * Math.log(priorK) + sumWLogR) / (PRIOR_STRENGTH_M + sumW);
    const liveK = Math.round(Math.exp(logPost) * 1000) / 1000;
    recent.sort((a, b) => String(b.releaseDate || '').localeCompare(String(a.releaseDate || '')) || b.actualUnits - a.actualUnits);
    return {
      media: m,
      priorK,
      priorBasis: 'era2026_vs_2013_unit_pt',
      huberAnchor: Math.round(cohortAnchor * 1000) / 1000,
      liveK,
      priorStrength: PRIOR_STRENGTH_M,
      weeklyDecay: WEEKLY_DECAY,
      sampleCount: eligible.length,
      totalActuals: actuals.length,
      clippedCount,
      effectiveWeight: Math.round(sumW * 100) / 100,
      recentActuals: recent.slice(0, 12),
    };
  }

  function normalizeStorefront(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const out = {};
    for (const k of ['animateRank', 'rakutenRank', 'hmvRank', 'gamersRank', 'towerRank']) {
      if (raw[k] === null || raw[k] === '') continue; // allow explicit channel expiry clear
      const v = Number(raw[k]);
      if (Number.isInteger(v) && v >= 1 && v <= 100000) out[k] = v;
    }
    if (Array.isArray(raw.soldOutStores)) {
      const uniq = [...new Set(raw.soldOutStores.map(s => String(s || '').trim().slice(0, 30)).filter(Boolean))].slice(0, 8);
      if (uniq.length) out.soldOutStores = uniq;
    }
    const sf = Number(raw.storeFactor);
    out.storeFactor = Number.isFinite(sf) && sf >= 0.3 && sf <= 5.0 ? Math.round(sf * 100) / 100 : 1.0;
    if (raw.note) out.note = String(raw.note).slice(0, 120);
    if (raw.updatedAt) out.updatedAt = String(raw.updatedAt).slice(0, 40);
    return out;
  }

  function readToken() {
    const credDir = process.env.CREDENTIALS_DIRECTORY;
    if (credDir) {
      const p = path.join(credDir, 'pt_token');
      if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
    }
    return (process.env.PT_INGEST_TOKEN || '').trim();
  }

  let state = {
    schema: 2,
    updatedAt: null,
    lastSuccessAt: null,
    lastBoardSnapshots: {},
    ingestCount: 0,
    actuals: {},
    roster: {},
    discs: {},
  };

  let storeCorrupted = false;

  function load() {
    if (fs.existsSync(storePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || !parsed.discs) {
          throw new Error('Malformed store JSON');
        }
        state = parsed;
        if (!state.actuals || typeof state.actuals !== 'object') state.actuals = {};
        if (!state.roster || typeof state.roster !== 'object') state.roster = {};
      } catch (e) {
        storeCorrupted = true;
        console.error('[pt] CRITICAL: failed to load existing store (writes paused to protect history):', e.message);
        return;
      }
    }
    if (!Object.keys(state.discs).length) {
      for (const s of DEFAULT_SEEDS) {
        state.discs[s.asin] = {
          ...s,
          thisRank: null,
          prevRank: null,
          price: null,
          board: null,
          updatedAt: null,
          prunedBase: { mzzb: 0, smooth: 0 },
          days: {},
        };
        recomputeDisc(state.discs[s.asin]);
      }
    } else {
      for (const d of Object.values(state.discs)) {
        if (!Array.isArray(d.boughtHistory)) d.boughtHistory = [];
        if (d.boughtPastMonth && d.boughtPastMonth.text && !d.boughtHistory.length) {
          const { date, iso } = toJstParts(d.boughtPastMonth.updatedAt || d.updatedAt || Date.now());
          d.boughtHistory.push({
            at: iso,
            jstDate: date,
            minUnits: d.boughtPastMonth.minUnits ?? parseBoughtMinUnits(d.boughtPastMonth.text),
            prevMinUnits: null,
            text: d.boughtPastMonth.text,
          });
        }
        recomputeDisc(d);
      }
    }
  }

  function save() {
    if (storeCorrupted) {
      throw Object.assign(new Error('PT store corrupted on startup; writes paused to prevent data loss'), { status: 503 });
    }
    // Strip recomputable derived fields before serializing to keep disk & memory footprint tiny
    const compactDiscs = {};
    for (const [asin, d] of Object.entries(state.discs)) {
      const compactDays = {};
      for (const [day, rec] of Object.entries(d.days || {})) {
        compactDays[day] = rec.hourSources && Object.keys(rec.hourSources).length
          ? { hours: rec.hours || {}, hourSources: rec.hourSources }
          : { hours: rec.hours || {} };
      }
      compactDiscs[asin] = {
        asin: d.asin,
        title: d.title,
        titleCn: d.titleCn || '',
        workGroup: d.workGroup || '',
        season: d.season || '2027实时',
        media: d.media,
        releaseDate: d.releaseDate || null,
        listedDate: d.listedDate || null,
        listedDateEstimated: Boolean(d.listedDateEstimated),
        firstTrackedDate: d.firstTrackedDate || null,
        trackingCoverage: d.trackingCoverage || null,
        boughtPastMonth: d.boughtPastMonth || null,
        boughtHistory: Array.isArray(d.boughtHistory) ? d.boughtHistory.slice(-MAX_BOUGHT_HISTORY) : [],
        isSeed: Boolean(d.isSeed),
        isWatchlist: Boolean(d.isWatchlist),
        pinned: Boolean(d.pinned),
        volumeRole: d.volumeRole || 'primary',
        variationGroup: d.variationGroup || null,
        thisRank: d.thisRank,
        prevRank: d.prevRank,
        animeRank: d.animeRank ?? null,
        price: d.price,
        board: d.board,
        updatedAt: d.updatedAt,
        lastOverallRankAt: d.lastOverallRankAt || null,
        lastProductCheckAt: d.lastProductCheckAt || null,
        lastMonthlyCheckAt: d.lastMonthlyCheckAt || null,
        storefront: d.storefront || null,
        freezeSnapshot: d.freezeSnapshot || null,
        prunedBase: d.prunedBase || { mzzb: 0, smooth: 0 },
        days: compactDays,
      };
    }
    const payload = {
      schema: Math.max(2, Number(state.schema) || 2),
      updatedAt: state.updatedAt,
      lastSuccessAt: state.lastSuccessAt || null,
      lastBoardSnapshots: state.lastBoardSnapshots,
      ingestCount: state.ingestCount || 0,
      actuals: state.actuals || {},
      roster: state.roster || {},
      discs: compactDiscs,
    };
    fs.mkdirSync(path.dirname(storePath), { recursive: true });
    const tmp = storePath + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(payload), 'utf8');
    fs.renameSync(tmp, storePath);
  }

  load();

  function verifyAuth(req) {
    const token = readToken();
    if (!token) return { ok: false, status: 503, error: 'PT ingest token not configured on server' };
    const auth = String(req.headers.authorization || '');
    const m = auth.match(/^Bearer\s+(.+)$/i);
    if (!m) return { ok: false, status: 401, error: 'Missing Bearer token' };
    const a = Buffer.from(m[1].trim());
    const b = Buffer.from(token);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { ok: false, status: 403, error: 'Invalid Bearer token' };
    }
    return { ok: true };
  }

  function readJsonBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let total = 0;
      let tooLarge = false;
      req.on('data', chunk => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          tooLarge = true;
          chunks.length = 0;
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        if (tooLarge) {
          reject(Object.assign(new Error('Payload too large'), { status: 413 }));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
        } catch {
          reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
        }
      });
      req.on('error', reject);
    });
  }

  function ingestSnapshot(payload) {
    if (storeCorrupted) {
      throw Object.assign(new Error('PT store corrupted on startup; writes paused'), { status: 503 });
    }
    if (!payload || typeof payload !== 'object') {
      throw Object.assign(new Error('Expected JSON object'), { status: 400 });
    }
    const board = String(payload.board || 'bestsellers').slice(0, 40);
    const status = String(payload.status || 'ok').slice(0, 40);
    const { date, hour, iso } = toJstParts(payload.timestamp_iso, true);
    const items = Array.isArray(payload.items) ? payload.items : [];
    const ranksInSnap = items.map(x => Number(x?.rank)).filter(n => Number.isInteger(n) && n >= 1);
    const minRank = ranksInSnap.length ? Math.min(...ranksInSnap) : null;
    const maxRank = ranksInSnap.length ? Math.max(...ranksInSnap) : null;
    const pageNum = Number.isInteger(Number(payload.page)) && Number(payload.page) >= 1
      ? Number(payload.page)
      : (minRank != null && minRank >= 51 ? 2 : 1);
    const prevSnap = state.lastBoardSnapshots[board];
    const sameHourMerge = prevSnap && prevSnap.jstDate === date && prevSnap.jstHour === hour && prevSnap.status === 'ok' && status === 'ok';
    const pages = sameHourMerge && prevSnap.pages ? { ...prevSnap.pages } : {};
    pages[String(pageNum)] = { count: items.length, minRank, maxRank, timestamp: iso };
    const totalSnapCount = Object.values(pages).reduce((s, p) => s + (p.count || 0), 0);

    state.lastBoardSnapshots[board] = {
      timestamp: iso,
      jstDate: date,
      jstHour: hour,
      status,
      count: status === 'ok' ? totalSnapCount : items.length,
      pages,
      completeTop100: Boolean(pages['1'] && pages['2'] && pages['1'].count >= 45 && pages['2'].count >= 45),
    };

    if (status !== 'ok') {
      const prevUpdated = state.updatedAt;
      state.updatedAt = iso;
      try {
        save();
      } catch (err) {
        state.updatedAt = prevUpdated;
        throw err;
      }
      return { ok: true, status, recorded: 0, jstDate: date, jstHour: hour };
    }

    const rollbackState = JSON.stringify(state);
    try {

    let recorded = 0;
    let skippedNonAnime = 0;
    let rankScope;
    if (payload.rank_scope !== undefined && payload.rank_scope !== null && payload.rank_scope !== '') {
      if (payload.rank_scope !== 'dvd_overall' && payload.rank_scope !== 'anime_discovery') {
        throw Object.assign(new Error('Invalid rank_scope (expected dvd_overall or anime_discovery)'), { status: 400 });
      }
      rankScope = payload.rank_scope;
    } else {
      // Only overall DVD bestsellers (562002) and product_page ("DVD - N位") represent true DVD-overall rank.
      // new_releases & anime_* boards are discovery-only so they never inflate DVD-overall PT ranks!
      rankScope = (/anime|new_releases/i.test(board)) ? 'anime_discovery' : 'dvd_overall';
    }
    const enforceWhitelist = payload.whitelist_mode !== 'off';

    for (const raw of items) {
      const asin = String(raw?.asin || '').toUpperCase().trim();
      const rank = Number(raw?.rank);
      if (!ASIN_RE.test(asin) || !Number.isInteger(rank) || rank < 1 || rank > 1_000_000) continue;

      let disc = state.discs[asin];
      const rawTitle = raw.title || disc?.title || '';
      const rawTitleNfkc = String(rawTitle).normalize('NFKC');
      const wlHit = matchWhitelist(rawTitle);
      // Auto-accept non-whitelist Japanese anime ONLY from anime_new_releases (avoids 2014 Ghibli classics in anime_bestsellers)
      // or product_page with explicit release_date within <= release + 7d.
      const isAnimeNewBoard = /^anime_new_releases$/i.test(board) || (board === 'product_page' && epochDay(raw.release_date) != null);
      const passesJpAnimeCat = isAnimeNewBoard && rawTitleNfkc && !NOISE_TITLE_RE.test(rawTitleNfkc) && !NON_JP_ANIME_RE.test(rawTitleNfkc);
      if (!disc && enforceWhitelist && !raw.force_track) {
        if (passesJpAnimeCat) {
          // Accept any upcoming/newly-released Japanese anime passing noise & non-JP filters
        } else if (whitelistLoadFailed || !wlHit) {
          skippedNonAnime++;
          continue;
        }
      }

      const wlEntry = wlHit?.entry || null;
      const wlReleaseDate = (wlEntry?.releaseDate && looksLikeVol1OrSingleBox(raw.title || disc?.title || ''))
        ? wlEntry.releaseDate
        : null;
      const candidateRel = epochDay(raw.release_date) != null ? raw.release_date : wlReleaseDate;
      const curDayNum = epochDay(date);
      const candRelNum = epochDay(candidateRel);
      if (!disc && !raw.force_track && curDayNum != null && candRelNum != null && (candRelNum - curDayNum) < -7) {
        skippedNonAnime++;
        continue;
      }
      if (!disc) {
        if (Object.keys(state.discs).length >= MAX_DISCS) continue;
        disc = {
          asin,
          title: String(raw.title || asin).slice(0, 300),
          titleCn: raw.title_cn ? String(raw.title_cn).slice(0, 200) : (wlEntry?.titleCn || ''),
          workGroup: raw.work_group ? String(raw.work_group).slice(0, 120) : (wlEntry?.workGroup || ''),
          season: raw.season ? String(raw.season).slice(0, 20) : (wlEntry?.season || (isAnimeNewBoard ? '日本动画' : '2027实时')),
          media: inferMedia(raw.title, raw.media),
          releaseDate: epochDay(raw.release_date) != null ? raw.release_date : wlReleaseDate,
          listedDate: epochDay(raw.listed_date) != null ? raw.listed_date : null,
          listedDateEstimated: Boolean(raw.listed_date_estimated),
          firstTrackedDate: rankScope === 'anime_discovery' ? null : date,
          trackingCoverage: raw.tracking_coverage || null,
          freezeSnapshot: null,
          boughtPastMonth: null,
          boughtHistory: [],
          isSeed: false,
          isWatchlist: false,
          pinned: Boolean(raw.force_track),
          volumeRole: raw.volume_role === 'later_vol' || (LATER_VOL_RE.test(rawTitleNfkc) && !VOL1_OR_BOX_RE.test(rawTitleNfkc)) ? 'later_vol' : 'primary',
          variationGroup: raw.variation_group ? String(raw.variation_group).slice(0, 80) : null,
          thisRank: null,
          prevRank: null,
          animeRank: null,
          price: null,
          board,
          updatedAt: null,
          lastOverallRankAt: null,
          lastProductCheckAt: null,
          lastMonthlyCheckAt: null,
          days: {},
        };
        state.discs[asin] = disc;
      } else {
        if (raw.title) disc.title = String(raw.title).slice(0, 300);
        if (raw.title_cn) disc.titleCn = String(raw.title_cn).slice(0, 200);
        else if (!disc.titleCn && wlEntry?.titleCn) disc.titleCn = wlEntry.titleCn;
        if (raw.work_group) disc.workGroup = String(raw.work_group).slice(0, 120);
        else if (!disc.workGroup && wlEntry?.workGroup) disc.workGroup = wlEntry.workGroup;
        if (raw.season) disc.season = String(raw.season).slice(0, 20);
        else if ((!disc.season || disc.season === '2027实时') && wlEntry?.season) disc.season = wlEntry.season;
        if (rankScope !== 'anime_discovery') {
          if (raw.media) disc.media = inferMedia(disc.title, raw.media);
          if (epochDay(raw.release_date) != null) disc.releaseDate = raw.release_date;
          else if (!disc.releaseDate && wlReleaseDate) disc.releaseDate = wlReleaseDate;
        }
        if (epochDay(raw.listed_date) != null) {
          disc.listedDate = raw.listed_date;
          disc.listedDateEstimated = Boolean(raw.listed_date_estimated);
        }
        if (rankScope !== 'anime_discovery' && !disc.firstTrackedDate) disc.firstTrackedDate = date;
        if (raw.tracking_coverage) disc.trackingCoverage = String(raw.tracking_coverage).slice(0, 30);
        if (raw.force_track) disc.pinned = true;
        disc.isSeed = false;
        disc.isWatchlist = false;
      }
      if (raw.bought_past_month !== undefined) {
        applyBoughtPastMonth(disc, raw.bought_past_month, iso);
      }
      retireWatchPlaceholders(disc.workGroup, disc.season, asin);
      if (raw.storefront) {
        disc.storefront = normalizeStorefront({ ...(disc.storefront || {}), ...raw.storefront });
      }

      if (raw.price != null && String(raw.price).trim()) disc.price = String(raw.price).trim().slice(0, 40);
      disc.board = board;
      disc.updatedAt = iso;
      if (board === 'product_page') {
        disc.lastProductCheckAt = iso;
        disc.lastMonthlyCheckAt = iso;
      }

      if (rankScope === 'anime_discovery') {
        disc.animeRank = rank;
      } else {
        disc.lastOverallRankAt = iso;
        const dayRec = disc.days[date] || (disc.days[date] = { hours: {} });
        if (!dayRec.hours) dayRec.hours = {};
        if (!dayRec.hourSources) dayRec.hourSources = {};
        const hKey = String(hour).padStart(2, '0');
        const rankSource = /bestseller/i.test(board) ? 'bestsellers' : 'product_page';
        // Amazon JP product page & bestsellers page have independent cache cycles.
        // Within the same JST hour, bestsellers (562002 Top 50) takes priority over product_page,
        // while product_page still updates boughtPastMonth/price/releaseDate above and fills ranks > 50 or new hours.
        const keepSameHourBestsellers = dayRec.hourSources[hKey] === 'bestsellers'
          && rankSource !== 'bestsellers'
          && dayRec.hours[hKey] != null;
        if (!keepSameHourBestsellers) {
          dayRec.hours[hKey] = rank;
          dayRec.hourSources[hKey] = rankSource;
        }
        recomputeDisc(disc);
        // Refresh pre-release freezeSnapshot so post-release storefront/K_live drift never contaminates historical calibration
        const relDayNum = epochDay(disc.releaseDate);
        if (relDayNum == null || (curDayNum != null && curDayNum < relDayNum)) {
          const medKey = disc.media === 'DVD' ? 'DVD' : 'BD';
          const sf = disc.storefront?.storeFactor ?? 1.0;
          const liveK = computeLiveCalibration(medKey, date).liveK;
          disc.freezeSnapshot = {
            frozenDate: date,
            frozenAt: iso,
            ptSmooth: disc.smooth?.totalPt ?? 0,
            ptMzzb: disc.mzzb?.totalPt ?? 0,
            storeFactor: sf,
            liveK,
            predUnits: Math.round((disc.smooth?.totalPt ?? 0) * liveK * sf),
          };
        }
      }

      recorded++;
    }

    state.updatedAt = iso;
    state.lastSuccessAt = iso;
    state.ingestCount = (state.ingestCount || 0) + 1;
    save();
    return {
      ok: true,
      status,
      rankScope,
      recorded,
      skippedNonAnime,
      totalDiscs: Object.keys(state.discs).length,
      jstDate: date,
      jstHour: hour,
    };
    } catch (err) {
      state = JSON.parse(rollbackState);
      throw err;
    }
  }

  function pruneDiscs(payload = {}) {
    if (storeCorrupted) {
      throw Object.assign(new Error('PT store corrupted on startup; writes paused'), { status: 503 });
    }
    const mode = String(payload.mode || 'asins');
    const dryRun = Boolean(payload.dry_run);
    const removed = [];
    const enriched = [];
    const toDelete = [];

    if (mode === 'non_whitelist') {
      if (whitelistLoadFailed || !whitelistMatchers.length) {
        throw Object.assign(new Error('Anime whitelist not loaded on server; pruning blocked'), { status: 503 });
      }
      for (const [asin, d] of Object.entries(state.discs)) {
        if (d.isWatchlist || d.pinned) continue;
        const hit = matchWhitelist(d.title) || matchWhitelist(d.workGroup) || matchWhitelist(d.titleCn);
        if (!hit) {
          removed.push({ asin, title: d.title, season: d.season, totalPt: d.smooth?.totalPt ?? 0 });
          toDelete.push(asin);
        } else {
          enriched.push({ asin, entry: hit.entry });
        }
      }
    } else if (Array.isArray(payload.asins)) {
      for (const raw of payload.asins) {
        const asin = String(raw || '').toUpperCase().trim();
        if (state.discs[asin]) {
          removed.push({ asin, title: state.discs[asin].title });
          toDelete.push(asin);
        }
      }
    } else {
      throw Object.assign(new Error('Expected mode="non_whitelist" or asins=[...]'), { status: 400 });
    }

    if (!dryRun) {
      const backupDiscs = { ...state.discs };
      const backupRoster = JSON.stringify(state.roster || {});
      try {
        if (toDelete.length && fs.existsSync(storePath)) {
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          const preBak = path.join(path.dirname(storePath), `pt-store.pre-prune-${stamp}.bak.json`);
          try { fs.copyFileSync(storePath, preBak); } catch {}
        }
        const delSet = new Set(toDelete);
        for (const asin of toDelete) delete state.discs[asin];
        for (const r of Object.values(state.roster || {})) {
          if (r.primaryAsin && delSet.has(r.primaryAsin)) r.primaryAsin = null;
          if (Array.isArray(r.asins)) r.asins = r.asins.filter(a => !delSet.has(a));
        }
        for (const { asin, entry: e } of enriched) {
          const d = state.discs[asin];
          if (!d) continue;
          if (!d.titleCn && e.titleCn) d.titleCn = e.titleCn;
          if (!d.workGroup && e.workGroup) d.workGroup = e.workGroup;
          if ((!d.season || d.season === '2027实时') && e.season) d.season = e.season;
          if (!d.releaseDate && e.releaseDate && looksLikeVol1OrSingleBox(d.title)) d.releaseDate = e.releaseDate;
        }
        save();
      } catch (err) {
        state.discs = backupDiscs;
        state.roster = JSON.parse(backupRoster);
        throw err;
      }
    }

    return {
      ok: true,
      dryRun,
      mode,
      removedCount: removed.length,
      enrichedCount: enriched.length,
      remaining: Object.keys(state.discs).length - (dryRun ? toDelete.length : 0),
      removed,
    };
  }

  function upsertDiscMeta(payload) {
    if (storeCorrupted) {
      throw Object.assign(new Error('PT store corrupted on startup; writes paused'), { status: 503 });
    }
    const asin = String(payload?.asin || '').toUpperCase().trim();
    if (!ASIN_RE.test(asin)) throw Object.assign(new Error('Invalid 10-char ASIN'), { status: 400 });
    const existing = state.discs[asin];
    if (!existing && Object.keys(state.discs).length >= MAX_DISCS) {
      throw Object.assign(new Error('Disc capacity limit reached'), { status: 429 });
    }
    const disc = existing || {
      asin,
      title: String(payload.title || asin).slice(0, 300),
      titleCn: '',
      workGroup: '',
      season: '2026秋',
      media: inferMedia(payload.title, payload.media),
      releaseDate: null,
      listedDate: null,
      firstTrackedDate: null,
      trackingCoverage: null,
      boughtPastMonth: null,
      boughtHistory: [],
      isSeed: false,
      isWatchlist: false,
      thisRank: null,
      prevRank: null,
      animeRank: null,
      price: null,
      board: null,
      updatedAt: null,
      prunedBase: { mzzb: 0, smooth: 0 },
      days: {},
    };
    if (payload.title) disc.title = String(payload.title).slice(0, 300);
    if (payload.title_cn !== undefined) disc.titleCn = String(payload.title_cn || '').slice(0, 200);
    if (payload.work_group !== undefined) disc.workGroup = String(payload.work_group || '').slice(0, 120);
    if (payload.season) disc.season = String(payload.season).slice(0, 20);
    if (payload.media) disc.media = inferMedia(disc.title, payload.media);
    if (payload.release_date === null || payload.release_date === '') disc.releaseDate = null;
    else if (payload.release_date !== undefined) {
      if (epochDay(payload.release_date) == null) {
        throw Object.assign(new Error('Invalid calendar release_date (expected YYYY-MM-DD)'), { status: 400 });
      }
      disc.releaseDate = payload.release_date;
    }
    if (payload.listed_date === null || payload.listed_date === '') {
      disc.listedDate = null;
      disc.listedDateEstimated = false;
    } else if (payload.listed_date !== undefined) {
      if (epochDay(payload.listed_date) == null) {
        throw Object.assign(new Error('Invalid calendar listed_date (expected YYYY-MM-DD)'), { status: 400 });
      }
      disc.listedDate = payload.listed_date;
      disc.listedDateEstimated = Boolean(payload.listed_date_estimated);
    } else if (payload.listed_date_estimated !== undefined) {
      disc.listedDateEstimated = Boolean(payload.listed_date_estimated);
    }
    if (payload.tracking_coverage !== undefined) {
      const allowedCov = ['full', 'partial_late_start', 'post_release', null, ''];
      if (!allowedCov.includes(payload.tracking_coverage)) {
        throw Object.assign(new Error('Invalid tracking_coverage'), { status: 400 });
      }
      disc.trackingCoverage = payload.tracking_coverage || null;
    }
    if (payload.bought_past_month !== undefined) {
      applyBoughtPastMonth(disc, payload.bought_past_month, payload.bought_at || new Date().toISOString());
    }
    if (payload.storefront !== undefined) {
      disc.storefront = payload.storefront ? normalizeStorefront({ ...(disc.storefront || {}), ...payload.storefront }) : null;
      // Keep pre-release freezeSnapshot.storeFactor aligned while disc is still in pre-order window
      const todayJst = toJstParts(Date.now()).date;
      const relDay = epochDay(disc.releaseDate);
      const curDay = epochDay(todayJst);
      if (disc.freezeSnapshot && (relDay == null || (curDay != null && curDay < relDay))) {
        const sf = disc.storefront?.storeFactor ?? 1.0;
        disc.freezeSnapshot.storeFactor = sf;
        disc.freezeSnapshot.predUnits = Math.round((disc.freezeSnapshot.ptSmooth ?? 0) * (disc.freezeSnapshot.liveK ?? 1) * sf);
      }
    }
    if (payload.is_watchlist !== undefined) {
      disc.isWatchlist = Boolean(payload.is_watchlist && !disc.updatedAt);
    }
    if (payload.pinned !== undefined) {
      disc.pinned = Boolean(payload.pinned);
    }
    if (payload.volume_role !== undefined) {
      if (!['primary', 'later_vol'].includes(payload.volume_role)) {
        throw Object.assign(new Error('Invalid volume_role (expected primary or later_vol)'), { status: 400 });
      }
      disc.volumeRole = payload.volume_role;
    }
    if (payload.variation_group !== undefined) {
      disc.variationGroup = payload.variation_group ? String(payload.variation_group).slice(0, 80) : null;
    }
    disc.isSeed = Boolean(payload.is_seed && !disc.updatedAt);
    if (!disc.isSeed && !disc.isWatchlist) {
      retireWatchPlaceholders(disc.workGroup, disc.season, asin);
    }
    const prevDisc = existing ? JSON.stringify(existing) : null;
    try {
      state.discs[asin] = disc;
      recomputeDisc(disc);
      save();
      return { ok: true, disc: publicDisc(disc, 'mzzb') };
    } catch (err) {
      if (prevDisc != null) state.discs[asin] = JSON.parse(prevDisc);
      else delete state.discs[asin];
      throw err;
    }
  }

  function recordActual(payload = {}) {
    if (storeCorrupted) {
      throw Object.assign(new Error('PT store corrupted on startup; writes paused'), { status: 503 });
    }
    const asin = String(payload?.asin || '').toUpperCase().trim();
    if (!ASIN_RE.test(asin)) {
      throw Object.assign(new Error('Invalid 10-char ASIN'), { status: 400 });
    }
    if (typeof payload.actual_units !== 'number' || !Number.isInteger(payload.actual_units) || payload.actual_units < 1 || payload.actual_units > 10_000_000) {
      throw Object.assign(new Error('actual_units must be a positive integer number (1..10000000)'), { status: 400 });
    }
    const actualUnits = payload.actual_units;
    if (payload.excluded !== undefined && typeof payload.excluded !== 'boolean') {
      throw Object.assign(new Error('excluded must be a boolean'), { status: 400 });
    }
    const excluded = payload.excluded === true;
    const overwrite = payload.overwrite === true;
    const allowExternal = payload.allow_external === true;
    const allowPartial = payload.allow_partial === true;
    const hasExplicitPt = payload.pt_at_freeze !== undefined && payload.pt_at_freeze !== null && payload.pt_at_freeze !== '';

    const disc = state.discs[asin] || null;
    if (!disc && !allowExternal) {
      throw Object.assign(new Error('ASIN not found in tracked discs (pass allow_external:true for external actuals)'), { status: 404 });
    }
    if (disc && !excluded && !allowPartial && !hasExplicitPt) {
      const cov = inferTrackingCoverage(disc);
      if (cov.status !== 'full') {
        throw Object.assign(
          new Error(`Disc tracking coverage is ${cov.status} (missing launch window); cannot auto-enter K_live calibration unless excluded:true or allow_partial:true`),
          { status: 400 },
        );
      }
    }
    if (!state.actuals?.[asin] && Object.keys(state.actuals || {}).length >= MAX_ACTUALS) {
      throw Object.assign(new Error('Actuals capacity limit reached'), { status: 429 });
    }

    let media;
    if (payload.media !== undefined && payload.media !== null && payload.media !== '') {
      const mUpper = String(payload.media).toUpperCase().trim();
      if (mUpper !== 'BD' && mUpper !== 'DVD') {
        throw Object.assign(new Error('media must be explicitly "BD" or "DVD"'), { status: 400 });
      }
      media = mUpper;
    } else if (disc && (disc.media === 'BD' || disc.media === 'DVD')) {
      media = disc.media;
    } else {
      throw Object.assign(new Error('Calibration actuals require media "BD" or "DVD"'), { status: 400 });
    }

    const todayJst = toJstParts(payload.as_of || Date.now()).date;
    const todayDay = epochDay(todayJst);

    let releaseDate = disc?.releaseDate || null;
    if (payload.release_date !== undefined && payload.release_date !== null && payload.release_date !== '') {
      if (epochDay(payload.release_date) == null) {
        throw Object.assign(new Error('Invalid release_date (expected YYYY-MM-DD)'), { status: 400 });
      }
      if (disc?.releaseDate && disc.releaseDate !== payload.release_date && !hasExplicitPt) {
        throw Object.assign(new Error(`release_date (${payload.release_date}) differs from tracked disc releaseDate (${disc.releaseDate}); provide explicit pt_at_freeze`), { status: 400 });
      }
      releaseDate = payload.release_date;
    }
    const relDay = epochDay(releaseDate);
    if (relDay == null) {
      throw Object.assign(new Error('release_date is required so calibration can verify freeze & weekly decay'), { status: 400 });
    }
    if (todayDay != null && relDay > todayDay) {
      throw Object.assign(new Error(`Cannot record actual sales before release_date (${releaseDate} > ${todayJst})`), { status: 400 });
    }

    let ptAtFreeze = null;
    if (hasExplicitPt) {
      if (typeof payload.pt_at_freeze !== 'number' || !Number.isFinite(payload.pt_at_freeze) || payload.pt_at_freeze < 0 || payload.pt_at_freeze > 10_000_000) {
        throw Object.assign(new Error('pt_at_freeze must be a non-negative finite number'), { status: 400 });
      }
      ptAtFreeze = payload.pt_at_freeze;
    } else if (disc) {
      ptAtFreeze = Number(disc.freezeSnapshot?.ptSmooth ?? disc.smooth?.totalPt ?? 0);
    }

    let storeFactorAtFreeze = disc?.freezeSnapshot?.storeFactor ?? disc?.storefront?.storeFactor ?? 1.0;
    if (payload.store_factor !== undefined && payload.store_factor !== null && payload.store_factor !== '') {
      if (typeof payload.store_factor !== 'number' || !Number.isFinite(payload.store_factor) || payload.store_factor < 0.3 || payload.store_factor > 5.0) {
        throw Object.assign(new Error('store_factor must be a number in [0.3, 5.0]'), { status: 400 });
      }
      storeFactorAtFreeze = Math.round(payload.store_factor * 100) / 100;
    }

    const existing = state.actuals?.[asin] || null;
    if (existing) {
      const same = existing.actualUnits === actualUnits
        && existing.ptAtFreeze === ptAtFreeze
        && existing.storeFactorAtFreeze === storeFactorAtFreeze
        && existing.releaseDate === releaseDate
        && existing.media === media
        && Boolean(existing.excluded) === excluded;
      if (same) {
        return {
          ok: true,
          idempotent: true,
          usedInCalibration: !excluded && ptAtFreeze != null && ptAtFreeze >= MIN_PT_FOR_CALIBRATION,
          actual: existing,
          liveCalibration: { BD: computeLiveCalibration('BD', todayJst), DVD: computeLiveCalibration('DVD', todayJst) },
        };
      }
      if (!overwrite) {
        throw Object.assign(
          new Error(`Actual already recorded for ${asin} (actualUnits=${existing.actualUnits}); pass overwrite:true to revise`),
          { status: 409 },
        );
      }
    }

    const nowIso = toJstParts(payload.recorded_at || Date.now()).iso;
    const entry = {
      asin,
      media,
      title: String(payload.title || disc?.titleCn || disc?.title || asin).slice(0, 200),
      workGroup: String(payload.work_group || disc?.workGroup || '').slice(0, 120),
      season: String(payload.season || disc?.season || '2027实时').slice(0, 20),
      releaseDate,
      actualUnits,
      ptAtFreeze,
      storeFactorAtFreeze,
      excluded,
      source: String(payload.source || 'oricon_weekly').slice(0, 40),
      note: payload.note ? String(payload.note).slice(0, 160) : '',
      revision: (existing?.revision || 0) + 1,
      recordedAt: nowIso,
    };

    const prevActuals = { ...(state.actuals || {}) };
    try {
      if (!state.actuals) state.actuals = {};
      state.actuals[asin] = entry;
      save();
    } catch (err) {
      state.actuals = prevActuals;
      throw err;
    }

    const calBD = computeLiveCalibration('BD', todayJst);
    const calDVD = computeLiveCalibration('DVD', todayJst);
    const usedInCalibration = !excluded && ptAtFreeze != null && ptAtFreeze >= MIN_PT_FOR_CALIBRATION;
    return {
      ok: true,
      idempotent: false,
      usedInCalibration,
      actual: entry,
      liveCalibration: { BD: calBD, DVD: calDVD },
    };
  }

  const TRACKER_EPOCH_DATE = '2027-01-01';

  function inferTrackingCoverage(d) {
    const dayKeys = Object.keys(d.days || {}).sort();
    const firstTracked = dayKeys[0] || d.firstTrackedDate || null;
    const ftDay = epochDay(firstTracked);
    const relDay = epochDay(d.releaseDate);
    const listDay = epochDay(d.listedDate);
    const epochStart = epochDay(TRACKER_EPOCH_DATE);
    const todayJst = toJstParts(Date.now()).date;
    const curDay = epochDay(todayJst);

    // Mid-period gap metrics (protects K_live calibration from low-frequency / gapped discs)
    let observedDays = 0;
    let expectedDays = 0;
    let observedRatio = null;
    let maxConsecutiveGapDays = 0;
    if (ftDay != null) {
      const lastObsDay = dayKeys.length ? epochDay(dayKeys[dayKeys.length - 1]) : null;
      const refDay = lastObsDay != null && curDay != null ? Math.max(curDay, lastObsDay) : (lastObsDay ?? curDay);
      const endDay = relDay != null && refDay != null
        ? Math.min(refDay, relDay - 1)
        : (relDay != null ? relDay - 1 : refDay);
      if (endDay != null && endDay >= ftDay) {
        expectedDays = endDay - ftDay + 1;
        const obsNums = dayKeys.map(epochDay).filter(n => n != null && n >= ftDay && n <= endDay);
        observedDays = obsNums.length;
        observedRatio = expectedDays > 0 ? Math.round((observedDays / expectedDays) * 1000) / 1000 : 1;
        let prev = ftDay - 1;
        for (const n of obsNums) {
          const gap = n - prev - 1;
          if (gap > maxConsecutiveGapDays) maxConsecutiveGapDays = gap;
          prev = n;
        }
        const tailGap = endDay - prev;
        if (tailGap > maxConsecutiveGapDays) maxConsecutiveGapDays = tailGap;
      }
    }
    const gapMeta = { observedDays, expectedDays, observedRatio, maxConsecutiveGapDays };

    if (d.isWatchlist || d.isSeed) {
      return { status: 'watchlist', firstTrackedDate: firstTracked, missedLaunchDays: null, label: '待上架', ...gapMeta };
    }
    if (d.volumeRole === 'later_vol') {
      return { status: 'later_vol', firstTrackedDate: firstTracked, missedLaunchDays: null, label: '续卷（不入首卷校准）', ...gapMeta };
    }
    if (d.trackingCoverage === 'post_release' || (ftDay != null && relDay != null && ftDay >= relDay)) {
      return { status: 'post_release', firstTrackedDate: firstTracked, missedLaunchDays: null, label: '发售后起追', ...gapMeta };
    }
    if (ftDay == null) {
      return { status: 'unknown', firstTrackedDate: null, missedLaunchDays: null, label: '待总榜采样', ...gapMeta };
    }
    const hasMidGap = expectedDays >= 4 && ((observedRatio != null && observedRatio < 0.90) || maxConsecutiveGapDays > 2);
    if (listDay != null) {
      const missed = ftDay - listDay;
      if (missed > 1) {
        return { status: 'partial_late_start', firstTrackedDate: firstTracked, missedLaunchDays: missed, label: `缺上架初段（晚追 ${missed} 天）`, ...gapMeta };
      }
      if (hasMidGap) {
        return { status: 'gapped', firstTrackedDate: firstTracked, missedLaunchDays: 0, label: `中途缺测（覆盖 ${Math.round((observedRatio || 0) * 100)}%，不入校准）`, ...gapMeta };
      }
      return { status: 'full', firstTrackedDate: firstTracked, missedLaunchDays: 0, label: '全周期完整', ...gapMeta };
    }
    if (d.trackingCoverage === 'full') {
      if (hasMidGap) {
        return { status: 'gapped', firstTrackedDate: firstTracked, missedLaunchDays: 0, label: `中途缺测（覆盖 ${Math.round((observedRatio || 0) * 100)}%，不入校准）`, ...gapMeta };
      }
      return { status: 'full', firstTrackedDate: firstTracked, missedLaunchDays: 0, label: '全周期完整', ...gapMeta };
    }
    if (d.trackingCoverage === 'partial_late_start' || (epochStart != null && ftDay <= epochStart)) {
      return { status: 'partial_late_start', firstTrackedDate: firstTracked, missedLaunchDays: null, label: `缺上架初段（${firstTracked ? firstTracked.slice(5) : '建站日'}起追）`, ...gapMeta };
    }
    // Unknown listedDate after tracker launch: never silently promote to 'full' calibration coverage
    return { status: 'unknown', firstTrackedDate: firstTracked, missedLaunchDays: null, label: '上架日未知（不入校准）', ...gapMeta };
  }

  function publicDisc(d, mode = 'smooth', liveCalCache = null) {
    const todayJst = toJstParts(Date.now()).date;
    const rel = epochDay(d.releaseDate);
    const cur = epochDay(todayJst);
    const surplusDays = rel != null && cur != null ? rel - cur : null;
    const useMode = mode === 'mzzb' ? 'mzzb' : 'smooth';
    const m = d[useMode] || { lastDate: null, averRank: null, todayPt: null, totalPt: 0, guessPt: null };
    const isTodaySampled = m.lastDate === todayJst && (rel == null || (cur != null && cur < rel));
    const medKey = d.media === 'DVD' ? 'DVD' : 'BD';
    const liveCal = liveCalCache?.[medKey] || computeLiveCalibration(medKey, todayJst);
    const priorK = liveCal.priorK;
    const eraIndex = liveCal.liveK;
    const storeFactor = d.storefront?.storeFactor ?? 1.0;
    const eraScaledPt = Math.round((m.totalPt || 0) * eraIndex * storeFactor);
    const eraGuessPt = m.guessPt != null ? Math.round(m.guessPt * eraIndex * storeFactor) : null;
    const actualRec = state.actuals?.[d.asin] || null;
    const cov = inferTrackingCoverage(d);
    const bh = Array.isArray(d.boughtHistory) ? d.boughtHistory : [];
    const lastBh = bh.length ? bh[bh.length - 1] : null;
    const boughtDelta = (lastBh && lastBh.minUnits != null && lastBh.prevMinUnits != null)
      ? lastBh.minUnits - lastBh.prevMinUnits
      : null;
    return {
      asin: d.asin,
      title: d.title,
      titleCn: d.titleCn || '',
      workGroup: d.workGroup || '',
      season: d.season || '2027实时',
      media: d.media,
      releaseDate: d.releaseDate,
      listedDate: d.listedDate || null,
      listedDateEstimated: Boolean(d.listedDateEstimated),
      firstTrackedDate: cov.firstTrackedDate,
      trackingCoverage: cov.status,
      missedLaunchDays: cov.missedLaunchDays,
      coverageLabel: cov.label,
      observedRatio: cov.observedRatio,
      maxConsecutiveGapDays: cov.maxConsecutiveGapDays,
      volumeRole: d.volumeRole || 'primary',
      variationGroup: d.variationGroup || null,
      boughtPastMonth: d.boughtPastMonth || null,
      boughtDelta,
      boughtChanges: bh.length,
      surplusDays,
      isSeed: Boolean(d.isSeed),
      isWatchlist: Boolean(d.isWatchlist),
      thisRank: d.thisRank,
      prevRank: d.prevRank,
      animeRank: d.animeRank ?? null,
      price: d.price,
      board: d.board,
      updatedAt: d.updatedAt,
      lastOverallRankAt: d.lastOverallRankAt || null,
      lastProductCheckAt: d.lastProductCheckAt || null,
      lastMonthlyCheckAt: d.lastMonthlyCheckAt || null,
      storefront: d.storefront || null,
      storeFactor,
      priorK,
      eraIndex,
      averRank: m.averRank,
      todayPt: isTodaySampled ? m.todayPt : null,
      totalPt: m.totalPt,
      guessPt: m.guessPt,
      eraScaledPt,
      eraGuessPt,
      freezeSnapshot: d.freezeSnapshot || null,
      frozenPredUnits: d.freezeSnapshot ? d.freezeSnapshot.predUnits : null,
      actualUnits: actualRec ? actualRec.actualUnits : null,
      actualExcluded: actualRec ? Boolean(actualRec.excluded) : false,
      daysTracked: Object.keys(d.days || {}).length,
    };
  }

  function buildSummary(mode = 'smooth', seasonFilter = '', includeArchived = false) {
    const formula = mode === 'mzzb' ? 'mzzb' : 'smooth';
    const todayJst = toJstParts(Date.now()).date;
    const liveCal = {
      BD: computeLiveCalibration('BD', todayJst),
      DVD: computeLiveCalibration('DVD', todayJst),
    };
    const all = Object.values(state.discs).map(d => publicDisc(d, formula, liveCal));
    const hasReal = all.some(d => !d.isSeed && !d.isWatchlist);
    const filtered = all.filter(d => {
      if (hasReal && d.isSeed && !d.isWatchlist) return false;
      if (!includeArchived && d.surplusDays != null && d.surplusDays < -7) return false;
      if (seasonFilter && seasonFilter !== 'all' && d.season !== seasonFilter) return false;
      return true;
    });
    filtered.sort((a, b) =>
      (Number(a.isWatchlist) - Number(b.isWatchlist))
      || (b.eraScaledPt - a.eraScaledPt)
      || (b.totalPt - a.totalPt)
      || ((a.thisRank ?? 1e9) - (b.thisRank ?? 1e9))
      || ((a.animeRank ?? 1e9) - (b.animeRank ?? 1e9))
      || a.asin.localeCompare(b.asin)
    );

    const byWork = new Map();
    for (const d of filtered) {
      const key = d.workGroup || d.titleCn || d.title;
      const arr = byWork.get(key) || [];
      arr.push(d);
      byWork.set(key, arr);
    }
    const works = [];
    for (const [key, items] of byWork.entries()) {
      const hasPrimary = items.some(d => d.volumeRole !== 'later_vol');
      const primaryPool = hasPrimary ? items.filter(d => d.volumeRole !== 'later_vol') : items;
      const seenVarGroups = new Set();
      const g = {
        workGroup: key,
        season: primaryPool[0].season,
        editions: 0,
        laterCount: items.length - primaryPool.length,
        bestRank: null,
        todayPt: 0,
        totalPt: 0,
        eraScaledPt: 0,
        guessPt: 0,
        eraGuessPt: 0,
        hasGuess: false,
        releaseDate: primaryPool[0].releaseDate,
        surplusDays: primaryPool[0].surplusDays,
        isSeed: primaryPool[0].isSeed,
        isWatchlist: Boolean(primaryPool[0].isWatchlist),
        hasPartial: false,
        variationDeduped: false,
        asins: [],
      };
      for (const d of primaryPool) {
        g.editions++;
        g.asins.push(d.asin);
        if (d.trackingCoverage === 'partial_late_start' || d.trackingCoverage === 'post_release' || d.trackingCoverage === 'gapped') g.hasPartial = true;
        if (!d.isWatchlist) g.isWatchlist = false;
        if (!d.isSeed) g.isSeed = false;
        if (d.thisRank != null && (g.bestRank == null || d.thisRank < g.bestRank)) g.bestRank = d.thisRank;
        // Deduplicate Amazon parent-child variation families sharing the same SalesRank
        if (d.variationGroup) {
          if (seenVarGroups.has(d.variationGroup)) {
            g.variationDeduped = true;
            continue;
          }
          seenVarGroups.add(d.variationGroup);
        }
        if (d.todayPt != null) g.todayPt += d.todayPt;
        g.totalPt += d.totalPt || 0;
        g.eraScaledPt += d.eraScaledPt || 0;
        if (d.guessPt != null) {
          g.guessPt += d.guessPt;
          g.eraGuessPt += d.eraGuessPt ?? d.eraScaledPt;
          g.hasGuess = true;
        } else {
          g.guessPt += d.totalPt || 0;
          g.eraGuessPt += d.eraScaledPt || 0;
        }
      }
      works.push({ ...g, guessPt: g.hasGuess ? g.guessPt : null, eraGuessPt: g.hasGuess ? g.eraGuessPt : null });
    }
    works.sort((a, b) => (b.eraScaledPt - a.eraScaledPt) || (b.totalPt - a.totalPt) || ((a.bestRank ?? 1e9) - (b.bestRank ?? 1e9)));

    const seasons = [...new Set(all.filter(d => (!hasReal || !d.isSeed || d.isWatchlist) && (includeArchived || d.surplusDays == null || d.surplusDays >= -7)).map(d => d.season))].sort().reverse();
    return {
      formula,
      eraIndex: { BD: liveCal.BD.liveK, DVD: liveCal.DVD.liveK },
      liveCalibration: liveCal,
      updatedAt: state.updatedAt,
      lastSuccessAt: state.lastSuccessAt || state.updatedAt || null,
      ingestCount: state.ingestCount || 0,
      hasLiveData: hasReal,
      lastBoardSnapshots: state.lastBoardSnapshots,
      seasons,
      discCount: filtered.length,
      discs: filtered,
      works,
    };
  }

  function buildDiscDetail(asin, mode = 'smooth') {
    const d = state.discs[String(asin || '').toUpperCase()];
    if (!d) return null;
    const formula = mode === 'mzzb' ? 'mzzb' : 'smooth';
    const sorted = Object.keys(d.days || {}).sort();
    const records = sorted.map(date => ({
      ...(d.days[date][formula] || {}),
      hours: d.days[date].hours || {},
    }));
    return {
      formula,
      disc: publicDisc(d, formula),
      records,
      boughtHistory: Array.isArray(d.boughtHistory) ? d.boughtHistory : [],
    };
  }

  const VALID_DISC_STATUS = new Set(['unchecked', 'unannounced', 'no_disc', 'announced', 'released', 'cancelled']);
  const VALID_TRACKING_STATUS = new Set(['unmatched', 'unlisted', 'pending_sample', 'tracking', 'stopped']);
  const VALID_ACTUAL_STATUS = new Set(['pending', 'filled', 'off_chart', 'unmatched']);
  const VALID_ROSTER_CAT = new Set(['TV', '短篇/特番', '剧场版', 'OVA', 'WEB']);

  function upsertRoster(payload = {}) {
    if (storeCorrupted) {
      throw Object.assign(new Error('PT store corrupted on startup; writes paused'), { status: 503 });
    }
    const rawItems = Array.isArray(payload.items) ? payload.items : [payload];
    if (!rawItems.length || rawItems.length > 500) {
      throw Object.assign(new Error('Expected 1..500 roster items'), { status: 400 });
    }
    const replaceSeason = payload.replace_season ? String(payload.replace_season).slice(0, 20) : null;
    const prevRoster = JSON.stringify(state.roster || {});
    const nowIso = new Date().toISOString();
    try {
      if (!state.roster || typeof state.roster !== 'object') state.roster = {};
      if (replaceSeason) {
        const incomingIds = new Set(rawItems.map(x => String(x?.work_id || x?.workId || '').trim()).filter(Boolean));
        for (const [wid, r] of Object.entries(state.roster)) {
          if (r.season === replaceSeason && !incomingIds.has(wid)) delete state.roster[wid];
        }
      }
      let upserted = 0;
      for (const raw of rawItems) {
        const workId = String(raw?.work_id || raw?.workId || '').trim().slice(0, 80);
        if (!workId || !/^[A-Za-z0-9_.:-]+$/.test(workId)) {
          throw Object.assign(new Error(`Invalid work_id: ${workId}`), { status: 400 });
        }
        const existing = state.roster[workId];
        const rec = existing ? { ...existing } : {
          workId,
          season: '2026秋',
          category: 'TV',
          titleJp: workId,
          titleCn: '',
          airDate: null,
          discStatus: 'unchecked',
          trackingStatus: 'unmatched',
          actualStatus: 'pending',
          volumeCount: null,
          releaseStartDate: null,
          primaryAsin: null,
          asins: [],
          officialUrl: '',
          note: '',
          updatedAt: nowIso,
        };
        if (raw.season) rec.season = String(raw.season).slice(0, 20);
        if (raw.category !== undefined) {
          if (!VALID_ROSTER_CAT.has(raw.category)) throw Object.assign(new Error(`Invalid category: ${raw.category}`), { status: 400 });
          rec.category = raw.category;
        }
        if (raw.title_jp || raw.titleJp) rec.titleJp = String(raw.title_jp || raw.titleJp).slice(0, 200);
        if (raw.title_cn !== undefined || raw.titleCn !== undefined) rec.titleCn = String(raw.title_cn ?? raw.titleCn ?? '').slice(0, 200);
        if (raw.air_date !== undefined || raw.airDate !== undefined) {
          const ad = raw.air_date ?? raw.airDate;
          rec.airDate = ad ? String(ad).slice(0, 20) : null;
        }
        const ds = raw.disc_status ?? raw.discStatus;
        if (ds !== undefined) {
          if (!VALID_DISC_STATUS.has(ds)) throw Object.assign(new Error(`Invalid disc_status: ${ds}`), { status: 400 });
          rec.discStatus = ds;
        }
        const ts = raw.tracking_status ?? raw.trackingStatus;
        if (ts !== undefined) {
          if (!VALID_TRACKING_STATUS.has(ts)) throw Object.assign(new Error(`Invalid tracking_status: ${ts}`), { status: 400 });
          rec.trackingStatus = ts;
        }
        const acs = raw.actual_status ?? raw.actualStatus;
        if (acs !== undefined) {
          if (!VALID_ACTUAL_STATUS.has(acs)) throw Object.assign(new Error(`Invalid actual_status: ${acs}`), { status: 400 });
          rec.actualStatus = acs;
        }
        const vc = raw.volume_count ?? raw.volumeCount;
        if (vc !== undefined) rec.volumeCount = vc == null || vc === '' ? null : Math.max(1, Math.min(99, Math.round(Number(vc))));
        const rsd = raw.release_start_date ?? raw.releaseStartDate;
        if (rsd !== undefined) {
          if (rsd === null || rsd === '') rec.releaseStartDate = null;
          else if (epochDay(rsd) == null) throw Object.assign(new Error(`Invalid release_start_date: ${rsd}`), { status: 400 });
          else rec.releaseStartDate = rsd;
        }
        const pa = raw.primary_asin ?? raw.primaryAsin;
        if (pa !== undefined) {
          if (pa === null || pa === '') rec.primaryAsin = null;
          else {
            const norm = String(pa).toUpperCase().trim();
            if (!ASIN_RE.test(norm)) throw Object.assign(new Error(`Invalid primary_asin: ${pa}`), { status: 400 });
            rec.primaryAsin = norm;
          }
        }
        if (Array.isArray(raw.asins)) {
          rec.asins = [...new Set(raw.asins.map(a => String(a || '').toUpperCase().trim()).filter(a => ASIN_RE.test(a)))];
        }
        if (rec.primaryAsin && !rec.asins.includes(rec.primaryAsin)) {
          rec.asins = [rec.primaryAsin, ...rec.asins];
        }
        if (raw.official_url !== undefined || raw.officialUrl !== undefined) {
          rec.officialUrl = String(raw.official_url ?? raw.officialUrl ?? '').slice(0, 300);
        }
        if (raw.note !== undefined) rec.note = String(raw.note || '').slice(0, 240);
        rec.updatedAt = nowIso;
        state.roster[workId] = rec;
        upserted++;
      }
      save();
      return { ok: true, upserted, totalRoster: Object.keys(state.roster).length };
    } catch (err) {
      state.roster = JSON.parse(prevRoster);
      throw err;
    }
  }

  function buildRoster(seasonFilter = '', categoryFilter = '', mode = 'smooth') {
    const formula = mode === 'mzzb' ? 'mzzb' : 'smooth';
    const todayJst = toJstParts(Date.now()).date;
    const curDay = epochDay(todayJst);
    const liveCal = {
      BD: computeLiveCalibration('BD', todayJst),
      DVD: computeLiveCalibration('DVD', todayJst),
    };
    const allRaw = Object.values(state.roster || {});
    const seasons = [...new Set(allRaw.map(r => r.season))].sort().reverse();
    const activeSeason = (seasonFilter && seasonFilter !== 'all') ? seasonFilter : (seasons[0] || '');

    const enrich = r => {
      const pDiscRaw = r.primaryAsin && state.discs[r.primaryAsin] ? state.discs[r.primaryAsin] : null;
      const pDisc = pDiscRaw ? publicDisc(pDiscRaw, formula, liveCal) : null;
      const relDate = pDisc?.releaseDate || r.releaseStartDate || null;
      const relDay = epochDay(relDate);
      const surplusDays = relDay != null && curDay != null ? relDay - curDay : null;

      // Orthogonal effective statuses (never assert unannounced/unlisted/no_disc without verification)
      let discStatus = r.discStatus || 'unchecked';
      if ((discStatus === 'unchecked' || discStatus === 'unannounced') && (pDisc || relDate)) discStatus = 'announced';
      if (discStatus === 'announced' && surplusDays != null && surplusDays < 0) discStatus = 'released';

      let trackingStatus = r.trackingStatus || 'unmatched';
      if (pDisc && !pDisc.isWatchlist && !pDisc.isSeed) {
        if (surplusDays != null && surplusDays < -7) trackingStatus = 'stopped';
        else if (pDisc.thisRank != null || (pDisc.totalPt || 0) > 0) trackingStatus = 'tracking';
        else trackingStatus = 'pending_sample';
      } else if (r.primaryAsin && !pDisc) {
        trackingStatus = 'pending_sample';
      }

      let actualStatus = r.actualStatus || 'pending';
      if (pDisc?.actualUnits != null) actualStatus = 'filled';

      return {
        workId: r.workId,
        season: r.season,
        category: r.category || 'TV',
        titleJp: r.titleJp,
        titleCn: r.titleCn || pDisc?.titleCn || '',
        airDate: r.airDate || null,
        discStatus,
        trackingStatus,
        actualStatus,
        volumeCount: r.volumeCount ?? null,
        releaseStartDate: relDate,
        surplusDays,
        primaryAsin: r.primaryAsin || null,
        primaryTitle: pDisc?.title || '',
        asins: Array.isArray(r.asins) ? r.asins : [],
        officialUrl: r.officialUrl || '',
        note: r.note || '',
        thisRank: pDisc?.thisRank ?? null,
        prevRank: pDisc?.prevRank ?? null,
        totalPt: pDisc?.totalPt ?? null,
        eraScaledPt: pDisc?.eraScaledPt ?? null,
        listedDate: pDisc?.listedDate ?? null,
        listedDateEstimated: Boolean(pDisc?.listedDateEstimated),
        trackingCoverage: pDisc?.trackingCoverage ?? null,
        boughtPastMonth: pDisc?.boughtPastMonth ?? null,
        actualUnits: pDisc?.actualUnits ?? null,
        price: pDisc?.price ?? null,
        media: pDisc?.media ?? null,
      };
    };

    const seasonItems = allRaw
      .filter(r => !activeSeason || seasonFilter === 'all' || r.season === activeSeason)
      .map(enrich);

    const regularItems = seasonItems.filter(x => x.category === 'TV' || x.category === '剧场版');
    const regDenom = regularItems.length;
    const announcedReg = regularItems.filter(x => x.discStatus === 'announced' || x.discStatus === 'released').length;
    const releasedReg = regularItems.filter(x => x.discStatus === 'released').length;
    const noDiscReg = regularItems.filter(x => x.discStatus === 'no_disc').length;
    const uncheckedReg = regularItems.filter(x => x.discStatus === 'unchecked').length;
    const checkedReg = regDenom - uncheckedReg;
    const trackingReg = regularItems.filter(x => x.trackingStatus === 'tracking').length;
    const actualReg = regularItems.filter(x => x.actualStatus === 'filled').length;

    let visible = seasonItems;
    if (categoryFilter === 'regular') {
      visible = seasonItems.filter(x => x.category === 'TV' || x.category === '剧场版');
    } else if (categoryFilter && categoryFilter !== 'all') {
      visible = seasonItems.filter(x => x.category === categoryFilter);
    }

    const statusOrder = { tracking: 0, pending_sample: 1, unlisted: 2, unmatched: 3, stopped: 4 };
    const discOrder = { announced: 0, released: 1, unannounced: 2, unchecked: 3, no_disc: 4, cancelled: 5 };
    visible.sort((a, b) =>
      (statusOrder[a.trackingStatus] ?? 9) - (statusOrder[b.trackingStatus] ?? 9)
      || ((b.eraScaledPt ?? -1) - (a.eraScaledPt ?? -1))
      || ((a.thisRank ?? 1e9) - (b.thisRank ?? 1e9))
      || (discOrder[a.discStatus] ?? 9) - (discOrder[b.discStatus] ?? 9)
      || (a.releaseStartDate || '9999-99-99').localeCompare(b.releaseStartDate || '9999-99-99')
      || a.titleJp.localeCompare(b.titleJp)
    );

    const rosterUpdatedAt = allRaw.reduce((mx, r) => (r.updatedAt && r.updatedAt > mx ? r.updatedAt : mx), '') || state.updatedAt || null;
    return {
      season: seasonFilter === 'all' ? 'all' : activeSeason,
      seasons,
      updatedAt: rosterUpdatedAt,
      lastSuccessAt: state.lastSuccessAt || state.updatedAt || null,
      stats: {
        total: seasonItems.length,
        regularTotal: regDenom,
        checkedCount: checkedReg,
        uncheckedCount: uncheckedReg,
        announcedCount: announcedReg,
        releasedCount: releasedReg,
        noDiscCount: noDiscReg,
        trackingCount: trackingReg,
        actualCount: actualReg,
        announcedRatePct: uncheckedReg === 0 && regDenom ? Math.round((announcedReg / regDenom) * 1000) / 10 : null,
        releasedRatePct: uncheckedReg === 0 && regDenom ? Math.round((releasedReg / regDenom) * 1000) / 10 : null,
      },
      items: visible,
    };
  }

  function buildPollQueue(opts = {}) {
    const limit = Math.max(1, Math.min(40, Number(opts.limit) || 20));
    const seasonFilter = String(opts.season || '');
    const nowMs = Date.now();
    const todayJst = toJstParts(nowMs).date;
    const curDay = epochDay(todayJst);
    const bsSnap = state.lastBoardSnapshots?.bestsellers || null;
    const bsFresh = bsSnap && bsSnap.status === 'ok' && (nowMs - Date.parse(bsSnap.timestamp || 0)) <= 4 * 3600000;
    const bsComplete = Boolean(bsFresh && bsSnap.completeTop100);

    // Collect active primary ASINs + auto-promoted later_vol of focus works (primary ever hit DVD Top 100 or actual >= 1000 or pinned)
    const candidates = [];
    const seenVar = new Set();
    const countsByTier = { T0_top100_skip: 0, T1_first: 0, T1_hot: 0, T2_daily: 0, T2_later_promoted: 0, exited: 0 };

    const allDiscs = Object.values(state.discs)
      .filter(d => !d.isWatchlist && !d.isSeed)
      .filter(d => d.season !== '老番再版/BOX' || d.pinned)
      .filter(d => !seasonFilter || seasonFilter === 'all' || d.season === seasonFilter)
      .sort((a, b) => ((a.thisRank ?? 1e9) - (b.thisRank ?? 1e9)) || a.asin.localeCompare(b.asin));

    // Determine each workGroup's primary tier so its Vol.2+ later volumes automatically track 1 tier lower:
    //   Vol.1 in Top 100 (2h) -> Vol.2+ at 6h
    //   Vol.1 in Hot/Near-release (6h) -> Vol.2+ at 24h
    //   Vol.1 in Daily (24h) -> Vol.2+ not actively polled (passive Top 100 only)
    const primaryWorkTier = new Map(); // workGroup -> 'top100' | 'hot' | 'daily'
    const tierRank = { top100: 3, hot: 2, daily: 1 };
    for (const d of Object.values(state.discs)) {
      if (d.volumeRole === 'later_vol' || d.isWatchlist || d.isSeed) continue;
      const wg = d.workGroup || d.titleCn || d.title;
      if (!wg) continue;
      const actUnits = state.actuals?.[d.asin]?.actualUnits ?? 0;
      const relDayP = epochDay(d.releaseDate);
      const surplusP = relDayP != null && curDay != null ? relDayP - curDay : null;
      const bestEverRank = Object.values(d.days || {}).reduce((mn, rec) => {
        for (const rk of Object.values(rec.hours || {})) {
          if (rk != null && rk < mn) mn = rk;
        }
        return mn;
      }, d.thisRank ?? 1e9);
      let wt = 'daily';
      if (d.pinned || bestEverRank <= 100 || actUnits >= 1000) wt = 'top100';
      else if (bestEverRank <= 1000 || (surplusP != null && surplusP >= 0 && surplusP <= 14)) wt = 'hot';
      const prevT = primaryWorkTier.get(wg);
      if (!prevT || tierRank[wt] > tierRank[prevT]) primaryWorkTier.set(wg, wt);
    }

    for (const d of allDiscs) {
      // Later volumes downgrade 1 tier below their work's primary tier
      const wg = d.workGroup || d.titleCn || d.title;
      const pTier = wg ? primaryWorkTier.get(wg) : null;
      const laterIntervalH = d.volumeRole === 'later_vol'
        ? (d.pinned ? 6 : (pTier === 'top100' ? 6 : (pTier === 'hot' ? 24 : null)))
        : null;
      const isPromotedLater = d.volumeRole === 'later_vol' && laterIntervalH != null;
      if (d.volumeRole === 'later_vol' && !isPromotedLater) continue;
      const relDay = epochDay(d.releaseDate);
      const surplusDays = relDay != null && curDay != null ? relDay - curDay : null;
      // Rule 1: Released exit (past release date — frozen; stop polling product pages)
      if (surplusDays != null && surplusDays < 0) {
        countsByTier.exited++;
        continue;
      }
      // Variation dedup: only poll one representative ASIN per shared variationGroup
      if (d.variationGroup) {
        if (seenVar.has(d.variationGroup)) continue;
        seenVar.add(d.variationGroup);
      }

      const lastRankMs = d.lastOverallRankAt ? Date.parse(d.lastOverallRankAt) : (d.thisRank != null && d.updatedAt ? Date.parse(d.updatedAt) : 0);
      const lastProdMs = d.lastProductCheckAt ? Date.parse(d.lastProductCheckAt) : 0;
      const lastMonthlyMs = d.lastMonthlyCheckAt ? Date.parse(d.lastMonthlyCheckAt) : lastProdMs;
      const hoursSinceRank = lastRankMs ? (nowMs - lastRankMs) / 3600000 : 9999;
      const hoursSinceMonthly = lastMonthlyMs ? (nowMs - lastMonthlyMs) / 3600000 : 9999;

      // Rule 2: Fresh complete Top 100 hit (rank <= 100 & refreshed by bestsellers within 4h) -> skip unless 24h monthly check due
      const inFreshTop100 = d.thisRank != null && d.thisRank <= 100 && (bsComplete || hoursSinceRank <= 4) && d.board === 'bestsellers';
      if (inFreshTop100 && hoursSinceMonthly < 24) {
        countsByTier.T0_top100_skip++;
        continue;
      }

      let tier, intervalH, reason, priority;
      if (d.thisRank == null) {
        tier = isPromotedLater ? 'T2_later_promoted' : 'T1_first';
        intervalH = 24;
        reason = isPromotedLater ? '热门作品续卷首次读取总榜排位' : '首次读取总榜排位与发售日';
        priority = isPromotedLater ? 3 : 1;
        countsByTier[tier]++;
      } else if (inFreshTop100 && hoursSinceMonthly >= 24) {
        tier = 'T2_daily';
        intervalH = 24;
        reason = 'Top 100 每24h补读月销标';
        priority = 3;
        countsByTier.T2_daily++;
      } else if (isPromotedLater) {
        tier = 'T2_later_promoted';
        intervalH = laterIntervalH;
        reason = laterIntervalH === 6
          ? '热门续卷降1档追踪（首卷Top100 → 6h 档）'
          : '热门续卷降1档追踪（首卷6h高热 → 24h 档）';
        priority = laterIntervalH === 6 ? 2 : 3;
        countsByTier.T2_later_promoted++;
      } else if (d.thisRank <= 1000 || (surplusDays != null && surplusDays <= 14)) {
        tier = 'T1_hot';
        intervalH = 6;
        reason = d.thisRank <= 1000 ? `高热排位 (#${d.thisRank}) 6h 加密` : `临近发售 (余${surplusDays}天) 6h 加密`;
        priority = 2;
        countsByTier.T1_hot++;
      } else {
        tier = 'T2_daily';
        intervalH = 24;
        reason = '在追首卷 24h 基准采样';
        priority = 3;
        countsByTier.T2_daily++;
      }

      const ageH = inFreshTop100 ? hoursSinceMonthly : hoursSinceRank;
      const overdueHours = Math.round((ageH - intervalH) * 10) / 10;
      if (overdueHours >= 0) {
        candidates.push({
          asin: d.asin,
          title: d.titleCn || d.title,
          season: d.season,
          releaseDate: d.releaseDate || null,
          surplusDays,
          lastRank: d.thisRank,
          tier,
          reason,
          priority,
          overdueHours,
          url: `https://www.amazon.co.jp/dp/${d.asin}`,
        });
      }
    }

    candidates.sort((a, b) => (a.priority - b.priority) || (b.overdueHours - a.overdueHours) || ((a.lastRank ?? 1e9) - (b.lastRank ?? 1e9)));
    return {
      generatedAt: new Date(nowMs).toISOString(),
      dailyBudget: 120,
      batchLimit: limit,
      countsByTier,
      overdueTotal: candidates.length,
      queue: candidates.slice(0, limit),
    };
  }

  function renderHtml(nonce) {
    const tpl = fs.readFileSync(htmlPath, 'utf8');
    return tpl.replaceAll('__NONCE__', nonce);
  }

  function sendJson(res, status, obj) {
    const buf = Buffer.from(JSON.stringify(obj), 'utf8');
    res.writeHead(status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': buf.length,
      'Cache-Control': 'private, no-store',
    });
    res.end(buf);
  }

  // Handle write endpoints BEFORE gate (authenticated via Bearer token)
  async function handleWrite(req, res, pathname) {
    if (pathname === '/pt/api/roster' && (req.method === 'GET' || req.method === 'HEAD')) return false;
    if (pathname !== '/pt/api/ingest' && pathname !== '/pt/api/disc' && pathname !== '/pt/api/prune' && pathname !== '/pt/api/actual' && pathname !== '/pt/api/roster') return false;
    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'Method not allowed' });
      return true;
    }
    const auth = verifyAuth(req);
    if (!auth.ok) {
      sendJson(res, auth.status, { error: auth.error });
      return true;
    }
    try {
      const body = await readJsonBody(req);
      const out = pathname === '/pt/api/ingest'
        ? ingestSnapshot(body)
        : pathname === '/pt/api/prune'
          ? pruneDiscs(body)
          : pathname === '/pt/api/actual'
            ? recordActual(body)
            : pathname === '/pt/api/roster'
              ? upsertRoster(body)
              : upsertDiscMeta(body);
      sendJson(res, 200, out);
    } catch (e) {
      sendJson(res, e.status || 400, { error: e.message || 'Bad request' });
    }
    return true;
  }

  // Handle read endpoints AFTER gate
  function handleRead(req, res, pathname, params, nonce) {
    if (pathname !== '/pt' && pathname !== '/pt/' && !pathname.startsWith('/pt/api/')) return false;
    if (!['GET', 'HEAD'].includes(req.method)) {
      res.statusCode = 405;
      res.end();
      return true;
    }
    if (pathname === '/pt' || pathname === '/pt/') {
      const html = Buffer.from(renderHtml(nonce), 'utf8');
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Length': html.length,
        'Cache-Control': 'private, no-store',
      });
      res.end(req.method === 'HEAD' ? undefined : html);
      return true;
    }
    if (pathname === '/pt/api/summary') {
      const mode = params.get('formula') || 'smooth';
      const season = params.get('season') || '';
      const includeArchived = params.get('include_archived') === '1';
      const out = buildSummary(mode, season, includeArchived);
      if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(); return true; }
      sendJson(res, 200, out);
      return true;
    }
    if (pathname === '/pt/api/roster') {
      const season = params.get('season') || '';
      const category = params.get('category') || '';
      const mode = params.get('formula') || 'smooth';
      const out = buildRoster(season, category, mode);
      if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(); return true; }
      sendJson(res, 200, out);
      return true;
    }
    if (pathname === '/pt/api/poll-queue') {
      const out = buildPollQueue({
        limit: params.get('limit'),
        season: params.get('season') || '',
      });
      if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(); return true; }
      sendJson(res, 200, out);
      return true;
    }
    if (pathname === '/pt/api/calibration') {
      if (!calibration) { sendJson(res, 404, { error: 'Calibration data not found' }); return true; }
      const out = {
        ...calibration,
        live2027: {
          BD: computeLiveCalibration('BD'),
          DVD: computeLiveCalibration('DVD'),
        },
      };
      if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(); return true; }
      sendJson(res, 200, out);
      return true;
    }
    const dm = pathname.match(/^\/pt\/api\/disc\/([A-Za-z0-9]{10})$/);
    if (dm) {
      const detail = buildDiscDetail(dm[1], params.get('formula') || 'smooth');
      if (!detail) { sendJson(res, 404, { error: 'Disc not found' }); return true; }
      if (req.method === 'HEAD') { res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(); return true; }
      sendJson(res, 200, detail);
      return true;
    }
    sendJson(res, 404, { error: 'Not found' });
    return true;
  }

  return {
    handleWrite,
    handleRead,
    computeDailyPt,
    computeLiveCalibration,
    ingestSnapshot,
    upsertDiscMeta,
    upsertRoster,
    pruneDiscs,
    recordActual,
    matchWhitelist,
    buildSummary,
    buildRoster,
    buildPollQueue,
    buildDiscDetail,
  };
}

module.exports = { createPtService, computeDailyPt, mzzbBase, smoothBase, parseBoughtMinUnits };
