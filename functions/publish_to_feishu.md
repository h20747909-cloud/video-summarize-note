# publish_to_feishu

## Purpose

把归档好的笔记条目发布到飞书云文档，并把飞书链接回写进知识库条目。仅在用户明确要求或 Step 0 初始化已启用 `feishu-doc` 时执行。

## Input

| Field | Required | Description |
|---|---|---|
| `archived_to` | yes | 归档落地目录（`<library_root>/<分类目录>/<视频名>/`）。 |
| `title` | no | 文档标题；默认取 `meta.json` 或 `notes.md` 一级标题。 |
| `include_transcript` | no | 是否附带逐字稿；默认读取 `delivery.feishu.include_transcript`（false）。 |
| `share_email` / `share_open_id` | no | 授权分享对象；`open_id` 必须取自运行时入站上下文的 `sender_id`，禁止从 `displayName` 反推。 |
| `wiki_space_id` | no | 知识库空间 ID（可选）。 |
| `library_root` | no | 知识库根目录（用于刷新索引）。 |

## Output

| Field | Description |
|---|---|
| `feishu_url` | 已发布的飞书云文档链接。 |
| `feishu_doc_id` | 飞书文档 ID。 |
| `archived_to` | 回写 `meta.json` 与 `feishu.json` 后的归档目录。 |

## Logic

1. 校验 `<archived_to>/notes.md` 与 `<archived_to>/meta.json` 存在，缺任一 → `[ARCHIVE_INCOMPLETE]`。
2. 检查 `meta.json` 是否已有 `feishu_url`；已有则不重复发布，提示如需覆盖加 `--force`。
3. 读取 `references/pipeline-config.json` 的 `delivery.feishu`：
   - **`adapter === "lark-cli"`（默认）**：
     1. 调用 `lark-note-publish` 的 `scripts/prepare_md.mjs`，产出 `<archived_to>/.feishu-build/notes.md`（剥离 YAML front-matter，图片相对路径改为 `@./assets/x.png`，缺失图片降级为提示文本，转义正文中的 `<` 与 `$`）。
     2. 在 `<archived_to>` 目录下执行：
        ```bash
        cd "<archived_to>" && lark-cli docs +create --doc-format markdown --content "@./.feishu-build/notes.md" --title "<标题>" --format json
        ```
     3. 回读校验：`lark-cli docs +fetch --doc "<document_id>" --scope outline --format json`，为空报 `[VERIFY_EMPTY]`。
   - **`adapter === "host-plugin"`（如 OpenClaw 的 `feishu_doc` / `feishu_drive` 插件）**：
     1. 列目录或创建归档文件夹（如 `delivery.feishu.target_folder`）必须调用 **`feishu_drive`** 动作（不要误用 `feishu_doc` 操作文件夹）。
     2. 创建/写入文档调用 **`feishu_doc`** 动作。不要预先假定“Markdown 表格不会转换”，创建后通过回读文档 `block_types`（实测支持 `block_type=31` Table + `32` TableCell）验证实际渲染结果。
     3. 若需要给当前用户授权，直接从运行时入站上下文提取 `sender_id` 作为 `open_id`，禁止通过 `displayName` 反查或猜测 `open_id`。
4. 将 `feishu_url`、`feishu_doc_id`、`feishu_published_at` 写回 `<archived_to>/meta.json`，并另存 `<archived_to>/feishu.json`。
5. 刷新本地知识库索引：`node scripts/library_index.mjs --root <library_root>`。

## Errors

| Code | When |
|---|---|
| `[ARCHIVE_INCOMPLETE]` | 归档目录缺少 `notes.md` 或 `meta.json`。 |
| `[ALREADY_PUBLISHED]` | `meta.json` 已有 `feishu_url` 且未指定 `--force`。 |
| `[SCOPE_MISSING]` | 缺少飞书云文档或云盘权限，需引导用户授权。 |
| `[CREATE_FAILED]` | 飞书文档创建接口返回错误。 |
| `[VERIFY_EMPTY]` | 创建后回读文档内容为空，需检查渲染或权限。 |

## Observability

记录 `adapter`、`target_folder`、`feishu_doc_id`、`feishu_url`、`permission_grant` 与回读校验结果。
