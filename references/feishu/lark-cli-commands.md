# lark-cli 命令速查（发布笔记用）

本文件只覆盖「把笔记发到飞书」这条链路上的命令。完整命令树跑 `lark-cli --help`，
某个域的详细说明跑 `lark-cli skills read lark-<域>`。

## 身份

```bash
lark-cli whoami                      # 当前身份 / appId / token 状态
lark-cli auth status                 # bot / user 身份分别的状态
lark-cli config strict-mode          # 查看身份限制策略（bot | user | off）
```

本机当前是 `strict-mode=bot` + user 未登录 —— 建出来的文档归 bot，
需要用户自己开权限才能打开。

## 建云文档

```bash
# CWD 必须是归档目录：飞书 Markdown 的 @./ 图片路径相对 CWD 解析
cd "<归档目录>"
lark-cli docs +create --doc-format markdown \
  --content "@./.feishu-build/notes.md" \
  --title "<标题>" --format json
```

返回里要看三样东西：

- `data.document.document_id` / `data.document.url`
- `data.warnings` —— **ok=true 也可能有 warning**，要逐条看
- `data.permission_grant` —— bot 建文档时给当前 CLI 用户的授权状态
  （`granted` / `skipped` / `failed`）。`skipped` 表示没有 user open_id，
  文档只有 bot 可见。

`--content` 支持 `@file`（相对 CWD 的路径）或 `-`（stdin）。**绝对路径会被拒**
（`unsafe file path`），路径含空格与特殊字符一律走 `@file`。

## 回读校验

```bash
lark-cli docs +fetch --doc "<document_id 或 URL>" --scope outline --format json
```

- `--scope outline` 只回标题树 —— 用来确认层级真的建对了，比回全文省 token。
- `--detail with-ids` 拿 block_id，后续定向编辑要用。
- `--scope keyword --keyword "xxx"` 搜正文片段。
- 用 `docs +fetch` 回读到的是**已经转义过**的内容，不要把 `\` 反转义。

## 插图（正文中间的图）

`docs +media-insert` 只能插到**文档末尾**。笔记里的图已经在正文位置，
所以优先用 `docs +create --doc-format markdown` 一次性带图；
只有需要追加图时才用 media-insert：

```bash
lark-cli docs +media-insert --doc "<document_id>" --file "./assets/x.png" \
  --width 800 --align center --caption "图注"
```

- `--file` 路径必须在 CWD / 临时目录 / `~/files` 下。
- 传 `/wiki/...` 形式的 URL 给 `--doc` 会失败，用 `document_id`。

## 授权协作者

```bash
lark-cli drive +member-add --token "<document_id>" --type docx \
  --member-type email --member-id "<邮箱>" --perm edit --yes
```

- `--member-type` 可选 `email|openid|unionid|openchat|groupid|appid|wikispaceid`。
- `--perm` 可选 `view|edit|full_access`，默认 `view`。
- 这是 **high-risk-write**，必须 `--yes`，且必须先拿到用户确认。
- `full_access` 会把文档完全交给对方 —— 默认给 `edit` 就够。

## 知识库节点

```bash
# 建空节点
lark-cli wiki +node-create --space-id "spcnXXXX" --title "<标题>" --format json

# 把云盘文档搬进知识库
lark-cli wiki +move --obj-type docx --obj-token "<document_id>" \
  --target-space-id "spcnXXXX" --target-parent-token "wikcnXXXX" --format json

# 查空间 / 查节点
lark-cli wiki +space-list --format json
lark-cli wiki +node-list --space-id "spcnXXXX" --format json
```

搬文档进知识库是**异步任务**，返回里可能带 task token，用
`lark-cli drive +task_result` 轮询。

## 发消息

```bash
lark-cli im +messages-send --chat-id "oc_xxx" --markdown "**<标题>**\n<链接>"
lark-cli im +messages-send --user-id "ou_xxx" --markdown "..."
```

- `--chat-id` 与 `--user-id` 互斥。
- `--idempotency-key` 可防重复发送。
- 发消息是**对外可见**的动作，先确认再发。

## 查重与搜索

```bash
lark-cli drive +search --query "<关键词>" --doc-types docx --page-size 10 --format json
```

## 常用 flags

| flag | 作用 |
|---|---|
| `--dry-run` | 只打印请求不执行 —— **写操作前先跑一遍** |
| `--format json` | 结构化输出（脚本一律用这个） |
| `--jq <expr>` | 过滤输出 |
| `-q` / `--jq` | 同上 |

## 读指南

```bash
lark-cli skills read lark-doc                       # 云文档总览
lark-cli skills read lark-doc/references/lark-doc-md.md   # Markdown 写入的转义规则
lark-cli skills read lark-drive
lark-cli skills read lark-wiki
lark-cli skills read lark-shared                    # 认证与身份
```
