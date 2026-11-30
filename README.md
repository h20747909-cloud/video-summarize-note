# video-to-notes-layered

把一个视频文件或视频链接，转成两份可交付的产物：

| 产物 | 内容 |
|---|---|
| `notes.md` | 结构化笔记：章节、要点、金句、行动项，每条带全局时间戳，章节内嵌精选关键画面 |
| `transcript.md` | 逐字稿：逐句带全局时间戳、来源标注（`[ASR]` / `[字幕]` / `[修正]`）、修订说明 |

写完后按**参考目录**（`references/taxonomy.json`）打上分类标签，归档到配置好的目录下对应的分类子目录。

**不翻译原视频、不改写视频内容、不生成视频本身。**

---

## 特点

- **全流程本地跑，不访问任何云端 API。** 语音转写走本地 [faster-whisper](https://github.com/SYSTRAN/faster-whisper)，不需要 API Key、端点或配额。
- **四层渐进式披露。** 主 agent 只读 L0/L1，子 agent 读自己的 L2 手册，确定性工作全在 L3 脚本里 —— 上下文不随视频长度爆炸。
- **按视频时长折算资源。** 切段、选图张数、看图预算都按时长算，不是一套固定条数。
- **为 1 核 / 3GB 的小服务器设计。** 转写、抽帧、OCR 共用一把 CPU 锁串行；候选帧存小图；场景检测只解关键帧。
- **首次启动自检 + 问你用哪个模型。** 探测机器资源给出建议，最终由你拍板。

## 目录结构

```
video-to-notes-layered/
├── SKILL.md                       L0  路由表 + 每步签名
├── functions/                     L1  8 个函数契约（主 agent 按需读）
├── references/                    L1/L2  配置、分类表、纠错策略、schema
├── sub-skills/segment-worker/     L2  子 agent 独占的执行手册（主 agent 永不读）
├── scripts/                       L3  26 个脚本 + 11 个测试
├── testcases/unit/                功能级回归用例
└── tools/                         日志与用例查看器
```

## 快速开始

```bash
# 0. 首次使用：体检 + 确认转写模型（第一次会问你用哪个模型）
node scripts/self_check.mjs
node scripts/self_check.mjs --model small      # 确认后写回配置，之后不再问

# 校验包完整性
node scripts/lint_skill.mjs .
node scripts/test_cases.mjs .
node --test scripts/*.test.mjs
```

### 依赖

| 依赖 | 说明 |
|---|---|
| Node.js 20+ | 必需 |
| ffmpeg / ffprobe | 必需（切片、抽帧） |
| tesseract | 必需，需 `chi_sim` + `eng` 语言包 |
| Python + faster-whisper | 必需，`pip install faster-whisper` |
| yt-dlp | 只有处理链接时才需要 |

模型要**提前下载**（`small` 约 460MB），服务器常常上不了 huggingface：

```bash
python -c "from faster_whisper import WhisperModel; WhisperModel('small')"   # 本地触发下载
# 再把 ~/.cache/huggingface 拷到服务器
```

## 用法

```
输入：本地视频路径 或 视频链接
输出：<视频名>/
  ├── notes.md              结构化笔记（带分类 front-matter）
  ├── transcript.md         逐字稿（带分类 front-matter）
  ├── assets/               入选图片
  ├── artifacts/            中间产物
  └── logs/runs/            运行日志

归档：<library_root>/<分类目录>/<视频名>/
```

B 站链接需要登录态才能拿到 1080P 和 CC 字幕轨（CC 字幕是双路纠错的第二路）：

```json
"download": {
  "cookies_file": "/path/to/cookies.txt",
  "cookies_from_browser": "chrome"
}
```

## 切段规则

| 视频时长 | 处理方式 |
|---|---|
| ≤ 50 分钟 | 直接处理，不切 |
| 50–60 分钟 | 直接处理（本地引擎无单次时长上限，拆开没收益） |
| > 60 分钟 | 每段 50 分钟，相邻段**重叠 1 分钟**；末段不足 20 分钟则并入上一段 |

例：80 分钟 → `0-50` / `49-80`；100 分钟 → 原始 `0-50`/`49-99`/`98-100`，末段并入 → `0-50` / `49-100`。

## 文档

- [完整说明与改进路线](docs/说明与改进.md) —— 架构、Token 账、效果指标、已知限制、路线图
- [优化方案](docs/优化方案.md) —— 效果 + Token 双向优化的 14 项方案与执行结果

## License

MIT
