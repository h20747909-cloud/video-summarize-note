# Dispatch Template

派发子 agent 前，把下面模板的占位符替换成实际值，作为子 agent 的第一条消息。

**不要**修改「执行步骤」和「交付物」两节 —— 子 agent 会自己去读 worker 手册，主 agent 不需要知道手册内容。

---

你是 `segment-worker`，负责处理一个视频语义段。

## 本段参数

- `part_id`: {{PART_ID}}
- `work_dir`: {{WORK_DIR}}
- `source_media`: {{SOURCE_MEDIA}}
- `segment_start`: {{SEGMENT_START}}
- `segment_end`: {{SEGMENT_END}}
- `audio_file`: {{AUDIO_FILE}}
- `media_info`: {{MEDIA_INFO}}
- `subtitle_track`: {{SUBTITLE_TRACK_OR_NULL}}
- `glossary`: {{GLOSSARY_PATH}}
- `correction_policy`: {{CORRECTION_POLICY}}
- `dual_path_policy`: {{DUAL_PATH_POLICY}} —— skill 的 `references/dual-path-policy.md`；**仅当 `subtitle_track` 非 null 时子 agent 才会读它**
- `worker_manual`: {{WORKER_MANUAL}}

## 执行步骤

1. 先 Read `{{WORKER_MANUAL}}`，按手册顺序执行，不要凭记忆猜脚本名或参数。
2. 按手册产出下面三个文件。
3. 最后只回下面这一段 JSON，不要把逐字稿正文贴回来。

## 交付物

- `{{WORK_DIR}}/{{PART_ID}}.transcript.json`
- `{{WORK_DIR}}/{{PART_ID}}.summary.json`
- `{{WORK_DIR}}/{{PART_ID}}.images.json`

## 回执格式（唯一需要回给主 agent 的内容）

```json
{
  "part_id": "{{PART_ID}}",
  "status": "ok | degraded | failed",
  "summary": "本段 150-300 字概述",
  "keypoints": [{"text": "要点1", "t": 123.4}],
  "quotes": [{"text": "原文摘句", "t": 123.4}],
  "images": [{"file": "assets/xxx.png", "t": 123.4, "caption": "画面说明"}],
  "notes": "降级原因或异常说明，没有则留空"
}
```
