# pipeline-config.json 参数说明

## root

所有固定参数的单一真源。脚本自动读取本文件，改这里就等于改整个 skill 的行为。文档只引用字段名，不重复写数值。

## segmentation

切段规则：① <= direct_max_seconds（50 分钟）直接处理不分割；② > split_min_seconds（60 分钟）才切段，每段 segment_seconds（50 分钟），相邻段重叠 overlap_seconds（1 分钟）；③ 切完后末段长度 < min_tail_seconds（20 分钟）则并入上一段。50-60 分钟的中间区间按直切处理（本地引擎无单次时长上限）。

## whisper

本地 faster-whisper 引擎，不调用任何云端 API。device=auto 时优先 CUDA，不可用自动退回 CPU。max_concurrent=1：显存有限，ASR 必须串行执行。confidence 段是低置信片段的判定阈值（沿用引擎自己的温度回退判据），用来在没有字幕轨时补出第二条纠错路径。

## whisper.model_options

首次启动时由使用者确认用哪个模型。推荐值由 self_check.py 按实测 CPU 核数 / 内存 / GPU 给出；确认结果写回 whisper.model 并记进状态戳，之后不再问。

## runtime

目标运行环境是 1 核 / 3GB 的小服务器。转写、抽帧、OCR 都是吃 CPU 和内存的重活，必须共用一把锁串行 —— 并行跑会把内存撑爆、把唯一的核抢成时间片。锁放在状态目录里，所以同一台机器上跑不同视频也会互相排队（这在单核机器上是对的）。

## alignment

双路比对参数：字幕轨与 ASR 结果的相似度阈值、纠错比例告警线。

## frames

候选帧：场景切换 + 固定间隔兜底，dHash 感知去重。间隔自适应：实际间隔 = max(min_interval_seconds, 段长/max_candidates_per_segment)，避免 50 分钟一段产出上百张候选、十几张拼版把视觉 token 吃光。candidate_width 是候选帧的缩放宽度 —— 候选只用来拼版（最终入选图会回到原视频重抽全分辨率），所以存小图省磁盘也省 CPU；scene_skip_keyframes 让场景检测只解码关键帧，实测 3 分钟 1080p 从 25.9 秒降到 0.46 秒（约 57 倍），单核服务器上这是唯一跑得动的做法。代价：不在关键帧上的画面切换会漏掉，由固定间隔兜底覆盖。

## sections

章节候选切点：静音间隔 >= min_gap_seconds 视为候选切点；超长无停顿段按 max_section_seconds 强切。context_chars 是切点证据里左右文案的截取长度。max_section_seconds 调小到 240：切出来的「小节」是骨架的最小单位，主 agent 再把小节编成「章 → 小节 → 子小节」的树（参考稿的 一、/ 1.1 / 1.1.1）。粒度粗了就编不出三级结构，粒度细了主 agent 的命名成本上升。

## narrative

文字稿（可读逐字稿）的成段规则。段落由脚本从逐字稿分段机械拼成：累计到 paragraph_max_chars 且以句末标点收尾就断段；两段之间静默超过 paragraph_gap_seconds 也断段。paragraph_min_chars 是段落的最小长度，太碎的句子先攒着。emphasis 是子 agent 标出来的加粗句（必须能在逐字稿里逐字找到），gap 是**确认**缺料的位置 —— 静默和标点都不能证明缺料，只有子 agent 明确说那里没转写出来才算。

## selection

选图数量按视频时长折算，不再用固定条数：旧的固定值是按 7 分钟一段设计的，切段改成 50 分钟后长视频的图片密度塌了 4-6 倍。目标张数 = 时长(分钟) × images_per_minute，绝对上下限只做兜底。算法见 scripts/selection_budget.mjs。

## download

B 站 WAF 在机房 IP 上拦浏览器 UA；工具型 UA 可通过。B 站实测（2026-11-30）：无 cookie 最高只能下 720P（1080P 要大会员），且拿不到 CC 字幕轨 —— 双路纠错要靠登录态。cookies_file / cookies_from_browser 填上就能拿到字幕和 1080P。write_subs（默认 true）控制是否落字幕轨，sub_langs（默认 zh-Hans,zh-CN,zh-Hant,en）是下载字幕的语言优先级。

## asr_view

逐字稿两种视图的每段字节数。实测于真实产物：完整 asr.json 每段 508B（11 个字段，缩进换行），模型视图 asr.slim.json 每段 186B（4 个字段）。text_bytes_estimate 是每段正文的大致长度，用来把「JSON 结构的开销」与「正文本身」分开算 —— 前者是可以砍掉的，后者是必须读的。segments_per_minute 是语音密度估计值，用来推算长视频的逐字稿读入量。

## notes

笔记校验的可调阈值与附录标题。grounding_min_ratio 是要点与逐字稿的字符重合度下限，低于它报 POINT_NOT_IN_TRANSCRIPT（告警级，不阻断交付）—— 要点是概括句，阈值太严会误报。appendix_titles 是两个附录的默认标题：人物/事件速查表来自子 agent 的 events（时间线 + 意义），核心论点来自 claims（可摘录的判断句）。没有对应数据就不渲染这个附录。

## library

分类归档。root 在 Step 0 初始化引导时与 workspace.work_root 一并确认并写回本文件；若未配置则以 default_root 作为推荐项。

## self_check

首次使用自检。state_dir 为空时落到 <skill_root>/state 或 ~/.cache/video-to-notes-layered。只有上一次体检 ok=true 且仍在 max_age_days 内才跳过复用；失败过的体检不会被缓存成通过。

## execution

编排执行器适配：auto 根据分段数与宿主是否支持 sub-agent 自动路由（supports_subagent 缺省按 false 处理，不假设宿主支持子代理）；也可显式指定 subagent / serial-batch / single-pass。local-lite 与开启 remote_ssh 的预设强制走 serial-batch（subtitle_only / 外部钩子 / SSH 包装只有命令规划路径能执行）；local-lite 无字幕又无 external_asr_hook 时直接报 [LOCAL_LITE_NO_ASR_SOURCE]。

## profiles

算力与环境预设：local-lite（在线/内嵌字幕优先 + 可插拔外部 ASR 钩子，零本地重算力）、cloud-server（高配云主机或 SSH 远端全速执行）、local-full（默认 1 核/3GB 串行全套本地离线）、mac-silicon（Apple Silicon 优先 mlx-whisper Metal 加速）。

## delivery

多出口交付配置：支持 local-markdown（本地 Markdown + assets）、archive-library（分类知识库归档与索引）、summary-card（精简摘要卡片，适配 IM 机器人）、feishu-doc（飞书云文档，可选）。

## delivery.feishu

飞书发布适配器：lark-cli（仓库自带 scripts/feishu/）或 host-plugin（如 OpenClaw 的 feishu_doc / feishu_drive 插件）。enabled 不是手填的开关：首次初始化对齐时 --targets 含 feishu-doc 就写回 true，否则 false。

## workspace

临时工作区根目录（存放下载源、音频切片、抽帧产物与日志），必须与 library.root（成品知识库）分离，避免在知识库内生成 _work 目录。

## onboarding

首次运行前必须对齐的初始化契约状态（work_root / library_root / model / profile / cookies_file / delivery）。completed=true 且 version 匹配时跳过新手引导；`--complete-onboarding` 必须一次给齐 6 个参数（`--model` / `--profile` / `--work-root` / `--library-root` / `--cookies-file` / `--targets`），缺任一报 `[ONBOARDING_INCOMPLETE]`。

## background

后台作业执行器（`scripts/job_runner.mjs`）的配置。`writer_cmd` 是写作钩子命令模板（占位符 `{task}` / `{part_id}` / `{prompt_file}` / `{work_dir}` / `{skill_root}`，同时注入 `V2N_JOB_WORK_DIR` / `V2N_JOB_TASK` / `V2N_JOB_PART_ID` / `V2N_JOB_PROMPT_FILE` / `V2N_SKILL_ROOT`）：留空则作业停在 `awaiting_model` 等人来写，配了就由该命令自动写分段产物与成稿编辑层，整条流水线无人值守跑完。`log_tail_lines` 是 `job_runner.mjs logs` 的默认回看行数。注意空占位符会被 shell 吃掉（成稿阶段 `part_id` 为空），模板里给占位符加引号（`"{part_id}"`）或让钩子读 `V2N_JOB_*` 环境变量更稳。
