#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import { stdin, stdout } from "node:process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const VALID_GPU = new Set(["auto", "intel", "nvidia", "amd", "cpu"]);
const VALID_PRESET = new Set(["standard", "best"]);
const VALID_FPS = new Set([24, 30]);
const VALID_MEMORY = new Set(["low", "standard"]);
const VALID_PIPELINE = new Set(["hybrid", "staged", "agent", "single"]);
const VALID_TTS = new Set(["none", "irodori", "gpt-sovits"]);

const USAGE = `ournotes-player 交互式配置初始化向导

用法：
  npm run init-config
  node scripts/init-config.mjs [选项]

选项：
  --non-interactive              跳过交互提示，直接使用参数或默认值生成配置
  --gpu <auto|intel|nvidia|amd|cpu>
                                 硬件编码/GPU 预设（默认：auto）
  --preset <standard|best>       渲染分辨率预设：standard (1300x600) | best (1920x886)
  --fps <24|30>                  视频帧率（默认：30，与 Our Notes 引擎步进同步）
  --memory <low|standard>        内存规格预设：low (4-8GB RAM/NAS) | standard（默认：standard）
  --llm-url <url>                OpenAI 兼容 API 基地址（默认：https://api.openai.com/v1）
  --llm-model <model>            模型名（默认：gpt-4.1-mini）
  --llm-key <key>                LLM API 密钥（仅写入 .env 的 OURNOTES_LLM_API_KEY，绝不写入 config.yaml）
  --pipeline <hybrid|staged|agent|single>
                                 AI 剧本生成流水线（默认：staged）
  --tts <none|irodori|gpt-sovits>
                                 语音合成引擎（默认：none）
  --tts-url <url>                TTS 服务地址（irodori 默认 http://127.0.0.1:8088，gpt-sovits 默认 http://127.0.0.1:9880）
  --cloud-only <true|false>      纯云端零本地资源模式（默认：true）
  --bgm-volume <0..1>            BGM 总线音量（默认：0.7）
  --api-key <key>                服务 Bearer 鉴权密钥（仅写入 .env 的 OURNOTES_API_KEY）
  --out-config <path>            输出 config.yaml 路径（默认：config.yaml）
  --out-env <path>               输出 .env 路径（默认：.env）
  --force                        允许覆盖已存在的目标文件
  -h, --help                     显示本帮助信息
`;

function parseBoolOption(raw, flagName) {
  const normalized = String(raw).trim().toLowerCase();
  if (["true", "1", "yes", "y", "on"].includes(normalized)) return true;
  if (["false", "0", "no", "n", "off"].includes(normalized)) return false;
  throw new Error(`Invalid value for ${flagName}: "${raw}" (expected true or false)`);
}

export function parseCliArgs(argv) {
  const opts = {
    help: false,
    nonInteractive: false,
    force: false,
    gpu: undefined,
    preset: undefined,
    fps: undefined,
    memory: undefined,
    llmUrl: undefined,
    llmModel: undefined,
    llmKey: undefined,
    pipeline: undefined,
    tts: undefined,
    ttsUrl: undefined,
    cloudOnly: undefined,
    bgmVolume: undefined,
    apiKey: undefined,
    outConfig: "config.yaml",
    outEnv: ".env",
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
      continue;
    }
    if (arg === "--non-interactive") {
      opts.nonInteractive = true;
      continue;
    }
    if (arg === "--force") {
      opts.force = true;
      continue;
    }

    let flag = arg;
    let value;
    const eqIdx = arg.indexOf("=");
    if (eqIdx !== -1) {
      flag = arg.slice(0, eqIdx);
      value = arg.slice(eqIdx + 1);
    } else if (arg.startsWith("--")) {
      if (i + 1 >= argv.length) {
        throw new Error(`Missing value for option ${flag}`);
      }
      value = argv[i + 1];
      i += 1;
    } else {
      throw new Error(`Unknown positional argument: ${arg}`);
    }

    switch (flag) {
      case "--gpu":
        opts.gpu = value.trim().toLowerCase();
        break;
      case "--preset":
        opts.preset = value.trim().toLowerCase();
        break;
      case "--fps": {
        const parsed = Number.parseInt(value, 10);
        if (!Number.isFinite(parsed)) {
          throw new Error(`Invalid value for --fps: "${value}" (expected 24 or 30)`);
        }
        opts.fps = parsed;
        break;
      }
      case "--memory":
        opts.memory = value.trim().toLowerCase();
        break;
      case "--llm-url":
        opts.llmUrl = value.trim();
        break;
      case "--llm-model":
        opts.llmModel = value.trim();
        break;
      case "--llm-key":
        opts.llmKey = value.trim();
        break;
      case "--pipeline":
        opts.pipeline = value.trim().toLowerCase();
        break;
      case "--tts":
        opts.tts = value.trim().toLowerCase();
        break;
      case "--tts-url":
        opts.ttsUrl = value.trim();
        break;
      case "--cloud-only":
        opts.cloudOnly = parseBoolOption(value, "--cloud-only");
        break;
      case "--bgm-volume": {
        const parsed = Number.parseFloat(value);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) {
          throw new Error(`Invalid value for --bgm-volume: "${value}" (expected 0.0 to 1.0)`);
        }
        opts.bgmVolume = parsed;
        break;
      }
      case "--api-key":
        opts.apiKey = value.trim();
        break;
      case "--out-config":
        opts.outConfig = value.trim();
        break;
      case "--out-env":
        opts.outEnv = value.trim();
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }

  return opts;
}

function validateFinalOptions(cfg) {
  if (!VALID_GPU.has(cfg.gpu)) {
    throw new Error(`Invalid --gpu "${cfg.gpu}" (expected one of: auto, intel, nvidia, amd, cpu)`);
  }
  if (!VALID_PRESET.has(cfg.preset)) {
    throw new Error(`Invalid --preset "${cfg.preset}" (expected standard or best)`);
  }
  if (!VALID_FPS.has(cfg.fps)) {
    throw new Error(`Invalid --fps "${cfg.fps}" (expected 24 or 30)`);
  }
  if (!VALID_MEMORY.has(cfg.memory)) {
    throw new Error(`Invalid --memory "${cfg.memory}" (expected low or standard)`);
  }
  if (!VALID_PIPELINE.has(cfg.pipeline)) {
    throw new Error(`Invalid --pipeline "${cfg.pipeline}" (expected hybrid, staged, agent, or single)`);
  }
  if (!VALID_TTS.has(cfg.tts)) {
    throw new Error(`Invalid --tts "${cfg.tts}" (expected none, irodori, or gpt-sovits)`);
  }
  if (!cfg.llmUrl) {
    throw new Error("LLM base URL (--llm-url) cannot be empty");
  }
  if (!cfg.llmModel) {
    throw new Error("LLM model (--llm-model) cannot be empty");
  }
  if (!Number.isFinite(cfg.bgmVolume) || cfg.bgmVolume < 0 || cfg.bgmVolume > 1) {
    throw new Error(`Invalid --bgm-volume "${cfg.bgmVolume}" (expected 0.0 to 1.0)`);
  }
}

function yamlString(val) {
  const str = String(val);
  if (
    /^[A-Za-z0-9_./:-]+$/.test(str) &&
    !["true", "false", "null", "yes", "no"].includes(str.toLowerCase())
  ) {
    return str;
  }
  return JSON.stringify(str);
}

function envValue(val) {
  const clean = String(val).replace(/\r?\n/g, "");
  if (clean === "") return "";
  if (/[\s#"'`$\\]/.test(clean)) {
    return JSON.stringify(clean);
  }
  return clean;
}

function mapGpuToEncoder(gpu) {
  if (gpu === "cpu") return "libx264";
  return gpu;
}

export function buildConfigYaml(cfg) {
  const encoder = mapGpuToEncoder(cfg.gpu);
  const isLowMem = cfg.memory === "low";
  const renderPreset = isLowMem ? "standard" : cfg.preset;
  const width = renderPreset === "best" ? 1920 : 1300;
  const height = renderPreset === "best" ? 886 : 600;
  const llmConcurrency = isLowMem ? 1 : 2;
  const ttsConcurrency = isLowMem ? 1 : 2;
  const ttsEnabled = cfg.tts !== "none";
  const ttsProvider = cfg.tts === "irodori" ? "irodori" : "gpt-sovits";
  const ttsBaseUrl =
    cfg.ttsUrl || (ttsProvider === "irodori" ? "http://127.0.0.1:8088" : "http://127.0.0.1:9880");
  const useGpuRender = cfg.gpu === "intel" || cfg.gpu === "nvidia";

  return [
    "# Generated by scripts/init-config.mjs (ournotes-player)",
    "# 密钥请保存在同目录 .env 中（OURNOTES_LLM_API_KEY / OURNOTES_API_KEY），勿提交至 Git",
    "",
    "server:",
    "  port: 9881",
    "  host: 127.0.0.1",
    "  cors: false",
    "  corsOrigins: []",
    "",
    "security:",
    "  apiKeyEnv: OURNOTES_API_KEY",
    "  allowPrivateServiceEndpoints: true",
    "",
    "paths:",
    "  site: \"\"",
    "  siteFormat: \"\"",
    "  output: output",
    "  cache: cache",
    "",
    "assets:",
    `  cloudOnly: ${cfg.cloudOnly}`,
    "",
    "bgm:",
    "  enabled: true",
    `  volume: ${cfg.bgmVolume}`,
    "",
    "story:",
    "  font: sans",
    "  targetMinutes: 3",
    "  maxModels: 24",
    "  maxLines: 120",
    "  maxOnStage: 3",
    "  # 默认自动加载仓库内置 29 份非 PJSK 角色人格；追加自定义目录可叠加覆盖，设为 [] 可禁用",
    "  personaDirs: [personas]",
    "  personas: []",
    "",
    "llm:",
    "  enabled: true",
    `  baseUrl: ${yamlString(cfg.llmUrl)}`,
    "  apiKeyEnv: OURNOTES_LLM_API_KEY",
    `  model: ${yamlString(cfg.llmModel)}`,
    `  concurrency: ${llmConcurrency}`,
    `  pipeline: ${yamlString(cfg.pipeline)}`,
    "  polishDialogue: true",
    "  voiceDirection: true",
    `  translateForTts: ${ttsEnabled}`,
    "  rag:",
    "    enabled: true",
    "    fallbackLexical: true",
    "",
    "tts:",
    `  enabled: ${ttsEnabled}`,
    `  provider: ${yamlString(ttsProvider)}`,
    `  baseUrl: ${yamlString(ttsBaseUrl)}`,
    `  concurrency: ${ttsConcurrency}`,
    "  timeoutMs: 60000",
    "  voices: []",
    "",
    "video:",
    `  width: ${width}`,
    `  height: ${height}`,
    `  fps: ${cfg.fps}`,
    "  crf: 20",
    "  preset: veryfast",
    `  encoder: ${yamlString(encoder)}`,
    "  codec: h264",
    "  useRustExporter: true",
    "  captureMode: auto",
    "  audioBitrate: 192k",
    "  audioSampleRate: 48000",
    "",
    "render:",
    `  preset: ${yamlString(renderPreset)}`,
    `  gpu: ${useGpuRender}`,
    "  chromeArgs: []",
    "",
    "queue:",
    "  concurrency: 1",
    "  maxSize: 20",
    "",
    "logLevel: info",
    "",
  ].join("\n");
}

export function buildDotEnv(cfg) {
  const ttsEnabled = cfg.tts !== "none";
  const ttsProvider = cfg.tts === "irodori" ? "irodori" : "gpt-sovits";
  const ttsBaseUrl =
    cfg.ttsUrl || (ttsProvider === "irodori" ? "http://127.0.0.1:8088" : "http://127.0.0.1:9880");

  const lines = [
    "# Generated by scripts/init-config.mjs (ournotes-player)",
    "# Keep this file private (mode 0600 on POSIX); never commit .env to Git.",
    "",
    "# --- AI Script Generation (OpenAI-compatible) ---",
    `OURNOTES_LLM_API_KEY=${envValue(cfg.llmKey)}`,
    `OURNOTES_LLM_BASE_URL=${envValue(cfg.llmUrl)}`,
    `OURNOTES_LLM_MODEL=${envValue(cfg.llmModel)}`,
    `OURNOTES_LLM_PIPELINE=${envValue(cfg.pipeline)}`,
    "",
    "# --- Hardware & Memory Profiles ---",
    cfg.gpu === "auto" ? "# OURNOTES_GPU_PROFILE=intel" : `OURNOTES_GPU_PROFILE=${envValue(cfg.gpu)}`,
    cfg.gpu === "auto" ? "# OURNOTES_GPU_MODE=intel" : `OURNOTES_GPU_MODE=${envValue(cfg.gpu)}`,
    `OURNOTES_MEMORY_PROFILE=${envValue(cfg.memory)}`,
    `OURNOTES_RENDER_PRESET=${envValue(cfg.memory === "low" ? "standard" : cfg.preset)}`,
    `OURNOTES_VIDEO_FPS=${cfg.fps}`,
    "",
    "# --- TTS ---",
    `OURNOTES_TTS_ENABLED=${ttsEnabled}`,
  ];

  if (ttsEnabled) {
    lines.push(`OURNOTES_TTS_PROVIDER=${envValue(ttsProvider)}`);
    lines.push(`OURNOTES_TTS_BASE_URL=${envValue(ttsBaseUrl)}`);
  } else {
    lines.push("# OURNOTES_TTS_PROVIDER=gpt-sovits");
    lines.push("# OURNOTES_TTS_BASE_URL=http://127.0.0.1:9880");
  }

  lines.push(
    "",
    "# --- Cloud Assets & BGM ---",
    `OURNOTES_ASSETS_CLOUD_ONLY=${cfg.cloudOnly}`,
    `OURNOTES_BGM_VOLUME=${cfg.bgmVolume}`,
    "OURNOTES_ALLOW_PRIVATE_SERVICE_ENDPOINTS=true",
    "",
    "# --- Server Auth (recommended when exposed publicly) ---",
    cfg.apiKey ? `OURNOTES_API_KEY=${envValue(cfg.apiKey)}` : "# OURNOTES_API_KEY=",
    "",
  );

  return lines.join("\n");
}

function createLineReader(input, output) {
  const rl = createInterface({ input, output });
  const buffered = [];
  const waiters = [];
  let closed = false;

  rl.on("line", (line) => {
    if (waiters.length > 0) {
      waiters.shift().resolve(line);
    } else {
      buffered.push(line);
    }
  });
  rl.on("close", () => {
    closed = true;
    while (waiters.length > 0) {
      waiters.shift().reject(new Error("Input stream closed before configuration completed"));
    }
  });

  return {
    question(promptText) {
      output.write(promptText);
      if (buffered.length > 0) {
        return Promise.resolve(buffered.shift());
      }
      if (closed) {
        return Promise.reject(new Error("Input stream closed before configuration completed"));
      }
      return new Promise((resolve, reject) => {
        waiters.push({ resolve, reject });
      });
    },
    close() {
      rl.close();
    },
  };
}

async function promptInteractive(initial) {
  const rl = createLineReader(stdin, stdout);
  try {
    stdout.write("\n=== ournotes-player 5 分钟配置向导 ===\n");
    stdout.write("直接按回车可使用方括号内的默认值。\n\n");

    const ask = async (label, defaultValue, validator) => {
      for (;;) {
        const suffix = defaultValue !== "" ? ` [${defaultValue}]` : "";
        const answer = (await rl.question(`${label}${suffix}: `)).trim();
        const finalVal = answer || String(defaultValue);
        if (!validator) return finalVal;
        const err = validator(finalVal);
        if (!err) return finalVal;
        stdout.write(`  输入无效：${err}\n`);
      }
    };

    const llmUrl = await ask(
      "1/10 OpenAI 兼容 API 基地址 (llm.baseUrl)",
      initial.llmUrl ?? "https://api.openai.com/v1",
      (v) => (/^https?:\/\//i.test(v) ? null : "请输入以 http:// 或 https:// 开头的地址"),
    );
    const llmModel = await ask(
      "2/10 LLM 模型名 (llm.model)",
      initial.llmModel ?? "gpt-4.1-mini",
      (v) => (v.length > 0 ? null : "模型名不能为空"),
    );
    const llmKey = await ask(
      "3/10 LLM API 密钥 (写入 .env 的 OURNOTES_LLM_API_KEY，留空稍后填写)",
      initial.llmKey ?? "",
    );
    const pipeline = (
      await ask(
        "4/10 剧本流水线 (hybrid | staged | agent | single)",
        initial.pipeline ?? "staged",
        (v) => (VALID_PIPELINE.has(v.toLowerCase()) ? null : "仅支持 hybrid / staged / agent / single"),
      )
    ).toLowerCase();

    const gpu = (
      await ask(
        "5/10 GPU/硬件编码预设 (auto | intel | nvidia | amd | cpu)",
        initial.gpu ?? "auto",
        (v) => (VALID_GPU.has(v.toLowerCase()) ? null : "仅支持 auto / intel / nvidia / amd / cpu"),
      )
    ).toLowerCase();

    const memory = (
      await ask(
        "6/10 内存规格预设 (standard | low，4–8GB 内存/NAS 选 low)",
        initial.memory ?? "standard",
        (v) => (VALID_MEMORY.has(v.toLowerCase()) ? null : "仅支持 standard / low"),
      )
    ).toLowerCase();

    const preset = (
      await ask(
        "7/10 渲染分辨率预设 (standard=1300x600 | best=1920x886)",
        initial.preset ?? "standard",
        (v) => (VALID_PRESET.has(v.toLowerCase()) ? null : "仅支持 standard / best"),
      )
    ).toLowerCase();

    const fps = Number.parseInt(
      await ask("8/10 导出帧率 (24 | 30)", String(initial.fps ?? 30), (v) =>
        VALID_FPS.has(Number.parseInt(v, 10)) ? null : "仅支持 24 或 30",
      ),
      10,
    );

    const tts = (
      await ask(
        "9/10 语音合成 TTS 引擎 (none | irodori | gpt-sovits)",
        initial.tts ?? "none",
        (v) => (VALID_TTS.has(v.toLowerCase()) ? null : "仅支持 none / irodori / gpt-sovits"),
      )
    ).toLowerCase();

    let ttsUrl = initial.ttsUrl ?? "";
    if (tts !== "none") {
      const defaultTtsUrl =
        ttsUrl || (tts === "irodori" ? "http://127.0.0.1:8088" : "http://127.0.0.1:9880");
      ttsUrl = await ask("    TTS 服务地址 (tts.baseUrl)", defaultTtsUrl, (v) =>
        /^https?:\/\//i.test(v) ? null : "请输入以 http:// 或 https:// 开头的地址",
      );
    }

    const cloudOnlyRaw = await ask(
      "10/10 纯云端零本地资源模式 cloudOnly (true | false)",
      String(initial.cloudOnly ?? true),
      (v) =>
        ["true", "false", "1", "0", "yes", "no", "y", "n"].includes(v.toLowerCase())
          ? null
          : "请输入 true 或 false",
    );
    const cloudOnly = parseBoolOption(cloudOnlyRaw, "cloudOnly");

    const bgmVolume = Number.parseFloat(
      await ask("可选：BGM 总线音量 (0.0 - 1.0)", String(initial.bgmVolume ?? 0.7), (v) => {
        const n = Number.parseFloat(v);
        return Number.isFinite(n) && n >= 0 && n <= 1 ? null : "请输入 0.0 到 1.0 之间的数字";
      }),
    );

    const apiKey = await ask(
      "可选：服务 Bearer 鉴权密钥 (写入 .env 的 OURNOTES_API_KEY，留空不鉴权)",
      initial.apiKey ?? "",
    );

    return {
      ...initial,
      llmUrl,
      llmModel,
      llmKey,
      pipeline,
      gpu,
      memory,
      preset,
      fps,
      tts,
      ttsUrl,
      cloudOnly,
      bgmVolume,
      apiKey,
    };
  } finally {
    rl.close();
  }
}

export async function runInitConfig(argv, cwd = process.cwd()) {
  const parsed = parseCliArgs(argv);
  if (parsed.help) {
    stdout.write(USAGE);
    return { status: "help" };
  }

  let finalCfg;
  if (parsed.nonInteractive) {
    const memory = parsed.memory ?? "standard";
    const tts = parsed.tts ?? "none";
    finalCfg = {
      gpu: parsed.gpu ?? "auto",
      memory,
      preset: parsed.preset ?? "standard",
      fps: parsed.fps ?? 30,
      llmUrl: parsed.llmUrl ?? "https://api.openai.com/v1",
      llmModel: parsed.llmModel ?? "gpt-4.1-mini",
      llmKey: parsed.llmKey ?? "",
      pipeline: parsed.pipeline ?? "staged",
      tts,
      ttsUrl:
        parsed.ttsUrl ?? (tts === "irodori" ? "http://127.0.0.1:8088" : "http://127.0.0.1:9880"),
      cloudOnly: parsed.cloudOnly ?? true,
      bgmVolume: parsed.bgmVolume ?? 0.7,
      apiKey: parsed.apiKey ?? "",
      outConfig: parsed.outConfig,
      outEnv: parsed.outEnv,
      force: parsed.force,
    };
  } else {
    finalCfg = await promptInteractive(parsed);
  }

  validateFinalOptions(finalCfg);

  const outConfigPath = path.resolve(cwd, finalCfg.outConfig);
  const outEnvPath = path.resolve(cwd, finalCfg.outEnv);

  const existing = [];
  if (fs.existsSync(outConfigPath)) existing.push(outConfigPath);
  if (fs.existsSync(outEnvPath)) existing.push(outEnvPath);
  if (existing.length > 0 && !finalCfg.force) {
    throw new Error(
      `Target file(s) already exist:\n  - ${existing.join("\n  - ")}\nPass --force to overwrite.`,
    );
  }

  fs.mkdirSync(path.dirname(outConfigPath), { recursive: true });
  fs.mkdirSync(path.dirname(outEnvPath), { recursive: true });

  const yamlContent = buildConfigYaml(finalCfg);
  const envContent = buildDotEnv(finalCfg);

  fs.writeFileSync(outConfigPath, yamlContent, "utf8");
  fs.writeFileSync(outEnvPath, envContent, "utf8");
  if (process.platform !== "win32") {
    fs.chmodSync(outEnvPath, 0o600);
  }

  stdout.write("\n配置生成完成 / Configuration generated:\n");
  stdout.write(`  config.yaml : ${outConfigPath}\n`);
  stdout.write(
    `  .env        : ${outEnvPath}${process.platform !== "win32" ? " (chmod 600)" : ""}\n`,
  );
  const effectivePreset = finalCfg.memory === "low" ? "standard" : finalCfg.preset;
  stdout.write(
    `  profile     : gpu=${finalCfg.gpu}, memory=${finalCfg.memory}, preset=${effectivePreset}, fps=${finalCfg.fps}, pipeline=${finalCfg.pipeline}, tts=${finalCfg.tts}, cloudOnly=${finalCfg.cloudOnly}\n`,
  );
  stdout.write(
    `  secrets     : OURNOTES_LLM_API_KEY=${finalCfg.llmKey ? "[set]" : "[empty]"}, OURNOTES_API_KEY=${finalCfg.apiKey ? "[set]" : "[empty]"}\n`,
  );
  if (!finalCfg.llmKey) {
    stdout.write("\n提示：请在 .env 中填入 OURNOTES_LLM_API_KEY 后再调用 AI 剧本生成接口。\n");
  }

  return { status: "ok", outConfigPath, outEnvPath };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  runInitConfig(process.argv.slice(2)).catch((err) => {
    process.stderr.write(`[init-config] Error: ${err instanceof Error ? err.message : err}\n`);
    process.exitCode = 1;
  });
}
