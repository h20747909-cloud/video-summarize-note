# 一次性开通的 scope 清单

应用：你自己的飞书应用 App ID（开放平台 → 应用 → 凭证与基础信息；可用环境变量 `FEISHU_APP_ID` 传入）

## 现状

本机 `lark-cli` 身份是 **bot**（`strict-mode=bot`），user 身份未登录。bot 身份的
`auth scopes` 只返回 user token 的 scope（`offline_access`），看不到应用已申请的
scope —— 判断能不能用某接口，只能**实际调一次**看有没有 `99991672`。

2026-12-09 实测：应用**只**有 `im:message` 相关与 `docx:document:readonly`
（读文档）可用。**写文档、云盘、知识库、权限全部未开通。**

## 需要开齐的 scope（一次申请，别分批）

| 能力 | scope | 用在哪 |
|---|---|---|
| 建 / 读云文档 | `docx:document`、`docx:document:create`、`docx:document:readonly` | `docs +create`、`docs +fetch` |
| 云盘文件 | `drive:drive`、`drive:drive:readonly`、`drive:file`、`drive:file:upload` | `drive +member-add`、`drive +upload` |
| 云盘目录 | `space:folder:create`、`space:document:retrieve` | `drive +create-folder`、`drive files list` |
| 文档权限 | `docs:doc`、`docs:permission.member:create`、`docs:permission.setting:read`、`docs:permission.setting:write_only` | `drive +member-add`、`drive +permission-get-setting` |
| 知识库 | `wiki:wiki`、`wiki:wiki:readonly`、`wiki:node:create`、`wiki:space:retrieve` | `wiki +node-create`、`wiki +move`、`wiki +space-list` |
| 搜索 | `search:docs:read` | `drive +search`（查重、找已有笔记） |
| 发消息 | `im:message`、`im:message:send_as_bot` | `im +messages-send` |

`drive +member-add` 与 `drive +permission-*` 的接口定义里还列了 `sheets:spreadsheet`、
`bitable:bitable`、`bitable:app` —— 那是飞书权限接口的通用申请项，
**只在要给表格/多维表格开权限时才需要**，本 skill 不涉及。

## 申请链接

把下面这串 scope 一次贴进开发者后台的申请页：

```
docx:document
docx:document:create
docx:document:readonly
drive:drive
drive:drive:readonly
drive:file
drive:file:upload
space:folder:create
space:document:retrieve
docs:doc
docs:permission.member:create
docs:permission.setting:read
docs:permission.setting:write_only
wiki:wiki
wiki:wiki:readonly
wiki:node:create
wiki:space:retrieve
search:docs:read
im:message
im:message:send_as_bot
```

申请页：

```
https://open.feishu.cn/page/scope-apply?clientID=<你的 App ID>
```

`scripts/feishu/publish.mjs` 报缺 scope 时会按 `FEISHU_APP_ID` 拼这个链接；未设置则给应用列表页 `https://open.feishu.cn/app`。

后台开通后**应用要重新发版**才会生效。发版后跑一次自查：

```bash
lark-cli auth status
lark-cli drive files list --page-size 1 --format json   # 不再报 99991672 即通过
lark-cli wiki +space-list --format json
```

## 身份说明

当前 `strict-mode=bot`，只能用 bot 身份：

- **bot 建文档**：`docs +create` 会自动尝试给「当前 CLI 用户」授 `full_access`。
  但本机**没有登录 user 身份**，所以这个授权会 `skipped` —— 文档建出来是 bot 的，
  你自己能不能打开取决于权限设置。
- **想让文档直接归属你的账号**：需要 `lark-cli config strict-mode off` 再
  `lark-cli auth login`。这是改身份策略的操作，**必须用户自己确认后执行**，
  不要 agent 擅自切。
- **user 身份的额外要求**：`lark-cli auth login` 需要浏览器授权或扫码，
  只能由人完成。

## 报错对照

| 现象 | 含义 | 处理 |
|---|---|---|
| `99991672 app_scope_not_applied` | 应用缺 scope | 按上表开齐 + 重发版 |
| `3380002 Invalid document_id` | 文档 ID 不对 | 检查 `--doc` 传的是 URL 还是 token |
| `invalid param` + `1770001` | 参数不对（常见于 `--file` 路径越界） | 文件必须在 CWD / 临时目录 / `~/files` 下 |
| `unsafe file path` | 同上，路径超出允许范围 | 改用 CWD 相对路径 |
