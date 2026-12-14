# 软件更新数据提取（规则化为主，LLM 对长尾兜底）

从软件官网 / 包注册表 / GitHub 提取「最新版本号 + 更新日志」。确定性规则优先（注册表 / 官方端点 / GitHub API / 启发式），LightGBM 筛选候选，61 维 LambdaRank（5-seed 集成） 页面内排序直接出结果，纯文字 LLM 仅对低置信（`margin < 1.0`）长尾做 Top-3 三选一兜底。

## 提取示例

![提取决策可视化示例](docs/assets/example-extraction.png)

> **Case A（高置信直出）**：Typora 下载页经 61 维 LambdaRank（5-seed 集成） 排序后 `margin = 1.55 ≥ 1.0`，跳过 LLM 直接返回 `v1.14.8`（常驻 Worker 热推理 ~60ms）。  
> **Case B（低 Margin Top-3 路由）**：Python 下载页同时存在维护分支与预发布版本，`margin = 0.15 < 1.0`，自动将排序前 3 名及紧邻上下文交给 LLM 精排，准确锁定最新稳定版 `v3.14.6`。

## 架构：确定性优先，逐级兜底

```mermaid
flowchart TD
    URL["输入目标 URL"] --> R1["① 包注册表（winget / Homebrew / Flathub）"]
    R1 -->|命中命名字段| OUT["输出 { version, changelog }"]
    R1 -->|未命中| R2["② GitHub API（release / tag） / ③ 官方 RSS · JSON 清单"]
    R2 -->|命中权威源| OUT
    R2 -->|未命中| L1["④ L1 静态 HTML：多 scope 候选收集 → LightGBM 过滤"]
    L1 --> RANK["61 维 LambdaRank（5-seed 集成） 页内排序（常驻 Python Worker）"]
    RANK -->|"margin ≥ 1.0（高置信）"| OUT
    RANK -->|"margin < 1.0（低置信长尾）"| LLM["⑤ Margin Top-3 路由：前 3 名 + 上下文 → LLM 三选一"]
    LLM -->|"NVIDIA 20s 超时自动切 ModelBest"| OUT
    L1 -->|"JS 渲染站 / 无有效候选"| L2["⑥ L2 Playwright 浏览器渲染（崩溃自动自愈）"]
    L2 --> RANK
```

**版本选择**（`LightGBM` 过滤 + 49 维 `LambdaRank` 排序）：
- 候选版本先经过滤模型排除垃圾（build / SVG / 时间戳），再由 61 维 LambdaRank（5-seed 集成） 模型在**页面内**综合排序直接输出 Top-1（不再做后置归族强覆写，避免开发版/跨主版本污染；`selectVersionByFamily` 仅在无 Python/模型时作降级兜底）。
- 61 维特征由 `src/rank-features.ts` 统一构造（训练与线上共用）：包含 40 维基础结构特征、**6 维泛化归族特征**、**12 维页内相对排名与发布状态特征**（页内位置/频次/概率相对排名、`prerelease_ctx`/`stable_ctx`、下载链接/标题/结构化最新标记），以及 **3 维脱敏 `<VER>`/`<PROD>` TF-IDF 上下文特征**。
- 推理通过常驻 Python Worker（`scripts/lgb_predict.py --worker`，NDJSON 协议）执行，模型常驻内存，热推理耗时降至几十毫秒级。
- 训练数据采用 **192 个人工精标页 + 1,882 个清洗后 Homebrew 银标页**（剔除 92 个单候选零梯度页与 29 个高置信滞后错标页），5-seed LambdaRank 集成在 192 个人工精标页 5 折 OOF 上达到 **Prod Top-1 88.0%（169/192）**、**Strict Top-1 84.4%（162/192）**、**Top-3 93.2%**、**MRR 0.8945**。

**LLM 兜底（Margin Top-3 路由）**：当 `rank margin < 1.0`（模型在前几名间摇摆）且已知产品名时，只把排序前 3 名候选及其紧邻上下文按序交给纯文字 LLM 做三选一。使用 NVIDIA `google/diffusiongemma-26b-a4b-it` 多 key 轮询（单次超时 20s），一次不通（429/错误/超时）立刻切 modelbest `MiniCPM-V-4.6-1B`，支持仅配置 `MODELBEST_KEY` 单独运行，并行 12。key 从 gitignored 文件 / env 读取，不提交。

**更新日志**（版本锚定 + Trafilatura）：用已知版本号定位，`Trafilatura` 整页提取正文转 Markdown。覆盖 GitHub release body、RSS、纯文本（nginx CHANGES）、列表跟随（postgresql）、博客（python/gimp）、JS 渲染（obsidian）。

设计文档见 [`docs/three-tier-extractor.md`](docs/three-tier-extractor.md)。

## 模块

```
src/
├── registries.ts       包注册表：winget manifest / brew / flathub
├── version-extract.ts  版本号提取：启发式 + 版本序列检测 + 置信度
├── rank-features.ts    共享排序特征模块：58 维结构/归族/页内相对特征 + ctx_text（训练与线上共用）
├── lgb-score.ts        常驻 Python Worker + LightGBM 过滤/61 维 5-seed 集成排序 + Margin Top-3 路由 + 归族兜底
├── llm.ts              LLM 兜底：NVIDIA diffusiongemma 多 key + modelbest 回退，支持 Top-3 精排
├── url-guard.ts        URL 安全校验与 SSRF 防护（拦截私网/IPv6 映射/整数与八进制 IP）
├── server.ts           HTTP API：并发控制 + inFlight 请求去重 + 短 TTL 缓存 + 审计查询
├── audit.ts            请求级审计：决策过程（页面/候选/rank/LLM/最终）落 SQLite
├── changelog.ts        更新日志提取：GitHub / RSS / 纯文本 / 列表跟随 / 质量门控
├── changelog-lgb.ts    changelog 页主路径：Trafilatura 清洗 + 版本选择
├── sources.ts          更新源识别
├── pipeline.ts         高层管道：注册表 → HTML → LGB → LLM → 浏览器渲染 → 日志
├── crawler.ts          抓取层：UA 轮换 + TLS 指纹 + 重试 + 磁盘缓存 + Playwright 自愈渲染
└── types.ts            共享类型
```

## 审计（可查询的决策记录）

每次提取把决策过程落 SQLite（`data/audit.db`，Node 内置 `node:sqlite`，零依赖）：页面 HTML、候选 + 上下文（与训练集同源）、rank seed/margin、LLM 是否触发及答案、最终版本/置信度/来源。重复提取同 URL 覆盖，候选/上下文入库。

```bash
# 查询（node:sqlite）
node -e "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync('data/audit.db');
d.prepare('SELECT url,finalVersion,llmTriggered,llmAnswer FROM extractions WHERE llmTriggered=1').all()"
```

环境变量：`AUDIT_DB`（默认 `data/audit.db`，空串关闭）。后续 API 可直接查：某 URL 完整决策 / LLM 答错的页 / 候选里出现过某版本的页。

## 核心思想

1. **真实版本号会反复出现** —— 标题、meta、下载链接、正文多处；垃圾版本（JS 资产/构建号）只出现一次、不在下载链接里。
2. **归族作为特征，而非硬覆写** —— 把同路径、同标签、同前缀、跨主版本延续等归族信号直接喂给 61 维 LambdaRank（5-seed 集成） 模型综合判断，避免后置“取族内最大”把稳定版覆盖成开发版或跨主版本污染。
3. **LLM 只救低 Margin 长尾** —— 仅当 `margin < 1.0` 时把排序 Top-3 候选及紧邻上下文交给 LLM 做三选一，省 Token 且防止模型凭空编造版本号。
4. **每次提取都带置信度** —— 高置信（`margin ≥ 1.0`）本地毫秒级直出；低置信升级 LLM / 浏览器。
5. **注册表/结构化源优先** —— 主流软件根本不走 HTML 猜测。

## 使用

```bash
npm install
npx playwright install chromium      # 首次（JS 渲染兜底）
python -m pip install trafilatura     # changelog 正文清洗

# 自动化回归测试（SSRF 防护 + 61 维特征对齐 + 常驻 Worker + 核心页面验证）
npm test

# 单 URL：获取版本号 + 最新日志
npx tsx scripts/probe.ts <url>       # 或 npm run probe -- <url>

# 重训 61 维 5-seed 集成排序模型（data/human-with-ctx.jsonl + data/silver-with-ctx.jsonl）
python3 scripts/train3_lgb.py

# 基准测试（80 例真值语料，并行 12，含 LLM 准确性报告）
BENCH_CACHE_DIR=.bench-cache npm run bench:cases

# 700 训练集 changelog 批量评估
npx tsx scripts/eval-changelog-700.ts
```

单入口 `extractFromUrl(url)` 一次返回 `{ version, changelog }`：
```ts
import { extractFromUrl } from './src/pipeline';
const out = await extractFromUrl('https://www.python.org/news/', { token: '' });
out.version    // { version: 'v3.14.6', source, confidence }
out.changelog  // { version: 'v3.14.6', content: '...', date }
```

## HTTP API / Docker 部署

常驻 HTTP API，发送网址后可选择只返回版本号、只返回日志，或同时返回两者。服务复用常驻 Playwright 浏览器实例（崩溃自动重建）与常驻 Python 推理 Worker，并对相同请求做 `inFlight` 并发去重与短 TTL 缓存。

```bash
# 本地运行
npm run serve

# Docker 构建与启动
docker build -t version-extractor .
docker run --rm -p 3000:3000 version-extractor
```

### `POST /extract`

请求体：

```json
{ "url": "https://www.python.org/downloads/", "fields": ["version", "changelog"] }
```

`fields` 可选 `version` / `changelog`；不传默认全部。返回：

```json
{
  "url": "https://www.python.org/downloads/",
  "elapsedMs": 1200,
  "version": { "version": "v3.14.6", "source": "official-endpoint", "confidence": "high" },
  "changelog": null
}
```

`GET /health` 返回服务状态，`GET /audit` 查询审计记录。环境变量：`PORT`（3000）、`MAX_CONCURRENT`（2）、`EXTRACT_TIMEOUT_MS`（90000）、`EXTRACT_CACHE_TTL_MS`（300000，即 5 分钟，设 0 关闭）、`GITHUB_TOKEN`、`AUDIT_DB`、`NVIDIA_KEYS` / `MODELBEST_KEY`（LLM key，也可放 gitignored 文件）。对外暴露应在反向代理层加鉴权限流；服务拒绝本机/私网及 IPv6 映射/整数/八进制 IP 等 SSRF 目标。

Docker 镜像构建需 Node 22+（Playwright noble 镜像锁 Node 22，`node:sqlite` 需 `NODE_OPTIONS=--experimental-sqlite`，Dockerfile 已配置）。CI（`.github/workflows/container.yml`）推送 `master` / `deploy/docker-api` 自动构建发布到 GHCR。

## 基准

`benchmark/cases.json` 维护**验证过的真值语料**（80 例，`vX` 前缀匹配）：
- `expectedVersion`：期望版本（前缀匹配，如 `v24` 匹配 `v24.18.1`）；空串 = 期望提取不到
- `registryKey`：可选结构化源（如 `winget:7zip.7zip` / `brew:node`）
- `expectChangelog`：期望能提取到更新日志

输出每例判定 + 置信度 + 📦(注册表)/🖥️(浏览器) 来源标记 + 汇总准确率，以及 **LLM 兜底判定段**（咨询多少例、答对/答错/无答案各多少，逐例列出）。磁盘缓存 `.bench-cache/` 让改模型重跑不用重新抓页。

## 已知边界（诚实记录）

- **依赖/组件版本压过产品**：页面出现 Chromium/Electron/其他库的更高版本或同时展示稳定版/开发版时，rank 可能选错；低 margin（`< 1.0`）会触发 Top-3 LLM 精排，但极少数高 margin 自信选错页仍不会触发 LLM。
- 深 JS 渲染站、SPA 站版本常藏在接口/运行时态里 → 由 L2 网络拦截解决；个别站（如 Chrome release-notes 镜像）即使渲染也难提取。
- changelog 页若版本号只在 JS 接口/下载文件名里（如 notion），需 L2 浏览器 + 下载文件名提取。
- 非 GitHub/无 RSS 的长尾站日志提取仍是弱环节（浏览器渲染慢、Trafilatura 依赖 Python）。

## License

[GNU General Public License v3.0](LICENSE) — 自由软件，允许再分发与修改，但衍生作品必须同样以 GPL 发布。

Copyright (C) 2026 kisrea-team
