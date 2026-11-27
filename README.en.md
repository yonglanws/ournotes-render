# ournotes-render

**A headless, pure-API video renderer for Our Notes style Live2D story scenes.**

Give it a scene prompt or an `ournotes.story-script/1` director script; the backend performs **AI casting & adaptive RAG retrieval → persona-grounded dialogue writing & polishing → director storyboarding & acting validation → TTS synthesis → on-demand cloud asset materialization → episode compilation → headless Chrome frame capture → Rust native audio mixing & encoding → MP4**, returning the finished video over HTTP. Rendering uses this repository's own `StorySession` engine (the game's native 13:6 dialog UI, Live2D shaders, stages, and camera).

This repository keeps only the video rendering framework (the chart player, UI preview, and standalone browser player have been removed). Bots and external clients only call the HTTP API; the official AstrBot adapter lives in [astrbot_plugin_ournotes_script](https://github.com/yonglanws/astrbot_plugin_ournotes_script).

## Features

- **Zero-local-site cloud-first runtime & strict `cloudOnly` mode**: `paths.site` and `paths.siteFormat` default to `""`, and `assets.cloudOnly: true` (`OURNOTES_ASSETS_CLOUD_ONLY=true`) enforces strict cloud-only isolation. On startup, the host bootstraps a lightweight cloud runtime into `paths.cache/cloud-site` from `https://storage.bdon.moe/moenotes` using 8-way concurrent downloads and atomic async writes, then materializes only the Live2D models, stages, BGM, SE, frames, post-effects, particle effects, stills, and rule transitions required by each script.
- **29 bundled BanG Dream! Our Notes character personas (`personas/`)**: Ships 29 structured non-PJSK persona sheets across 4 groups (`家团`, `梦限大`, `茉团`, `鸡狗`), auto-discovered whenever `story.personaDirs` is omitted (override/extend via custom directories or disable with `OURNOTES_STORY_PERSONA_DIRS=none`). Strips chatbot-only protocol boilerplate, injects high-density persona voice anchors and official per-character cadence targets across dialogue, polish, and director review, and enforces deterministic OOC / pairwise-addressing checks.
- **Unified three-stage `hybrid` / `agent` pipeline + adaptive multi-facet RAG**:
  - Supports `staged` (default), `hybrid` / `agent` (context-isolated three-stage tool-driven workflow: Phase 1 read-only exploration across cast/corpus/assets, Phase 2 isolated persona dialogue drafting + anti-cliche/slash-linebreak linting + persona critic, Phase 3 storyboarding, voice direction, and acting director review with automatic fallback to `staged`), and `single`.
  - Adaptive semantic RAG (`host/rag/`) using `qwen3-embedding-8b` + `qwen3-reranker-8b` RRF reranking (with automatic BM25 + CJK bigram lexical fallback), facet isolation between dialogue voice and `directing_precedent` chunks, and adjacent-context expansion.
- **Native Rust NAPI-RS export engine & WebGL2 rawvideo pipeline**: `native/ournotes-export-rs/` provides both a NAPI-RS native addon and CLI binary (with automatic JS/FFmpeg fallback) for Symphonia audio decoding, CRI ducking & lip-sync envelopes, WebGL2 3-slot PBO BT.709 `YUV420p` capture + `RawFramePipeSender` buffer pooling, local binary WebSocket zero-copy streaming with zero-payload static-frame repeat, Intel QSV (`-low_power 1`) / NVIDIA NVENC / AMD AMF / `libx264` / `libx265` (`video.codec: h264 | hevc`), and bitstream-preserving BT.709 VUI MP4 remuxing.
- **Full cloud Chinese semantic catalog & official ADV direction**: Bundled semantic catalog (**343** stages, **91** BGMs, **345** SEs, **267** Live2D models [209 TW + 58 JP], plus donor indices for frames/post-effects/effects/stills/transitions), 2-person `left`/`right` + `middle` and 3-person `far-left`/`center`/`far-right` + `near` framing with single-speaker `close` shots, `_L`/`_R`/`_C` directional motions, listener reactions, character-exclusive motion guards, DoF auto-reset, and camera restraint. See [Story director](docs/story-director.md).
- **Easy Config presets, interactive wizard & production Docker deployment**: Run `npm run init-config` to generate `config.yaml` and `.env`; configure hardware/RAM quickly via `OURNOTES_GPU_PROFILE` (`intel|nvidia|amd|cpu`) and `OURNOTES_MEMORY_PROFILE` (`standard|low`); deploy with multi-stage `Dockerfile` plus Intel / NVIDIA GPU Compose overlays (with bundled `personas/` and pure-env zero-`config.yaml` startup).
- **Deterministic frames & safe defaults**: Fixed 1/30 s virtual clock with event-rebuilt audio; secrets come from environment variables only; strict SSRF protection on caller URLs; optional Bearer auth and sliding-window rate limiting; CORS off by default.

## Quick start

### Option 1: Local installation (recommended wizard)

Requires Node.js 22+, Chrome/Chromium/Edge, and ffmpeg (`npm install` installs `ffmpeg-static`; if unavailable, set `video.ffmpegPath`). A Rust toolchain (`cargo`) is optional for building the native Rust export accelerator.

```sh
npm install                    # one install; host/ is an npm workspace
npm run init-config            # interactive config.yaml & .env generator (or cp config.example.yaml config.yaml)
# Optional: build native Rust NAPI/CLI export engine (falls back cleanly to JS/FFmpeg if skipped)
npm run build:rust

npm run check                  # verify config, bundled personas, ffmpeg, Chrome, site mode, and voices
npm start                      # API: http://127.0.0.1:9881

curl -sS http://127.0.0.1:9881/api/v1/health
```

### Option 2: Docker Compose (pure-env cloud-only deployment)

The Docker image bundles the compiled Rust NAPI exporter, Chromium, ffmpeg, and the 29 `personas/` sheets, defaulting to `OURNOTES_ASSETS_CLOUD_ONLY=true`:

```sh
cp .env.example .env           # set OURNOTES_LLM_API_KEY / BASE_URL / MODEL (or use npm run init-config)

# Default CPU / SwiftShader:
docker compose up -d --build

# Intel iGPU / Arc (QSV + VAAPI / Vulkan):
docker compose -f docker-compose.yml -f docker-compose.intel.yml up -d --build

# NVIDIA GPU (NVENC + Vulkan):
docker compose -f docker-compose.yml -f docker-compose.nvidia.yml up -d --build
```

Set `BUILD_MIRROR=cn` in `.env` to use China mirrors (`rsproxy.cn` + `npmmirror.com`) during Docker builds.

### TTS & API usage

TTS supports GPT-SoVITS (`api_v2`) and Irodori-TTS (OpenAI-compatible `/v1/audio/speech`), configured via `tts.provider` using the same schema as [MySekaiStoryteller-API](https://github.com/yonglanws/MySekaiStoryteller-API). See [TTS guide](docs/tts.md).

```sh
npm run tts:check                          # inspect the voice table
npm run tts:check -- --synthesize          # synthesize one test line per voice into output/tts-check/
```

Generate a video:

```sh
curl -sS -X POST http://127.0.0.1:9881/api/v1/generate \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"A quiet talk after school about the next live","pipeline":"hybrid","timeout":1800000}'
```

Add `"wait": false` for an async task, poll `GET /api/v1/tasks/:id`, and download the MP4 from `GET /api/v1/download/<file>`. See [Render host](docs/host.md) for the full API, configuration, RAG/Rust details, and security notes.

## Optional offline tools & official benchmark

```sh
# Optional: download a published bdon.moe episode, UI/fonts, audio, and Live2D models to resources/site
npm run host:fetch-story -- --adv 10610 --lang ja --out resources/site

# Render that episode directly (no AI/TTS)
npm run host:render-story -- --site resources/site --story stories/10610.json --lang ja \
  --core resources/site/vendor/live2dcubismcore.min.js \
  --motionsync resources/site/vendor/live2dcubismmotionsynccore.min.js \
  --out output --job bdon-10610

# Compile and render a local director script
npm run host:site-story -- --site resources/site --base stories/10610.json \
  --script host/fixtures/director-demo.json --adv 90001 --lang ja --title "ライブのあとで"
npm run host:render-story -- --site resources/site --story stories/90001.json --lang ja \
  --core resources/site/vendor/live2dcubismcore.min.js \
  --motionsync resources/site/vendor/live2dcubismmotionsynccore.min.js \
  --out output --job director-demo

# Multi-band official bdon.moe short-prompt restoration & frame-audit benchmark
node scripts/stories/official-bench.mjs --mode eval --pipeline hybrid --render --render-limit 2
```

Local assets stay in `resources/` and `cache/` (git-ignored); the repository redistributes no game data or Live2D runtimes.

## Documentation

| Topic | Doc |
| --- | --- |
| API, cloud runtime, `hybrid`/RAG, Rust export, Docker, security | [Render host](docs/host.md) |
| Host performance tuning and long-render stability notes | [Host tuning](docs/host-tuning.md) |
| TTS voice table, reference audio, weights/LoRA, emotions, voice test | [TTS guide](docs/tts.md) |
| Standalone AstrBot plugin: `/视频对话`, `/剧本生成` | [astrbot_plugin_ournotes_script](https://github.com/yonglanws/astrbot_plugin_ournotes_script) |
| Director script, camera/acting, AI direction rules | [Story director](docs/story-director.md) |
| CLI authoring, checks, builds, shot sheets (experimental) | [Story author](docs/story-author.md) |
| Story data, fonts, audio, models | [Story data format](docs/story-data-format.md) |
| Product and model data formats | [Data format](docs/data-format.md) |
| Story engine feature coverage | [Story features](docs/story-features.md) |
| CRI Lips | [CRI Lips](docs/crilips.md) |

## Development & testing

```sh
npm test                  # unit tests (engine, story-author, Live2D, director script)
npm run test:host         # host tests (queue, AI, RAG, personas, TTS, Rust export, Docker, API, browser smoke)
npm run test:stories      # official baseline, AI quality, command audit, and benchmark tests
npm run test:rust         # Rust native export workspace unit tests (core/audio/encode/bridge/napi)
npm run build:rust        # build release Rust CLI & NAPI addon
npm run lint              # ESLint
```

See [Render host](docs/host.md#测试) for additional scripts (`baseline:stories`, `eval:stories`, `audit:stories`, `audit:frames`) and E2E environment variables.

## License

Based on [empty-sekai/ournotes-player](https://github.com/empty-sekai/ournotes-player) (AGPL-3.0-only). Game assets, trademarks, Live2D Cubism Core, LLM, and TTS services keep their own licenses; this repository ships none of them.
