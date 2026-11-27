# 无头渲染宿主（Our Notes 风格 Live2D 视频 API）

本仓库只保留**视频渲染框架**：无头、纯 API 的 Our Notes 风格剧情视频渲染器。它接收一句场景描述或一份
`ournotes.story-script/1` 导演脚本，在后端完成 **AI 分镜与剧本 → TTS 配音 → 按需拉取云端资源 → 编译 Our Notes 剧情 →
无头浏览器逐帧渲染 → 音频混合 → MP4**，通过 HTTP 返回视频。浏览器播放器、谱面播放与 UI 预览等无关功能已移除；
任何机器人或客户端只需要调用 HTTP API；官方对接的 AstrBot 插件已拆分为独立仓库
[astrbot_plugin_ournotes_script](https://github.com/yonglanws/astrbot_plugin_ournotes_script)。

与 [MySekaiStoryteller-API](https://github.com/yonglanws/MySekaiStoryteller-API) 的对应关系：

- **画风与引擎是 Our Notes**：直接运行本仓库的 `StorySession`（游戏自己的 13:6 对话 UI、Live2D 着色器、舞台、
  相机与字体），不是 Project SEKAI 的 PixiJS 渲染器。
- **队列、AI 写作、TTS 全部在后端**：客户端不配置 LLM/TTS，也不维护队列。TTS 音色表是本项目自己的格式
  （`tts.defaultVoice` + `tts.voices` / `voices.yaml`），不读取 AstrBot 等外部机器人的配置；见 [TTS 配置与试音](tts.md)。
- **确定性渲染**：无头页面以固定 1/30 秒步进推进剧情，只在虚拟时间轴上取帧；音频由页面上报的播放事件在
  后端重建，不依赖实时录音速度。
- **导演脚本**：AI 不只写台词，还写镜头焦点、远近、横向平移、Live2D 动作/表情、听者反应、转场和留白。提示词
  按官方剧情的实测节奏（双人戏 36~44 句、每 3~4 句切一次、约 1.30 个动作/句、表情挂在动作上、双人戏常用
  `lookAt`）和 30 部官方剧情的镜头分布编写。格式与规则见 [导演脚本](story-director.md)。

## 目录

- `host/`：宿主源码（纯 ESM，Node 22+）
- `host/ai/`：提示词与三阶段管线（`prompt.js`、`staged.js`、`agentTools.js`、`storyWriter.js`）、结构化人设解析（`personaParser.js`、`personas.js`）、官方范例（`corpusExamples.js`）、演技/表情/口型校验与 Linter（`actingSemantics.js`、`officialLinter.js`、`dialogueLinter.js`、`validate.js`、`ttsText.js`）、语义目录筛选（`catalogSelection.js`）
- `host/rag/`：自适应多维语义检索（`storyCorpus.js`、`retriever.js`、`embeddingClient.js`、`rerankClient.js`、`vectorIndex.js`）
- `host/export/` & `native/ournotes-export-rs/`：Rust NAPI-RS / CLI 原生导出引擎（`ournotes-core`、`ournotes-audio`、`ournotes-encode`、`ournotes-bridge`、`ournotes-cli`、`ournotes-napi`）与分段协调器
- `host/render/`：无头渲染页与流管线（`renderer.js`、`page.js`、`pageServer.js`、`gpuYuv420.js`、`rawFramePool.js`、`audioMix.js`、`ffmpeg.js`、`mp4Muxer.js`）
- `host/story/`：站点目录、云端目录层与异步原子落盘（`cloudSite.js`、`fsAsync.js`、`cloudCatalogData.js`、`cloud-catalog.json`、`site-resources.yaml`、`siteFormat.js`）
- `personas/`：仓库内置 **29 份** BanG Dream! Our Notes 非 PJSK 角色人设卡（`家团` / `梦限大` / `茉团` / `鸡狗`），省略 `story.personaDirs` 时自动发现
- `scripts/init-config.mjs`：`npm run init-config`，交互式/非交互式 Easy Config 与 `.env` 生成向导
- `Dockerfile`、`docker-compose.yml`、`docker-compose.intel.yml`、`docker-compose.nvidia.yml`、`docker/entrypoint.sh`、`.env.example`：生产级多阶段 Docker 与 GPU 编排
- `scripts/stories/official-bench.mjs`、`scripts/stories/bench-corpus.mjs`：官方 `bdon.moe` 多团极简提示词还原与逐帧对照评测工具
- `host/tools/build-cloud-catalog.mjs`：离线从 `assets.bdon.moe` 与 `storage.bdon.moe/moenotes` 采集并生成全量云端中文语义目录
- `host/tools/fetch-story.mjs`：可选离线工具，下载一集公开剧情站点或按角色预下载模型到本地
- `host/tools/render-story.mjs`：不经过 AI/TTS，直接把一集本地剧情渲染成 MP4
- `host/tools/site-story.mjs`：把导演脚本编译到站点格式的剧情站点（`ournotes.story-manifest/2`）
- `host/tools/ai-site-story.mjs`：让 AI 直接为站点格式写导演脚本、合成 TTS、物化缺失云端资产并编译
- `host/tools/check.mjs`：`npm run check`，检查配置、内置人设、站点模式、ffmpeg、Chrome、音色
- `host/tools/tts-check.mjs`：`npm run tts:check`，列出音色并逐角色试音
- 配套 AstrBot 插件（独立仓库）：[astrbot_plugin_ournotes_script](https://github.com/yonglanws/astrbot_plugin_ournotes_script)，提供 `/视频对话` 与 `/剧本生成`
- `src/story/`、`src/live2d/`、`src/engine/`：剧情引擎、Live2D 运行时与渲染内核
- `scripts/story-author.mjs`：命令行编写/校验/构建/预览分镜图
- `config.example.yaml`：配置示例（含 5 分钟极速配置区）
- `voices.example.yaml`：角色音色表模板
- [TTS 配置与试音](tts.md)：音色、权重、情绪、翻译、试音与常见问题
- `host/tests/`：队列、AI、RAG、人设、Rust 导出、Easy Config、Docker 资源、TTS、云端物化、混音、API、无头浏览器与真实站点测试

## 前置条件与三种站点模式

| 需要 | 用途 | 说明 |
| --- | --- | --- |
| Node.js 22+ | 宿主 | 与引擎一致 |
| Chrome / Chromium / Edge | 无头渲染 | 宿主自动查找；`render.chrome` 可指定 |
| ffmpeg | 编码/解码 | 根目录 `npm install` 安装 `ffmpeg-static` 即自带；也可 `video.ffmpegPath` 指定 |
| 剧情站点（可选） | 游戏资源 | `paths.site` 与 `paths.siteFormat` 默认均可留空，自动启用零本地站点云端运行时 |
| Live2D Cubism Core | Live2D | `render.core` 指向本地 `live2dcubismcore.min.js` 或 URL；留空用 Live2D 官方 CDN（云端模式也会缓存到 `cloud-site/vendor/`） |
| OpenAI 兼容 LLM | AI 剧本 | `llm.baseUrl` / `llm.model`，密钥只从环境变量读取 |
| GPT-SoVITS / Irodori TTS | 配音 | `tts.provider` + `tts.baseUrl`；没有 TTS 也能渲染无声/仅有 BGM 的视频 |

**仓库不附带游戏资源。** 宿主支持三种运行模式：

1. **零本地站点云端优先模式（默认）**：`paths.site` 和 `paths.siteFormat` 都留空（`""`）。
   - 启动 `host/main.js` 时，`ensureCloudRuntimeBase()` 自动从 `https://storage.bdon.moe/moenotes` 初始化一个轻量云端运行时到
     `paths.cache/cloud-site`：拉取 `models.json`（TW）与 `jp/models.json`（JP）、MotionSync Core、可选 Cubism Core，
     以及种子剧情 `10610` 的非语音公共文件（跳过 `audio/adv_voice_*` 与全量 1,021 部剧情归档）。
   - 每次生成或编译剧本时，`materializeSiteStoryAssets()` 仅按该剧本实际用到的资源，从
     `https://storage.bdon.moe/moenotes` 与 `https://assets.bdon.moe` 按需拉取：
     - Live2D 模型（支持 TW 与 JP manifest 自动回退）；
     - 舞台背景（优先从 donor manifest 提取完整 prefab/shader/VolumeProfile；无 donor 时直接拉取 `.webp`，用 `webpDimensions()` 解析 RIFF/VP8X/VP8L/VP8 尺寸并由 `synthesizeStagePrefab()` 合成兼容 `AdvStage` prefab）；
     - BGM 与 SE（优先从 donor manifest 提取完整 `cues.json`/audio；无 donor 时直接拉取 `.m4a` 并由 `probeM4aCue()` 解析 MP4 `mdhd` 采样率与长度，记录到 `cloud-pool.json`）；
     - 画面遮罩、后期滤镜、粒子特效、CG 与规则转场（通过 `cloud-catalog.json` 中的 `donors` 索引定位 donor 剧情并按需拉取到 `official-bundles.json`）。
2. **本地 bdon 站点格式（`paths.siteFormat`）**：指向离线下载或局部准备的 `ournotes.story-manifest/2` 目录（如 `resources/site`）。
   若局部站点缺少部分舞台/BGM/SE/模型/特效，`materializeSiteStoryAssets()` 同样会按需补齐缺失的云端资源而不删除已有文件。
3. **nnnotes 产品站点（`paths.site`）**：指向你自己的游戏文件通过 [nnnotes](https://github.com/MetaSekaiLab/nnnotes) 构建的
   `nnnotes.product/1` 站点，走产品编译路径。

本地缓存与下载内容写入 `cache/` 与 `resources/`（均已 `.gitignore`），不会提交到仓库。

## 全量云端中文语义目录与 AI 选角筛选

为了避免 AI 在站点模式下盲选或受限于单集资源，`host/tools/build-cloud-catalog.mjs` 离线生成了全量简体中文语义目录
`host/story/cloud-catalog.json`（`ournotes.cloud-catalog/1`）与 `host/story/site-resources.yaml`（`ournotes.site-resources/1`）：

- **343 张舞台**（`adv_bkg_stage_*`）：包含简体中文名称、描述、`indoor`（室内/室外）、`timeOfDay`（白天/黄昏/夜晚）、`band`、
  `tags` 与 `kind: shared` 通用场地标记；`adv_bkg_stage_000217` / `000218` / `000333` 标为 `kind: "title"`，会自动从场景池过滤。
- **91 首 BGM**（`sound_bgm_adv_*`）：覆盖全量常驻与活动曲目（含 `sound_bgm_adv_f6b483` 等），附带中文曲名、情绪、节拍与用途。
- **345 条 SE**（`sound_se_adv_*`）：附带中文名称、分类与适用动作。
- **267 套 Live2D 模型（209 TW + 58 JP）**：按角色、所属乐队（`MyGO!!!!!`、`Ave Mujica`、`梦限大`、`家团`、`茉团`）与服装后缀分组，
  并包含预提取的动作/表情列表。
- **扩展资源 Donor 索引**：覆盖 **53** 个画面遮罩（`frames`）、**14** 个后期滤镜（`postEffects`）、**10** 个粒子特效（`effects`）、
  **349** 张 CG（`stills`）与 **6** 个规则转场（`transitions`）。

AI 提示词与编译集成（`host/ai/catalogSelection.js`、`host/tools/site-story.mjs`）：

- `readSiteCatalog()` 默认 `castOnly = false`、`cloud = true`，将全量云端目录并入可用词表（显式传 `castOnly: true` 仍会按卡司过滤私有场地），
  使编译与校验接受全部云端合法资源 ID。
- 提示词构造不再使用盲目的 `.slice(0, 40)` / `.slice(0, 80)` 截断，而是按两字 CJK 切片 + 语义词库扩展 + `tone`/所属乐队匹配度打分，
  分类输出均衡的舞台、BGM 与 SE 候选集，并按角色与乐队整理服装列表。

## 可选离线工具：下载公开资源并渲染

以下工具为**可选离线工具**（正常使用 `npm start` 云端模式无需提前运行）：

```sh
npm install     # 根目录一次安装（host 是 workspace）

# 1. 可选：离线下载一集剧情（默认从 https://storage.bdon.moe/moenotes 读取，例如 10610「ライブ後」）
npm run host:fetch-story -- --adv 10610 --lang ja --out resources/site

# 2. 直接渲染这一集本地剧情（13:6、30fps、带原版 BGM/SE/语音）
npm run host:render-story -- --site resources/site --story stories/10610.json --lang ja \
  --core resources/site/vendor/live2dcubismcore.min.js \
  --motionsync resources/site/vendor/live2dcubismmotionsynccore.min.js \
  --out output --job bdon-10610
```

完整索引在 `https://storage.bdon.moe/moenotes/stories.json`（含标题、章节、命令数与语言），
用 `--adv <id>` 下载对应集；`--lang` 选择 UI/字体语言，剧情文本行通常自带五种语言。

`fetch-story` 会：
- 校验站点 URL（仅 http/https，拒绝 localhost/环回/私有/保留地址，并校验 DNS 与每次重定向）；
- 下载 `stories/<advId>.json`、公共文件、所选语言组（UI、字体、字体图集、文本）以及所有 Live2D 模型清单及其文件；
- 保持资源的内容寻址布局（`assets/<sha256>.<ext>[.gz]`），重复运行只补齐缺失文件；
- 把这一集合并进 `stories.json` / `models.json`，保留已经下载的其他集与模型，并更新 `site.json`；
- 把 Live2D Cubism Core 与 MotionSync Core 存到 `<site>/vendor/`，两者都不进 Git。

### 补齐其他角色的模型

`--adv` 只下载那一集剧情实际用到的模型。用 `--characters` 可按角色 key 离线预下载首选服装（下载模型清单与资源并合并进本地 `models.json` / `site.json`）：

```sh
npm run host:fetch-story -- --out resources/site \
  --characters chieri,hotaru,houka,mahoro,miku,shizuku,yomogi,raika,uika,umiri,nyamu,sub_viola,sub_kanata,sub_mortis
```

角色 key 取自模型 id（`adv_live2d_<key>_<number>_...`，副角色是 `sub_<key>`）；也可以直接传完整模型 id
指定某一套服装。重复运行会跳过已存在的资源。

`render-story` 不经过队列、LLM 或 TTS：它把站点清单交给页面，页面加载站点格式引擎，跑完整的
`StorySession`（场景、Live2D、UI、音频事件），宿主再混音并编码 MP4。输出在 `output/<job>.mp4`。
加 `--max-duration 20` 可以只渲染前 20 秒做快速检查。

### 渲染一份导演脚本（镜头 + 动作 + 听者反应）

`host/fixtures/director-demo.json` 是一份 9 句台词的连续场景导演脚本，包含：

- 三个角色、一个舞台、BGM；用 `positions` 换组，不反复 fade；
- `focus` 的构图点 2/5/6 + `camera: near/middle/far/close` + `track` 横移 + 一次 `zoom` 慢推；
- 台词开始前的听者反应（`actions` 的 `at: 0`），以及一次台词中段反应；
- `lookAt` 视线、`pause` 呼吸、无台词反应镜头（`action`）。

把它编译到下载好的站点并渲染：

```sh
npm run host:site-story -- --site resources/site --base stories/10610.json \
  --script host/fixtures/director-demo.json --adv 90001 --lang ja --title "ライブのあとで"

npm run host:render-story -- --site resources/site --story stories/90001.json --lang ja \
  --core resources/site/vendor/live2dcubismcore.min.js \
  --motionsync resources/site/vendor/live2dcubismmotionsynccore.min.js \
  --out output --job director-demo
```

`site-story` 会：

- 从底本与合并后的云端语义词表读取舞台、BGM、SE、遮罩/滤镜/转场、模型、动作、表情，校验脚本；
- 编译成新的 `episode.json`（包含 `Focus`、`Track`、`Motion`、`Expression`、`LookTarget`、`Talk` +
  `HostActions`、`Delay`、`FadeOut/FadeIn` 等官方命令）；
- 把字体产品切换为 browser-font 模式，让脚本里的新台词不会因字体图集缺字而变成方块；
- 写 `stories/<adv>.json`、内容寻址的 episode 资源，并更新 `stories.json`。

示例输出约 35.1 秒、1054 帧、1300×600、30fps、带 BGM。`--list` 可列出站点与云端合并后可用的舞台、BGM、SE、遮罩、滤镜、转场、模型、动作和表情：

```sh
npm run host:site-story -- --site resources/site --base stories/10610.json --list --lang ja
```

### 让 AI 直接写站点格式的剧情

命令行下也可以调用 `ai-site-story` 对本地站点（或 `cache/cloud-site`）生成导演脚本、合成 TTS、自动调用 `materializeSiteStoryAssets()` 补齐云端资源并编译：

```sh
npm run host:ai-site-story -- --site resources/site --base stories/10610.json --lang ja \
  --prompt "ライブのあと、灯と愛音と爽世が次の演奏について話す" --adv 90002 --minutes 2
```

输出会打印新剧情 manifest、生成的脚本 JSON 路径和行数；之后用 `render-story` 渲染。它能写的演出与 HTTP 队列相同，支持跨乐队选角、按乐队统一服装、以及完整的 `ournotes.story-script/1` 字段。

> 资源版权归 Bushiroad / Craft Egg / Ishimori 所有；下载与云端拉取脚本只用于本地、非商业的渲染测试。Live2D Cubism Core
> 与 MotionSync Core 受 Live2D 自己的许可约束；仓库不重新分发它们。

## 安装与启动

```sh
git clone https://github.com/yonglanws/ournotes-render.git
cd ournotes-render
npm install                       # 根目录一次安装；host 是 npm workspace
npm run init-config               # 交互式生成 config.yaml 与 .env（也可手动 cp config.example.yaml config.yaml）
npm run build:rust                # 可选：构建原生 Rust NAPI/CLI 导出引擎（缺省自动回退 JS/FFmpeg）
npm run check                     # 配置、29 份内置人设、ffmpeg、Chrome、站点模式（cloud-auto / cloud-only）、音色
npm start                         # API: http://127.0.0.1:9881
```

`npm run check` 会一次列出所有配置问题、拼写建议与组合预设提示；当 `paths.site` 与 `paths.siteFormat` 均为空时显示 `cloud-auto`，设 `assets.cloudOnly: true`（`OURNOTES_ASSETS_CLOUD_ONLY=true`）时显示 `cloud-only`。TTS 音色很多时，把 `tts.voicesFile` 指向 `voices.yaml`（模板见 `voices.example.yaml`），再用 `npm run tts:check` 试音；完整说明见 [TTS 配置与试音](tts.md)。

### Easy Config 预设与 Docker 生产部署

- **组合预设环境变量**：`OURNOTES_GPU_PROFILE`（`auto | intel | nvidia | amd | cpu`，别名 `OURNOTES_GPU_MODE`）与 `OURNOTES_MEMORY_PROFILE`（`standard | low`，4–8GB 内存/NAS 推荐 `low`），优先级低于细粒度 `OURNOTES_*` 环境变量、高于 `config.yaml`。
- **Docker 一键部署**：仓库提供多阶段 `Dockerfile`、`docker-compose.yml`、`docker-compose.intel.yml`、`docker-compose.nvidia.yml`、`docker/entrypoint.sh` 与 `.env.example`（已内置 Rust NAPI 导出引擎与 29 份 `personas/`，默认 `OURNOTES_ASSETS_CLOUD_ONLY=true` 纯环境变量启动，无需挂载 `config.yaml`）：

```sh
cp .env.example .env
# 编辑 .env 中的 OURNOTES_LLM_API_KEY / OURNOTES_LLM_BASE_URL / OURNOTES_LLM_MODEL（国内构建可加 BUILD_MIRROR=cn）
docker compose up -d --build
# Intel GPU（QSV + VAAPI）：
docker compose -f docker-compose.yml -f docker-compose.intel.yml up -d --build
# NVIDIA GPU（NVENC + Vulkan）：
docker compose -f docker-compose.yml -f docker-compose.nvidia.yml up -d --build
```

启动后：

```sh
curl http://127.0.0.1:9881/api/v1/health
```

`health` 会报告站点配置、ffmpeg、浏览器、LLM、TTS（音色数量/默认音色）和队列状态。`ffmpeg-static` 首次安装会下载
对应平台的二进制；如果安装脚本被 npm 策略或网络拦截，可执行 `npm install --ignore-scripts` 后把
`video.ffmpegPath` 指向系统 ffmpeg，或设置 `OURNOTES_FFMPEG`。

## 快速调用

### 一句话生成视频（同步）

```sh
curl -sS -X POST http://127.0.0.1:9881/api/v1/generate \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"放学后的教室里，灯和爽世聊起下次 Live","timeout":1800000}'
```

成功返回：

```json
{
  "success": true,
  "message": "Video exported successfully",
  "videoPath": "D:\\...\\output\\task-...mp4",
  "storyPath": "D:\\...\\output\\task-...story.json",
  "fileSize": 5242880,
  "duration": 41.2,
  "frameCount": 1236,
  "downloadUrl": "/api/v1/download/task-...mp4",
  "storyDownloadUrl": "/api/v1/download/task-...story.json",
  "tts": { "enabled": true, "lines": 24, "voiced": 24, "voices": { "高松灯": 18, "长崎素世": 6 },
           "fallbackLines": 0, "silentLines": 0, "failedLines": 0 },
  "warnings": [],
  "timings": { "totalMs": 95000, "renderMs": 41000 },
  "story": { "title": "…", "language": "zh-Hans", "lines": 24, "cast": [] }
}
```

### 异步任务（推荐给机器人）

```sh
# 提交
curl -sS -X POST http://127.0.0.1:9881/api/v1/generate \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"…","wait":false,"timeout":1800000}'
# -> {"success":true,"taskId":"task-…","status":"queued",...}

# 轮询
curl -sS http://127.0.0.1:9881/api/v1/tasks/task-…
# status: queued | running | completed | failed | cancelled
# phase: casting | dialogue | storyboard | writing | synthesizing | compiling | rendering | mixing | encoding | done
#        （staged 管线用 casting/dialogue/storyboard；single 管线用 writing/planning）
# progress: 0..1
```

`completed` 时 `result` 与同步响应相同。`POST /api/v1/tasks/<id>/cancel` 取消排队或运行中的任务。

### 渲染现成剧本

```sh
curl -sS -X POST http://127.0.0.1:9881/api/v1/render \
  -H 'Content-Type: application/json' \
  --data-binary @request.json
# request.json: {"script": { "format": "ournotes.story-script/1", ... }, "tts": true}
```

`script` 的完整字段见[导演脚本](story-director.md)和[剧情编写工具](story-author.md)。宿主会先校验并自动修复
已知问题（近似名称、重复 id、冲突站位），无法修复时返回 400 和 JSON Pointer 错误列表。

### 只校验剧本

```sh
curl -sS -X POST http://127.0.0.1:9881/api/v1/script/check \
  -H 'Content-Type: application/json' \
  -d '{"script": { ... }}'
```

返回 `{ok, errors, warnings, script}`；`script` 是套用自动修复后的文档。

## API 一览

| 方法 | 端点 | 说明 |
| --- | --- | --- |
| `GET` | `/api/v1/health` | 服务、站点、ffmpeg、浏览器、LLM/TTS、队列；无需鉴权（开启 `apiKey` 且未鉴权时自动脱敏 `site.dir`、`tts.baseUrl` 与 `ffmpeg`/`browser` 路径） |
| `GET` | `/api/v1/status` | 队列摘要 + 最近 50 个任务 + 产物数量 |
| `POST` | `/api/v1/generate` | 一句话/剧本生成视频；`wait:false` 返回 202（受滑动窗口限流保护，超限返回 429 + `Retry-After`） |
| `POST` | `/api/v1/render` | 与 generate 相同（语义上用于现成剧本；同受限流保护） |
| `POST` | `/api/v1/script/generate` | 只用 AI 写剧本并返回 JSON（不配音、不渲染；同受限流保护） |
| POST | `/api/v1/script/check` | 校验/修复 `ournotes.story-script/1` |
| GET | `/api/v1/tasks` | 最近任务列表 |
| GET | `/api/v1/tasks/:id` | 任务状态、阶段、进度、排队位置、结果 |
| GET | `/api/v1/tasks/:id/status` | 同上（别名） |
| POST | `/api/v1/tasks/:id/cancel` | 取消任务 |
| GET | `/api/v1/resources` | 站点目录：底本、舞台、音乐、音效、模型、动作、表情、音色名、人格名 |
| GET | `/api/v1/files?page=&limit=&sort=` | 分页列出 `paths.output` 中的 `.mp4` / `.json` |
| GET | `/api/v1/download/:filename` | 下载产物 |
| POST | `/api/v1/cleanup` | 立即清理超过 `queue.outputMaxAgeHours` 的产物 |
| GET | `/api/v1/cleanup/stats` | 清理策略与累计统计 |

### 请求字段（generate / render / script/generate）

`/api/v1/script/generate` 使用同一组 AI 字段（`prompt`、`base`、`language`、`mode`、`history`、`pipeline`、
`targetMinutes`、`maxLines`），但不接受 `script`、`tts`、`wait` 与队列字段。

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `prompt` | string | 场景/剧情要求；与 `script` 二选一 |
| `script` | object | 完整的 `ournotes.story-script/1`；优先于 `prompt` |
| `base` | string | 底本 manifest，如 `stories/10002.json`；默认 `story.base` 或站点第一篇 Normal |
| `language` | string | `ja` / `en` / `zh-Hant` / `zh-Hans` / `ko` |
| `mode` | string | `story`（默认）或 `chat`；`chat` 始终走 single、目标时长最多 1.5 分钟，并在提示词里带上最近对话 |
| `history` | array | `[{role, content}]`，最多读取最近 12 条；用于 chat 的选角与台词上下文 |
| `pipeline` | string | `single` / `staged` / `hybrid` / `agent`，覆盖本次任务的 `llm.pipeline`；`chat` 模式强制 `single` |
| `directorReview` | boolean | 可选：覆盖 `llm.directorReview`（在分镜/配音导演后追加演技终审与微调补丁） |
| `title` | string | 标题；留空由 AI 取 |
| `targetMinutes` | number | 目标时长，默认 `story.targetMinutes` |
| `maxLines` | number | 台词条数上限，默认 `story.maxLines` |
| `tts` | boolean | 本条任务是否配音，默认 `true` |
| `wait` | boolean | 默认 `true` 同步等待；`false` 立即返回 202 |
| `timeout` | number | 同步等待上限（毫秒），含排队；到点取消任务 |
| `priority` | number | 队列优先级，越大越先执行 |
| `userId` | string | 仅用于日志/公平性观测 |

## 配置

完整注释见 [config.example.yaml](../config.example.yaml)。要点：

| 配置 | 说明 |
| --- | --- |
| `paths.site` | 可选：nnnotes 产品站点目录（`nnnotes.product/1`）；留空且 `siteFormat` 也留空时自动启用云端运行时 |
| `paths.siteFormat` | 可选：本地 bdon 站点格式目录（`ournotes.story-manifest/2`）；留空时自动在 `paths.cache/cloud-site` 初始化云端运行时并按需拉取资源 |
| `paths.output` / `paths.cache` | 成片、故事 JSON、TTS 缓存、RAG 向量缓存与云端底座（`paths.cache/cloud-site`） |
| `assets.cloudOnly` | `true` = 严格纯云端隔离模式，强制忽略本地 `paths.site` / `paths.siteFormat`（env: `OURNOTES_ASSETS_CLOUD_ONLY`） |
| `bgm.enabled` / `bgm.volume` | BGM 总线开关与增益 `0.0..1.0`（官方默认 `0.7`；env: `OURNOTES_BGM_ENABLED` / `OURNOTES_BGM_VOLUME`） |
| `story.base` / `story.language` | 默认底本与语言；留空自动选择（云端模式默认种子底本 `10610`、语言 `zh-Hans`） |
| `story.cast` | 提供给 AI 的角色白名单（模型 id 或 character） |
| `story.maxOnStage` | 同台人数上限：3（默认，官方群像 `far-left/center/far-right` + `camera: near` 1.2×，近景仅单人 `close`）或 2（严格两人 `left/right` + `middle`，第三人换组进出） |
| `story.personaDirs` | 角色卡目录（默认自动发现仓库内置 `personas/` 共 29 份非 PJSK 角色卡；env: `OURNOTES_STORY_PERSONA_DIRS`，逗号分隔，`none` 或 `[]` 禁用；内置严格 `PJSK` 路径/软链隔离，支持结构化高权重注入与官方句长红线） |
| `story.personas` | 单条人格覆盖；与目录里的角色卡同名时覆盖它 |
| `llm.pipeline` | `staged`（默认）、`hybrid` / `agent`（统一三阶段上下文隔离 + 工具驱动流水线，失败自动回退 `staged`；env: `OURNOTES_LLM_PIPELINE`）或 `single` |
| `llm.agentMaxSteps` / `polishDialogue` / `directorReview` / `condenseDialogue` | Agent 工具轮次上限（env: `OURNOTES_LLM_AGENT_MAX_STEPS`）、对白润色开关、导演终审开关、过长台词精简开关 |
| `llm.rag.*` | 自适应语义检索（默认 `qwen3-embedding-8b` + `qwen3-reranker-8b` 双阶段 RRF 重排 + 词法降级，索引官方剧情、演出分镜范例与内置人设） |
| `llm.directorPlan` | 仅 `single`：先让 AI 写分镜计划再写完整剧本（默认关） |
| `llm.reasoningEffort` | 可选思考强度 `minimal`/`low`/`medium`/`high`，作为 OpenAI 兼容的 `reasoning_effort` 发送；空 = 服务端默认 |
| `llm.*` | OpenAI 兼容端点、模型、温度、重试；`apiKeyEnv` 只给环境变量名 |
| `tts.defaultVoice` | 没有单独音色的角色使用的参考音频：`refAudioPath` / `promptText` / `promptLang` |
| `tts.voicesFile` | 角色音色表文件（本项目自己的格式，模板见 `voices.example.yaml`）；路径相对仓库根目录 |
| `tts.voices` | 内联音色条目；与 `voicesFile` 同名时按字段覆盖、`aliases` 合并 |
| `tts.*` | provider（`gpt-sovits` / `irodori`）、端点、语言、语速/采样参数、`fragmentInterval`、并发、重试、失败策略 |
| `tts.irodori` | Irodori 推理默认值（model / numSteps / cfg / chunking / seed / 默认 LoRA / caption / emotionLabels） |
| `tts.required` | `true` = 任一句合成失败就让任务失败；`false`（默认）= 该句静音并写入 warnings |
| `tts.emotion` | 情绪的标签、全局语速/温度预设；角色的情绪参考音频写在 `voices[].emotions` |
| `video.*` | 分辨率、30fps、`codec`（`h264`/`hevc`）、`useRustExporter`（默认 `true`，env: `OURNOTES_USE_RUST_EXPORTER`）、`captureMode`（`auto`/`webcodecs`/`pipe`）、CRF、编码器（`auto`/`nvidia`/`amd`/`intel`/`libx264`）、音频码率、最大时长 |
| `render.*` | 预设（`standard` 1300×600 / `best` 1920×886）、Chrome 路径、GPU/软件渲染、Cubism Core、超时 |
| `queue.*` | 并发、队列容量、任务超时、产物保留 |
| `security.apiKeyEnv` / `allowPrivateServiceEndpoints` | 非空时 API 需要 `Authorization: Bearer <env 值>`；`allowPrivateServiceEndpoints`（env: `OURNOTES_ALLOW_PRIVATE_SERVICE_ENDPOINTS`）控制是否允许内网/本机 LLM/RAG/TTS 端点 |
| `server.cors` / `server.corsOrigins` | 打开 CORS 并给出精确来源白名单；不使用 `*` |
| `server.rateLimitWindowMs` / `server.rateLimitMax` | 单 IP 滑动窗口限流（默认 `60000` ms 内最多 `60` 次，env: `OURNOTES_RATE_LIMIT_WINDOW_MS` / `OURNOTES_RATE_LIMIT_MAX`；`0` 关闭），作用于 `/generate`、`/render`、`/script/generate`，超限返回 HTTP 429 `rate_limited` + `Retry-After` 头 |

### 密钥

**配置文件里没有可用的密钥字段。** 宿主只读取 `*Env` 指向的环境变量：

- `OURNOTES_LLM_API_KEY`：LLM 密钥
- `OURNOTES_API_KEY`：API 访问令牌（可选）
- `OURNOTES_TTS_API_KEY`：TTS 服务密钥（可选，取决于你的 GPT-SoVITS / Irodori 部署）

这些值不会出现在 `/health`、日志或剧本 JSON 中。

## 渲染管线

1. **AI 剧本**（`llm.pipeline: staged`，默认）：三次调用。① 选角：只给角色/舞台清单和用户要求，输出标题、小事件、
   2~3 名角色及各自在本场的作用、4~6 条大纲；结果不可用时回退到站点角色顺序。② 台词：只带选中角色的核心
   `story.personas` 段落、句式参考和大纲，用 `turns` 结构输出（一个角色的一次发言为一个 turn，内部 1~6 条
   `{ id, say, text }` 台词），这一轮看不到动作/镜头/BGM 清单；句数或总字数明显低于目标时长时自动请求补写
   （最多两次，保留原事件与人物关系）。③ 分镜：输入定稿台词、选中角色的动作/表情、舞台和 BGM，输出只引用
   `line` id 的演出 beat。合并时台词逐字取第二轮，第三轮即使写了 `say`/`text` 也只取演出字段；合并器还会把
   全场都有动作的分镜摘回到官方比例的静止句。`pipeline: single` 退回一次整本生成；角色池大于同台人数时先做
   一次快速选角（场景点名 → 短选角调用，失败保留完整池），此时 `llm.directorPlan` 可先写一份短计划（默认关）。
2. **校验与修复**：两条管线都经过 JSON 提取 → 结构校验 → 已知问题自动修复 → 最多 `llm.repairRounds` 轮定向修复。
   staged 的修复轮只重发分镜提示词，台词稿固定在上下文里，所以修几轮都不会把台词改坏；single 的修复轮在
   同一会话里追加上一轮输出与问题清单。分镜经修复仍不可用时，staged 退回默认走位与无动作演出的可用剧本，
   而不是让整个任务失败；结果里的 `stages` 记录每次调用的耗时与成败。校验器与
   [剧情编写工具](story-author.md)共用同一套规则。站点格式与云端模式的 AI 目录通过 `host/ai/catalogSelection.js`
   在全量云端语义目录（343 张舞台含室内/室外/时段标签且过滤标题黑屏、91 首 BGM、345 条 SE、209 TW + 58 JP = 267 套模型）
   中按 CJK 二字切片 + 语义/情绪/乐队打分进行分类精选，列出全部可用角色及其全部服装；选角提示词要求同一支乐队尽量统一到同一类服装
   （校服不同年级算同一类），个别没有该类的角色可以例外，因此可以写跨乐队剧情；用 `story.cast` 可以限定只从某个乐队选。
   选角轮会声明整场的 `tone`，分镜提示词要求 BGM 跟 `tone`、括号里的情绪和冒号后的用途一致：认真谈心/道歉/安慰/伤感场景里不要选轻巧、
   调侃、喜剧曲，没有合适的就省略。staged 合并按本场官方预算修剪过量的 focus/视线剪辑点，按分段同台人数归一化站位与镜头
   （2 人 `left`/`right` + `middle`，3 人 `far-left`/`center`/`far-right` + `near` 1.2×，仅单人特写用 `close`），并把换行比例调整到
   官方约 38% 两行（只在现有标点后移动换行，不改字词）；分镜修复后仍不可用时会退回「默认走位 + 无动作演出」。
3. **TTS**：按台词逐句调用 GPT-SoVITS 或 Irodori（可并发、磁盘缓存、可重试、失败降级；切换角色权重时串行）。
   Irodori 每个请求自带参考音频/LoRA/caption，没有权重状态；它只读日文，没有日文的句子会静音并记入
   `nonJapaneseLines`。角色音色来自
   `tts.defaultVoice` / `tts.voices` / `voicesFile`，不再读取 AstrBot 或其它外部配置；完整字段、匹配规则和试音步骤
   见 [TTS 配置与试音](tts.md)。`tts.textLang` 默认 `auto`（跟随剧本语言）；设为具体语言（如 `ja`）且与剧本语言不同
   时，先用 LLM 批量翻译。`tts.emotion.enabled` 打开时，一次 LLM 调用给每句选情绪标签，角色的 `emotions` 参考音频
   会覆盖 `refAudioPath`；没有情绪参考时，全局 `presets` 用 `speedFactor`/`temperature` 做语气差异。每句 WAV 被编译
   成一个 `story.sound` 产物，Talk 行写入 `VoiceIDs`；产品站点路径还写入 `Parameter1: "airlipsync_voice"`（宿主扩展）：
   既播放该句 TTS 语音，又按游戏自带的 timed pseudo lip sync 让嘴型在打字/整句期间运动；语音结束时嘴闭合。站点格式与云端
   路径写入 `VoiceIDs`/`voiceCues`，由页面解码波形给 MotionSync。API 结果的 `tts` 会报告实际使用的音色、回落到默认
   音色的句子、静音句子和失败句子对应的角色。
4. **并行预热、云端资产物化与编译**：
   - 在 AI 写本或脚本校验同时，`Pipeline` 即并发启动 `renderer.warm()`：复用按 `(siteDir, core, motionsync, outputDir)` 池化的 `pageServer`（`/warm/<id>/{config.json,job}` 长轮询），预先启动无头 Chrome 并加载 `/site-engine/*` 模块、字体、WebGL2 上下文并执行无竞争 `probeWebCodecs()`；取消或失败时联动 `AbortController` 回收未认领的预热浏览器。
   - 在云端模式或本地 `paths.siteFormat` 模式下，`synthesizeStory()` 与 `materializeSiteStoryAssets()`（`mapLimit(4)` 并发下载 + 缓存 donor 清单查询）并行执行，按剧本需求从 `storage.bdon.moe/moenotes` 与 `assets.bdon.moe` 自动补齐缺失的模型、舞台、BGM/SE、遮罩、后期滤镜、粒子特效、CG 与转场，再由 `buildSiteStory()` 编译成站点 manifest 与 `episode.json`（切换为 browser-font 模式）。
   - 在产品站点（`paths.site`）模式下，由 `Site.compose` 把剧本编译成底本的 `episode.json`/`story.json`，只替换故事、字体与 TTS 音轨；
     舞台、UI、着色器、BGM 仍来自底本站点。
   - 两种路径均将 `focus` 编译成 `Focus`（角色/站位/构图点），`track` 编译成 `Track`，`at: 0` 的 `actions` 编译成 Talk 前的
     `Motion`/`Expression`/`LookTarget`（按 `SIDE = { 1: "L", 3: "L", 5: "C", 7: "R", 9: "R" }` 解析方向后缀），台词中的
     `actions` 编译成 Talk 行的 `HostActions`，`fade`/`pause` 编译成 `FadeOut`/`FadeIn`/`Delay`。
5. **逐帧渲染与 Rust 原生导出管线**：无头 Chrome 打开（或直接接管已预热的）页面，`StorySession` 以固定 1/30 秒步进，`auto: true` 自动推进；`scheduleSiteActions` 在按字数估算回退时长前剥离 `<[^>]*>` 富文本标签，`SiteRecordingAudio.decodeVoices` 以 6 并发预解码语音。当 `video.useRustExporter` 开启且已编译 `native/ournotes-export-rs/`（NAPI-RS 或 CLI）时：
   - 页面使用 `GpuYuv420Converter`（WebGL2 3-slot PBO RGBA→BT.709 `YUV420p`）与 `RawFramePipeSender` 缓冲池，经由本地鉴权二进制 WebSocket 桥（`ournotes-bridge`）零拷贝推帧，并对静态帧发送零负载 `KIND_REPEAT_FRAME` 复帧指令；
   - `captureMode: auto` 在验证硬件 WebCodecs 快速可用时直编 H.264/HEVC（`StreamingMp4Muxer` 保留 `colr(nclx)` BT.709 色彩信息），否则走 Rust `PipeSession` / ffmpeg 管道。**不按墙钟播放音频**，渲染速度不影响成片时间轴。
6. **音频重建**：页面用自定义 `SilentAudio` 记录每次 `play/stop` 的游戏时间、cue、循环点、淡入淡出；优先通过 Rust `ournotes-audio`（Symphonia 解码 + CRI Ducking 与口型包络 + `bgm.volume` 增益）在 48 kHz 立体声时间轴混合输出 WAV，不可用时无缝回退至 JS `audioMix.js` + ffmpeg。
7. **编码与封装**：支持 H.264 与 HEVC（`video.codec: h264 | hevc`）及 Intel QSV（`-low_power 1`）/ NVENC / AMF / `libx264` / `libx265`，并通过 `ournotes-encode` 保留 BT.709 VUI 比特流封装 `+faststart` MP4。

### 为什么是 30 fps

`StorySession` 的固定步长是 `STORY_FRAME_RATE = 30`（`src/story/interfaces.js`）。输出 30 fps 时一帧对应一步，
时间轴最准确；其他帧率按整数步抽取或重复，默认不建议修改。

### Our Notes 风格从哪里来

画面完全由 `src/story/` 的 ADV 播放器产生：13:6 视口、游戏自己的对话框/立绘定位/相机/背景着色器/Live2D 材质。
宿主只负责驱动、取帧、配音与封装，不重画 UI。

## 部署与安全

- API 默认只监听 `127.0.0.1:9881`，且**默认没有鉴权**。需要对外提供服务时，设置 `security.apiKeyEnv` 指向一个
  令牌环境变量，或只让反向代理访问；`npm run check` 会在监听非回环地址且没有令牌时给出警告。开启 `apiKey` 后，未携带 Bearer 令牌访问 `/api/v1/health` 会自动省略 `site.dir`、`tts.baseUrl` 及 `ffmpeg`/`browser` 的本机可执行路径；服务端 500 错误统一返回 `"internal server error"` 并对日志/错误中的 URL 凭据、Bearer 令牌与敏感参数做脱敏。
- `/api/v1/generate`、`/api/v1/render` 与 `/api/v1/script/generate` 受单 IP 滑动窗口限流（`server.rateLimitWindowMs` / `server.rateLimitMax`，内存桶上限 4096）保护；触发限流返回 HTTP 429 `code: "rate_limited"` 并附带 `Retry-After` 响应头（与队列满 HTTP 429 `code: "queue_full"` 区分）。`TaskQueue` 会在任务终态释放闭包引用并按 `max(200, queue.maxSize * 10)` 上限裁剪历史记录。
- 无头 Chrome 在 Linux/NVIDIA 上默认可能落到 SwiftShader（表现为渲染只有 1~2 fps）。`render.gpu: true` 时把
  `render.chromeArgs` 设为 `["--use-angle=vulkan"]`，让 ANGLE 走 Vulkan；可用
  `chrome --headless=new --use-angle=vulkan --dump-dom` 的 WebGL renderer 字符串确认是否命中显卡。
- 渲染页面服务器只绑定 `127.0.0.1`，随机端口，任务 id 随机；页面只能读取 `/src`、`/host/render`、UI 测试模块、
  `/site-engine/`（按 Node 解析到的 `ournotes-player-site` 包）与当前站点，路径经过规范化，拒绝 `..`。
- CORS 默认关闭；需要浏览器直连时设 `server.cors: true`，并在 `server.corsOrigins` 写精确来源，不支持通配符。
- 宿主对**调用方提供的 URL**执行严格 SSRF 校验（仅 http/https、拒绝 localhost/环回/私有/保留地址，并校验 DNS
  解析结果）。LLM/TTS 属于运维配置，默认也拒绝私有地址；本地/内网的 GPT-SoVITS 或 Irodori 需要在
  `security.allowPrivateServiceEndpoints: true` 显式打开。
- 产物按 `queue.outputMaxAgeHours` 清理；下载文件名只允许单段安全字符，目录查询基于目录列表而非拼接路径。
- 游戏资源、Live2D Cubism Core、LLM 与 TTS 服务的使用分别受各自许可约束；本宿主不附带这些资源。

## 测试

```sh
npm test                     # 引擎/剧情/Live2D/导演脚本单元测试
npm run test:host            # 队列/AI/RAG/人设/Rust导出/Easy Config/Docker/TTS/混音/API/浏览器冒烟
npm run test:stories         # 官方语料/固定场景 AI 质量门/多团对比基准；缺外部语料时逐项 skip
npm run test:rust            # Rust 原生导出工作区单元测试（core/audio/encode/bridge/napi）
npm run lint                 # ESLint 检查
OURNOTES_SKIP_BROWSER=1 npm run test:host   # 没有 Chrome 的机器
```

多团官方剧本极简提示词还原与逐帧对比基准（`scripts/stories/official-bench.mjs`）：

```sh
node scripts/stories/official-bench.mjs --mode baseline
node scripts/stories/official-bench.mjs --mode eval --pipeline hybrid --render --render-limit 2
```

浏览器冒烟测试会启动一次真实的 headless Chrome，画 10 帧并编码 MP4，不需要游戏站点。
真实剧情渲染需要一个配置好的站点，可参考 `host/tests/e2e-render.test.mjs`：

```sh
OURNOTES_E2E_SITE=/path/to/site \
OURNOTES_E2E_CORE=/path/to/live2dcubismcore.min.js \
node --test host/tests/e2e-render.test.mjs
```

没有站点时，可以先用公开站点做一次真实的端到端渲染：

```sh
node host/tools/fetch-story.mjs --adv 10610 --lang ja --out resources/site
node host/tools/render-story.mjs --site resources/site --story stories/10610.json \
  --max-duration 10 --out output --job check-site
```

`--max-duration` 只截取前若干秒，适合确认浏览器、Live2D、UI、字体和音频都正常。
下载好站点后，也可以跑站点格式的端到端测试（渲染 8 秒并解码 MP4）：

```sh
OURNOTES_E2E_SITE=resources/site \
OURNOTES_E2E_CORE=resources/site/vendor/live2dcubismcore.min.js \
OURNOTES_E2E_STORY=stories/10610.json OURNOTES_E2E_LANG=ja \
node --test host/tests/e2e-site.test.mjs
```

导演脚本的端到端测试会把 `host/fixtures/director-demo.json` 编译到站点，渲染 12 秒并检查 `Focus` / `Track` /
`LookTarget` / `HostActions`：

```sh
OURNOTES_E2E_SITE=resources/site \
OURNOTES_E2E_CORE=resources/site/vendor/live2dcubismcore.min.js \
node --test host/tests/e2e-director.test.mjs
```

### 固定场景 AI 评估与命令审计

`scripts/stories/ai-eval.mjs` 用固定的 8 个双人场景离线调用 `StoryWriter`，逐场编译、做命令审计并计算与官方语料
相同的指标。场景和中文 logline 直接写在源码里（改动 logline 等于换评估基线）：

| # | label | 场景 |
|---|---|---|
| 1 | `rain-stop` | 雨后便利店屋檐下等雨停，一人想走，一人想再待一会儿 |
| 2 | `lost-ticket` | 检票口找不到车票，另一人嘴上不管却蹲下一起找 |
| 3 | `last-rehearsal` | 熄灯前为一句和声反复磨合，一人失去耐心，一人坚持再来 |
| 4 | `shared-snack` | 深夜厨房最后一份点心推来推去，谁也不肯先吃 |
| 5 | `one-umbrella` | 放学突然下雨只有一把伞，两人挤在伞下谁都不走快 |
| 6 | `before-stage` | 演出前十分钟一人在后台紧张失语，另一人笨拙地让她开口 |
| 7 | `missing-earring` | 更衣室少了一只耳环，一人安慰，一人翻遍每个角落 |
| 8 | `last-train` | 末班车进站前聊起明天，广播响了谁都没有先动 |

```sh
# 必需：站点格式的底本目录；报告写到仓库外（默认 <workspace>/../ournotes-ai-lab）
OURNOTES_CONFIG=/path/to/ournotes-player/config.yaml \
OURNOTES_SITE_FORMAT=/path/to/ournotes-player/resources/site \
OURNOTES_AI_LAB=/path/to/ournotes-ai-lab \
npm run eval:stories -- --run phase1 --pipeline staged --temperature 0.8
```

- `--run <name>`：报告目录名，必填，只允许字母、数字、`.`、`_`、`-`。
- `--prompts all|1,2,...`：选择固定场景（1 起始）；`--runs N` 将每个选中场景重复 N 次，标签追加 `-runN`。
- `--pipeline staged|single`、`--temperature`、`--target`：覆盖本次运行。`targetMinutes` 默认 2 分钟、`--target` 可改；
  `maxLines` 取操作者配置并最多 36 行（2 分钟基线）。固定的还有 `repairRounds: 2`、`translateForTts: false`、
  `jsonMode: "auto"`、`maxTokens: 16384`、`timeoutMs: 180000`、`maxOnStage: 2`。
  `llm.model`、`llm.baseUrl` 和 `llm.apiKeyEnv` 仍来自操作者配置；密钥只从环境变量读取，不写入报告。
- `OURNOTES_SITE_FORMAT` 可以是绝对路径，因此可以在 worktree 里读取主仓库的 `resources/site`，但评估不会写入站点。
- 单场超时、JSON 失败、编译失败或命令审计失败只记录该场，继续其余场景；回答被 `finish_reason=length` 截断时，
  staged 管线只在单个 `ask` 阶段对同一请求重试一次，single 管线没有截断重试；评估器每场只调用一次 `StoryWriter`。
  staged 与 single 的失败记录都保留 `raw`、`stages`、`usage`、`warnings` 和 `latencyMs`（single 的
  `StoryWriterError.partial` 由同一个记录路径写出），不会只剩一句错误信息。台词补写以 2 分钟目标 480 字为
  提示目标，最多补写两次；两轮后仍低于 480 但达到固定门禁 `28 句 / 300 字` 时按短场接受并写入
  `dialogueShort` 警告，只有低于 `28 句 / 300 字` 才失败。分镜经修复仍不可用、退回「默认走位 + 无动作演出」
  时按失败场记录（该场没有可验收的演出）。成功场数与失败列表分开写入。

报告目录：

```text
runs/<run>/<label>.story.json     该场最终脚本（ournotes.story-script/1）
runs/<run>/<label>.report.json    该场 latency/usage/warnings/summary/compiled counts、raw/final 指标与归一化统计；失败场记录 error
runs/<run>/<label>.raw.txt        最后一次模型回复（分镜修复或降级时用于诊断，不含提示词和密钥）
runs/<run>/all-stories.json       label -> 脚本
runs/<run>/report.json            generatedAt、provenance、脱敏配置、逐场结果、仅成功场的 aggregate、failures
```

`report.json` 的 provenance 绑定固定场景列表、评测源码、配置和站点底本：

- `sceneList.digest` / `labels`：共享的 8 个固定场景；结果必须覆盖全部 8 个 base label（`--runs` 会重复，
  但重复次数必须等于 runs，不能少场景）。
- `source.digest` / `gitHead`：影响生成与编译的源码文件摘要（含 `host/ai`、story-author、评测脚本，以及提供
  官方目标的 `official-baseline.mjs` / `official-corpus.mjs`）和当前 HEAD。
- `config.digest`：pipeline、temperature、targetMinutes、maxLines、minLines、minChars、maxOnStage、repairRounds、
  retries、directorPlan、systemPrompt 摘要、角色卡身份摘要、模型/baseUrl/密钥是否存在、catalog/scene 摘要；
  报告只存摘要，不存提示词或密钥。每场下限固定在 `FIXED_MIN_LINES = 28`、`FIXED_MIN_CHARS = 300`：
  官方双人场实测总字数均值约 338.8、中位 372，300 低于官方均值，不是凭空放宽；28 行保留官方 32 行下限的容差。
- `catalog.digest`：站点底本的舞台/音乐/SE/角色动作与表情清单。质量门在设置了 `OURNOTES_SITE_FORMAT` 时会从该
  站点重新构建 catalog 并重算摘要；未设置时该检查按明确原因跳过，不会假装通过。
- `generatedAt`：报告时间；质量门默认拒绝超过 72 小时或未来的报告。
- `policy`：固定的 line-break 产品决策（见下），报告和门禁都要求 `ournotes-eval-policy/1`。

质量门读取一次命名 run 的报告；报告未设置或不存在时按明确原因 skip，不当作通过：

```sh
OURNOTES_EVAL_REPORT=/path/to/ournotes-ai-lab/runs/phase1/report.json npm run test:stories
```

门禁检查固定 scene 列表与 runs 覆盖、provenance 摘要/新鲜度、`targetMinutes: 2`、`maxLines: 36`、`minLines`、
`minChars` 等固定基线，每场 `summary.count >= FIXED_MIN_LINES`、`charsTotal >= FIXED_MIN_CHARS`、`warnings` 与
`compiled.commands` 存在，并交叉检查 `compiled.commandCount`/`commands`/`counts` 与
`summary.count == Talk count`。聚合区间为
`charsMean 12..19`、`twoLineShare 0.25..0.50`、`shortShare 0.12..0.30`、`soloRunShare 0.58..0.82`、
`focusPerLine 0.30..0.50`、`motionsPerLine 1.0..1.5`、`lookAnyPerLine 0.20..0.42`、`zoomPerLine 0.03..0.16`、
`pedestalPerLine 0.04..0.15`、`panV2PerLine 0.05..0.18`、`sePerLine 0.04..0.16`，并要求 `Zoom` / `Pedestal` /
`PanV2` / `DoF` / `Look` / `Se` 至少各编译出一条。

为避免宿主后处理“做完全部工作”，每场还报告 raw 模型指标与归一化统计，并限制
`lineBreakChangedShare <= 0.45`、`focusPruneShare <= 0.55`、`gazePruneShare <= 0.40`、
`nameChangedShare <= 0.20`；归一化的 `direction.finalFocus` / `finalGaze` 必须等于编译后的
`summary.focus` / `summary.lookAny`，`names.repaired` / `names.dropped` 必须是非负有限数。raw
`twoLineShare`/`focusPerLine`/`lookAnyPerLine` 也必须落在宽松的模型区间内。聚合只统计成功场；不要为了通过
而放宽区间。

**产品决策（记录在报告的 `policy`）**：line-break balancing 是确定性的 renderer layout 步骤，不是模型必须
自己完成的演出。报告同时保留 `metrics.raw` 与 `metrics.final`，门禁评价最终编译结果，只对 raw 模型输出做
宽松的 focus/gaze 合理性检查；不要求 raw `twoLineShare >= 0.15`，因为多数模型会把台词写成单行，宿主在布局
时按官方两行比例补齐。`docs/host.md` 和报告中的 `ournotes-eval-policy/1` 是这一决策的出处。

已编译 episode 的命令审计可以单独运行（检查 `i`/`raw`/`commandCount`、注册命令、参数区间、SE 资源闭合、
`HostActions` 里的 `LookTargetPosition` 和 required-command 清单，失败时退出码为 1）：

```sh
npm run audit:stories -- --episode output/phase1/episode.json \
  --site resources/site --base stories/10438.json --manifest output/phase1/stories/99001.json
```

必须提供 `--manifest`（含 `requires.commands` 与 `story.commands`）或含 `commands` 的 `--story`；
`--manifest` 的两份命令清单都会检查。缺少 required-command 清单时审计直接报错退出，不会在未检查命令清单的
情况下打印 `ok: true`。Pedestal/PanV2 的 `Duration` 和 Look 的 `Parameter2` 可省略（硬切/默认 0）；Focus 的
`CameraDistance` 为 1~5、Track 为 -4~4，非停止的 Bgm 行必须有 `BgmID`。

## 已知限制

- **AI 队列支持三种站点来源**：`paths.site` 指向 `nnnotes.product/1` 时走产品编译；`paths.siteFormat`
  指向 `ournotes.story-manifest/2` 时（或两者均留空由宿主自动初始化 `paths.cache/cloud-site`），剧本会按需
  物化缺失云端资产并编译为新剧情写入站点，再由站点引擎渲染。三者均支持 `/api/v1/generate`；
  `ai-site-story` / `site-story` / `render-story` / `fetch-story` 仍是可单独调用的命令行工具。
- 导演脚本核心支持 `scene` / `positions` / `say` / `narrate` / `camera` / `fade` / `pause` / `action` 以及
  `move` / `angle` / `bgm` / `frame` / `postEffect` / `brightness` / `shake` / `cameraShake` / `flash` /
  `stageEnv` / `talkWindow` / `still` / `subtitles` / `se` / `hideTalk`。底本 finalize 行里的淡出等仍会执行，
  但作者不能逐条写任意 ADV 命令；只暴露经命令审计与抽帧验证的白名单
  （`Focus` / `Track` / `Zoom` / `Pedestal` / `PanV2` / `DoF` / `Role` / `Tilt` / `Look` / `LookTarget` / `Se` 等），
  `Track` 只作为 `camera`/`track` 字段暴露，不支持任意参数。
- `actions` 只支持动作、表情和 `lookAt`，不支持逐参数面部曲线。
- 产品站点的 AI 剧本 TTS 嘴型使用游戏的 air lip sync（按句时长），不是 MotionSync 音频分析。云端模式与站点格式的
  AI/TTS 剧情及现成剧情（`render-story`）则把语音波形解码成 PCM，按虚拟时钟喂给 MotionSync Core，口型跟随真实
  语音；这条路径的音频仍由宿主按事件重建，不依赖实时播放。
- BGM/SE 来自底本站点或按需从云端拉取的 cue sheet；TTS 只生成 Voice 轨。音频混合按页面上报的事件重建，线性淡入淡出，
  不逐采样复刻 WebAudio 的调度。
- 输出帧率固定以 30 为基准，其他帧率是整数抽帧。
- AI 生成质量取决于配置的 LLM；宿主只保证格式、名称、站位、镜头目标和动作合法，不保证剧情文学质量。

## 故障排除

| 现象 | 检查 |
| --- | --- |
| `/generate` 返回 503 `site_missing` | `paths.site` / `paths.siteFormat` 均未配置且启动时 `cloud-site` 初始化失败（检查外网访问 `storage.bdon.moe` 或本地 `cache/cloud-site`）；只想要剧本可先确认站点就绪 |
| 页面报 `Live2D Cubism MotionSync Core is not loaded` | 产品站点用 `airlipsync_voice` 时可忽略；站点格式/云端模式需要 `live2dcubismmotionsynccore.min.js`（云端底座默认已缓存到 `cloud-site/vendor/`） |
| 页面报 WebGL2 不可用 | Chrome 是否支持 SwiftShader；尝试 `render.gpu: true` 或更新浏览器 |
| 渲染很慢 | 软件渲染正常；可降低 `video.width/height`、提高 `render.gpu`，或增加 `queue.concurrency` 但注意内存 |
| 视频没有声音 | `tts.enabled`、`tts.provider`、`tts.voices`/`tts.defaultVoice` 是否配置、TTS 服务是否可达；`npm run tts:check -- --synthesize`；BGM 需要底本或云端曲库有 `sound_bgm*` cue |
| 部分台词静音 | API 结果的 `tts.silentSpeakers` / `tts.failedSpeakers`；角色缺参考音频或服务端失败 |
| Irodori 下部分台词没有声音 | 看 `tts.nonJapaneseLines` / `tts.nonJapaneseSpeakers`；这几句没有日文，检查 `translateForTts` |
| 所有角色同一个声音 | `tts.fallbackSpeakers` 列出的角色没有匹配到命名音色，落到了 `defaultVoice`；补 `aliases` |
| 配置改了没生效 | `npm run check` 会报告未知配置项（含拼写建议）和旧字段迁移提示 |
| 编码失败 | `health.ffmpeg`；`video.encoder` 先设 `libx264` 排查硬件编码器 |
| LLM 401/403 | 环境变量是否设置；`llm.baseUrl` 是否指向 OpenAI 兼容端点 |
| 队列一直等待 | `GET /api/v1/status` 看 `running/waiting`；`queue.concurrency` |
| 站点脚本新台词显示方块 | 用 `site-story` 编译（会切换 browser-font）；不要直接手改底本 episode |
| 动作/表情不生效 | 名称必须是该模型真实存在的 `mtn_*` / `exp_*`；目标必须在台上 |
