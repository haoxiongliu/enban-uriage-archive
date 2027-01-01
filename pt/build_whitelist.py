#!/usr/bin/env python3
"""Build anime whitelist for PT tracker directly from kansou.me season rosters."""
import html
import json
import re
import unicodedata
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
KANSOU_DIR = ROOT / "research" / "kansou"
BDATA_PATH = ROOT / "research" / "bdata"
OUT_TRACKER = Path(__file__).resolve().parent / "anime_whitelist.json"
OUT_CLOUD = ROOT / "cloud" / "anime_whitelist.json"


def load_bdata_cn_map():
    """Load authoritative zh-Hans titles from local bangumi-data (same source as main archive)."""
    m = {}
    if not BDATA_PATH.exists():
        return m
    bd = json.loads(BDATA_PATH.read_text(encoding="utf-8-sig"))
    for it in bd.get("items", []):
        cn = (it.get("titleTranslate", {}).get("zh-Hans") or [None])[0]
        if not cn:
            continue
        k = norm(it.get("title", ""))
        if k and k not in m:
            m[k] = cn
    return m


def norm(s: str) -> str:
    s = unicodedata.normalize("NFKC", str(s or "")).lower()
    return re.sub(r"[\s\W_ー～〜・：:！!？?「」『』【】\(\)（）\[\]\"'’”\-‐―]+", "", s)


def parse_rows(chunk: str):
    rows = []
    seen = set()
    for tr in re.findall(r"<tr\b[^>]*>(.*?)</tr>", chunk, re.I | re.S):
        m = re.search(
            r'<td\s+align="center">\s*<a\s+href="(https?://[^"]+)"[^>]*>(.*?)</a>',
            tr,
            re.I | re.S,
        )
        if not m:
            continue
        url = html.unescape(m.group(1)).strip()
        title = re.sub(r"\s+", " ", html.unescape(re.sub(r"<[^>]+>", " ", m.group(2))).strip())
        if not title or title in seen:
            continue
        seen.add(title)
        rows.append({"title": title, "officialUrl": url})
    return rows


def clean_work_group(title: str) -> str:
    t = re.sub(r"【第[1234]クール】|【新作】|【TVシリーズ】|【新シリーズ】", "", title).strip()
    return re.sub(r"\s+", " ", t)


def make_keys(title: str, extra_aliases=None):
    keys = set()
    cleaned = clean_work_group(title)
    candidates = [title, cleaned]
    has_sequel = bool(re.search(r"第[2-9]期|season\s*[2-9]|[2-9](?:nd|rd|th)\s*season|第二期|第三期|第四期|第[2-9]クール", title, re.I))
    if not has_sequel:
        stem = re.split(r"【|～|〜|―|—|\s+-\s+", title, flags=re.I)[0].strip()
        if len(norm(stem)) >= 5:
            candidates.append(stem)
    if extra_aliases:
        candidates.extend(extra_aliases)
    for c in candidates:
        k = norm(c)
        if len(k) >= 4:
            keys.add(k)
    # Short 2-3 char anime titles (e.g., 猫と竜, 盗掘王, ブレス): emit boundary-qualified disc aliases so they never get dropped with empty keys
    if not keys:
        base_clean = clean_work_group(title).strip()
        if len(norm(base_clean)) >= 2:
            for suffix in ("Blu-ray", "DVD", "第1巻", "第2巻", "Vol.1", "Vol.2", "BOX"):
                k = norm(f"{base_clean} {suffix}")
                if len(k) >= 4:
                    keys.add(k)
            k_tv = norm(f"TVアニメ {base_clean}")
            if len(k_tv) >= 4:
                keys.add(k_tv)
    return sorted(keys)


# Curated Bangumi (api.bgm.tv / bangumi-data) Chinese titles, verified Vol.1 release dates, and extra match aliases
CURATED = {
    # 2026秋 (Unreleased or newly released around Jan 2027)
    "薬屋のひとりごと 第3期【第1クール】": {
        "season": "2026秋",
        "titleCn": "药屋少女的呢喃 第三季",
        "releaseDate": "2027-02-17",
        "aliases": ["薬屋のひとりごと 第3期", "薬屋のひとりごと 3期"],
        "watch": True,
    },
    "アオのハコ Season2": {
        "season": "2026秋",
        "titleCn": "青之箱 第二季",
        "releaseDate": "2027-01-20",
        "aliases": ["アオのハコ Season2", "アオのハコ 2"],
        "watch": True,
    },
    "探偵はもう、死んでいる。Season2": {
        "season": "2026秋",
        "titleCn": "侦探已经死了。 第二季",
        "releaseDate": "2027-01-27",
        "aliases": ["探偵はもう、死んでいる。Season2", "探偵はもう、死んでいる。第2期"],
        "watch": True,
    },
    "佐々木とピーちゃん Season2": {
        "season": "2026秋",
        "titleCn": "佐佐木与文鸟小哔 第二季",
        "releaseDate": "2027-01-27",
        "aliases": ["佐々木とピーちゃん Season2", "佐々木とピーちゃん シーズン2"],
        "watch": True,
    },
    "ガールズ＆パンツァー もっとらぶらぶ作戦です！": {
        "season": "2026秋",
        "titleCn": "少女与战车 lovelove大作战！",
        "releaseDate": "2027-01-27",
        "aliases": ["もっとらぶらぶ作戦です", "ガールズ&パンツァー もっとらぶらぶ作戦です"],
        "watch": True,
    },
    "千歳くんはラムネ瓶のなか【第2クール】": {
        "season": "2026秋",
        "titleCn": "千岁同学在波子汽水瓶内 第2季度",
        "releaseDate": "2027-02-26",
        "aliases": ["千歳くんはラムネ瓶のなか 第4巻", "千歳くんはラムネ瓶のなか 第5巻", "千歳くんはラムネ瓶のなか 第6巻", "千歳くんはラムネ瓶のなか 4", "千歳くんはラムネ瓶のなか 第2クール"],
        "watch": True,
    },
    "彼女の友達": {
        "titleCn": "女朋友的朋友",
        "releaseDate": "2027-03-17",
        "aliases": ["彼女の友達"],
        "watch": True,
    },
    "凶乱令嬢ニア・リストン 病弱令嬢に転生した神殺しの武人の華麗なる無双録": {
        "titleCn": "凶乱令嬢妮娅·利斯顿",
        "releaseDate": "2027-03-24",
        "aliases": ["凶乱令嬢ニア・リストン"],
        "watch": True,
    },
    "追放されたチート付与魔術師は気ままなセカンドライフを謳歌する。": {
        "titleCn": "被放逐的外挂付与魔术师",
        "releaseDate": "2027-03-24",
        "aliases": ["追放されたチート付与魔術師"],
        "watch": True,
    },
    "超巡！超条先輩": {
        "titleCn": "超巡！超条前辈",
        "releaseDate": "2027-04-14",
        "aliases": ["超巡！超条先輩", "超巡!超条先輩"],
        "watch": True,
    },
    "生徒会にも穴はある！": {
        "titleCn": "学生会也有洞！",
        "releaseDate": "2026-12-23",
        "aliases": ["生徒会にも穴はある"],
        "watch": True,
    },
    "FX戦士くるみちゃん": {
        "titleCn": "FX战士久留美",
        "releaseDate": "2026-12-25",
        "aliases": ["FX戦士くるみちゃん"],
        "watch": True,
    },
    "桃源暗鬼 第二期～日光・華厳の滝編～ 【第1クール】": {
        "titleCn": "桃源暗鬼 第二期 日光・华严之泷篇",
        "releaseDate": "2026-12-23",
        "aliases": ["桃源暗鬼 第二期", "桃源暗鬼 日光・華厳の滝編"],
        "watch": True,
    },
    "塩対応の佐藤さんが俺にだけ甘い": {
        "titleCn": "冷淡的佐藤同学只对我撒娇",
        "releaseDate": "2026-12-23",
        "aliases": ["塩対応の佐藤さんが俺にだけ甘い"],
        "watch": True,
    },
    "マジカル★エクスプローラー": {
        "titleCn": "魔法★探险家",
        "releaseDate": "2026-12-23",
        "aliases": ["マジカル★エクスプローラー", "マジカルエクスプローラー"],
        "watch": True,
    },
    "ブラッククローバー 2nd Season": {
        "titleCn": "黑色五叶草 2nd Season",
        "releaseDate": "2027-01-27",
        "aliases": ["ブラッククローバー 2nd"],
        "watch": True,
    },
    "転生貴族、鑑定スキルで成り上がる 第3期": {
        "titleCn": "转生贵族凭鉴定技能扭转人生 第3期",
        "aliases": ["鑑定スキルで成り上がる 第3期"],
        "watch": True,
    },
    "らんま1/2【新作】第3期": {
        "season": "2026秋",
        "titleCn": "乱马1/2（新作）第三季",
        "aliases": ["らんま1/2 第3期", "らんま1/2 3期", "らんま1/2 Blu-ray Disc BOX Vol.3"],
        "watch": True,
    },
    "＜物語＞シリーズ オフ＆モンスターシーズン 【業物語 かれんオウガ】": {
        "season": "2026秋",
        "titleCn": "物语系列 外传季&怪物季：业物语 火怜逢我",
        "aliases": ["業物語 かれんオウガ", "業物語 / かれんオウガ"],
        "watch": True,
    },
    "とある暗部の少女共棲(アイテム)": {
        "season": "2026秋",
        "titleCn": "某暗部的少女共栖",
        "aliases": ["とある暗部の少女共棲"],
        "watch": True,
    },
    "どうも、好きな人に惚れ薬を依頼された魔女です。": {
        "season": "2026秋",
        "titleCn": "你好，我是受心上人所托来做恋爱药的魔女。",
        "aliases": ["どうも、好きな人に惚れ薬を依頼された魔女です"],
        "watch": True,
    },
    "幼女戦記Ⅱ": {
        "season": "2026夏",
        "titleCn": "幼女战记 第二季",
        "aliases": ["幼女戦記Ⅱ", "幼女戦記II"],
        "watch": True,
    },
    "攻殻機動隊 THE GHOST IN THE SHELL": {
        "season": "2026夏",
        "titleCn": "攻壳机动队 THE GHOST IN THE SHELL",
        "aliases": ["攻殻機動隊 THE GHOST IN THE SHELL"],
        "watch": True,
    },
    "令和のダラさん": {
        "season": "2026夏",
        "titleCn": "令和妖神斑小姐",
        "aliases": ["令和のダラさん"],
        "watch": True,
    },
    "転生したらスライムだった件 第4期": {
        "season": "2026春",
        "titleCn": "关于我转生变成史莱姆这档事 第四季",
        "aliases": ["転生したらスライムだった件 第4期"],
        "watch": True,
    },
    "東京リベンジャーズ【三天戦争編】": {
        "titleCn": "东京复仇者 三天战争篇",
        "aliases": ["東京リベンジャーズ 三天戦争編"],
        "watch": True,
    },
    "魔法少女育成計画 restart(第2期)": {
        "titleCn": "魔法少女育成计划 restart",
        "aliases": ["魔法少女育成計画 restart"],
        "watch": True,
    },
    # 2026夏 unreleased carry-overs
    "天幕のジャードゥーガル": {
        "season": "2026夏",
        "titleCn": "穹庐下的魔女",
        "releaseDate": "2027-02-03",
        "aliases": ["天幕のジャードゥーガル"],
        "watch": True,
    },
    "BLEACH 千年血戦篇-禍進譚-": {
        "season": "2026夏",
        "titleCn": "死神 千年血战篇-祸进谭-",
        "releaseDate": "2027-03-24",
        "aliases": ["BLEACH 千年血戦篇 Ⅳ", "BLEACH 千年血戦篇 IV", "千年血戦篇-禍進譚-"],
        "watch": True,
    },
    # 2027冬 (New listings to track!)
    "ブレス": {
        "season": "2027冬",
        "titleCn": "祝福 BLESS",
        "releaseDate": "2027-01-27",
        "aliases": ["ブレス 第1巻", "ブレス 第2巻", "ブレス 1", "ブレス Blu-ray", "ブレス DVD", "アニメ ブレス"],
        "watch": True,
    },
    "BanG Dream! MyGO!!!!! // Ave Mujica": {
        "season": "2027冬",
        "titleCn": "BanG Dream! MyGO!!!!! // Ave Mujica",
        "aliases": ["MyGO!!!!! Ave Mujica", "Ave Mujica prima aurora"],
        "watch": True,
    },
    "ラブライブ！蓮ノ空女学院スクールアイドルクラブ【TVシリーズ】": {
        "season": "2027冬",
        "titleCn": "LoveLive！莲之空女学院学园偶像俱乐部",
        "aliases": ["蓮ノ空女学院スクールアイドルクラブ"],
        "watch": True,
    },
    "シャングリラ・フロンティア 3rd season": {
        "season": "2027冬",
        "titleCn": "香格里拉边境 第三季",
        "aliases": ["シャングリラ・フロンティア 3rd", "シャングリラ・フロンティア 第3期"],
        "watch": True,
    },
    "SAKAMOTO DAYS 第2期": {
        "season": "2027冬",
        "titleCn": "坂本日常 第二季",
        "aliases": ["SAKAMOTO DAYS 第2期", "SAKAMOTO DAYS Season2", "SAKAMOTO DAYS 2期"],
        "watch": True,
    },
    "マッシュル-MASHLE- 第3期": {
        "season": "2027冬",
        "titleCn": "物理魔法使马修 第三季",
        "aliases": ["マッシュル-MASHLE- 三魔対争", "マッシュル 第3期", "三魔対争神覚者最終試験編"],
        "watch": True,
    },
    "あかね噺 第2期": {
        "season": "2027冬",
        "titleCn": "落语朱音 第二季",
        "aliases": ["あかね噺 第2期", "あかね噺 Season2", "あかね噺 2期"],
        "watch": True,
    },
    "狼と香辛料-merchant meets the wise wolf- 第2期": {
        "season": "2027冬",
        "titleCn": "狼与香辛料 merchant meets the wise wolf 第二季",
        "aliases": ["狼と香辛料 MERCHANT MEETS THE WISE WOLF 第2期", "狼と香辛料 第2期", "狼と香辛料 Season2"],
        "watch": True,
    },
    "気になってる人が男じゃなかった": {
        "season": "2027冬",
        "titleCn": "在意的人不是他",
        "aliases": ["気になってる人が男じゃなかった"],
        "watch": True,
    },
    "黒岩メダカに私の可愛いが通じない Season2": {
        "season": "2027冬",
        "titleCn": "我的可爱对黑岩目高不管用 第二季",
        "aliases": ["黒岩メダカに私の可愛いが通じない Season2", "黒岩メダカに私の可愛いが通じない 第2期"],
        "watch": True,
    },
    "ワンパンマン 第3期【第2クール】": {
        "season": "2027冬",
        "titleCn": "一拳超人 第三季 第2季度",
        "aliases": ["ワンパンマン 第3期"],
        "watch": True,
    },
    "ザ・ファブル 第2期": {
        "season": "2027冬",
        "titleCn": "杀手寓言 第2期",
        "aliases": ["ザ・ファブル 第2期", "ザ・ファブル Season2"],
        "watch": True,
    },
    "世界最高の暗殺者、異世界貴族に転生する Season2": {
        "season": "2027冬",
        "titleCn": "世界顶尖的暗杀者转生为异世界贵族 Season2",
        "aliases": ["世界最高の暗殺者、異世界貴族に転生する Season2", "世界最高の暗殺者、異世界貴族に転生する 第2期"],
        "watch": True,
    },
    "ヒストリエ": {
        "season": "2027冬",
        "titleCn": "历史之眼",
        "aliases": ["ヒストリエ"],
        "watch": True,
    },
    "ジャイアントお嬢様": {
        "season": "2027冬",
        "titleCn": "巨大大小姐",
        "aliases": ["ジャイアントお嬢様"],
        "watch": True,
    },
    "ラーメン赤猫 第2期": {
        "season": "2027冬",
        "titleCn": "拉面赤猫 第2期",
        "aliases": ["ラーメン赤猫 第2期", "ラーメン赤猫 Season2"],
        "watch": True,
    },
    "真･侍伝 YAIBA 第2期": {
        "season": "2027冬",
        "titleCn": "真·侍传 YAIBA 第2期",
        "aliases": ["真・侍伝 YAIBA 第2期", "真･侍伝 YAIBA 第2期", "YAIBA かぐや編"],
        "watch": True,
    },
    "結界師の一輪華": {
        "season": "2027冬",
        "titleCn": "结界师的一轮华",
        "aliases": ["結界師の一輪華"],
        "watch": True,
    },
    "猫と竜 第2期": {
        "season": "2027冬",
        "titleCn": "猫与龙 第2期",
        "aliases": ["猫と竜 第2期", "猫と竜 Season2"],
        "watch": True,
    },
    "THE ONE PIECE": {
        "season": "2027冬",
        "titleCn": "THE ONE PIECE（新作重制）",
        "aliases": ["THE ONE PIECE"],
        "watch": True,
    },
}

# Upcoming / active pre-order Japanese theatrical anime releases (exclude >7d already-released films)
FILMS = [
    {
        "title": "機動戦士ガンダム 閃光のハサウェイ キルケーの魔女",
        "titleCn": "机动战士高达 闪光的哈萨维 喀耳刻的魔女",
        "workGroup": "机动战士高达 闪光的哈萨维 喀耳刻的魔女",
        "season": "2026-27剧场版",
        "releaseDate": "2027-01-27",
        "aliases": ["閃光のハサウェイ キルケーの魔女"],
    },
    {
        "title": "『最終楽章 響け！ユーフォニアム』後編",
        "titleCn": "最终乐章 吹响吧！上低音号 后篇",
        "workGroup": "最终乐章 吹响吧！上低音号 后篇",
        "season": "2026-27剧场版",
        "releaseDate": "2027-03-24",
        "aliases": ["最終楽章 響け！ユーフォニアム 後編", "最終楽章 響け!ユーフォニアム 後編"],
    },
    {
        "title": "劇場版「魔法科高校の劣等生 四葉継承編」",
        "titleCn": "剧场版 魔法科高校的劣等生 四叶继承篇",
        "workGroup": "剧场版 魔法科高校的劣等生 四叶继承篇",
        "season": "2026-27剧场版",
        "releaseDate": "2027-03-03",
        "aliases": ["魔法科高校の劣等生 四葉継承編"],
    },
    {
        "title": "映画名探偵プリキュア！不思議な庭と2人の秘密",
        "titleCn": "电影名侦探光之美少女！不可思议的庭院与两人的秘密",
        "workGroup": "电影名侦探光之美少女！不可思议的庭院与两人的秘密",
        "season": "2026-27剧场版",
        "releaseDate": "2027-01-27",
        "aliases": ["映画名探偵プリキュア", "名探偵プリキュア！不思議な庭と2人の秘密"],
    },
]


def main():
    s26 = parse_rows((KANSOU_DIR / "2026_summer.html").read_text("utf-8"))
    a26 = parse_rows((KANSOU_DIR / "2026_autumn.html").read_text("utf-8"))
    w27_raw = (KANSOU_DIR / "2027_winter.html").read_text("utf-8")
    idx_w = w27_raw.find("2027年 冬(1月～) 放送開始予定作品")
    idx_s = w27_raw.find("2027年 春(3月,4月～) 放送開始予定作品")
    if idx_w < 0 or idx_s <= idx_w:
        raise RuntimeError(f"Failed to locate 2027 winter/spring headings in 2027_winter.html (idx_w={idx_w}, idx_s={idx_s})")
    w27 = parse_rows(w27_raw[idx_w:idx_s])
    assert len(s26) >= 30 and len(a26) >= 30 and len(w27) >= 30, "Unexpectedly small kansou season parse"

    bdata_cn = load_bdata_cn_map()
    entries = []
    seen_entry_norms = set()
    cross_season_dups = []
    # Order matters for matching priority: 2027冬 -> 2026秋 -> 2026-27剧场版 -> 2026夏
    for season, rows in [("2027冬", w27), ("2026秋", a26), ("2026夏", s26)]:
        for r in rows:
            t = r["title"]
            # Skip obvious non-Japanese-TV-anime noise (e.g. LEGO ONE PIECE / live-action)
            if "【LEGO】" in t:
                continue
            nt = norm(clean_work_group(t))
            if nt in seen_entry_norms:
                cross_season_dups.append((t, season))
                continue
            seen_entry_norms.add(nt)
            cur = CURATED.get(t, {})
            # Also match by cleaned title if exact key not found
            if not cur:
                ct = clean_work_group(t)
                for ck, cv in CURATED.items():
                    if clean_work_group(ck) == ct:
                        cur = cv
                        break
            # Prefer verified Bangumi title (CURATED from api.bgm.tv -> local bangumi-data)
            bgm_cn = cur.get("titleCn") or bdata_cn.get(norm(t)) or bdata_cn.get(norm(clean_work_group(t))) or ""
            wg = bgm_cn or clean_work_group(t)
            keys = make_keys(t, cur.get("aliases"))
            entries.append(
                {
                    "title": t,
                    "titleCn": bgm_cn,
                    "workGroup": wg,
                    "season": season,
                    "officialUrl": r["officialUrl"],
                    "releaseDate": cur.get("releaseDate"),
                    "watch": bool(cur.get("watch")),
                    "keys": keys,
                }
            )

    # Ensure key curated titles not matching exact kansou spelling are present
    existing_norms = {norm(e["title"]) for e in entries}
    for t, cur in CURATED.items():
        if norm(t) not in existing_norms and not any(norm(t) in e["keys"] for e in entries):
            season = cur.get("season") or "2026秋"
            entries.append(
                {
                    "title": t,
                    "titleCn": cur.get("titleCn", ""),
                    "workGroup": cur.get("titleCn") or clean_work_group(t),
                    "season": season,
                    "officialUrl": "",
                    "releaseDate": cur.get("releaseDate"),
                    "watch": bool(cur.get("watch")),
                    "keys": make_keys(t, cur.get("aliases")),
                }
            )

    for f in FILMS:
        entries.append(
            {
                "title": f["title"],
                "titleCn": f["titleCn"],
                "workGroup": f["workGroup"],
                "season": f["season"],
                "officialUrl": "",
                "releaseDate": f.get("releaseDate"),
                "watch": True,
                "keys": make_keys(f["title"], f.get("aliases")),
            }
        )

    season_counts = {}
    for e in entries:
        season_counts[e["season"]] = season_counts.get(e["season"], 0) + 1
    season_counts["total"] = len(entries)

    empty_keys = [e["title"] for e in entries if not e["keys"]]
    key_owners = {}
    dup_keys = []
    for e in entries:
        for k in e["keys"]:
            if k in key_owners and key_owners[k] != e["title"]:
                dup_keys.append((k, key_owners[k], e["title"]))
            else:
                key_owners[k] = e["title"]
    assert not empty_keys, f"Whitelist has entries with empty keys: {empty_keys}"

    payload = {
        "schema": 1,
        "generatedAt": "2027-01-01",
        "sources": [
            "https://kansou.me/",
            "https://kansou.me/archive/2026_autumn.html",
            "https://kansou.me/archive/2026_summer.html",
        ],
        "counts": season_counts,
        "entries": entries,
    }

    text = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    OUT_TRACKER.write_text(text, encoding="utf-8")
    OUT_CLOUD.write_text(text, encoding="utf-8")
    print("Built anime_whitelist.json:", payload["counts"])
    if cross_season_dups:
        print("Deduplicated cross-season entries (kept newest season):", cross_season_dups)
    if dup_keys:
        print("Note: shared keys:", dup_keys[:10])


if __name__ == "__main__":
    main()
