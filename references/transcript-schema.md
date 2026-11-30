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
  "segments": [ { "start": 0.0, "end": 3.2, "speaker": "S1", "text": "...", "source": "merged" } ],
  "boundaries": [
    { "between": ["part-01", "part-02"], "at": 421.0, "left_tail": "...", "right_head": "...", "needs_join": true }
  ]
}
```

`boundaries[].needs_join=true` 表示切分把一句话切断了，需要修复。

## part-NN.summary.json —— 模型产出，回执用

```json
{
  "part_id": "part-01",
  "status": "ok",
  "correction_mode": "asr_only",
  "summary": "本段 150-300 字概述",
  "keypoints": [
    { "text": "要点1", "t": 123.4 },
    { "text": "要点2", "t": 205.8 }
  ],
  "details": [
    { "kind": "command", "text": "npm start", "t": 123.4, "note": "启动项目的命令" },
    { "kind": "filename", "text": "AGENTS.md", "t": 205.8, "note": "项目说明书文件" }
  ],
  "quotes": [{ "text": "原文摘句", "t": 123.4 }],
  "images": [{ "file": "assets/f_0003_06m12s.png", "t": 123.4, "caption": "画面说明" }],
  "notes": ""
}
```

`correction_mode` 说明这一段的纠错是**双路**还是**单路**：

| 值 | 含义 |
|---|---|
| `dual_path` | 有内嵌字幕轨，做了字幕轨 vs ASR 的双路比对。 |
| `asr_only` | 没有字幕轨，只有本地转写 + 低置信片段重转。 |

缺省视为 `asr_only`。这个字段让「哪几段没有双路保障」在产物里看得见 —— 拼接脚本会把它汇总进 `transcript.json` 的 `correction_modes`，逐字稿顶部也会标注。

`details[].kind` 取值：`command` / `filename` / `path` / `tool` / `plugin` / `number` / `term` / `other`。
只收逐字稿里真实出现的执行细节（命令、文件名、路径、插件名、具体数字与限制值），不推测、不重复 summary 已概括的内容。

主 agent 只读这份文件的字段，不读逐字稿正文。**`details` 是主 agent 唯一能拿到执行细节的通道** —— 漏写它，主 agent 的笔记就会丢掉命令名、文件名这类信息。

### 改前 / 改后

| 字段 | 改前 | 改后 |
|---|---|---|
| `keypoints` | `["要点1", "要点2"]` | `[{ "text": "要点1", "t": 123.4 }]` |
| `details[]` | `{ "kind": "command", "text": "npm start", "note": "..." }` | `{ "kind": "command", "text": "npm start", "t": 123.4, "note": "..." }` |

`t` 一律是**视频全局秒**（与逐字稿同一条时间轴），不是段内相对时间。

为什么要改：笔记 schema 要求每条要点都带 `t`。子 agent 本来就手握本段逐字稿，写 `t` 是零成本的；主 agent 拿到 `t` 就能按时间机械落位，既不用回查逐字稿找位置，也不用编时间戳。

**向前兼容**：旧格式（裸字符串数组、没有 `t`）仍然能读，但主 agent 拿不到位置，只能退化成估算 —— 兜底规则见 `functions/compose_notes.md`。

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
