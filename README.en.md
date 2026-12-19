# video-summarize-note

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D20-5FA04E.svg)](package.json)
[![Local](https://img.shields.io/badge/transcription-100%25%20local-8A2BE2.svg)](references/pipeline-config.json)
[![Tests](https://img.shields.io/badge/tests-248%20passing-22A06B.svg)](scripts/)

> **Turn every video into one entry in your knowledge base.**

Most video summarizers hand you a paragraph of text that you forget five minutes later. This Skill does two things:

1. **Lets you watch a video in far less time** — a finished summary + a timestamped readable transcript + key frames, where every paragraph points back to a second in the original video.
2. **Turns the videos you've watched into a knowledge base** — each video is automatically categorized, tagged, credited with its source, and filed into a directory. The more videos you feed it, the thicker your library gets.

[中文文档](README.md) · [Full design notes](docs/说明与改进.md)

---

## Why this isn't just another video summarizer

|  | Typical video summarizer | video-summarize-note |
|---|---|---|
| **Output** | One block of prose, gone after you read it | A **finished summary** (numbered chapters / prose paragraphs / comparison tables / quote blocks / appendices) + a **timestamped readable transcript** + **key frames** — every paragraph jumps back to its moment in the video |
| **Lifecycle** | Read once, discarded | Filed into a categorized directory with front-matter and source attribution → **it accumulates into a usable knowledge base** |
| **Privacy** | Your video goes to someone else's server | **Everything runs locally** (faster-whisper + ffmpeg). **The video never leaves your machine**, and no API key is needed |
| **Reproducibility** | Every run gives a different answer | A fixed Step 0–8 pipeline, all knobs in one config file, **248 unit tests** — same inputs, same output |
| **Accuracy** | Never mentioned | Without a subtitle track, recognition confidence flags the parts it didn't hear well, and those get re-transcribed with your glossary as hotwords. Low-confidence segments are marked, not quietly passed through |
| **Scale** | Long videos break things | Videos over 60 minutes are split (50-minute segments, 1 minute overlap), processed in parallel, and stitched back into one continuous timeline |

---

## What your knowledge base looks like

Every processed video becomes a **knowledge entry with metadata** in your archive:

```
my-library/
├── AI & LLMs/
│   └── Architecting LLM Applications/
│       ├── notes.md          ← summary notes (front-matter carries category / tags / source / duration)
│       ├── transcript.md     ← readable transcript (same front-matter)
│       ├── assets/           ← the selected key frames
│       └── meta.json         ← machine-readable metadata (category score, confidence, origin path)
├── Software Engineering/
│   └── ...
└── Business & Careers/
    └── ...
```

Every note starts with structured metadata you can search and build on:

```yaml
---
title: Architecting LLM Applications
category: AI & LLMs
category_id: ai
tags: [AI & LLMs, LLM, Prompting, Prompt]
source: "https://www.bilibili.com/video/BV13f12zEERX"
duration: 3120.5
generated_at: "2026-11-30T13:00:40.679Z"
archived_to: "my-library/AI & LLMs/Architecting LLM Applications"
---
```

**Categories aren't guessed.** Keywords are scored by where they appear (title = 3, section headings = 2, body = 1); anything below the threshold lands in "Uncategorized". The rules live in `references/taxonomy.json` — edit it and you change how your library is organized.

**And the library has an index.** Every archive run regenerates an overview page plus one page per category:

```bash
node scripts/library_index.mjs --root <knowledge-base-root>
```

```markdown
# 知识库索引

> 共 128 条，8 个分类 · 生成于 2026-11-30T15:32:03.324Z

| 分类 | 条目数 | 总时长 |
|---|---:|---:|
| [AI 与大模型](AI与大模型/index.md) | 34 | 28:41:12 |
| [软件工程](软件工程/index.md) | 21 | 14:02:55 |

## AI 与大模型

- [大模型应用架构设计](AI与大模型/大模型应用架构设计/notes.md) — ⏱ 52:00 · #大模型 #Prompt · [来源](https://www.bilibili.com/video/BV...)
```

Without an index, a large library is just a pile of folders. With one, "did I watch a video about X last month?" finally has an answer.

---

## Quick start

```bash
git clone https://github.com/h20747909-cloud/video-summarize-note.git
cd video-summarize-note

# 1. Health check: ffmpeg / tesseract / faster-whisper + detect this machine's real capacity
node scripts/self_check.mjs

# 2. First run asks which transcription model to use — pick one for your hardware
node scripts/self_check.mjs --model small
```

`self_check` also tells you which backend actually works here (GPU vs CPU) and which models are already cached. **You're only asked once.**

Dependencies:

```bash
# system packages
brew install ffmpeg tesseract          # macOS
sudo apt install ffmpeg tesseract-ocr tesseract-ocr-chi-sim   # Debian/Ubuntu

# transcription engine
pip install faster-whisper yt-dlp
```

> Download the model **ahead of time** (`small` ≈ 460 MB). If your server can't reach huggingface, trigger the download locally once and copy `~/.cache/huggingface` over.

---

## How it works

```
Step 0  self_check          health check + pick the transcription model
Step 1  resolve_source      local file or URL (via yt-dlp)
Step 2  plan_segments       ≤50min as-is / >60min split into 50min chunks, 1min overlap
Step 3  process_segment     parallel sub-agents: transcribe → correct → pick frames → cut sections & write prose
Step 4  stitch_transcript   de-overlap + merge sections + assemble paragraphs → readable transcript
Step 5  compose_notes       place blocks → the agent groups sections into chapters and names them
Step 6  verify_and_export   consistency checks + effect metrics
Step 7  tag_and_archive     classify, tag, and file it into the knowledge base
```

Two rules hold the design together:

- **The main agent never reads the transcript body.** A sub-agent reads its own segment and hands back finished content — sections, prose paragraphs, tables, quotes. The main agent sees only section titles and time ranges, and its job is to group them into chapters and name them. Context stays flat no matter how long the video is.
- **Deterministic work lives in scripts.** Segmentation, placement, scoring, tagging, rendering — the model only does the judgement calls.

**Long jobs can run in the background.** Transcription and frame extraction take tens of minutes even on a 4-core box, and there is no reason to hold a turn open for them:

```bash
# start a background job: download → probe → segment → cut → ASR chain → frames / OCR
node scripts/job_runner.mjs start --source "<url-or-local-path>" --profile local-lite

# it stops at the model-writing boundary: per-segment prompts in artifacts/writing/, state in artifacts/job.json
node scripts/job_runner.mjs status
# after the model (or your writer_cmd hook) writes those files, resume: stitch → compose → verify → deliver
node scripts/job_runner.mjs resume <job-dir>
```

The background process stops at the model-writing boundary and lays out the files to write plus their prompts; `resume` picks up from there without redoing transcription or frame extraction. State, stages and checkpoints live in `artifacts/job.json`; logs live in `logs/job.log`.

---

## Capabilities

**Two finished documents, not two data dumps** — `notes.md` is a summary you can read as-is: multi-level chapter numbering (`一、` / `1.1` / `1.1.1`), prose paragraphs, comparison tables, quote blocks and key frames, closing with a people-and-events lookup table and a quotable-claims list. `transcript.md` is a readable transcript: split by topic (headings carry the time range), sentences assembled into paragraphs, key lines bolded, quotes pulled into their own blocks, every paragraph stamped with the timestamp you can jump back to.

**Content is checkable** — quotes must be findable verbatim in the transcript (`verify_notes` enforces it), table rows must match their header width, and paragraphs are checked by phrase-level coverage against the source: rewritten wording doesn't count, runs of original wording do. Invented content gets caught.

**Key frames** — scene-change detection plus a fixed-interval fallback, tiled into contact sheets the model reviews, with the picks re-extracted at full resolution from the source. The image budget scales with **video duration**, not a fixed count.

**Section boundaries with evidence** — the sub-agent holds its segment's raw transcript, so it cuts the segment where the topic actually turns and names each section; the boundaries carry time ranges, and the main agent receives a ready-made table of contents to group into chapters.

**Prose has to be grounded** — paragraphs aren't written from scratch, they're rewritten from the source. The checker measures phrase-level coverage against the original: reworded phrasing doesn't count, runs of original wording do. An invented paragraph can't produce a long matching run.

**Correction has a second source** — with an embedded subtitle track, the subtitle and the ASR output are compared directly. Without one, recognition confidence marks the shaky segments and they're re-transcribed with glossary hotwords and temperature fallback. The output records which segments had dual-source coverage.

**Details don't get dropped** — command names, filenames, and concrete numbers travel through a dedicated channel, and it's hard-enforced: a segment that submits no details is an error, not a silent loss.

**Archive + index** — classify, tag, credit the source, file it away, then refresh the library index (overview page + one page per category). It stays navigable no matter how many videos pile up.

**Built for a small server** — 1 core / 3 GB is enough: transcription, frame extraction and OCR share one CPU lock and run serially, candidates are stored small, and scene detection decodes keyframes only (measured: 3 minutes of 1080p went from 25.9 s to 0.46 s).

---

## Configuration

Every knob lives in **`references/pipeline-config.json`** — the single source of truth, read automatically by the scripts:

| Section | What it controls |
|---|---|
| `whisper` | Model, backend (GPU/CPU), compute type, confidence thresholds, retry settings, **the model option table** |
| `segmentation` | Segmentation rules: direct-mode cap, split threshold, segment length, overlap, tail-merge threshold |
| `selection` | Image density (scaled by duration, not a fixed count) |
| `frames` | Extraction interval, candidate cap, candidate width, keyframe-only decoding |
| `sections` | Silence threshold and duration cap for section candidates |
| `taxonomy` (`references/taxonomy.json`) | Your category system: names, directories, keywords |
| `library` | Knowledge base root and archiving behavior |
| `download` | yt-dlp settings: UA, quality, **login cookies** |
| `background` | Background jobs: the `writer_cmd` writing hook and default `logs` tail |

You're asked for the archive root on first use. If you'd rather not choose, it picks a default and writes it back so it never asks again.

---

## Supported inputs

- **Local video files** — processed directly
- **Video URLs** — fetched via yt-dlp (Bilibili, YouTube, and the rest of its site list)

**Bilibili needs a logged-in session for the full thing**: without cookies you get at most 720p (1080p needs a premium membership) and no CC subtitle track — and that subtitle track is exactly the second source for correction. Configure it and you get both:

```json
"download": {
  "cookies_file": "/path/to/cookies.txt",
  "cookies_from_browser": "chrome"
}
```

---

## Documentation

- [Full design notes & roadmap (Chinese)](docs/说明与改进.md) — architecture, token accounting, effect metrics, known limits
- [Optimization plan (Chinese)](docs/优化方案.md) — the 14-item effect + token optimization, with results

## Roadmap

- [ ] Full-text search across the library (transcripts + notes)
- [ ] Speaker diarization (the local engine currently always reports `null`)
- [ ] Incremental processing: cache by content fingerprint, redo only what changed
- [ ] More export formats: Obsidian / Lark Docs / HTML

## License

MIT

---

<details>
<summary>About the skill package name</summary>

The repository is `video-summarize-note`; the `name` inside `SKILL.md` is still `video-to-notes-layered` (renaming it would change the installed path). They refer to the same thing.

</details>
