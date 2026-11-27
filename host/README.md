# host

无头、纯 API 的 Our Notes 风格 Live2D 视频渲染后端。它运行本仓库的 `StorySession`（游戏剧情 UI、Live2D 着色器、13:6 舞台），并在后端完成队列、自适应 RAG 检索、AI 编剧（`staged` / `hybrid` / `agent` / `single`）、GPT-SoVITS / Irodori TTS、按需云端资产物化、逐帧渲染、Rust 原生混音与 MP4 编码。

完整说明见 [../docs/host.md](../docs/host.md)，导演脚本格式见 [../docs/story-director.md](../docs/story-director.md)，TTS 配置与试音见 [../docs/tts.md](../docs/tts.md)。

```sh
# 在仓库根目录执行（host 是 npm workspace）
npm install
npm run init-config  # 交互式生成 config.yaml 与 .env（也可手动 cp config.example.yaml config.yaml）
npm run build:rust   # 可选：编译 native/ournotes-export-rs 原生导出插件
npm run check        # 检查配置、29 份内置人设、ffmpeg、Chrome、站点模式、音色
npm start            # API: http://127.0.0.1:9881
npm run tts:check    # 列出音色；加 -- --synthesize 逐角色试音
```

- **零本地站点云端优先**：`paths.site` 与 `paths.siteFormat` 默认均可留空（或设 `assets.cloudOnly: true`），启动时自动在 `paths.cache/cloud-site` 初始化云端底座并按需拉取所用资产；也兼容本地 `ournotes.story-manifest/2` 站点格式或 `nnnotes.product/1` 产品站点。
- **内置 29 份人设**：仓库根目录 `personas/` 内置 29 份 BanG Dream! Our Notes 非 PJSK 角色卡，省略 `story.personaDirs` 时自动发现并参与台词/润色/RAG 检索（`OURNOTES_STORY_PERSONA_DIRS=none` 可禁用）。
- **原生 Rust 加速**：`host/export/` 与 `native/ournotes-export-rs/` 提供 NAPI-RS / CLI 原生混音、WebGL2 PBO RawVideo 缓冲池、二进制 WS 零拷流桥接与静态帧复帧；未编译或设 `video.useRustExporter: false` 时自动回退到 JS/FFmpeg。
- **安全与密钥**：LLM / RAG / TTS / API 密钥只从环境变量读取（`*Env` 字段）；TTS 音色表使用本项目自有格式（`tts.voices` / `voices.yaml`）。

命令行工具：

```sh
node host/tools/fetch-story.mjs --adv 10610 --lang ja --out resources/site
node host/tools/render-story.mjs --site resources/site --story stories/10610.json --lang ja \
  --core resources/site/vendor/live2dcubismcore.min.js --out output --job bdon-10610
node host/tools/site-story.mjs --site resources/site --base stories/10610.json --list --lang ja
node host/tools/ai-site-story.mjs --site resources/site --base stories/10610.json --lang ja \
  --prompt "ライブのあとの会話" --adv 90002 --minutes 2
```
