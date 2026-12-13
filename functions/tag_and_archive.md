# tag_and_archive

## Purpose

给成稿打上分类标签，并归档到使用者在 Step 0 初始化时对齐的知识库目录（`library.root`）里对应的分类子目录。

## Input

| Field | Required | Description |
|---|---|---|
| `notes_md` | yes | `work_dir/notes.md`。 |
| `transcript_md` | yes | `work_dir/transcript.md`。 |
| `media_info` | yes | 媒体元信息（取来源与时长）。 |
| `work_dir` | yes | 临时工作目录（位于 `workspace.work_root` 下）。 |
| `library_root` | no | 归档根目录；默认直接读取 Step 0 已对齐的 `library.root`。 |

## Output

| Field | Description |
|---|---|
| `tag` | `artifacts/tag.json`：分类、得分、命中关键词、目标目录。 |
| `archived_to` | 归档落地目录，如 `<root>/AI与大模型/某个视频/`。 |

## Logic

1. **读取已对齐的归档根目录。**
   - 读 `references/pipeline-config.json` 的 `library.root`（正常情况下已在 Step 0 `self_check` 初始化引导时确认并写入）。
   - 仅当配置被手动清空或跳过初始化时才兜底用 `ask_user` 询问（带上 `library.default_root` 作为推荐项），确认后写回 `library.root`；同时确保 `library.root` 与 `workspace.work_root` 保持隔离。
2. **分类打标签。**
   ```bash
   node scripts/classify_output.mjs \
     --notes <work_dir>/notes.md --transcript <work_dir>/transcript.md \
     --title "<标题>" --source "<视频来源：本地路径或链接>" --duration "<时长>" \
     --root <library_root> --out <work_dir>/artifacts/tag.json
   ```
   - 规则表在 `references/taxonomy.json`：标题命中权重 3，小节标题 2，正文 1；总分低于 `min_score` 落到默认分类。
   - 纯 ASCII 关键词按单词边界匹配（`AI` 不会命中 `said`），中文按子串匹配。
   - 分类是**唯一的主标签**：不要把命中关键词全塞进标签位，命中词只进 front-matter 的 `tags` 备查。
   - `--source` / `--duration` 是知识库条目的**出处信息**，必须带上 —— 库里每条都要能追回原视频。
3. **归档。**
   ```bash
   node scripts/archive_output.mjs \
     --work-dir <work_dir> --root <library_root> --tag <work_dir>/artifacts/tag.json \
     --title "<标题>"
   ```
   - 落地路径：`<library_root>/<分类目录>/<视频名>/`，里面放 `notes.md`、`transcript.md`、`assets/`、`meta.json`。
   - 归档副本会写入 YAML front-matter（标题、分类、标签、来源、时长、归档路径）；工作目录里的原件也会同步打标签。
   - 同名目录自动加 `-2` / `-3` 序号，**不覆盖已有归档**。
4. **刷新知识库索引。**
   ```bash
   node scripts/library_index.mjs --root <library_root>
   ```
   - 生成 `<library_root>/index.md`（总览：分类 → 条目列表、标签、时长、来源）和每个分类目录下的 `index.md`。
   - 这一步是「知识库」能用的关键 —— 没有索引，视频多了就只是一堆文件夹。
   - 每次归档完跑一次；也可以处理完一批视频后统一跑。
5. 向使用者交付时说明：产物路径、归档路径、分类标签、段落数、有没有降级段，以及**这条进了库的哪个分类**。

## Errors

| Code | When |
|---|---|
| `[NO_LIBRARY_ROOT]` | 既没配置也没确认归档目录。 |
| `[CLASSIFY_FAILED]` | 分类脚本失败。 |
| `[ARCHIVE_FAILED]` | 归档失败（权限、磁盘、路径非法）。 |
| `[INDEX_FAILED]` | 索引生成失败（不影响已归档的条目，可重跑）。 |

## Observability

记录 `category`、`score`、`confidence`、`fallback`、`archived_to`、复制的文件清单。
