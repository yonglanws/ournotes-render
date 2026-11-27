# ournotes-render

**无头、纯 API 的 Our Notes 风格 Live2D 剧情视频渲染框架。**

输入一句场景描述或一份 `ournotes.story-script/1` 导演脚本，后端完成 **AI 选角与语料检索（RAG）→ 高权重人设台词写作与润色 → 导演分镜与演出校验 → TTS 配音 → 按需拉取云端资源 → 剧情编译 → 无头 Chrome 逐帧渲染 → Rust 原生混音与编码 → MP4**，通过 HTTP 返回视频。画面使用本仓库的剧情引擎（游戏自己的 13:6 对话框、Live2D 着色器、舞台与相机），不是另画一套 UI。

本仓库只保留视频渲染框架：谱面播放、UI 预览与浏览器播放器等无关功能已移除。机器人或任何客户端只需调用 HTTP API；配套的独立 AstrBot 插件位于 [astrbot_plugin_ournotes_script](https://github.com/yonglanws/astrbot_plugin_ournotes_script)。

## 特性

- **零本地站点云端优先与严格隔离（Cloud-First / `cloudOnly`）**：`paths.site` 与 `paths.siteFormat` 默认均可留空（`""`），也可设 `assets.cloudOnly: true`（`OURNOTES_ASSETS_CLOUD_ONLY=true`）强制启用纯云端隔离。不预先下载 `resources/site` 也能直接启动 `npm start`：宿主通过 8 路并发与异步原子写入从 `https://storage.bdon.moe/moenotes` 初始化轻量云端底座到 `paths.cache/cloud-site`，并在编译时按剧本需求从 `storage.bdon.moe/moenotes` 与 `assets.bdon.moe` 自动拉取所需 Live2D 模型、舞台、BGM、SE、画面遮罩、后期滤镜、粒子特效、CG 与规则转场。`fetch-story` 现为可选离线工具。
- **内置 29 份角色人设卡与高权重结构化注入**：仓库内置 `personas/` 目录，开箱包含 **29 份** BanG Dream! Our Notes 角色人设卡（`家团`、`梦限大`、`茉团`、`鸡狗` 4 组，严格隔离非本域设定），省略 `story.personaDirs` 时自动加载（可通过自定义目录叠加覆盖或设 `OURNOTES_STORY_PERSONA_DIRS=none` 关闭）。解析器剔除纯聊天协议噪声，按结构化高密度段落与角色官方台词句长红线注入台词、润色与导演终审阶段，并结合确定性 OOC 校验约束口癖与人称互称。
- **统一三阶段 `hybrid` / `agent` 编剧管线 + 自适应多维 RAG 检索**：
  - 支持 `staged`（默认）、`hybrid` / `agent`（统一三阶段上下文隔离 + 14 工具驱动流水线：Phase 1 只读探索角色/语料/资源，Phase 2 独立上下文写台词 + 反套路/斜杠换行 Linter + 人设 Critic，Phase 3 分镜、配音导演与演技终审；探索失败自动回退 `staged`）与 `single` 四种模式。
  - 内置自适应语义检索 `host/rag/`（默认 `qwen3-embedding-8b` + `qwen3-reranker-8b` 双阶段 RRF 重排，接口不可用时自动降级到 BM25 + CJK bigram 词法检索），对官方剧情台词、演出分镜范例（`directing_precedent`）与角色设定做分面隔离检索并支持邻接上下文扩展。
- **原生 Rust NAPI-RS 音视频导出与 WebGL2 零拷管线**：`native/ournotes-export-rs/` 提供 NAPI-RS 插件与 CLI 双后端（缺构建产物时无缝回退 JS/FFmpeg），覆盖 Symphonia 解码与 CRI Ducking/口型包络混音、BT.709 WebGL2 3-slot PBO `YUV420p` 采集与 `RawFramePipeSender` 缓冲池、本地二进制 WebSocket 零拷贝流桥接与零负载静态帧重复、Intel QSV (`-low_power 1`) / NVIDIA NVENC / AMD AMF / `libx264` / `libx265`（`video.codec: h264 | hevc`）与保留 BT.709 VUI 的 MP4 封装。
- **全量云端中文语义目录与官方 ADV 演出**：内置离线语义目录（**343** 张舞台、**91** 首 BGM、**345** 条 SE、**267** 套 Live2D 模型 [209 TW + 58 JP]，以及遮罩/后期滤镜/粒子特效/CG/转场 donor 索引），支持两人 `left`/`right` + `middle`、三人 `far-left`/`center`/`far-right` + `near` 与单人 `close` 特写、`_L`/`_R`/`_C` 朝向自动映射、听者反应、角色专属动作隔离、景深自动闭合与镜头克制校验。详情见[导演脚本](docs/story-director.md)。
- **Easy Config 预设、交互向导与 Docker 生产部署**：提供 `npm run init-config` 一键生成 `config.yaml` 与 `.env`，支持 `OURNOTES_GPU_PROFILE`（`intel|nvidia|amd|cpu`）与 `OURNOTES_MEMORY_PROFILE`（`standard|low`）组合预设、启动配置提示，以及开箱即用的多阶段 `Dockerfile` 与 Intel / NVIDIA GPU Compose 编排（内置 `personas/`，支持纯环境变量零 `config.yaml` 启动）。
- **确定性渲染与安全默认值**：固定 1/30 秒虚拟时钟步进，音频由页面事件在虚拟时间轴重建；密钥仅从环境变量读取，调用方远程 URL 严防 SSRF，API 支持 Bearer 鉴权与滑动窗口限流，CORS 默认关闭。

## 快速开始

### 方式一：本地运行（推荐先跑配置向导）

需要 Node.js 22+、Chrome/Chromium/Edge、ffmpeg（根目录 `npm install` 的 `ffmpeg-static` 自带；下载失败时将 `video.ffmpegPath` 指向系统 ffmpeg）。如需启用 Rust 原生加速，另需 Rust 工具链（`cargo`）。

```sh
npm install                    # 根目录一次安装；host 是 npm workspace
npm run init-config            # 交互式生成 config.yaml 与 .env（也可手动 cp config.example.yaml config.yaml）
# 可选：构建原生 Rust NAPI/CLI 导出引擎（不构建时自动回退到 JS/FFmpeg）
npm run build:rust

npm run check                  # 检查配置、内置人设、ffmpeg、Chrome、站点模式与音色
npm start                      # API: http://127.0.0.1:9881

curl -sS http://127.0.0.1:9881/api/v1/health
```

### 方式二：Docker Compose 一键部署（纯环境变量 + 云端模式）

容器镜像已内置 Rust NAPI 导出引擎、Chromium、ffmpeg 与 29 份 `personas/` 角色卡，默认启用 `OURNOTES_ASSETS_CLOUD_ONLY=true` 纯云端模式：

```sh
cp .env.example .env           # 填入 OURNOTES_LLM_API_KEY / BASE_URL / MODEL（或用 npm run init-config 生成）

# 默认 CPU / SwiftShader：
docker compose up -d --build

# Intel 核显 / Arc GPU（QSV + VAAPI / Vulkan）：
docker compose -f docker-compose.yml -f docker-compose.intel.yml up -d --build

# NVIDIA GPU（NVENC + Vulkan）：
docker compose -f docker-compose.yml -f docker-compose.nvidia.yml up -d --build
```

国内构建加速可在 `.env` 中设置 `BUILD_MIRROR=cn`（自动切换 Rust `rsproxy.cn` 与 npmmirror）。

### TTS 与接口调用

TTS 支持 GPT-SoVITS（`api_v2`）与 Irodori-TTS（OpenAI 兼容 `/v1/audio/speech`），用 `tts.provider` 切换；字段与 [MySekaiStoryteller-API](https://github.com/yonglanws/MySekaiStoryteller-API) 的 `tts` 节一致。音色表写在 `tts.voices` 或 `tts.voicesFile: voices.yaml`（模板见 `voices.example.yaml`），详见 [TTS 配置与试音](docs/tts.md)。

```sh
npm run tts:check                          # 列出音色表
npm run tts:check -- --synthesize          # 每个音色合成一句到 output/tts-check/
```

生成视频（首次启动无本地站点时会自动初始化 `cache/cloud-site` 并按需拉取所用资产）：

```sh
curl -sS -X POST http://127.0.0.1:9881/api/v1/generate \
  -H 'Content-Type: application/json' \
  -d '{"prompt":"放学后的教室里，灯和爽世聊起下次 Live","pipeline":"hybrid","timeout":1800000}'
```

异步调用（推荐给机器人）：请求加 `"wait": false`，轮询 `GET /api/v1/tasks/:id`，完成后从 `GET /api/v1/download/<file>` 取 MP4。完整端点、配置与部署说明见[渲染宿主](docs/host.md)。

## 可选离线工具（本地站点下载、直接渲染与官方对比基准）

```sh
# 可选：离线下载 bdon.moe 的一集剧情、UI/字体、音频与 Live2D 模型到 resources/site
npm run host:fetch-story -- --adv 10610 --lang ja --out resources/site

# 直接渲染这一集（不经过 AI/TTS）
npm run host:render-story -- --site resources/site --story stories/10610.json --lang ja \
  --core resources/site/vendor/live2dcubismcore.min.js \
  --motionsync resources/site/vendor/live2dcubismmotionsynccore.min.js \
  --out output --job bdon-10610

# 编译并渲染本地导演脚本
npm run host:site-story -- --site resources/site --base stories/10610.json \
  --script host/fixtures/director-demo.json --adv 90001 --lang ja --title "ライブのあとで"
npm run host:render-story -- --site resources/site --story stories/90001.json --lang ja \
  --core resources/site/vendor/live2dcubismcore.min.js \
  --motionsync resources/site/vendor/live2dcubismmotionsynccore.min.js \
  --out output --job director-demo

# 官方 bdon.moe 多团剧本极简提示词还原与逐帧对照基准
node scripts/stories/official-bench.mjs --mode eval --pipeline hybrid --render --render-limit 2
```

本地资源只落在 `resources/` 与 `cache/`（已忽略），仓库不重新分发游戏数据或 Live2D 运行时。

## 文档

| 主题 | 文档 |
| --- | --- |
| 无头 API、云端运行时、`hybrid`/RAG、Rust 导出、Docker 部署、安全 | [渲染宿主](docs/host.md) |
| 服务器调优与长片稳定性记录 | [宿主调优记录](docs/host-tuning.md) |
| TTS 音色表、GPT-SoVITS/Irodori、参考音频、权重/LoRA、情绪、试音 | [TTS 配置与试音](docs/tts.md) |
| 独立 AstrBot 插件：`/视频对话`、`/剧本生成` | [astrbot_plugin_ournotes_script](https://github.com/yonglanws/astrbot_plugin_ournotes_script) |
| 导演脚本、镜头/动作/听者反应、AI 分镜规则 | [导演脚本](docs/story-director.md) |
| 命令行编写、校验、构建、分镜图（实验性） | [剧情编写工具](docs/story-author.md) |
| 剧情数据结构、字体、音频、模型 | [剧情数据格式](docs/story-data-format.md) |
| 通用产品与模型格式 | [数据格式](docs/data-format.md) |
| 剧情引擎支持范围 | [剧情功能](docs/story-features.md) |
| CRI Lips 口型 | [CRI Lips](docs/crilips.md) |

## 开发与测试

```sh
npm test                  # 引擎/剧情/Live2D/导演脚本单元测试
npm run test:host         # 宿主全量测试（队列/AI/RAG/人设/TTS/Rust导出/Docker/API/浏览器冒烟）
npm run test:stories      # 官方基线/质量门/命令审计/对比基准测试
npm run test:rust         # Rust 原生导出工作区单元测试（core/audio/encode/bridge/napi）
npm run build:rust        # 构建 Rust Release CLI 与 NAPI 插件
npm run lint              # ESLint 检查
```

更多脚本（`baseline:stories`、`eval:stories`、`audit:stories`、`audit:frames`）与端到端环境变量设置见[渲染宿主](docs/host.md#测试)。

## 许可

本项目基于 [empty-sekai/ournotes-player](https://github.com/empty-sekai/ournotes-player)（AGPL-3.0-only）。游戏资源、商标、Live2D Cubism Core、LLM 与 TTS 服务分别受各自许可约束；本仓库不附带这些资源。
