# Transcript Schema

逐字稿相关文件的字段定义。时间轴约定：**所有时间戳一律是视频全局时间（秒）**，段内偏移已在 ASR 阶段加过，任何下游不要再做偏移换算。

## part-NN.asr.json —— 脚本产出，模型不写

本地 faster-whisper 的输出。时间戳在写盘前已加过 `--offset`，是视频全局时间。

```json
{
  "source": "asr",
  "engine": "faster-whisper",
  "model": "large-v3",
  "device": "cuda",
  "compute_type": "float16",
  "audio": "artifacts/cut/part-01.wav",
  "offset": 390.0,
  "duration": 420.5,
  "language": "zh",
  "n_speakers": null,
  "duration_ms": 128000,
  "segments": [
    { "index": 0, "start": 390.1, "end": 393.4, "speaker": null, "text": "...", "source": "asr" }
  ]
}
```

| Field | 说明 |
|---|---|
| `engine` | 恒为 `faster-whisper`。本地引擎，不联网。 |
| `device` / `compute_type` | 实际用的后端。GPU 起不来时是 `cpu` / `int8`。 |
| `speaker` | 恒为 `null` —— 本地引擎不做说话人分离。 |
| `n_speakers` | 恒为 `null`，同上。 |
| `language` | 自动识别或 `--language` 指定的语种。 |

## part-NN.transcript.json —— 模型产出，逐段定稿

与 `part-NN.asr.json` 同构，`segments` 数组被模型修正过：

| Field | Type | 说明 |
|---|---|---|
| `index` | number | 段内序号。 |
| `start` | number | 全局起始秒。 |
| `end` | number | 全局结束秒。 |
| `speaker` | string\|null | 说话人标签。 |
| `text` | string | 修正后的文本。 |
| `source` | string | `asr` / `subtitle` / `merged` / `corrected`。 |
| `note` | string | 可选。修订原因，写给人看的。 |

`source` 取值含义：

- `asr` —— 语音识别原样，未做修改
- `subtitle` —— 内嵌字幕轨版本
- `merged` —— 双路比对后一致，直接采用
- `corrected` —— 双路有冲突，依据视频主题修正过

## transcript.json —— 脚本产出，完整逐字稿

```json
{
  "source": "artifacts/source/video.mp4",
  "duration": 2400.0,
  "part_count": 6,
  "overlap_seconds": 30,
  "degraded_parts": [],
  "sections": [
    {
      "id": "sec-01",
      "title": "谁在为低工资买单",
      "start": 0.0,
      "end": 142.5,
      "paragraphs": [{ "text": "...", "t": 12.0 }],
      "quotes": [], "tables": [], "images": [], "emphasis": [], "gaps": []
    }
  ],
  "segments": [ { "start": 0.0, "end": 3.2, "speaker": "S1", "text": "...", "source": "merged" } ],
  "boundaries": [
    { "between": ["part-01", "part-02"], "at": 421.0, "left_tail": "...", "right_head": "...", "needs_join": true }
  ]
}
```

`boundaries[].needs_join=true` 表示切分把一句话切断了，需要修复。

**注意**：`needs_join` 只是「这里可能被切断了」的提示，**不等于**那里缺了内容。真正的缺料只有子 agent 在 `sections[].gaps` 里明确写出来的才会渲染成「转写断点」。

## part-NN.summary.json —— 模型产出，回执用

段级回执。**v2 结构**：小节由子 agent 切（它手握本段逐字稿，最知道话题在哪转），脚本把内容按 `t` 归到小节里。

```json
{
  "part_id": "part-01",
  "status": "ok",
  "correction_mode": "asr_only",
  "sections": [
    {
      "title": "谁在为低工资买单",
      "start": 0.0,
      "end": 142.5,
      "paragraphs": [{ "text": "这一段在讲什么（2-4 句）", "t": 12.0 }],
      "lists": [{ "ordered": false, "items": [{ "text": "并列要点", "t": 30.0 }] }],
      "tables": [{ "caption": "对比表", "headers": ["A", "B"], "rows": [["x", "y"]], "t": 40.0 }],
      "quotes": [{ "text": "原文摘句", "t": 50.0 }],
      "emphasis": [{ "text": "值得加粗的整句原文", "t": 60.0 }],
      "gaps": [{ "at": 80.0, "note": "这里没转写出内容" }],
      "images": [{ "file": "assets/f_0003_06m12s.png", "t": 90.0, "caption": "画面说明" }]
    }
  ],
  "details": [{ "kind": "command", "text": "npm start", "t": 123.4, "note": "启动项目的命令" }],
  "timeline": [{ "time": "1914.1.5", "name": "福特五美元日薪", "meaning": "离职率从 370% 降到 16%" }],
  "claims": [{ "text": "低工资≠低成本", "t": 130.0 }]
}
```

| 字段 | 说明 |
|---|---|
| `sections[].title` | 小节标题，说清这一节在讲什么。 |
| `sections[].start` / `end` | 小节的全局起止秒。**要覆盖本节所有内容**，不要留空档。 |
| `sections[].paragraphs` | 小节的叙述段落（成文，不是 bullet）。每段带 `t`（该段第一句话的时间）。 |
| `sections[].lists` | 需要列举时才写（如「三个底线」）。 |
| `sections[].tables` | 有可比数据时才写（对照表、对比表）。**数字必须来自逐字稿**。 |
| `sections[].quotes` | 原文摘句，`text` 必须能在逐字稿里逐字找到。 |
| `sections[].emphasis` | 值得加粗的整句原文，同样必须逐字可找。 |
| `sections[].gaps` | **确认**缺料的位置。静默、标点都不能证明缺料 —— 只有你明确知道那里没转写出来才写。 |
| `sections[].images` | 入选图片，`file` 用相对 `work_dir` 的路径。 |
| `timeline` | 全篇级的人物/事件时间线，汇进「关键人物/事件速查表」附表。 |
| `claims` | 全篇级的核心论点，汇进「视频核心论点」附表。 |

`correction_mode` 说明这一段的纠错是**双路**还是**单路**：

| 值 | 含义 |
|---|---|
| `dual_path` | 有内嵌字幕轨，做了字幕轨 vs ASR 的双路比对。 |
| `asr_only` | 没有字幕轨，只有本地转写 + 低置信片段重转。 |

缺省视为 `asr_only`。这个字段让「哪几段没有双路保障」在产物里看得见 —— 拼接脚本会把它汇总进 `transcript.json` 的 `correction_modes`，逐字稿顶部也会标注。

`details[].kind` 取值：`command` / `filename` / `path` / `tool` / `plugin` / `number` / `term` / `other`。
只收逐字稿里真实出现的执行细节（命令、文件名、路径、插件名、具体数字与限制值），不推测、不重复段落已概括的内容。

主 agent 只读这份文件的字段，不读逐字稿正文。**`details` 是主 agent 唯一能拿到执行细节的通道** —— 漏写它，主 agent 的笔记就会丢掉命令名、文件名这类信息。

### 旧格式（v1）兼容

老版本是**平铺**的：`summary` + 顶层 `keypoints[]` / `details[]` / `quotes[]` / `images[]`，没有 `sections[]`。

- 脚本仍能读这种格式：`compose_sections.mjs` 会按静音候选切点兜底落位。
- 新跑的视频一律写 v2 结构；老归档不需要回填。

### 改前 / 改后

| 字段 | 改前 | 改后 |
|---|---|---|
| `keypoints` | `["要点1", "要点2"]` | `sections[].paragraphs` / `sections[].lists`，每项带 `t` |
| `quotes` | 顶层数组 | `sections[].quotes`，按小节归属 |
| `details[]` | `{ "kind": "command", "text": "npm start", "note": "..." }` | `{ "kind": "command", "text": "npm start", "t": 123.4, "note": "..." }` |

`t` 一律是**视频全局秒**（与逐字稿同一条时间轴），不是段内相对时间。

为什么要改：笔记 schema 要求每条要点都带 `t`。子 agent 本来就手握本段逐字稿，写 `t` 是零成本的；主 agent 拿到 `t` 就能按时间机械落位，既不用回查逐字稿找位置，也不用编时间戳。

## part-NN.images.json —— 模型产出，选图提议

```json
{
  "part_id": "part-01",
  "selected": [
    { "frame_index": 12, "t": 372.5, "global_t": 762.5, "file": "assets/f_0012_06m12s.png", "caption": "画面说明", "reason": "PPT 三层结构图，信息密度高" }
  ]
}
```

`global_t` = `t` + 段起始偏移。`file` 指向从原视频重抽的全分辨率帧。
