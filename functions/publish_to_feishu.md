# publish_to_feishu

## Purpose

把归档好的笔记条目发布到飞书云文档，并把飞书链接回写进知识库条目。

**这一步是可选的**：主 skill 默认不碰任何云端 API（`Principles` 里的硬约束）。
只有使用者明确要求「发到飞书 / 同步到飞书知识库 / 在飞书里看」时才走这一步。

## Input

| Field | Required | Description |
|---|---:|---|
| `archived_to` | yes | `tag_and_archive` 产出的归档目录。 |
| `title` | no | 文档标题；缺省用 `meta.json` 的 `title`。 |
| `include_transcript` | no | 是否把逐字稿也发一份（第二个文档）。默认否。 |
| `share_email` | no | 授予谁可编辑权限。**必须先问过使用者。** |
| `wiki_space_id` | no | 直接建到知识库空间的某个父节点下。 |
| `library_root` | no | 知识库根目录；缺省从 `archived_to` 上溯两级得到。 |

## Output

| Field | Description |
|---|---|
| `feishu_url` | 云文档链接，写入 `meta.json` 与索引。 |
| `feishu_doc_id` | 文档 token。 |
| `archived_to` | 归档目录（未变）。 |

## Logic

1. 校验归档目录存在 `notes.md` 与 `meta.json`，缺任一 → `[ARCHIVE_INCOMPLETE]`。
2. 检查 `meta.json` 里是否已有 `feishu_url`。有则**不重复发布**，提示使用者用 `--force`。
3. 转换 Markdown：调用 `lark-note-publish` skill 的
   `scripts/prepare_md.mjs`，产出 `<归档目录>/.feishu-build/notes.md`。
   - 剥 YAML front-matter —— 飞书不认，会渲染成水平线 + 正文。
   - 图片相对路径 `assets/x.png` → `@./assets/x.png`（飞书只认这个形式，
     且相对 `lark-cli` 的 CWD 解析，所以 CWD 必须是归档目录）。
   - 缺失的图片降级成 `> ⚠️ 图片缺失：xxx`，不因为一张图失败整篇。
   - 正文里的 `<` 与 `$` 转义 —— 飞书 Markdown 会把它们当 XML 标签 / 数学公式解析。
4. 建文档：
   ```bash
   cd "<归档目录>"
   lark-cli docs +create --doc-format markdown \
     --content "@./.feishu-build/notes.md" --title "<标题>" --format json
   ```
   - 取 `data.document.document_id` / `data.document.url`。
   - **检查 `data.warnings`**：`ok=true` 也可能有降级 warning。
   - 检查 `data.permission_grant`：bot 身份下若为 `skipped`，说明文档没有归属用户，
     要主动提示使用者「文档已建但你可能打不开，需要授权」。
5. 回读校验：
   ```bash
   lark-cli docs +fetch --doc "<document_id>" --scope outline --format json
   ```
   内容为空 → `[VERIFY_EMPTY]`，不写回链接。
6. 回写链接：把 `feishu_url` / `feishu_doc_id` / `feishu_published_at` 写进
   `<归档目录>/meta.json`，另存一份 `<归档目录>/feishu.json`。
7. 刷新索引：`node scripts/library_index.mjs --root <library_root>`。
   索引里的条目会多一个 `[飞书](...)` 链接。
8. 可选动作（**都要先拿到使用者确认**）：
   - `--with-transcript`：逐字稿发第二个文档。
   - `--share-email`：授予协作者可编辑权限。
   - `--wiki-space-id`：建进知识库空间，或用 `wiki +move` 把已有文档搬进去。
   - `--chat-id`：把链接发到会话。

## Errors

| Code | When |
|---|---|
| `[ARCHIVE_INCOMPLETE]` | 归档目录缺 `notes.md` / `meta.json`。 |
| `[ALREADY_PUBLISHED]` | 已有飞书链接，未加 `--force`。 |
| `[SCOPE_MISSING]` | 应用缺 scope，报错里带申请链接。 |
| `[CREATE_FAILED]` | 建文档失败。 |
| `[VERIFY_EMPTY]` | 回读发现文档是空的。 |

## Observability

记录 `document_id`、`feishu_url`、`warnings`、`permission_grant`、
`images`（成功上传的图片数）、`missing_images`（降级的图片数）。
