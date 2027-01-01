# 日本动画历年碟片销量归档（Enban Uriage Archive）

> 收录 **4,343** 部作品卷均汇总、**34,461** 条分卷记录、**2,025** 张一手 Oricon 榜单（2011–2026 周榜、2009–2026 半年榜／年榜，以及 **2000-04 至 2022-01 全史 302 期 Newtype 月榜**）。
>
> - 在线主站：https://enbanuriage.top/
> - 2027 实时日亚动画 Pt 追踪站：https://enbanuriage.top/pt
> - 静态网页镜像（GitHub Pages）：https://haoxiongliu.github.io/enban-uriage-archive/
> - 纠错与反馈：https://github.com/haoxiongliu/enban-uriage-archive/issues/new

---

## 一、快速使用（零环境、双击即用）

无需安装 Python、Node 或任何数据库：

1. 直接到本仓库 **[Releases](https://github.com/haoxiongliu/enban-uriage-archive/releases)** 下载轻量离线包 `enban-archive-lite-2026.zip`（约 11 MB），或直接 `git clone` 本仓库；
2. 解压后**用浏览器直接双击打开 `index.html`**，即可本地离线秒搜全部作品、分卷、后发 BOX 与 2,025 张榜单；
3. 如需连 **2018–2026 壁吧周榜原图截图** 也离线查看，下载 Releases 中的完整离线包 `enban-archive-full-offline-2026.zip`（约 109 MB）即可；
4. 仅需 Excel 表格可直接下载 Releases 中的 `summary.zip` / `volumes.zip`，或直接读取本仓库 `data/` 目录下的 UTF-8 CSV。

---

## 二、动态搜索 API & 静态 JSON API（适合 QQ 机器人与脚本）

### 1. 实时动态 API（Cloudflare Workers，支持中文/日文/别名模糊速查）

无需拉取全量文件，直接按 URL 参数查询，免费走 Cloudflare 边缘节点（不消耗主站服务器带宽）：

- **按片名/简称搜销量（JSON）**：  
  `https://enban-api.enkanrec.workers.dev/search?q=芙莉莲`
- **QQ 群机器人纯文本速查（直接回复进群）**：  
  `https://enban-api.enkanrec.workers.dev/search?q=芙莉莲&format=text`
- **按年份 / 季度 / 分类查排行**：  
  `https://enban-api.enkanrec.workers.dev/rank?year=2026&cat=TV&limit=10&format=text`
- **按编号查单部作品**：  
  `https://enban-api.enkanrec.workers.dev/work/1676?format=text`

### 2. 静态 JSON API（GitHub Pages / jsDelivr）

本仓库同时提供原生 HTTPS + CORS 静态 JSON 文件，适合批量分析或离线缓存：

| 接口 | GitHub Pages 地址 | 说明 |
| --- | --- | --- |
| 元信息 | `https://haoxiongliu.github.io/enban-uriage-archive/api/meta.json` | 数据更新日期、总数与分类统计 |
| 全量速查表 | `https://haoxiongliu.github.io/enban-uriage-archive/api/summary.json` | 全 4,343 部作品紧凑 JSON（含中/日文名、先发/含后发/系列榜卷均、全年代/年度排名、核查状态与直达链接） |
| 全年代 TV TOP500 | `https://haoxiongliu.github.io/enban-uriage-archive/api/top500.json` | 全年代 TV 常规番先发＋后发卷均前 500 名 |
| 按年分片 | `https://haoxiongliu.github.io/enban-uriage-archive/api/by-year/2026.json` | 按年份拆分的极简 JSON（单年仅数 KB） |

> 若在国内访问 GitHub Pages 较慢，可将前缀替换为 jsDelivr CDN：`https://cdn.jsdelivr.net/gh/haoxiongliu/enban-uriage-archive@main/api/summary.json`。

---

## 三、目录结构与数据资源

```text
.
├── index.html                  # 单文件离线搜索引擎（含全部作品、分卷与 2,025 张榜单）
├── cloud/kv/                   # 全年代 TV TOP30 KV 封面（30 张 WebP）
├── api/                        # 面向脚本 / 机器人的静态 JSON API
│   ├── meta.json               # 统计摘要与接口列表
│   ├── summary.json            # 全 4,343 部作品紧凑速查索引
│   ├── top500.json             # 全年代 TV TOP500
│   └── by-year/<YYYY>.json     # 按年分片 JSON
├── data/                       # 开放结构化数据（UTF-8，可直接用 Excel / Python 分析或自行建库）
│   ├── 历年销量.csv            # 4,343 部作品卷均汇总（先发 / 含后发 / 计入系列榜 / 核查状态）
│   ├── 分卷明细.csv            # 18,806 条先发分卷初动、累计与榜单出处
│   ├── 后发版本.csv            # 800+ 条 BD-BOX / DVD-BOX / 再版增量与核查记录
│   ├── nt_monthly.json         # Newtype Oricon 实卖月榜全史（BD 2009-12~2022-01 146 期 + DVD 2000-04~2013-03 156 期）
│   └── 说明.txt                # 统计口径与字段说明
├── research/
│   ├── chart_archive.csv       # 全部 2,025 张周榜／半年榜／年榜／NT 月榜扁平明细表
│   ├── coverage_weekly.csv     # 2011–2026 周榜覆盖率统计表
│   └── audit_2026.csv          # 2026 年作品核算记录
└── pt/                         # 2027 实时日亚动画 Pt 追踪站开源代码（不含私有密钥与运行库）
    ├── pt.cjs / pt.html        # Pt 核心引擎（Sakura 平滑公式 + 动态自校准 + 实时看板）
    ├── calibrate_pt.cjs        # 基于 39,506 条一手 Oricon 周榜的年代系数代理拟合脚本
    ├── rakuten_storefront.cjs  # 乐天 Books 官方 API / 多店头信号同步脚本
    └── build_whitelist.py      # kansou.me + Bangumi 动画白名单构建脚本
```

---

## 四、核心统计与分类口径

- **六大正式分类（无「其他」杂项）**：
  - **TV**：单集 ≥ 20 分钟、≥ 6 集的常规番（TV 首播 ≥ 50%）
  - **短篇 TV**：单集 < 20 分钟的短篇 TV 动画
  - **TV 特番/短季**：单集 ≥ 20 分钟、仅 1–5 集的 TV 特别篇／电视电影／超短季
  - **剧场版 / OVA / WEB**
- **卷均与后发规则**：
  - 默认展示 **先发＋后发** 口径（可一键切换纯先发／是否计入年榜系列榜）；
  - BD 与 DVD 分别对有数据的先发卷取平均后相加并四舍五入；
  - 完整收录该 TV 正片的后发合集 BOX 全额计入对应 TV 季；
  - 同一商品不同一手来源以较高有效实卖数为准，不同榜期累计不重复相加，官方出货量不计入卷均。
- **榜单覆盖**：
  - **周榜**：2011–2026（2012–2026 连续 15 年零缺周满对，2018–2026 BD ≥ 20 / DVD ≥ 30 全满）；
  - **半年榜 / 年榜单卷**：2009–2026 共 61 张（含 2012 上半年完整日文原表与多期 you大樹 Top 50）；
  - **Newtype 月榜（オリコン調べ）**：BD `2009-12..2022-01`（146/146 创刊至停刊全满贯）＋ DVD `2000-04..2013-03`（156/156 创刊至停刊全满贯），合计 302 期 / 3,020 条实卖记录。

---

## 五、纠错与数据反馈

如发现作品归类、发售日、分卷销量、后发 BOX 遗漏或榜单抄录误差，欢迎直接在本仓库提交 **[GitHub Issue](https://github.com/haoxiongliu/enban-uriage-archive/issues/new)**：
- 在主站或离线页面展开任意作品后，直接点击右上角 **「纠错 ↗」** 即可自动带出作品名与直达链接。

---

## 六、资料出处与致谢

- 数据整理自名作之壁吧、まとめWiki、円盤少女ノエルちゃん、売りスレ麻雀部.log、mzzb-rank-bottle、ANN、iamZEON、AnimeTotalSales 及 Newtype 杂志（Internet Archive 公开归档）等公开记录。
- 作品中文译名与元数据参考 [bangumi-data](https://github.com/bangumi-data/bangumi-data)（CC BY 4.0）与 [Anime Offline Database](https://github.com/manami-project/anime-offline-database)（ODbL / DbCL）。
- 本仓库仅收录结构化公开统计数据与静态检索页面，不含原版杂志扫图文件或站点运维凭据。
