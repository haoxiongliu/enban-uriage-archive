'use strict';
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { createPtService, computeDailyPt, parseBoughtMinUnits } = require('./pt.cjs');
const { computeStoreFactor, matchDiscToRakuten, extractVolToken } = require('./rakuten_storefront.cjs');

// 1. Verify exact mzzb-server RecordCompute.java values
assert.equal(Math.round(computeDailyPt('BD', 1, 'mzzb')), 2400);
assert.equal(Math.round(computeDailyPt('BD', 10, 'mzzb') * 100) / 100, 331.5);
assert.equal(Math.round(computeDailyPt('DVD', 1, 'mzzb')), 2400);
assert.equal(Math.round(computeDailyPt('CD', 1, 'mzzb')), 3600);
assert.equal(computeDailyPt('BD', 0, 'mzzb'), null);
assert.equal(computeDailyPt('BD', -5, 'mzzb'), null);

// 2. Smooth mode removes upward jump at rank=10 -> 10.1
const s10 = computeDailyPt('BD', 10, 'smooth');
const s101 = computeDailyPt('BD', 10.1, 'smooth');
assert.ok(s101 < s10, `Expected smooth monotonicity: ${s101} < ${s10}`);

// 3. End-to-end ingestion, rollover, 7-day projection, release-date freeze & work grouping
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pt-test-'));
try {
  const pt = createPtService({ dataDir: tmpDir });
  // Initial seed check
  const init = pt.buildSummary('mzzb');
  assert.equal(init.hasLiveData, false);
  assert.ok(init.discCount >= 4);

  // Upsert release metadata for two editions of same work
  pt.upsertDiscMeta({
    asin: 'B0TEST0001',
    title: '薬屋のひとりごと 第3期 第1巻 Blu-ray',
    title_cn: '药屋少女的呢喃 第3期 Vol.1 (BD)',
    work_group: '药屋少女的呢喃 第3期',
    season: '2026秋',
    media: 'BD',
    listed_date: '2027-01-01',
    release_date: '2027-01-12',
  });
  pt.upsertDiscMeta({
    asin: 'B0TEST0002',
    title: '薬屋のひとりごと 第3期 第1巻 DVD',
    title_cn: '药屋少女的呢喃 第3期 Vol.1 (DVD)',
    work_group: '药屋少女的呢喃 第3期',
    season: '2026秋',
    media: 'DVD',
    release_date: '2027-01-12',
  });

  // Ingest 8 days (Jan 1..8) + release day Jan 12 (should freeze!)
  for (let day = 1; day <= 8; day++) {
    const iso = `2027-01-${String(day).padStart(2, '0')}T03:00:00Z`; // 12:00 JST
    pt.ingestSnapshot({
      timestamp_iso: iso,
      board: 'bestsellers',
      status: 'ok',
      items: [
        { rank: 5, asin: 'B0TEST0001', title: '薬屋のひとりごと 第3期 第1巻 Blu-ray', price: '¥14,300' },
        { rank: 20, asin: 'B0TEST0002', title: '薬屋のひとりごと 第3期 第1巻 DVD', price: '¥12,100' },
      ],
    });
  }
  const beforeFreeze = pt.buildDiscDetail('B0TEST0001', 'mzzb');
  assert.equal(beforeFreeze.records.length, 8);
  assert.ok(beforeFreeze.disc.totalPt > 4000, `totalPt=${beforeFreeze.disc.totalPt}`);
  assert.ok(beforeFreeze.disc.guessPt > beforeFreeze.disc.totalPt, `guessPt=${beforeFreeze.disc.guessPt}`);

  // Release day (2027-01-12 JST) must freeze totalPt and set todayPt=null
  pt.ingestSnapshot({
    timestamp_iso: '2027-01-12T03:00:00Z',
    board: 'bestsellers',
    status: 'ok',
    items: [{ rank: 1, asin: 'B0TEST0001', title: '薬屋のひとりごと 第3期 第1巻 Blu-ray' }],
  });
  const afterFreeze = pt.buildDiscDetail('B0TEST0001', 'mzzb');
  assert.equal(afterFreeze.disc.totalPt, beforeFreeze.disc.totalPt);
  assert.equal(afterFreeze.disc.todayPt, null);

  // Summary hides seeds once live data exists and aggregates work group
  const sum = pt.buildSummary('mzzb');
  assert.equal(sum.hasLiveData, true);
  // Real discs + watchlist seeds (4 default seeds have isWatchlist=true, except retired '药屋少女的呢喃 第3期')
  const liveDiscs = sum.discs.filter(d => !d.isWatchlist);
  assert.equal(liveDiscs.length, 2);
  const kusuriWork = sum.works.find(w => w.workGroup === '药屋少女的呢喃 第3期');
  assert.ok(kusuriWork, 'Expected workGroup 药屋少女的呢喃 第3期');
  assert.equal(kusuriWork.editions, 2);
  assert.ok(kusuriWork.totalPt > beforeFreeze.disc.totalPt);

  // Whitelist filtering: concerts & >7d already-released discs skipped; upcoming anime matched & auto-tagged
  const mixRes = pt.ingestSnapshot({
    timestamp_iso: '2027-01-02T03:00:00Z',
    board: 'bestsellers',
    status: 'ok',
    items: [
      { rank: 1, asin: 'B0CONCERT1', title: 'DOMOTO Concert 2026 Stay with me (初回生産限定盤) [Blu-ray]' },
      { rank: 12, asin: 'B0HJ86GJ12', title: '生徒会にも穴はある！1(完全生産限定版) [Blu-ray]' }, // released 2026-12-23 (>7d ago)
      { rank: 15, asin: 'B0HK8JRFNM', title: '『薬屋のひとりごと』第 3 期 Blu-ray 第 1 巻 初回生産限定版' },
    ],
  });
  assert.equal(mixRes.recorded, 1);
  assert.equal(mixRes.skippedNonAnime, 2);
  assert.equal(pt.buildDiscDetail('B0CONCERT1'), null);
  assert.equal(pt.buildDiscDetail('B0HJ86GJ12'), null);
  const kusu1 = pt.buildDiscDetail('B0HK8JRFNM');
  assert.equal(kusu1.disc.season, '2026秋');
  assert.equal(kusu1.disc.thisRank, 15);
  // Same-hour bestsellers update with a lower rank (#18) must update hours['12'] instead of sticking at Math.min (#15)
  pt.ingestSnapshot({
    timestamp_iso: '2027-01-02T03:20:00Z',
    board: 'bestsellers',
    status: 'ok',
    items: [{ rank: 18, asin: 'B0HK8JRFNM', title: '『薬屋のひとりごと』第 3 期 Blu-ray 第 1 巻 初回生産限定版' }],
  });
  assert.equal(pt.buildDiscDetail('B0HK8JRFNM').records[0].hours['12'], 18);
  assert.equal(pt.buildDiscDetail('B0HK8JRFNM').disc.thisRank, 18);
  assert.equal(pt.buildDiscDetail('B0HK8JRFNM').disc.prevRank, null);

  // Same-hour product_page with lagged cache (#14) must NOT clobber same-hour bestsellers (#18), while still updating boughtPastMonth
  pt.ingestSnapshot({
    timestamp_iso: '2027-01-02T03:40:00Z',
    board: 'product_page',
    status: 'ok',
    items: [{ rank: 14, asin: 'B0HK8JRFNM', title: '『薬屋のひとりごと』第 3 期 Blu-ray 第 1 巻 初回生産限定版', bought_past_month: '過去1か月で100点以上購入されました' }],
  });
  assert.equal(pt.buildDiscDetail('B0HK8JRFNM').records[0].hours['12'], 18);
  assert.equal(pt.buildDiscDetail('B0HK8JRFNM').disc.thisRank, 18);
  assert.equal(pt.buildDiscDetail('B0HK8JRFNM').disc.boughtPastMonth.minUnits, 100);

  // Next hour (13時 JST) product_page (#20) writes freely and syncs thisRank=20, prevRank=18
  pt.ingestSnapshot({
    timestamp_iso: '2027-01-02T04:10:00Z',
    board: 'product_page',
    status: 'ok',
    items: [{ rank: 20, asin: 'B0HK8JRFNM', title: '『薬屋のひとりごと』第 3 期 Blu-ray 第 1 巻 初回生産限定版' }],
  });
  assert.equal(pt.buildDiscDetail('B0HK8JRFNM').records[0].hours['13'], 20);
  assert.equal(pt.buildDiscDetail('B0HK8JRFNM').disc.thisRank, 20);
  assert.equal(pt.buildDiscDetail('B0HK8JRFNM').disc.prevRank, 18);

  // Anime subcategory discovery must NOT write subcategory rank into DVD-overall PT
  const discRes = pt.ingestSnapshot({
    timestamp_iso: '2027-01-02T04:00:00Z',
    board: 'anime_new_releases',
    status: 'ok',
    items: [
      { rank: 3, asin: 'B0ANIME001', title: 'アオのハコ Season2 Vol.1 初回生産限定版 [Blu-ray]' },
      { rank: 9, asin: 'B0ANIME002', title: '『薬屋のひとりごと』第 3 期 Blu-ray 第 2 巻 初回生産限定版' },
    ],
  });
  assert.equal(discRes.rankScope, 'anime_discovery');
  assert.equal(discRes.recorded, 2);
  const aono = pt.buildDiscDetail('B0ANIME001');
  assert.equal(aono.disc.season, '2026秋');
  assert.equal(aono.disc.releaseDate, '2027-01-20');
  assert.equal(aono.disc.animeRank, 3);
  assert.equal(aono.disc.thisRank, null);
  assert.equal(aono.disc.totalPt, 0);
  // Vol.2 MUST NOT inherit Vol.1's releaseDate (Astra P1 guard)
  const kusu2 = pt.buildDiscDetail('B0ANIME002');
  assert.equal(kusu2.disc.season, '2026秋');
  assert.equal(kusu2.disc.releaseDate, null);
  // Placeholder SEED26A002 (青之箱 Season2) should be auto-retired
  assert.equal(pt.buildDiscDetail('SEED26A002'), null);

  // Invalid rank_scope must throw 400 (Astra P1 guard)
  assert.throws(() => pt.ingestSnapshot({
    timestamp_iso: '2027-01-02T05:00:00Z',
    board: 'bestsellers',
    rank_scope: 'bogus_scope',
    status: 'ok',
    items: [],
  }), /Invalid rank_scope/);

  // Prune non-whitelist: dry_run preview + pinned protection (Astra P0 guard)
  pt.upsertDiscMeta({ asin: 'B0JUNK0001', title: 'Some Random Rock Live Tour 2026 [Blu-ray]', season: '2027实时' });
  pt.upsertDiscMeta({ asin: 'B0PINNED01', title: 'Special Pinned Disc [Blu-ray]', season: '2026秋', pinned: true });
  const dryRes = pt.pruneDiscs({ mode: 'non_whitelist', dry_run: true });
  assert.equal(dryRes.dryRun, true);
  assert.equal(dryRes.removedCount, 1);
  assert.ok(pt.buildDiscDetail('B0JUNK0001'), 'dry_run must not delete');
  const pruneRes = pt.pruneDiscs({ mode: 'non_whitelist' });
  assert.equal(pruneRes.removedCount, 1);
  assert.equal(pt.buildDiscDetail('B0JUNK0001'), null);
  assert.ok(pt.buildDiscDetail('B0PINNED01'), 'pinned disc must survive prune');

  // Fail-closed when whitelist file is missing (Astra P0 guard)
  const ptFailClosed = createPtService({ dataDir: tmpDir, whitelistPath: path.join(tmpDir, 'nonexistent_wl.json') });
  const fcRes = ptFailClosed.ingestSnapshot({
    timestamp_iso: '2027-01-02T06:00:00Z',
    board: 'bestsellers',
    status: 'ok',
    items: [{ rank: 1, asin: 'B0NEWUNKN1', title: '生徒会にも穴はある！1 [Blu-ray]' }],
  });
  assert.equal(fcRes.recorded, 0);
  assert.equal(fcRes.skippedNonAnime, 1);
  assert.throws(() => ptFailClosed.pruneDiscs({ mode: 'non_whitelist' }), /pruning blocked/);

  // 4. Empirical-Bayes dynamic self-calibration (K_live, weekly decay, Huber clipping, freeze gate, overwrite protection, storeFactor de-dup)
  const initCal = pt.computeLiveCalibration('BD', '2027-02-01');
  assert.equal(initCal.sampleCount, 0);
  assert.equal(initCal.liveK, initCal.priorK);

  // Future release actual must be rejected (Astra #2 guard)
  assert.throws(() => pt.recordActual({
    asin: 'B0TEST0001',
    actual_units: 1200,
    pt_at_freeze: 4800,
    release_date: '2027-01-12',
    as_of: '2027-01-10T00:00:00Z',
  }), /before release_date/);

  // Non-number actual_units must be rejected (Astra #7 guard)
  assert.throws(() => pt.recordActual({
    asin: 'B0TEST0001',
    actual_units: true,
    pt_at_freeze: 4800,
    release_date: '2027-01-12',
    as_of: '2027-01-27T00:00:00Z',
  }), /positive integer number/);

  // Record a normal actual (ratio = 1200 / (4800 * 1.0) = 0.25 vs prior 0.171) -> liveK rises smoothly with m=5 shrinkage
  const act1 = pt.recordActual({
    asin: 'B0TEST0001',
    actual_units: 1200,
    pt_at_freeze: 4800,
    release_date: '2027-01-12',
    as_of: '2027-01-27T00:00:00Z',
    source: 'oricon_weekly',
  });
  assert.equal(act1.ok, true);
  assert.equal(act1.idempotent, false);
  assert.equal(act1.usedInCalibration, true);

  // Exact replay is idempotent; conflicting overwrite without overwrite:true throws 409 (Astra #3 guard)
  const act1Replay = pt.recordActual({
    asin: 'B0TEST0001',
    actual_units: 1200,
    pt_at_freeze: 4800,
    release_date: '2027-01-12',
    as_of: '2027-01-27T00:00:00Z',
  });
  assert.equal(act1Replay.idempotent, true);
  assert.throws(() => pt.recordActual({
    asin: 'B0TEST0001',
    actual_units: 1300,
    pt_at_freeze: 4800,
    release_date: '2027-01-12',
    as_of: '2027-01-27T00:00:00Z',
  }), /overwrite:true/);

  const calAfter1 = pt.computeLiveCalibration('BD', '2027-01-12');
  assert.equal(calAfter1.sampleCount, 1);
  assert.ok(calAfter1.liveK > initCal.priorK && calAfter1.liveK < 0.25, `liveK=${calAfter1.liveK}`);
  // Historical evaluation before release_date must exclude future actual (Astra #2)
  assert.equal(pt.computeLiveCalibration('BD', '2027-01-10').sampleCount, 0);
  // After 8 weeks decay (0.85^8 ~= 0.272), weight should shrink and liveK move closer to priorK
  const calLater = pt.computeLiveCalibration('BD', '2027-03-09');
  assert.ok(calLater.effectiveWeight < calAfter1.effectiveWeight);
  assert.ok(calLater.liveK < calAfter1.liveK);

  // Extreme lottery-ticket outlier (external allowed, ratio = 50.0 -> clipped to 5.0 * priorK = 0.855)
  pt.recordActual({
    asin: 'B0OUTLIER1',
    allow_external: true,
    media: 'BD',
    title: 'Event Ticket Bundled BD Vol.1',
    actual_units: 50000,
    pt_at_freeze: 1000,
    release_date: '2027-01-12',
    as_of: '2027-01-27T00:00:00Z',
  });
  const calClip = pt.computeLiveCalibration('BD', '2027-01-12');
  assert.equal(calClip.clippedCount, 1);
  assert.ok(calClip.liveK < 0.4, `Huber clipping must prevent blow-up: ${calClip.liveK}`);

  // Excluded actual with overwrite:true must not affect calibration
  pt.recordActual({
    asin: 'B0OUTLIER1',
    allow_external: true,
    overwrite: true,
    media: 'BD',
    actual_units: 50000,
    pt_at_freeze: 1000,
    release_date: '2027-01-12',
    as_of: '2027-01-27T00:00:00Z',
    excluded: true,
  });
  assert.equal(pt.computeLiveCalibration('BD', '2027-01-12').sampleCount, 1);

  // Low-PT guard (< 20 PT) must not enter calibration
  const lowPtAct = pt.recordActual({
    asin: 'B0LOWPT001',
    allow_external: true,
    media: 'BD',
    actual_units: 500,
    pt_at_freeze: 5,
    release_date: '2027-01-12',
    as_of: '2027-01-27T00:00:00Z',
  });
  assert.equal(lowPtAct.usedInCalibration, false);
  assert.equal(pt.computeLiveCalibration('BD', '2027-01-12').sampleCount, 1);

  // 5. Unified multi-storefront matcher & factor unit checks (order-independent across rakuten_storefront & storefront_sync)
  const { computeMultiStoreFactor } = require('./storefront_sync.cjs');
  assert.equal(computeStoreFactor({ rakutenRank: 3, soldOutStores: ['乐天切货'] }), 1.37);
  assert.equal(
    computeStoreFactor({ animateRank: 4, rakutenRank: 10, towerRank: 12, soldOutStores: ['A店切货'] }),
    computeMultiStoreFactor({ animateRank: 4, rakutenRank: 10, towerRank: 12, soldOutStores: ['A店切货'] }),
  );
  assert.equal(extractVolToken('『薬屋のひとりごと』第 3 期 Blu-ray 第 1 巻'), 'v1');
  assert.equal(extractVolToken('『薬屋のひとりごと』第 3 期 Blu-ray 第 2 巻'), 'v2');
  assert.equal(extractVolToken('塩対応の佐藤さん Blu-ray BOX 上巻'), 'box_upper');
  assert.equal(extractVolToken('塩対応の佐藤さん Blu-ray BOX 下巻'), 'box_lower');
  const rkItems = [
    { rank: 4, title: '薬屋のひとりごと 第3期 第2巻【Blu-ray】', normClean: '薬屋のひとりごと第3期第2巻', wlEntry: { workGroup: '药屋少女的呢喃 第3期' }, soldOut: false },
    { rank: 9, title: '薬屋のひとりごと 第3期 第1巻【DVD】', normClean: '薬屋のひとりごと第3期第1巻', wlEntry: { workGroup: '药屋少女的呢喃 第3期' }, soldOut: false },
    { rank: 12, title: '薬屋のひとりごと 第3期 第1巻【Blu-ray】', normClean: '薬屋のひとりごと第3期第1巻', wlEntry: { workGroup: '药屋少女的呢喃 第3期' }, soldOut: true },
  ];
  const matchedRk = matchDiscToRakuten(
    { asin: 'B0HK8JRFNM', media: 'BD', title: '『薬屋のひとりごと』第 3 期 Blu-ray 第 1 巻 初回生産限定版' },
    rkItems,
    [{ entry: { workGroup: '药屋少女的呢喃 第3期' }, keys: ['薬屋のひとりごと第3期'] }],
  );
  assert.equal(matchedRk?.rank, 12, 'Must match Vol.1 BD (#12), skipping Vol.2 BD (#4) and Vol.1 DVD (#9)');

  // 6. Amazon monthly sales badge parsing & change history tracking (multi-locale + dedupe + delta)
  assert.equal(parseBoughtMinUnits('过去一个月有2000+顾客购买'), 2000);
  assert.equal(parseBoughtMinUnits('過去1か月で500点以上購入されました'), 500);
  assert.equal(parseBoughtMinUnits('過去1か月で1万点以上購入されました'), 10000);
  assert.equal(parseBoughtMinUnits('2K+ bought in past month'), 2000);
  pt.upsertDiscMeta({ asin: 'B0TEST0001', bought_past_month: '過去1か月で100点以上購入されました', bought_at: '2027-01-01T08:00:00Z' });
  pt.upsertDiscMeta({ asin: 'B0TEST0001', bought_past_month: '過去1か月で100点以上購入されました', bought_at: '2027-01-02T08:00:00Z' }); // unchanged -> no duplicate entry
  pt.upsertDiscMeta({ asin: 'B0TEST0001', bought_past_month: '過去1か月で300点以上購入されました', bought_at: '2027-01-05T08:00:00Z' }); // stepped up +200
  const bhDet = pt.buildDiscDetail('B0TEST0001');
  assert.equal(bhDet.boughtHistory.length, 2);
  assert.equal(bhDet.boughtHistory[0].minUnits, 100);
  assert.equal(bhDet.boughtHistory[1].minUnits, 300);
  assert.equal(bhDet.boughtHistory[1].prevMinUnits, 100);
  assert.equal(bhDet.disc.boughtDelta, 200);

  // 7. P0 guards: unknown coverage blocked from auto-calibration, freezeSnapshot locks pre-release storeFactor, blocked status preserves lastSuccessAt
  const prevOkAt = pt.buildSummary('smooth').lastSuccessAt;
  pt.ingestSnapshot({
    timestamp_iso: '2027-01-13T03:00:00Z',
    board: 'bestsellers',
    status: 'blocked_verification',
    items: [],
  });
  assert.equal(pt.buildSummary('smooth').lastSuccessAt, prevOkAt, 'blocked_verification must not overwrite lastSuccessAt');

  // Discovery-only disc must NOT set firstTrackedDate and must stay unknown (blocked from auto-calibration)
  pt.ingestSnapshot({
    timestamp_iso: '2027-01-05T03:00:00Z',
    board: 'anime_new_releases',
    status: 'ok',
    items: [{ rank: 2, asin: 'B0DISCONLY', title: '『薬屋のひとりごと』第 3 期 Blu-ray 第 1 巻 通常版', release_date: '2027-01-10' }],
  });
  const discOnlyDet = pt.buildDiscDetail('B0DISCONLY');
  assert.equal(discOnlyDet.disc.firstTrackedDate, null);
  assert.equal(discOnlyDet.disc.trackingCoverage, 'unknown');
  assert.throws(() => pt.recordActual({
    asin: 'B0DISCONLY',
    actual_units: 500,
    release_date: '2027-01-10',
    as_of: '2027-01-20T00:00:00Z',
  }), /coverage is unknown/);

  // Pre-release freezeSnapshot must persist storeFactor & ptSmooth even if post-release storefront shifts
  assert.ok(pt.buildDiscDetail('B0TEST0001').disc.freezeSnapshot, 'Expected freezeSnapshot before release');
  const frozenBefore = pt.buildDiscDetail('B0TEST0001').disc.freezeSnapshot.storeFactor;
  assert.equal(frozenBefore, 1.0);

  // 8. Anime new releases (562020) auto-accepts all Japanese anime (e.g. Precure TV) while blocking Western animation, concerts & 2.5D stage plays
  const aniCatRes = pt.ingestSnapshot({
    timestamp_iso: '2027-01-05T04:00:00Z',
    board: 'anime_new_releases',
    status: 'ok',
    items: [
      { rank: 1, asin: 'B0PRECURE1', title: '名探偵プリキュア！ Blu-ray Vol.1', release_date: '2027-02-24' },
      { rank: 2, asin: 'B0DISNEY01', title: 'トイ・ストーリー５ ブルーレイ ＋ ＤＶＤ セット [Blu-ray]', release_date: '2027-03-10' },
      { rank: 3, asin: 'B0ANILIVE1', title: 'Animelo Summer Live 2026 -Messenger- DAY2 [Blu-ray]', release_date: '2027-03-25' },
      { rank: 4, asin: 'B0STAGE001', title: '『HUNTER×HUNTER』THE STAGE 3 [Blu-ray]', release_date: '2027-03-25' },
      { rank: 5, asin: 'B0OLDANIME', title: '名探偵プリキュア！ Blu-ray Vol.0', release_date: '2026-12-10' }, // >7d ago
    ],
  });
  assert.equal(aniCatRes.recorded, 1, 'Only upcoming Japanese anime Precure TV should be accepted');
  assert.ok(pt.buildDiscDetail('B0PRECURE1'));
  assert.equal(pt.buildDiscDetail('B0PRECURE1').disc.season, '日本动画');
  assert.equal(pt.buildDiscDetail('B0DISNEY01'), null, 'Western animation must be excluded');
  assert.equal(pt.buildDiscDetail('B0ANILIVE1'), null, 'Live concert must be excluded');
  assert.equal(pt.buildDiscDetail('B0STAGE001'), null, '2.5D stage play must be excluded');
  assert.equal(pt.buildDiscDetail('B0OLDANIME'), null, '>7d already released must be excluded');

  // 9. Seasonal roster, mid-period gap guardrail, variation/later_vol dedup & poll-queue priority
  pt.upsertDiscMeta({
    asin: 'B0GAPTEST1',
    title: 'テストアニメ Vol.1 [Blu-ray]',
    work_group: '测试动画G',
    season: '2026秋',
    listed_date: '2027-01-01',
    release_date: '2027-01-15',
  });
  // Sample day 1 and day 10 only -> 2/10 = 20% coverage, 8-day gap -> MUST downgrade to 'gapped' and block calibration
  pt.ingestSnapshot({ timestamp_iso: '2027-01-01T03:00:00Z', board: 'product_page', status: 'ok', items: [{ rank: 200, asin: 'B0GAPTEST1', title: 'テストアニメ Vol.1 [Blu-ray]', release_date: '2027-01-15' }] });
  pt.ingestSnapshot({ timestamp_iso: '2027-01-10T03:00:00Z', board: 'product_page', status: 'ok', items: [{ rank: 220, asin: 'B0GAPTEST1', title: 'テストアニメ Vol.1 [Blu-ray]', release_date: '2027-01-15' }] });
  const gapDet = pt.buildDiscDetail('B0GAPTEST1').disc;
  assert.equal(gapDet.trackingCoverage, 'gapped', `Expected gapped coverage, got ${gapDet.trackingCoverage}`);
  assert.throws(() => pt.recordActual({ asin: 'B0GAPTEST1', actual_units: 800, release_date: '2027-01-15', as_of: '2027-01-25T00:00:00Z' }), /coverage is gapped/);

  // Variation group dedup & later_vol exclusion in workMap
  pt.upsertDiscMeta({ asin: 'B0VAR00001', title: '変体テスト Vol.1 A [Blu-ray]', work_group: '变体测试', season: '2026秋', release_date: '2027-03-01', variation_group: 'vg-test-1', volume_role: 'primary' });
  pt.upsertDiscMeta({ asin: 'B0VAR00002', title: '変体テスト Vol.1 B [Blu-ray]', work_group: '变体测试', season: '2026秋', release_date: '2027-03-01', variation_group: 'vg-test-1', volume_role: 'primary' });
  pt.upsertDiscMeta({ asin: 'B0VAR00003', title: '変体テスト Vol.2 [Blu-ray]', work_group: '变体测试', season: '2026秋', release_date: '2027-04-01', volume_role: 'later_vol' });
  pt.ingestSnapshot({
    timestamp_iso: '2027-01-01T03:00:00Z',
    board: 'product_page',
    status: 'ok',
    items: [
      { rank: 80, asin: 'B0VAR00001', title: '変体テスト Vol.1 A [Blu-ray]', release_date: '2027-03-01' },
      { rank: 80, asin: 'B0VAR00002', title: '変体テスト Vol.1 B [Blu-ray]', release_date: '2027-03-01' },
      { rank: 90, asin: 'B0VAR00003', title: '変体テスト Vol.2 [Blu-ray]', release_date: '2027-04-01' },
    ],
  });
  const varWork = pt.buildSummary('smooth', '2026秋').works.find(w => w.workGroup === '变体测试');
  const singleVarPt = pt.buildDiscDetail('B0VAR00001').disc.totalPt;
  assert.equal(varWork.totalPt, singleVarPt, 'Shared variationGroup & later_vol must not double-count work Pt');
  assert.equal(varWork.variationDeduped, true);
  assert.equal(varWork.laterCount, 1);

  // Roster upsert & orthogonal enrichment + poll-queue priority check
  const rosRes = pt.upsertRoster({
    items: [
      { workId: 'w-26a-var', season: '2026秋', category: 'TV', titleJp: '変体テスト', titleCn: '变体测试', discStatus: 'announced', primaryAsin: 'B0VAR00001', volumeCount: 3 },
      { workId: 'w-26a-none', season: '2026秋', category: 'TV', titleJp: '未発表アニメ', titleCn: '未公布动画', discStatus: 'unannounced' },
      { workId: 'w-26a-short', season: '2026秋', category: '短篇/特番', titleJp: 'ショート枠', titleCn: '短篇测试', discStatus: 'no_disc' },
    ],
  });
  assert.equal(rosRes.upserted, 3);
  const rosView = pt.buildRoster('2026秋', 'regular');
  assert.equal(rosView.stats.regularTotal, 2);
  assert.equal(rosView.stats.announcedCount, 1);
  assert.equal(rosView.stats.announcedRatePct, 50);
  assert.equal(rosView.stats.trackingCount, 1);
  assert.equal(rosView.items.length, 2);
  assert.equal(rosView.items[0].primaryAsin, 'B0VAR00001');
  assert.equal(rosView.items[0].thisRank, 80);

  // 1-tier downgrade rule for later_vol:
  //   Top-100 work's later_vol (B0VAR00003, Vol.1 #80) -> 6h
  //   Hot work's later_vol (B0LOWV0002, Vol.1 #500) -> 24h
  //   Daily work's later_vol (B0TAIL0002, Vol.1 #5000) -> excluded from active poll queue
  pt.upsertDiscMeta({ asin: 'B0LOWV0001', title: '低位テスト Vol.1 [Blu-ray]', work_group: '低位测试', season: '2026秋', release_date: '2027-03-01', volume_role: 'primary' });
  pt.upsertDiscMeta({ asin: 'B0LOWV0002', title: '低位テスト Vol.2 [Blu-ray]', work_group: '低位测试', season: '2026秋', release_date: '2027-04-01', volume_role: 'later_vol' });
  pt.upsertDiscMeta({ asin: 'B0TAIL0001', title: '尾部テスト Vol.1 [Blu-ray]', work_group: '尾部测试', season: '2026秋', release_date: '2027-03-01', volume_role: 'primary' });
  pt.upsertDiscMeta({ asin: 'B0TAIL0002', title: '尾部テスト Vol.2 [Blu-ray]', work_group: '尾部测试', season: '2026秋', release_date: '2027-04-01', volume_role: 'later_vol' });
  pt.ingestSnapshot({ timestamp_iso: '2027-01-01T03:00:00Z', board: 'product_page', status: 'ok', items: [
    { rank: 500, asin: 'B0LOWV0001', title: '低位テスト Vol.1 [Blu-ray]', release_date: '2027-03-01' },
    { rank: 5000, asin: 'B0TAIL0001', title: '尾部テスト Vol.1 [Blu-ray]', release_date: '2027-03-01' },
  ] });
  const pq = pt.buildPollQueue({ limit: 30 });
  assert.ok(pq.queue.every(x => x.asin !== 'B0TAIL0002'), 'Daily-tier work later_vol must stay excluded from active poll queue');
  assert.ok(pq.queue.some(x => x.asin === 'B0LOWV0002' && x.tier === 'T2_later_promoted'), 'Hot-tier work later_vol should downgrade 1 tier to 24h');
  assert.ok(pq.countsByTier.T2_later_promoted >= 2, 'Both Top-100 (6h) and Hot (24h) later_vol should be promoted 1 tier lower');
  const varInQueue = pq.queue.filter(x => x.asin === 'B0VAR00001' || x.asin === 'B0VAR00002');
  assert.ok(varInQueue.length <= 1, 'Shared variationGroup must only enqueue 1 representative ASIN');

  // Persistence reload check (including actuals, freezeSnapshot, boughtHistory & roster!)
  const pt2 = createPtService({ dataDir: tmpDir });
  assert.equal(pt2.buildDiscDetail('B0TEST0001').disc.totalPt, beforeFreeze.disc.totalPt);
  assert.equal(pt2.buildDiscDetail('B0TEST0001').disc.actualUnits, 1200);
  assert.equal(pt2.buildDiscDetail('B0TEST0001').disc.freezeSnapshot.ptSmooth, beforeFreeze.disc.totalPt);
  assert.equal(pt2.buildDiscDetail('B0TEST0001').boughtHistory.length, 2);
  assert.equal(pt2.computeLiveCalibration('BD', '2027-01-12').sampleCount, 1);
  assert.equal(pt2.buildRoster('2026秋', 'regular').stats.regularTotal, 2);
  assert.equal(pt2.buildDiscDetail('B0VAR00001').disc.variationGroup, 'vg-test-1');
  assert.equal(pt2.buildDiscDetail('B0VAR00003').disc.volumeRole, 'later_vol');

  console.log('ALL_PT_TESTS_PASS', {
    bdTotal: beforeFreeze.disc.totalPt,
    bdGuess: beforeFreeze.disc.guessPt,
    workCombined: kusuriWork.totalPt,
    liveKAfter1: calAfter1.liveK,
    liveKClipped: calClip.liveK,
  });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
