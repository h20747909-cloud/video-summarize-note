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
- `profile`: {{PROFILE}}
- `asr_strategy`: {{ASR_STRATEGY}}
- `extract_frames`: {{EXTRACT_FRAMES}}
- `ocr_frames`: {{OCR_FRAMES}}
- `worker_manual`: {{WORKER_MANUAL}}

## 执行步骤

1. 先 Read `{{WORKER_MANUAL}}`，按手册顺序执行，不要凭记忆猜脚本名或参数。
2. 按手册产出下面三个文件。
3. 最后只回下面这一段 JSON，不要把逐字稿正文贴回来。

## 交付物

- `{{WORK_DIR}}/artifacts/cut/{{PART_ID}}.transcript.json`
- `{{WORK_DIR}}/artifacts/cut/{{PART_ID}}.summary.json`
- `{{WORK_DIR}}/artifacts/cut/{{PART_ID}}.images.json`

## 回执格式（唯一需要回给主 agent 的内容）

```json
{
  "part_id": "{{PART_ID}}",
  "status": "ok | degraded | failed",
  "sections": [
    { "title": "小节标题", "start": 0.0, "end": 142.5 }
  ],
  "notes": "降级原因或异常说明，没有则留空"
}
```

回执只报小节的标题与时间范围 —— 主 agent 用它编章，段落与表格由脚本从 `summary.json` 直接落位。**不要把逐字稿正文或段落贴回来。**
