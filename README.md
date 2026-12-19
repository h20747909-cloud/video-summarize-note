# video-summarize-note

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-5FA04E.svg)](package.json)
[![Local](https://img.shields.io/badge/%E8%BD%AC%E5%86%99-%E5%85%A8%E6%9C%AC%E5%9C%B0-8A2BE2.svg)](references/pipeline-config.json)
[![Tests](https://img.shields.io/badge/tests-248%20passing-22A06B.svg)](scripts/)

> **把视频变成你知识库里的一条条目。**

大多数视频总结工具给你一段文字，看完就扔了。这个 Skill 做两件事：

1. **帮你用更短的时间看完一个视频** —— 成稿级总结稿 + 带时间戳的文字稿 + 关键画面，每一段都能回溯到原视频的第几秒。
2. **最终帮你把看过的视频变成一个知识库** —— 每个视频处理完自动分类、打标签、记出处、归档到对应目录。视频越多，库越厚。

---

## 为什么不是一个普通的视频总结工具

|  | 普通视频总结工具 | video-summarize-note |
|---|---|---|
| **产出** | 一段文字摘要，读完就没了 | **成稿级总结稿**（多级编号章节 / 成段正文 / 对比表格 / 引用块 / 附表）+ **带时间戳的文字稿** + **关键画面**，每段都能跳回原视频那一秒 |
| **生命周期** | 用完即弃 | 自动归档进分类目录、写好 front-matter、记下来源 → **攒成一个能用的知识库** |
| **隐私** | 视频上传到别人的服务器 | **全流程本地跑**（faster-whisper + ffmpeg），**视频不出你的机器**，不需要任何 API Key |
| **可复现** | 每次结果都不一样 | Step 0–8 固定流水线 + 参数集中在配置文件 + 248 个单元测试，**同参数同结果** |
| **纠错** | 不提 | 没有字幕轨时，用识别置信度找出听不清的片段，带术语表热词二次重转；低置信片段会被标出来而不是混过去 |
| **规模** | 长视频容易崩 | 超过 60 分钟自动切段（每段 50 分钟、重叠 1 分钟），并行处理后拼回一条完整时间轴 |

---

## 你的知识库长什么样

处理完的每个视频，会变成归档目录里的一条**带元信息的知识条目**：

```
我的知识库/
├── AI与大模型/
│   └── 大模型应用架构设计/
│       ├── notes.md          ← 总结稿（front-matter 里带分类/标签/来源/时长）
│       ├── transcript.md     ← 文字稿（同样带 front-matter）
│       ├── assets/           ← 入选的关键画面
│       └── meta.json         ← 机读元信息（分类得分、置信度、原始路径）
├── 软件工程/
│   └── ...
└── 商业与职场/
    └── ...
```

每条笔记的头部都是结构化的，检索和二次加工都能直接用：

```yaml
---
title: 大模型应用架构设计
category: AI 与大模型
category_id: ai
tags: [AI 与大模型, 大模型, 提示词, Prompt]
source: "https://www.bilibili.com/video/BV13f12zEERX"
duration: 3120.5
generated_at: "2026-11-30T13:00:40.679Z"
archived_to: "我的知识库/AI与大模型/大模型应用架构设计"
---
```

**分类不是拍脑袋定的** —— 按标题、小节标题、正文里的关键词加权计分（权重 3 / 2 / 1），低于阈值落到「未分类」。规则表在 `references/taxonomy.json`，改它就能改你的库的分类体系。

**而且库有索引。** 每次归档完自动生成总览页和每个分类一页：

```bash
node scripts/library_index.mjs --root <知识库根目录>
```

```markdown
# 知识库索引

> 共 128 条，8 个分类 · 生成于 2026-11-30T15:32:03.324Z

| 分类 | 条目数 | 总时长 |
|---|---:|---:|
| [AI 与大模型](AI与大模型/index.md) | 34 | 28:41:12 |
| [软件工程](软件工程/index.md) | 21 | 14:02:55 |

## AI 与大模型

- [大模型应用架构设计](AI与大模型/大模型应用架构设计/notes.md) — ⏱ 52:00 · #大模型 #Prompt · [来源](https://www.bilibili.com/video/BV...)
```

没有索引的话，视频一多就只是一堆文件夹；有了它，「我以前看过讲 XX 的那个视频吗」才有答案。

---

## 快速开始

```bash
git clone https://github.com/h20747909-cloud/video-summarize-note.git
cd video-summarize-note

# 1. 体检：检查 ffmpeg / tesseract / faster-whisper、路径隔离与登录态，并探测真实算力
node scripts/self_check.mjs

# 2. 首次运行会一次性对齐 6 项配置（模型 / 算力预设 / 工作区与知识库目录 / Cookies / 交付与飞书）
node scripts/self_check.mjs \
  --model small --profile local-full \
  --work-root ~/videos --library-root ~/Documents/视频笔记库 \
  --cookies-file none --targets local-markdown,archive-library \
  --complete-onboarding
```

`self_check` 会顺手告诉你这台机器能跑哪个后端（GPU / CPU）、哪些模型已经缓存好了。**确认过一次之后不会再问。**

安装依赖：

```bash
# 系统依赖
brew install ffmpeg tesseract          # macOS
sudo apt install ffmpeg tesseract-ocr tesseract-ocr-chi-sim   # Debian/Ubuntu

# 转写引擎
pip install faster-whisper==1.2.1 av==13.1.0 yt-dlp
```

> 模型需要**提前下载**（`small` 约 460MB）。服务器上不了 huggingface 的话，在本地触发一次下载再把 `~/.cache/huggingface` 拷过去。

---

## 它是怎么工作的

```
Step 0   self_check               体检 + 确认转写模型
Step 1   resolve_source           本地文件 或 链接（yt-dlp）
Step 2   plan_segments             ≤50min 直切 / >60min 按 50min 切、重叠 1min
Step 2.5 select_execution_mode    按宿主能力与算力预设选 subagent / serial-batch / single-pass
Step 3   process_segment           并行派子 agent：转写 → 纠错 → 选图 → 切小节写成段落
Step 4   stitch_transcript         重叠去重 + 小节合并 + 成段 → 可读文字稿
Step 5   compose_notes             骨架落位 → 主 agent 把小节编成章并起标题
Step 6   verify_and_export         一致性校验 + 效果度量
Step 7   deliver_output            按出口交付（本地 Markdown / 摘要卡片 / 分类归档进知识库）
Step 8   publish_to_feishu         飞书环境可选：发云文档并回写链接
```

设计上有两条硬规矩：

- **主 agent 不读逐字稿正文。** 子 agent 读完自己那段的原文，交回小节、段落、表格、引用这些成品内容。主 agent 只看小节标题与时间范围，负责编章、起标题。这样上下文不会随视频长度爆炸。
- **确定性工作全在脚本里。** 切段、落位、算分、打标签、渲染 —— 模型只负责它该负责的判断。

**长任务可以放后台跑。** 转写、抽帧在 4 核机器上也要几十分钟，不必占着一个对话回合等：

```bash
# 起一个后台作业：下载 → 探测 → 切段 → 切片 → 转写链 → 抽帧 / OCR 全在后台跑
node scripts/job_runner.mjs start --source "<链接或本地路径>" --profile local-lite

# 跑到「等模型写作」就停：每段提示词在 artifacts/writing/，状态在 artifacts/job.json
node scripts/job_runner.mjs status
# 模型（或你配的 writer_cmd 钩子）写完产物后续跑：缝合 → 成稿 → 校验 → 交付
node scripts/job_runner.mjs resume <作业目录>
```

后台进程停在模型写作边界，把要写的文件与提示词摆好；事后 `resume` 续跑，已完成的转写与抽帧不重算。状态、阶段与断点都落盘在 `artifacts/job.json`，日志在 `logs/job.log`。

---

## 关键能力

**两份成稿，不是两份流水账** —— `notes.md` 是能直接读的总结稿：章 → 小节的多级编号（一、/ 1.1 / 1.1.1），正文是成段散文、对比表格、引用块与关键画面，结尾附「人物事件速查表」「核心论点」两张表；`transcript.md` 是可读的逐字稿：按话题分节（标题带时间范围），句子拼成段落，关键句加粗、金句独立成引用块，每段标出可回溯的时间戳。

**内容可验证** —— 金句必须能在逐字稿里逐字搜到（`verify_notes` 会验）；表格每行列数必须与表头一致；段落按短语级落地率核对，编出来的内容会被抓出来。

**小节切分有据可依** —— 子 agent 手握自己那段的原文，按话题切换切小节并起名；切完的边界带上时间范围，主 agent 拿到的就是一份能直接编章的目录，不用凭空分章。

**正文按可落地的方式写** —— 段落不是从零编的，是基于原文重写的：校验器按「连续匹配段覆盖」核对段落与原文的重合度，改写用词不算落地，成串出现的原文用词才算 —— 幻觉的段落拿不到长匹配段。

**关键画面** —— 场景切换检测 + 固定间隔兜底，拼成 contact sheet 让模型看图挑帧，选中的回到原视频重抽全分辨率。图片数量按**视频时长折算**，不是固定条数（长视频自动多配）。

**纠错有第二路** —— 有内嵌字幕轨时走字幕轨 vs ASR 双路比对；没有时，用识别置信度标出听不清的片段，带术语表热词和温度回退二次重转。产物里会标明这一段是双路还是单路。

**细节不丢** —— 命令名、文件名、具体数字这类「执行细节」有专门通道传递，并且被硬校验：某段没交细节直接报错，不会静默丢掉。

**归档 + 索引** —— 分类、打标签、记出处、落盘，然后刷新知识库索引（总览页 + 每个分类一页）。视频多了也不乱。

**为小服务器设计** —— 1 核 / 3GB 也能跑：转写、抽帧、OCR 共用一把 CPU 锁串行，候选帧存小图，场景检测只解关键帧（实测 3 分钟 1080p：25.9 秒 → 0.46 秒）。

---

## 配置

所有可调参数集中在 **`references/pipeline-config.json`**（单一真源，脚本自动读取）：

| 段 | 管什么 |
|---|---|
| `whisper` | 转写模型、后端（GPU/CPU）、计算精度、低置信阈值、重转参数、**模型选项表** |
| `segmentation` | 切段规则：直切上限、切段下限、段长、重叠、尾段合并阈值 |
| `selection` | 选图密度（按时长折算，不是固定条数） |
| `frames` | 抽帧间隔、候选帧上限、小图宽度、是否只解关键帧 |
| `sections` | 章节候选切点的静音阈值与时长上限 |
| `taxonomy`（`references/taxonomy.json`） | 你的分类体系：分类名、目录名、关键词 |
| `library` | 知识库根目录、分类归档行为 |
| `download` | yt-dlp 参数：UA、清晰度、**登录态 cookie** |
| `background` | 后台作业：写作钩子 `writer_cmd` 与 `logs` 默认回看行数 |

归档根目录第一次用时会问你；不想配也可以让它用默认目录，之后写回配置不再问。

---

## 支持的输入

- **本地视频文件** —— 直接处理
- **视频链接** —— 通过 yt-dlp 下载（B 站、YouTube 等它支持的站点）

**B 站需要登录态才能拿到完整素材**：无 cookie 时最高只能下 720P（1080P 要大会员），也拿不到 CC 字幕轨 —— 而 CC 字幕正是双路纠错的第二路。配上就都有了：

```json
"download": {
  "cookies_file": "/path/to/cookies.txt",
  "cookies_from_browser": "chrome"
}
```

---

## 文档

- [完整说明与改进路线](docs/说明与改进.md) —— 架构、Token 账、效果指标、已知限制
- [优化方案](docs/优化方案.md) —— 效果 + Token 双向优化的 14 项方案与执行结果

## 发布到飞书

飞书发布能力已直接内置（原 `lark-note-publish` 已合并至 `scripts/feishu/` 与 `references/feishu/`），无需额外安装配套 skill

把归档好的笔记发成飞书云文档，并把飞书链接回写进本地知识库（索引条目会多一个 `[飞书](...)` 链接）。

```bash
node scripts/feishu/publish.mjs --archive-dir "<归档目录>" --dry-run   # 先看计划
node scripts/feishu/publish.mjs --archive-dir "<归档目录>"             # 真发布
```

非飞书环境且未启用 `feishu-doc` 时，流水线不会读取任何飞书契约或参考文档，全流程纯本地运行。

## Roadmap

- [ ] 跨库全文检索（逐字稿 + 笔记内容）
- [ ] 说话人分离（本地引擎目前恒为 `null`）
- [ ] 增量处理：按内容指纹缓存，重跑只做变化的部分
- [x] 导出格式：飞书文档（见上方「发布到飞书」）
- [ ] 更多导出格式：Obsidian / HTML

## License

MIT

---

<details>
<summary>skill 包名说明</summary>

仓库名是 `video-summarize-note`；skill 包内的 `SKILL.md` 里 `name` 仍是 `video-to-notes-layered`（改名会影响已安装路径）。两者指的是同一套东西。

</details>
