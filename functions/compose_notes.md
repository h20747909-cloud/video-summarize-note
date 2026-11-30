# compose_notes

## Purpose

把各段回执变成结构化笔记：章节、要点、金句、行动项，每条带全局时间戳，章节内嵌精选关键画面，再渲染成 `notes.md`。

**分工**：落位（把要点/金句/图片按时间戳归到章节）是确定性工作，交给脚本；你只做编辑（章节标题、摘要、行动项、术语表）。

## Input

| Field | Required | Description |
|---|---:|---|
| `part_result` | yes | 各段回执，含 `summary` / `keypoints` / `details` / `quotes` / `images`。 |
| `transcript` | yes | `artifacts/transcript.json`，用于按需核对原文与时间戳。 |
| `media_info` | yes | 媒体元信息。 |
| `work_dir` | yes | 输出根目录。 |

## Output

| Field | Description |
|---|---|
| `notes_content` | `artifacts/notes.content.json`：结构化笔记内容。 |
| `editorial` | `artifacts/notes.editorial.json`：你写的编辑层（标题、摘要、行动项）。 |

## Logic

1. Read `references/note-schema.md`，确认字段名与结构后再动手写。
2. **章节候选**（脚本给切点，别自己猜）：
   ```bash
   node scripts/suggest_sections.mjs --transcript <work_dir>/artifacts/transcript.json \
     --out <work_dir>/artifacts/section_candidates.json
   ```
   候选点来自静音间隔，附 `evidence`（间隔秒数 + 前后文）。**只给候选不给结论** —— 静音不等于主题转折（可能只是换气），相邻候选可以合并。
3. **骨架**（脚本机械落位）：
   ```bash
   node scripts/compose_sections.mjs --dir <work_dir>/artifacts/cut \
     --candidates <work_dir>/artifacts/section_candidates.json> \
     --media-info <media_info> --out <work_dir>/artifacts/notes.skeleton.json
   ```
   要点、金句、图片、`details` 都按各自的 `t` 归到章节里。**你不抄这些内容**，脚本已经放好了。
4. **编辑层**（只有这一步归你写）——写 `artifacts/notes.editorial.json`：
   ```json
   {
     "title": "笔记标题",
     "summary": "全篇摘要，3–6 句",
     "sections": [
       { "id": "sec-01", "title": "能体现主题的章节名", "actions": ["要做什么"] }
     ],
     "glossary": [{ "term": "…", "definition": "…" }],
     "open_questions": ["…"]
   }
   ```
   - 章节标题要体现主题，**不要写「第一部分」这种占位标题**；每章标题必须互不相同，否则合并脚本会报错。
   - `actions` 是行动项；没有就留空数组。
   - 要点、金句、行动项之外的内容都在骨架里，不用重写。
5. **合并 + 渲染**：
   ```bash
   node scripts/merge_notes.mjs --skeleton <work_dir>/artifacts/notes.skeleton.json \
     --editorial <work_dir>/artifacts/notes.editorial.json> \
     --out <work_dir>/artifacts/notes.content.json
   node scripts/render_output.mjs --content <work_dir>/artifacts/notes.content.json> \
     --media-info <media_info> --out <work_dir>/notes.md
   ```
   - **想完全手写某章的内容也可以**：编辑层里给那一章带上完整的 `points` / `quotes` / `images`，会覆盖骨架里的对应部分。能力不删。
6. **上下文纪律**：章节骨架与要点来自各段回执，**不要通读逐字稿来总结**。
   - **执行细节**（具体命令、文件名、路径、插件名、具体数字与限制值）来自各段的 `details`，骨架已经按 `t` 放进对应章节了 —— 你在写摘要与章节标题时用得上，但别再逐条抄一遍。
   - 需要核对某条要点的原文时，用 Read 带 `offset`/`limit` 只读 `transcript.md` 的对应区间，不要整份读入。
   - 金句必须能在逐字稿中定位，否则 `verify_and_export` 会判失败。**取金句时直接抄逐字稿原文，不要凭印象改写措辞。**
7. **要点的 `t` 由脚本落位**（子 agent 手握本段逐字稿，已经把位置标好）。如果你手写了某章的 `points`，记得自己带上 `t`，否则校验会报 `POINT_WITHOUT_TIMESTAMP`。
8. 某段 `status=degraded` 时，在该章节末尾注明「本段未经纠错，可能存在转写错误」；`correction_mode` 为 `asr_only` 的段注明「本段无字幕轨，仅靠本地转写与低置信重转」。

## Errors

| Code | When |
|---|---|
| `[NOTES_CONTENT_INVALID]` | 产出的 JSON 不符合 schema。 |
| `[QUOTE_UNLOCATABLE]` | 金句在逐字稿中找不到出处。 |

## Observability

记录 `section_count`、`point_count`、`quote_count`、`image_count`、`duration_ms`。
