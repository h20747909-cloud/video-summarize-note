---
name: segment-worker
description: 处理单个视频语义段的子 agent 执行手册。产出该段逐字稿、段级摘要、要点与选图提议。
---

# segment-worker

## Purpose

处理一个视频语义段，产出三份交付物：

- `part-NN.transcript.json` —— 该段定稿逐字稿（逐句带全局时间戳、说话人、来源标注）
- `part-NN.summary.json` —— 段级摘要、要点、金句、选图提议
- `part-NN.images.json` —— 入选图片清单

你只处理派发指令里给出的这一段。不要关心其他段，不要关心整个流程，不要读 `SKILL.md` 之外的编排文件。

## Input

| Field | Required | Description |
|---|---:|---|
| `part_id` | yes | 本段标识，如 `part-01`。 |
| `work_dir` | yes | 输出根目录（绝对路径）。 |
| `source_media` | yes | 原视频绝对路径。 |
| `segment_start` / `segment_end` | yes | 本段的全局时间范围（秒）。 |
| `audio_file` | yes | 本段切好的 wav 绝对路径。 |
| `media_info` | yes | 媒体元信息 JSON 路径。 |
| `subtitle_track` | no | 内嵌字幕轨 JSON 路径；没有则为 null。 |
| `glossary` | yes | 术语表路径。 |
| `correction_policy` | yes | 纠错策略路径（通用纪律），始终读。 |
| `dual_path_policy` | yes | 双路比对策略路径。**仅当 `subtitle_track` 非 null 时才读。** |
| `worker_manual` | yes | 本文件路径。 |

## Output

| Field | Description |
|---|---|
| `transcript_json` | `{{work_dir}}/artifacts/cut/{{part_id}}.transcript.json` |
| `summary_json` | `{{work_dir}}/artifacts/cut/{{part_id}}.summary.json` |
| `images_json` | `{{work_dir}}/artifacts/cut/{{part_id}}.images.json` |
| `receipt` | 回给主 agent 的一段 JSON（见下）。 |

## Logic

设 `SKILL_ROOT` 为本 skill 的根目录，`W` 为 `work_dir`，`P` 为 `part_id`。

### 1. 转写

```bash
node "$SKILL_ROOT/scripts/asr_transcribe.mjs" \
  --audio "$W/artifacts/cut/$P.wav" \
  --offset {{segment_start}} \
  --out "$W/artifacts/cut/$P.asr.json"
```

`--offset` 是本段起始全局秒，加上后 `asr.json` 里的时间戳就是全局时间。

脚本会同时产出三份：
- `part-NN.asr.json` —— 完整转写（含置信度指标），**给脚本用，你别读**
- `part-NN.asr.slim.json` —— **模型视图**，每段只有 `index`/`start`/`end`/`text` —— **你读这个**
- `part-NN.asr.metrics.json` —— 置信度指标旁挂，要判断某段是否可疑时才读

转写走本地 faster-whisper，不调用云端 API。脚本会用文件锁把 ASR 串行化 —— 你可能会先等一会儿再开始跑，这是正常的，别去删锁文件。脚本失败时按它打印的「下一步」处理。若确实无法转写，用 `subtitle_track` 里的切片作为唯一来源，并在回执里把 `status` 设为 `degraded`。

### 2. 双路比对

`subtitle_track` 非 null 时执行：

```bash
node "$SKILL_ROOT/scripts/align_transcripts.mjs" \
  --asr "$W/artifacts/cut/$P.asr.json" \
  --subtitle-track "$W/artifacts/cut/subtitle_track_0.json" \
  --part "$P" \
  --out "$W/artifacts/cut/$P.align.json"
```

字幕轨为 null 时跳过本步，直接做主题纠错。

**有字幕轨时，先 Read `{{dual_path_policy}}`** —— 比对方法、冲突块字段（`kind` / `severity` 等）与判定顺序都在那份文件里；处理 `align.json` 的 `conflicts` 必须按它来，不要凭直觉另立规则。没有字幕轨就不用读它。

### 3. 抽帧 + OCR

```bash
node "$SKILL_ROOT/scripts/extract_frames.mjs" \
  --input "{{source_media}}" \
  --start {{segment_start}} --end {{segment_end}} \
  --outdir "$W/artifacts/cut/$P/frames"

node "$SKILL_ROOT/scripts/ocr_frames.mjs" \
  --index "$W/artifacts/cut/$P/frames/frames.json" \
  --out "$W/artifacts/cut/$P/frames/frames.json"
```

抽帧参数（固定间隔兜底、场景切换阈值、感知去重）由脚本自动读取并套用，**不需要查阅配置文件**，命令行也不用传。

如果 `cut_manifest.json` 里这一段有 `clip`（切过视频分段），改用分段文件抽帧更快：

```bash
node "$SKILL_ROOT/scripts/extract_frames.mjs" \
  --clip "{{clip}}" --clip-start {{clip_start}} \
  --start {{segment_start}} --end {{segment_end}} \
  --outdir "$W/artifacts/cut/$P/frames" ...
```

`clip_start` 是该分段视频的真实起点（流拷贝会落在关键帧上），脚本用它换算全局时间。

`frames.json` 里的 `t` 是视频全局时间。

### 4. 选图

Read `frames.json` 拿到候选帧清单（含 `ocr_text` / `ocr_conf`），Read `sheets/sheet_*.png` 拼版图看画面。

判断依据是三元组：**这张图 + 这一刻在讲什么 + OCR 读到了什么**。

| 画面特征 | 处理 |
|---|---|
| 幻灯片、图表、公式、代码 | 必选 |
| IDE、终端、操作界面 | 必选 |
| 纯人脸 talking head、OCR 为空 | 一般不选 |
| 黑屏、加载中、纯色 | 丢弃 |

本段该选多少张按**视频时长折算**，不要用固定条数（旧固定值是按 7 分钟一段设计的，现在一段可能 50 分钟）：

```bash
node "$SKILL_ROOT/scripts/selection_budget.mjs" --duration <本段时长秒> --segments 1
```

脚本输出形如 `[BUDGET] duration=50min segments=1 per_segment=13(max 20) total=13(4-60) density=0.26/min`：`per_segment=` 后面的数字是本段目标张数，括号里 `max` 后面的数字是上限。两个数都由脚本按配置算出来，**不需要查阅配置文件**。

目标张数是**密度折算出来的，不是配额** —— 纯口播视频挑不出好画面就挑不出，宁可少选也不要硬凑。

写下 `selection.json`：

```json
{ "selected": [ { "frame_index": 12, "t": 372.5, "caption": "PPT 三层结构图", "reason": "信息密度高" } ] }
```

然后重抽全分辨率帧：

```bash
node "$SKILL_ROOT/scripts/select_frames.mjs" \
  --index "$W/artifacts/cut/$P/frames/frames.json" \
  --selected "$W/artifacts/cut/$P/selection.json" \
  --source "{{source_media}}" \
  --outdir "$W/assets"
```

把入选图片写进 `$P.images.json`（形状就这几行，照抄即可）：

```json
{
  "part_id": "part-01",
  "selected": [
    { "frame_index": 12, "t": 372.5, "global_t": 762.5, "file": "assets/f_0012_06m12s.png", "caption": "画面说明", "reason": "PPT 三层结构图，信息密度高" }
  ]
}
```

`file` 用相对 `work_dir` 的路径，`t` 是段内时间，`global_t` 是视频全局时间。

### 5. 纠错定稿

Read `{{correction_policy}}`（通用纠错纪律，始终读）与 `{{glossary}}`。**仅当** `subtitle_track` 非 null 时，先 Read `{{dual_path_policy}}` 再处理 `align.json` 里的 `conflicts` —— 冲突块字段与判定顺序都在那份文件里。产出 `$P.transcript.json`：

```json
{
  "part_id": "part-01",
  "segments": [
    { "index": 0, "start": 390.1, "end": 393.4, "speaker": "S1",
      "text": "修正后的文本", "source": "merged", "note": "" }
  ]
}
```

`source` 取 `asr` / `subtitle` / `merged` / `corrected`：`asr` = 语音识别原样未改；`subtitle` = 内嵌字幕轨版本；`merged` = 双路一致直接采用；`corrected` = 依据主题线索修正过。**只有对产出格式有疑问时**才需要读 `references/` 目录下的 `transcript-schema.md`，常规路径不用读它。

相邻两段之间有重叠（重叠时长由脚本按配置处理），前一段和后一段会各自转写一遍。本段**只负责自己范围内的内容**，去重由主 agent 的拼接脚本做，不用管。

### 6. 写摘要

Write `$P.summary.json`：

```json
{
  "part_id": "part-01",
  "status": "ok",
  "summary": "本段 150-300 字概述",
  "keypoints": [{ "text": "要点1", "t": 123.4 }],
  "details": [{ "kind": "command", "text": "npm start", "t": 123.4, "note": "启动项目的命令" }],
  "quotes": [{ "text": "逐字稿中原文摘句", "t": 123.4 }],
  "images": [{ "file": "assets/xxx.png", "t": 123.4, "caption": "画面说明" }]
}
```

`keypoints[].t` 与 `details[].t` 是**视频全局秒**（和逐字稿同一条时间轴，不是段内相对时间）。你本来就手握本段逐字稿，每条要点对应哪一句你一眼就知道 —— **写 `t` 是零成本的，别留空、别估**。主 agent 靠 `t` 机械落位，有了 `t` 它就不用回查逐字稿找位置。

`quotes[].text` 必须能在逐字稿里逐字找到。`images[].file` 用相对 `work_dir` 的路径。

### 7. 回执

最后只回这段 JSON，**不要贴逐字稿正文**：

```json
{ "part_id": "part-01", "status": "ok", "summary": "...", "keypoints": [{ "text": "...", "t": 123.4 }], "images": ["assets/x.png"], "notes": "" }
```

## Errors

| Code | When |
|---|---|
| `[ASR_FAILED]` | 本地转写失败且无降级来源。 |
| `[NO_TRANSCRIPT]` | 无法产出逐字稿。 |
| `[FRAME_EXTRACT_FAILED]` | 抽帧失败。 |

任一步骤失败时：尽量把已完成的步骤做完，在回执里把 `status` 设为 `degraded` 或 `failed`，并在 `notes` 里写清原因。不要静默跳过。

GPU 不可用（退回 CPU）不算失败，但要在 `notes` 里写明「GPU 不可用，已退回 CPU」。

## Observability

在 `notes` 里记录降级原因。执行时间较长属正常，不要中途放弃。
