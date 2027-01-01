#!/usr/bin/env python3
"""Build and optionally push the clean seasonal anime disc-release roster to /pt/api/roster.

Sources:
  - cloud/anime_whitelist.json (kansou.me + Bangumi seasonal anime catalog)
  - Live https://enbanuriage.top/pt/api/summary (auto-links active primary & secondary ASINs)
"""
from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import unicodedata
import urllib.request
from pathlib import Path

BASE = Path(__file__).resolve().parents[2]
WL_PATH = BASE / 'cloud' / 'anime_whitelist.json'
OUT_PATH = Path(__file__).resolve().parent / 'seasonal_roster.json'
TOKEN_PATH = Path.home() / '.gemini' / 'config' / 'pt_token'

EXCLUDE_RE = re.compile(
    r'(?:吹き替え版|アンコール|紫禁・御猫房|百妖譜|メタルカードボット|テムパル|BLUE\s*EYE\s*SAMURAI|パックマン\s*ふわふわふれんず)',
    re.I,
)
SHORT_OR_SP_RE = re.compile(
    r'(?:ショートアニメ|特別篇|特別エピソード|1時間スペシャル|闇芝居|しろたん|ふんばるず|歯ならび|ちょこっとヤバシティ|'
    r'こまどり|mofusand|じょせまる|モモモ！ニニモ|にこにこず|ねこねこ三国志|ペロペロ|あたしンちNEXT|'
    r'モルカー|鳴海の平日|30号殺人事件|ダーヴィンが来たでおじゃる|メラ×デス|わんぱく！刀剣乱舞|あはれ！名作くん|'
    r'えぶりでいホスト|楽楽飯店|パンどろぼう|リサーチ！ピカピカ|コラボアニメ|カラダにイイ男|蒼き伝承)',
    re.I,
)
WEB_RE = re.compile(
    r'(?:エッジランナーズ|スティール・ボール・ラン|THE\s+ONE\s+PIECE|赤ずきん、旅の途中で死体と出会う)',
    re.I,
)

# Verified manual volume counts / primary ASIN hints / seasonal film additions
MANUAL_ROSTER_EXTRAS = [
    {
        'workId': 'film-2026-hathaway-2',
        'season': '2026-27剧场版',
        'category': '剧场版',
        'titleJp': '機動戦士ガンダム 閃光のハサウェイ キルケーの魔女',
        'titleCn': '机动战士高达 闪光的哈萨维 喀耳刻的魔女',
        'discStatus': 'announced',
        'volumeCount': 1,
        'releaseStartDate': '2027-01-27',
        'primaryAsin': 'B0HM7HS68R',
        'note': '通常版/特装版 BD 同步发售',
    },
    {
        'workId': 'film-2026-precure-detective',
        'season': '2026-27剧场版',
        'category': '剧场版',
        'titleJp': '映画名探偵プリキュア！不思議な庭と2人の秘密',
        'titleCn': '电影名侦探光之美少女！不可思议的庭院与两人的秘密',
        'discStatus': 'announced',
        'volumeCount': 1,
        'releaseStartDate': '2027-01-27',
        'primaryAsin': 'B0HQZLHPVV',
        'note': '通常版 DVD 进总榜 Top 30（BD 特装版共享父体排名）',
    },
    {
        'workId': 'film-2026-eupho-final-2',
        'season': '2026-27剧场版',
        'category': '剧场版',
        'titleJp': '最終楽章 響け！ユーフォニアム 後編',
        'titleCn': '最终乐章 吹响吧！上低音号 后篇',
        'discStatus': 'announced',
        'volumeCount': 1,
        'releaseStartDate': '2027-03-24',
        'primaryAsin': 'B0HWHWJK7S',
        'asins': ['B0HWHWJK7S', 'B0HWHJYJK2', 'B0HWHWH96W'],
        'note': 'UHD特装版 / 通常版 / Amazon限定',
    },
    {
        'workId': 'film-2026-mahouka-yotsuba',
        'season': '2026-27剧场版',
        'category': '剧场版',
        'titleJp': '劇場版 魔法科高校の劣等生 四葉継承編',
        'titleCn': '剧场版 魔法科高校的劣等生 四叶继承篇',
        'discStatus': 'announced',
        'volumeCount': 1,
        'releaseStartDate': '2027-03-03',
        'primaryAsin': 'B0HN4X7JQY',
        'asins': ['B0HN4X7JQY', 'B0HN4ZLSX6'],
        'note': '通常版 / 完全生产限定版',
    },
    {
        'workId': 'film-2026-garupan-lovelove',
        'season': '2026-27剧场版',
        'category': '剧场版',
        'titleJp': 'ガールズ＆パンツァー もっとらぶらぶ作戦です！ Blu-ray BOX',
        'titleCn': '少女与战车 lovelove大作战！ BD BOX',
        'discStatus': 'announced',
        'volumeCount': 1,
        'releaseStartDate': '2027-01-27',
        'primaryAsin': 'B0HLDS8YR2',
        'note': '全4幕合集 BD BOX',
    },
    {
        'workId': 'film-2026-ansatsu-minna',
        'season': '2026-27剧场版',
        'category': '剧场版',
        'titleJp': '劇場版「暗殺教室」みんなの時間',
        'titleCn': '剧场版 暗杀教室 大家的时间',
        'discStatus': 'announced',
        'volumeCount': 1,
        'releaseStartDate': '2027-02-17',
        'primaryAsin': 'B0HMVZWGCW',
        'note': '2027-02-17 发售',
    },
    {
        'workId': 'film-2026-paris-etoile',
        'season': '2026-27剧场版',
        'category': '剧场版',
        'titleJp': 'パリに咲くエトワール',
        'titleCn': '盛开在巴黎的星辰',
        'discStatus': 'announced',
        'volumeCount': 1,
        'releaseStartDate': '2027-02-26',
        'primaryAsin': 'B0HJ4N5TYH',
        'note': '特装限定版 BD',
    },
    {
        'workId': 'tv-2026a-bleach-4',
        'season': '2026秋',
        'category': 'TV',
        'titleJp': 'BLEACH 千年血戦篇-禍進譚-',
        'titleCn': 'BLEACH 千年血战篇 祸进谭',
        'discStatus': 'announced',
        'volumeCount': 1,
        'releaseStartDate': '2027-03-24',
        'primaryAsin': 'B0H9YD64B5',
        'note': 'BD BOX Ⅳ（2027-03-24 发售）',
    },
    {
        'workId': 'tv-2026a-jaadugar',
        'season': '2026秋',
        'category': 'TV',
        'titleJp': '天幕のジャードゥーガル',
        'titleCn': '穹庐下的魔女',
        'discStatus': 'announced',
        'volumeCount': 1,
        'releaseStartDate': '2027-02-03',
        'primaryAsin': 'B0HJ1CXX1J',
        'note': 'BD BOX（2027-02-03 发售）',
    },
    {
        'workId': 'tv-2026a-yanineko',
        'season': '2026秋',
        'category': 'TV',
        'titleJp': 'ヤニねこ',
        'titleCn': '烟猫',
        'discStatus': 'announced',
        'volumeCount': 1,
        'releaseStartDate': '2027-02-24',
        'primaryAsin': 'B0HQ3VN9SK',
        'note': 'BD BOX（2027-02-24 发售）',
    },
    {
        'workId': 'tv-2026w-precure-detective',
        'season': '2026秋',
        'category': 'TV',
        'titleJp': '名探偵プリキュア！',
        'titleCn': '名侦探光之美少女！',
        'discStatus': 'announced',
        'volumeCount': 4,
        'releaseStartDate': '2027-01-27',
        'primaryAsin': 'B0GS9PV6BX',
        'asins': ['B0GS9PV6BX', 'B0GS9KL1X7', 'B0GS9KTMC1', 'B0GSPKVZR5'],
        'note': '年番跨季 · BD 全4卷（vol.2 2027-01-27 发售，vol.2–4 共享父体排名）',
    },
]

# Explicit volume count metadata for tracked 2026秋 works
VOLUME_COUNT_HINTS = {
    '薬屋のひとりごと': 4,
    'アオのハコ': 3,
    '生徒会にも穴はある': 6,
    'どうも好きな人に惚れ薬を依頼された魔女です': 3,
    'とある暗部の少女共棲': 2,
    '探偵はもう死んでいる': 3,
    '佐々木とピーちゃん': 3,
    'bleach千年血戦篇': 1,
    'らんま12': 1,
    '業物語': 1,
    '幼女戦記': 3,
    '無職転生': 2,
}

# Verified 2026秋 BD/DVD audit results (2027-01-01 official site + search audit)
# Keys are normalized titleJp substrings; values override discStatus, trackingStatus, category, releaseStartDate, volumeCount, note.
AUDITED_2026A = {
    'ゾンビさがしてます': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 3, 'releaseStartDate': '2027-01-27', 'note': '全3卷（Vol.1 2027-01-27 发售，待绑日亚ASIN）'},
    'darkmachinetheanimation': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 1, 'releaseStartDate': '2027-03-26', 'note': 'BD BOX（2027-03-26 发售，待绑ASIN）'},
    'ダークサモナーとデキている': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 1, 'releaseStartDate': '2027-03-17', 'note': 'BD（2027-03-17 发售，待绑ASIN）'},
    'ダイヤのaactiisecondseason': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 1, 'releaseStartDate': '2027-03-03', 'note': '青道VS稲実 Complete BOX（2027-03-03，待绑ASIN）'},
    'てつりょーmeetwith鉄道むすめ': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 2, 'releaseStartDate': '2027-01-27', 'note': '上下2卷（上卷 2027-01-27，待绑ASIN）'},
    'ホタルの嫁入り': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 2, 'releaseStartDate': '2027-04-07', 'note': 'BD/DVD BOX 全2卷（Vol.1 2027-04-07，待绑ASIN）'},
    'ホテルインヒューマンズ第2期': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 1, 'releaseStartDate': '2027-02-24', 'note': 'BD BOX II（2027-02-24，待绑ASIN）'},
    'バーテックスフォース': {'discStatus': 'released', 'trackingStatus': 'unlisted', 'volumeCount': 4, 'releaseStartDate': '2026-12-23', 'note': '全4卷（Vol.1 已于2026-12-23发售，Vol.2 2027-01-27）'},
    'ロメリア戦記': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 2, 'releaseStartDate': '2027-04-28', 'note': 'BD BOX 全2卷（BOX I 2027-04-28，待绑ASIN）'},
    '冰剣の魔術師が世界を統べるii': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 1, 'releaseStartDate': '2027-04-28', 'note': 'BD BOX（2027-04-28，待绑ASIN）'},
    '夜桜さんちの大作戦第2期': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 1, 'releaseStartDate': '2027-03-26', 'note': '第2クール BD（2027-03-26，待绑ASIN）'},
    '幻想水滸伝': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 4, 'releaseStartDate': '2027-03-24', 'note': '全4卷（Vol.1 2027-03-24，待绑ASIN）'},
    '弱気max令嬢なのに': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 3, 'releaseStartDate': '2027-01-27', 'note': '全3卷（Vol.1 2027-01-27，待绑ASIN）'},
    '新テニスの王子様u17worldcup決勝メンバー決定戦': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 1, 'releaseStartDate': '2027-03-26', 'note': 'BD BOX（2027-03-26，待绑ASIN）'},
    '獣王武神ダンデヴァイン': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 2, 'releaseStartDate': '2027-03-31', 'note': '上下2卷（2027-03-31 发售，待绑ASIN）'},
    '転生したら剣でしたii': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 2, 'releaseStartDate': '2027-03-03', 'note': '上下2卷（上卷 2027-03-03，待绑ASIN）'},
    '転生貴族鑑定スキルで成り上がる第3期': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 1, 'releaseStartDate': '2027-02-26', 'note': 'BD BOX 特装限定版（2027-02-26，待绑ASIN）'},
    '魔法の姉妹ルルットリリィ': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 1, 'releaseStartDate': '2027-05-26', 'note': '全24话 BD BOX（2027-05-26，待绑ASIN）'},
    '魔法騎士レイアース': {'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 1, 'note': 'BD BOX 官宣发售（具体发售日待定）'},
    # Shorts / Specials / WEB / Film re-categorizations verified during audit
    'マウスカーソルで現実を操作': {'category': '短篇/特番', 'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 1, 'releaseStartDate': '2027-02-17', 'note': 'AnimeFesta 僧侣档 プレミアム版 BD（2027-02-17）'},
    '人付き合いが苦手な未亡人の雪女さん': {'category': '短篇/特番', 'discStatus': 'announced', 'trackingStatus': 'unlisted', 'volumeCount': 1, 'releaseStartDate': '2027-02-17', 'note': 'AnimeFesta 僧侣档 プレミアム版 BD（2027-02-17）'},
    '死亡遊戯で飯を食う44cloudybeach': {'category': '短篇/特番', 'discStatus': 'released', 'trackingStatus': 'stopped', 'volumeCount': 1, 'releaseStartDate': '2026-11-27', 'note': '特番 BD（已于 2026-11-27 发售）'},
    'grotesqqque': {'category': '剧场版', 'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2026-11-06 上映 / 12-25 Netflix 配信，暂未公布 BD'},
    'bassxmachina': {'category': 'WEB', 'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': 'Netflix 配信，暂未公布 BD'},
    'フールナイト': {'category': 'WEB', 'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': 'Netflix 独占配信，暂未公布 BD'},
    'ヒマリとヨゾラ': {'category': 'WEB', 'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': 'YouTube 配信，暂未公布 BD'},
    'タヌキとキツネ': {'category': '短篇/特番', 'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '短篇，2027-01-01核查暂未公布 BD'},
    'ぷにるんずぷに4': {'category': '短篇/特番', 'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '儿童短篇，暂未公布 BD'},
    'ゆるゆる図鑑': {'category': '短篇/特番', 'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '短篇，暂未公布 BD'},
    'ゆうさんちfrom遊ハち': {'category': '短篇/特番', 'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '短篇，暂未公布 BD'},
    'ポップパップポルターズ': {'category': '短篇/特番', 'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '短篇，暂未公布 BD'},
    'マゼンチュ': {'category': '短篇/特番', 'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '短篇，暂未公布 BD'},
    'ごーすとみーつぎゃる': {'category': '短篇/特番', 'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '迷你动画，暂未公布 BD'},
    # Regular 2026秋 TV works verified unannounced as of 2027-01-01
    'psyrenサイレン': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    'tankchair戦車椅子': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    'アオアシseason2': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    'おじさんはカワイイものがお好き': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    'カードファイトヴァンガードdivinez運命星戦編': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    'battlespiritsre絶界の空': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    'ケロロ軍曹新作': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查动画本篇暂未公布 BD/DVD'},
    'スピリットサークル': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    'ドラゴンボール超ビルス': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    'マロニエ王国の七人の騎士': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': 'NHK Eテレ，2027-01-01核查暂未公布 BD/DVD'},
    'duelmasterslost断罪の少年': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    '信者ゼロの女神サマと始める異世界攻略': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    '傷だらけ聖女より報復をこめてseason2': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    '帰還者の魔法は特別です第2期': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查第2期暂未公布 BD/DVD'},
    '彼方から': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    '恐怖コレクター': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': 'NHK，2027-01-01核查暂未公布 BD/DVD'},
    '朱色の仮面': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    '氷の城壁第2期': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查日版暂未公布 BD/DVD'},
    '貸した魔力はリボ払いで強制徴収': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    '転生ゴブリンだけど質問ある': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    '転生した大聖女は聖女であることをひた隠す': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
    '野生のラスボスが現れた第2期': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查第2期暂未公布 BD/DVD'},
    '魔法少女育成計画restart': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查本篇暂未公布 BD/DVD'},
    'dreamland': {'discStatus': 'unannounced', 'trackingStatus': 'unlisted', 'note': '2027-01-01核查暂未公布 BD/DVD'},
}


def norm(s: str) -> str:
    s = unicodedata.normalize('NFKC', str(s or '')).lower()
    return re.sub(r'[\s\u3000・･\-‐‑–—―_!！?？:：;；,，、.。/／\\()（）\[\]「」『』【】〈〉《》"\'’“”~〜～☆★♪♥♡+&＆]+', '', s)


def stable_work_id(season: str, title_jp: str) -> str:
    s_tag = {'2026秋': '26a', '2027冬': '27w', '2026-27剧场版': '26f'}.get(season, '26x')
    h = hashlib.sha1(f'{season}:{norm(title_jp)}'.encode('utf-8')).hexdigest()[:10]
    return f'w-{s_tag}-{h}'


def fetch_live_discs(base_url: str) -> list[dict]:
    req = urllib.request.Request(f'{base_url.rstrip("/")}/pt/api/summary?include_archived=1', headers={'User-Agent': 'enban-roster-builder/1.0'})
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = json.loads(resp.read().decode('utf-8'))
    return [d for d in (data.get('discs') or []) if not d.get('isWatchlist') and not d.get('isSeed')]


def match_discs_for_work(entry: dict, discs: list[dict]) -> tuple[str | None, list[str], str | None]:
    keys = [norm(k) for k in (entry.get('keys') or []) if norm(k) and len(norm(k)) >= 3]
    for cand in (entry.get('title'), entry.get('titleCn'), entry.get('workGroup')):
        nk = norm(cand or '')
        if len(nk) >= 3 and nk not in keys:
            keys.append(nk)
    # Exclude overly generic short keys
    keys = [k for k in keys if len(k) >= 3 and k not in ('新作', '第2期', '第3期', '第4期')]
    matched = []
    for d in discs:
        hay = norm(d.get('title', '')) + ' ' + norm(d.get('titleCn', '')) + ' ' + norm(d.get('workGroup', ''))
        if any(k in hay for k in keys):
            # Avoid matching movie discs onto TV/special entries, or previous-season discs onto 2027冬
            if entry.get('season') != '2026-27剧场版' and ('映画' in d.get('title', '') or '劇場版' in d.get('title', '')):
                continue
            if entry.get('season') == '2027冬' and d.get('season') in ('2026夏', '2026春', '2026秋'):
                continue
            matched.append(d)
    if not matched:
        return None, [], None
    # Prefer primary volume with real DVD rank / earliest release date / non-Amazon-exclusive
    def sort_key(d):
        is_primary = 0 if d.get('volumeRole') != 'later_vol' else 1
        has_rank = 0 if d.get('thisRank') is not None else 1
        is_amz_ex = 1 if 'amazon.co.jp限定' in unicodedata.normalize('NFKC', d.get('title', '')).lower() else 0
        rel = d.get('releaseDate') or '9999-99-99'
        return (is_primary, has_rank, is_amz_ex, rel, d.get('thisRank') or 10**9)
    matched.sort(key=sort_key)
    primary = matched[0]
    asins = [d['asin'] for d in matched]
    rel_dates = sorted([d['releaseDate'] for d in matched if d.get('releaseDate')])
    return primary['asin'], asins, (rel_dates[0] if rel_dates else None)


def build_roster(base_url: str) -> list[dict]:
    wl = json.loads(WL_PATH.read_text('utf-8'))
    entries = wl.get('entries') if isinstance(wl, dict) else wl
    discs = fetch_live_discs(base_url)

    items: list[dict] = []
    seen_ids: set[str] = set()

    # Add curated 2026-27 film & cross-season extras first
    claimed_asins: set[str] = set()
    for ex in MANUAL_ROSTER_EXTRAS:
        items.append(ex)
        seen_ids.add(ex['workId'])
        if ex.get('primaryAsin'):
            claimed_asins.add(ex['primaryAsin'])

    target_seasons = ('2026秋', '2027冬')
    for e in entries:
        season = e.get('season')
        if season not in target_seasons:
            continue
        title_jp = (e.get('title') or '').strip()
        if not title_jp or EXCLUDE_RE.search(title_jp):
            continue
        if '映画' in title_jp and season != '2026-27剧场版':
            continue
        if any(norm(ex['titleJp']) == norm(title_jp) or (ex.get('titleCn') and e.get('titleCn') and norm(ex['titleCn']) == norm(e['titleCn'])) for ex in MANUAL_ROSTER_EXTRAS):
            continue
        wid = stable_work_id(season, title_jp)
        if wid in seen_ids:
            continue
        seen_ids.add(wid)

        if SHORT_OR_SP_RE.search(title_jp):
            cat = '短篇/特番'
        elif WEB_RE.search(title_jp):
            cat = 'WEB'
        else:
            cat = 'TV'

        primary_asin, asins, rel_from_disc = match_discs_for_work(e, discs)
        if primary_asin and primary_asin in claimed_asins:
            continue
        rel_date = rel_from_disc or e.get('releaseDate') or None
        disc_status = 'announced' if (primary_asin or rel_date) else 'unchecked'
        tracking_status = 'tracking' if primary_asin else 'unmatched'

        vol_count = None
        nt = norm(title_jp)
        for hk, vc in VOLUME_COUNT_HINTS.items():
            if norm(hk) in nt:
                vol_count = vc
                break

        audit_hit = None
        if season == '2026秋' and not primary_asin:
            for ak, av in AUDITED_2026A.items():
                if ak in nt:
                    audit_hit = av
                    break
        if audit_hit:
            if audit_hit.get('category'):
                cat = audit_hit['category']
            if audit_hit.get('discStatus') and not primary_asin:
                disc_status = audit_hit['discStatus']
            if audit_hit.get('trackingStatus') and not primary_asin:
                tracking_status = audit_hit['trackingStatus']
            if audit_hit.get('releaseStartDate') and not rel_date:
                rel_date = audit_hit['releaseStartDate']
            if audit_hit.get('volumeCount') and not vol_count:
                vol_count = audit_hit['volumeCount']

        note_parts = []
        if audit_hit and audit_hit.get('note'):
            note_parts.append(audit_hit['note'])
        else:
            if vol_count:
                note_parts.append(f'全{vol_count}卷' if vol_count > 1 else '全1卷/BOX')
            if len(asins) > 1:
                note_parts.append(f'已关联 {len(asins)} 个版本/卷')

        items.append({
            'workId': wid,
            'season': season,
            'category': cat,
            'titleJp': title_jp,
            'titleCn': (e.get('titleCn') or '').strip(),
            'discStatus': disc_status,
            'trackingStatus': tracking_status,
            'actualStatus': 'pending',
            'volumeCount': vol_count,
            'releaseStartDate': rel_date,
            'primaryAsin': primary_asin,
            'asins': asins,
            'officialUrl': (e.get('officialUrl') or '').strip(),
            'note': ' · '.join(note_parts),
        })

    return items


def push_roster(base_url: str, items: list[dict]) -> None:
    token = TOKEN_PATH.read_text('utf-8').strip()
    by_season: dict[str, list[dict]] = {}
    for it in items:
        by_season.setdefault(it['season'], []).append(it)
    for season, group in by_season.items():
        body = json.dumps({'replace_season': season, 'items': group}, ensure_ascii=False).encode('utf-8')
        req = urllib.request.Request(
            f'{base_url.rstrip("/")}/pt/api/roster',
            data=body,
            method='POST',
            headers={'Authorization': f'Bearer {token}', 'Content-Type': 'application/json'},
        )
        with urllib.request.urlopen(req, timeout=20) as resp:
            res = json.loads(resp.read().decode('utf-8'))
            print(f'Pushed season={season} count={len(group)} -> {res}')


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument('--base-url', default='https://enbanuriage.top')
    ap.add_argument('--push', action='store_true')
    args = ap.parse_args()

    items = build_roster(args.base_url)
    OUT_PATH.write_text(json.dumps(items, ensure_ascii=False, indent=2) + '\n', 'utf-8')

    by_s = {}
    for it in items:
        s = it['season']
        d = by_s.setdefault(s, {'total': 0, 'regular': 0, 'linked': 0})
        d['total'] += 1
        if it['category'] in ('TV', '剧场版'):
            d['regular'] += 1
        if it.get('primaryAsin'):
            d['linked'] += 1
    print('Built seasonal_roster.json:', json.dumps(by_s, ensure_ascii=False))
    if args.push:
        push_roster(args.base_url, items)


if __name__ == '__main__':
    main()
