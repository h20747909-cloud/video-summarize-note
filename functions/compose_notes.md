# compose_notes

## Purpose

把各段回执变成结构化笔记：章 → 小节的树，正文是段落 / 表格 / 列表 / 引用 / 图片，结尾可带「人物事件速查表」「核心论点」两个附录，再渲染成 `notes.md`。

**分工**：切小节（内容）由子 agent 做，落位（机械活）由脚本做，编章（结构活）由你做。

## Input

| Field | Required | Description |
|---|---:|---|
| `part_result` | yes | 各段回执，含 `sections[]` / `details[]` / `timeline[]` / `claims[]`。 |
| `transcript` | yes | `artifacts/transcript.json`，含已合并的小节。 |
| `media_info` | yes | 媒体元信息。 |
| `work_dir` | yes | 输出根目录。 |

## Output

| Field | Description |
|---|---|
| `notes_content` | `artifacts/notes.content.json`：结构化笔记内容。 |
| `editorial` | `artifacts/notes.editorial.json`：你写的编辑层（章的划分、标题、导语）。 |

## Logic

1. Read `references/note-schema.md`，确认字段名与结构后再动手写。
2. **小节骨架**（脚本机械落位）：
   ```bash
   node scripts/compose_sections.mjs --dir <work_dir>/artifacts/cut \
     --transcript <work_dir>/artifacts/transcript.json \
     --media-info <media_info> \
     --out <work_dir>/artifacts/notes.skeleton.json \
     --outline <work_dir>/artifacts/sections.json
   ```
   小节由子 agent 切（它手握本段逐字稿），段落 / 表格 / 列表 / 引用 / 图片按各自的 `t` 归到小节里。**你不抄这些内容**，脚本已经放好了。
   `--outline` 出来的 `sections.json` 是给你的轻量大纲（id / 标题 / 起止时间），你要用它来编章。
3. **编辑层**（只有这一步归你写）——写 `artifacts/notes.editorial.json`：
   ```json
   {
     "title": "笔记标题",
     "summary": "全篇导语，3–6 句",
     "chapters": [
       {
         "id": "ch-01",
         "title": "核心概念：什么是「奴工理论」",
         "lead": "本章导语，1–2 句",
         "sections": [
           { "id": "sec-01", "title": "谁在为低工资买单" },
           { "id": "sec-02", "title": "低工资的真实代价" }
         ]
       }
     ],
     "glossary": [{ "term": "…", "definition": "…" }],
     "open_questions": ["…"]
   }
   ```
   - **章的划分是你的活**：把 `sections.json` 里的小节按主题归成 3–8 章，每章给一个体现主题的标题。同一层里的标题必须互不相同，否则合并脚本会报错。
   - `sections[].id` 必须来自 `sections.json`，`sections[].title` 可以沿用小节原标题，也可以改得更贴章的主题。
   - **所有小节都要编进某一章**（可以单开一章），漏掉会报 `SECTION_UNASSIGNED` —— 内容丢了。
   - 章的顺序按 `chapters` 数组的顺序；章内小节按 `sections` 数组的顺序。
4. **合并 + 渲染**：
   ```bash
   node scripts/merge_notes.mjs --skeleton <work_dir>/artifacts/notes.skeleton.json \
     --editorial <work_dir>/artifacts/notes.editorial.json \
     --out <work_dir>/artifacts/notes.content.json
   node scripts/render_output.mjs --content <work_dir>/artifacts/notes.content.json \
     --media-info <media_info> --out <work_dir>/notes.md
   ```
   - **想完全手写某章的内容也可以**：编辑层里给那一章的 `sections[].blocks` 带上完整内容，会覆盖骨架里的对应部分。能力不删。
   - 附表（速查表 / 核心论点）由脚本从各段的 `timeline` / `claims` 汇总生成，你不用手写 —— 有数据才有，没有就不渲染。
5. **上下文纪律**：小节骨架与内容来自各段回执，**不要通读逐字稿来总结**。
   - **执行细节**（具体命令、文件名、路径、插件名、具体数字与限制值）来自各段的 `details`，骨架已经放进对应小节了 —— 你在写摘要与章标题时用得上，但别再逐条抄一遍。
   - 需要核对某条内容的原文时，用 Read 带 `offset`/`limit` 只读 `transcript.md` 的对应区间，不要整份读入。
   - 金句必须能在逐字稿中定位，否则 `verify_and_export` 会判失败。**取金句时直接抄逐字稿原文，不要凭印象改写措辞。**
6. **内容块的 `t` 由脚本落位**（子 agent 已经标好位置）。如果你手写了某章的 `blocks`，记得自己带上 `t`，否则校验会报 `POINT_WITHOUT_TIMESTAMP`。
7. 某段 `status=degraded` 时，在该小节末尾注明「本段未经纠错，可能存在转写错误」；`correction_mode` 为 `asr_only` 的段注明「本段无字幕轨，仅靠本地转写与低置信重转」。

## Errors

| Code | When |
|---|---|
| `[NOTES_CONTENT_INVALID]` | 产出的 JSON 不符合 schema。 |
| `[QUOTE_UNLOCATABLE]` | 金句在逐字稿里找不到出处。 |
| `[SECTION_UNKNOWN]` | 编辑层引用了不存在的小节 id。 |
| `[SECTION_UNASSIGNED]` | 有小节没被编进任何章。 |

## Observability

记录 `chapter_count`、`section_count`、`block_count`、`appendix_count`、`duration_ms`。
