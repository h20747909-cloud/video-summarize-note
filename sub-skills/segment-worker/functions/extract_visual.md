# extract_visual

## Purpose

从视频中抽候选帧、跑 OCR、筛出值得保留的关键画面。

## Input

| Field | Required | Description |
|---|---:|---|
| `source_media` | yes | 原视频绝对路径。 |
| `segment_start` / `segment_end` | yes | 本段全局时间范围。 |
| `work_dir` | yes | 输出根目录。 |
| `part_id` | yes | 本段标识。 |

## Output

| Field | Description |
|---|---|
| `frames_index` | `artifacts/cut/{{part_id}}/frames/frames.json`。 |
| `sheets` | `frames/sheets/sheet_*.png` 拼版图。 |
| `selected_images` | `assets/` 下的全分辨率入选图片 + `selected_frames.json` 清单。 |

## Logic

1. 执行 `node "$SKILL_ROOT/scripts/extract_frames.mjs" --input <source_media> --start <segment_start> --end <segment_end> --outdir <work_dir>/artifacts/cut/{{part_id}}/frames`。
   - 抽帧参数（固定间隔兜底、场景切换阈值、感知去重）由脚本自动读取并套用，**不需要查阅配置文件**，命令行也不用传。
2. 执行 `node "$SKILL_ROOT/scripts/ocr_frames.mjs" --index <frames.json> --out <frames.json>` 把 OCR 文本回填。
3. Read `frames.json` 与 `sheets/sheet_*.png`。**用拼版图粗筛，不要逐张读候选帧**——拼版一张能看 12 帧，逐张读会白白吃掉上下文。
4. 选帧判断依据是三元组：画面 + 该时刻的转写内容 + OCR 文本。
   - OCR 文本长且结构化（标题、表格、代码）→ 高优先级。
   - OCR 为空且画面是静态人脸 → 跳过。
   - 画面是黑屏/纯色/加载中 → 丢弃。
   - 同一张幻灯片被抽到多次 → 只留最清晰的一张。
5. **本段该选多少张**按视频时长折算，不要用固定条数（旧固定值是按 7 分钟段设计的，现在一段可能 50 分钟）：
   ```bash
   node "$SKILL_ROOT/scripts/selection_budget.mjs" --duration <本段时长秒> --segments 1
   ```
   脚本输出形如 `[BUDGET] duration=50min segments=1 per_segment=13(max 20) total=13(4-60) density=0.26/min`：`per_segment=` 后面的数字是本段目标张数，括号里 `max` 后面的数字是上限。两个数都由脚本按配置算出来，**不需要查阅配置文件**。
   目标张数是**密度折算出来的，不是配额** —— 纯口播视频挑不出好画面就挑不出，宁可少选也不要硬凑。
6. 写 `selection.json` 后执行 `node "$SKILL_ROOT/scripts/select_frames.mjs" --index <frames.json> --selected <selection.json> --source <source_media> --outdir <work_dir>/assets`。
   - 这一步从原视频按绝对时间重抽全分辨率帧，产物文件名带时间戳。
7. 把入选结果写进 `{{part_id}}.images.json`：`file` 用相对 `work_dir` 的路径。

## Errors

| Code | When |
|---|---|
| `[FRAME_EXTRACT_FAILED]` | ffmpeg 抽帧失败。 |
| `[OCR_FAILED]` | tesseract 不可用；不影响选图，但要在 `notes` 里说明。 |
| `[SELECT_FAILED]` | 重抽全分辨率帧失败。 |

## Observability

记录 `candidate_count`、`selected_count`、`ocr_hit_rate`、`duration_ms`。
