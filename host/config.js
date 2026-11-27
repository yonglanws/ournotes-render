// Host configuration: config.yaml (or OURNOTES_CONFIG), then OURNOTES_* environment overrides.
//
// Secrets are never read from the file: only the environment variables named by *Env fields are read. The loader also
// returns `issues` (errors and warnings) instead of failing on the first typo, so `npm run check` and the startup log
// can explain every problem at once: unknown keys with a suggestion, wrong types, an unusable TTS voice table, a
// non-loopback server without an API key, and similar.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import yaml from "js-yaml";
import {
  DEFAULT_BUILTIN_PERSONA_DIR,
  discoverPersonaDirs,
  loadPersonaDirs,
  mergePersonas,
  resolveBuiltinPersonaDir,
} from "./ai/personas.js";
import { assertServiceHttpUrl } from "./net/urlGuard.js";
import {
  enrichVoiceAliases, mergeVoiceLists, normalizeVoiceTable, validateVoices, voiceSummary,
} from "./tts/voices.js";

export { DEFAULT_BUILTIN_PERSONA_DIR, resolveBuiltinPersonaDir };

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const DEFAULT_BGM_VOLUME = 0.7;

const LINUX_INTEL_CHROME_ARGS = ["--use-gl=angle", "--use-angle=vulkan", "--enable-features=Vulkan"];
const LINUX_NVIDIA_CHROME_ARGS = ["--use-angle=vulkan"];

const parseEnvBool = (raw) => !["0", "false", "no", "off"].includes(String(raw ?? "").trim().toLowerCase());

const parsePersonaDirsEnv = (raw) => {
  if (raw === undefined) return { explicit: false, dirs: [] };
  const trimmed = String(raw).trim();
  if (!trimmed) return { explicit: false, dirs: [] };
  if (["none", "off"].includes(trimmed.toLowerCase())) {
    return { explicit: true, dirs: [] };
  }
  const dirs = trimmed
    .split(",")
    .map((d) => d.trim())
    .filter(Boolean);
  return { explicit: dirs.length > 0, dirs };
};

const DEFAULTS = {
  server: { port: 9881, host: "127.0.0.1", cors: false, corsOrigins: [], rateLimitWindowMs: 60000, rateLimitMax: 60 },
  security: { apiKeyEnv: "OURNOTES_API_KEY", allowPrivateServiceEndpoints: false },
  paths: { site: "", siteFormat: "", output: "output", cache: "cache" },
  assets: { cloudOnly: false },
  bgm: { enabled: true, volume: DEFAULT_BGM_VOLUME },
  story: { base: "", language: "", font: "sans", title: "", targetMinutes: 3, maxModels: 24, maxLines: 120,
           maxOnStage: 3, cast: [], personas: [], personaDirs: [] },
  llm: { enabled: true, baseUrl: "https://api.openai.com/v1", apiKeyEnv: "OURNOTES_LLM_API_KEY",
         model: "gpt-4.1-mini", temperature: 0.85, maxTokens: 8192, timeoutMs: 120000, retries: 2,
         concurrency: 2,
         repairRounds: 2, pipeline: "staged", agentMaxSteps: 10, polishDialogue: true,
         directorReview: false, condenseDialogue: true, agentFallbackToStaged: true,
         directorPlan: false, voiceDirection: true, translateForTts: true,
         systemPrompt: "", reasoningEffort: "",
         rag: {
           enabled: true,
           baseUrl: "",
           apiKeyEnv: "",
           model: "qwen3-embedding-8b",
           dimensions: 0,
           queryInstruct: "",
           timeoutMs: 30000,
           batchSize: 32,
           cacheDir: "",
           fallbackLexical: true,
           useSiteStories: true,
           localDirs: [],
           includePersonas: true,
           language: "zh-Hans",
           rerank: {
             enabled: true,
             model: "qwen3-reranker-8b",
             baseUrl: "",
             apiKeyEnv: "",
             endpointPath: "/rerank",
             candidatePool: 32,
             topN: 32,
             timeoutMs: 30000,
             instruction: "",
           },
           adaptive: {
             minScore: 0.42,
             highScore: 0.62,
             relativeDropRatio: 0.78,
             elbowDropDelta: 0.065,
             minChunks: 0,
             maxChunks: 12,
             softCharBudget: 1800,
             maxCharBudget: 4800,
             maxPerStory: 2,
             mergeAdjacentGap: 4,
             expandAdjacentContext: true,
           },
         } },
  tts: {
    enabled: true,
    // gpt-sovits: POST /tts (api_v2) with server-side weight switching; irodori: OpenAI-compatible
    // POST /v1/audio/speech where every request carries its own reference audio / LoRA adapter / caption.
    provider: "gpt-sovits",
    baseUrl: "http://127.0.0.1:9880", apiKeyEnv: "", textLang: "auto", promptLang: "ja",
    // The fallback voice of characters without their own entry. `voicesFile` points at a list like
    // voices.example.yaml; `voices` are inline entries that override file entries field by field.
    defaultVoice: { refAudioPath: "", promptText: "", promptLang: "" }, voicesFile: "", voices: [],
    speedFactor: 1, topK: 5, topP: 1, temperature: 1, repetitionPenalty: 1.35, fragmentInterval: 0.3,
    mediaType: "wav", timeoutMs: 60000, concurrency: 2, retries: 1, required: false,
    // Irodori-TTS inference defaults; the fields mirror MySekaiStoryteller's tts.irodori block.
    irodori: {
      model: "irodori-tts", responseFormat: "wav", numSteps: 40,
      cfgScaleText: 3, cfgScaleCaption: 3, cfgScaleSpeaker: 5, durationScale: 1,
      speakerKvScale: 1.15, speakerKvMinT: 0.9, speakerKvMaxLayers: 0,
      timbreLockMode: "normal", specialSceneCfgScaleCaption: 3.6,
      chunkingEnabled: true, chunkMinChars: 80, seed: -1,
      defaultLoraAdapter: "", defaultCaption: "", emotionLabels: [],
    },
    emotion: { enabled: false, labels: [], presets: [] },
  },
  video: { width: 1300, height: 600, fps: 30, jpegQuality: 98, crf: 20, preset: "veryfast", encoder: "auto",
           codec: "h264", useRustExporter: true, captureMode: "auto",
           audioBitrate: "192k", maxDurationSec: 600, audioSampleRate: 48000, watermark: "", ffmpegPath: "" },
  render: { preset: "standard", gpu: false, chrome: "", chromeArgs: [], core: "", motionsync: "", taskTimeoutMs: 1800000,
            settleFrames: 0 },
  queue: { concurrency: 1, maxSize: 20, taskTimeoutMs: 3600000, retentionMs: 3600000,
           cleanupIntervalMs: 600000, outputMaxAgeHours: 24 },
  logLevel: "info",
};

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const isObjSection = (key) => isObj(DEFAULTS[key]);

const merge = (base, extra) => {
  const out = Array.isArray(base) ? [...base] : { ...base };
  for (const [k, v] of Object.entries(extra || {})) {
    out[k] = isObj(v) && isObj(out[k]) ? merge(out[k], v) : v;
  }
  return out;
};

const num = (v, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};

const env = (...names) => {
  for (const n of names) if (process.env[n] !== undefined) return process.env[n];
  return undefined;
};

const levenshtein = (a, b) => {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return row[b.length];
};

const nearest = (key, known) => {
  let best = "";
  let score = Infinity;
  for (const candidate of known) {
    const d = levenshtein(String(key).toLowerCase(), String(candidate).toLowerCase());
    if (d < score) { score = d; best = candidate; }
  }
  return score <= 2 ? best : "";
};

// Recurses through the default shape. Arrays are values (their entries are validated by their owners), except that
// an object inside an array is never walked here.
const unknownKeys = (node, shape, prefix, out) => {
  for (const [key, value] of Object.entries(node || {})) {
    if (!(key in shape)) {
      const hint = nearest(key, Object.keys(shape));
      out.push({ path: `${prefix}${key}`, message: `unknown setting${hint ? `; did you mean ${hint}?` : ""}` });
      continue;
    }
    if (isObj(value) && isObj(shape[key])) unknownKeys(value, shape[key], `${prefix}${key}.`, out);
  }
};

const checkArray = (obj, key, pathName, issues) => {
  if (obj?.[key] === undefined) return;
  if (!Array.isArray(obj[key])) {
    issues.errors.push({ path: pathName, message: "expected a list" });
    obj[key] = [];
  }
};

const checkObject = (obj, key, pathName, issues) => {
  if (obj?.[key] === undefined) return;
  if (!isObj(obj[key])) {
    issues.errors.push({ path: pathName, message: "expected a mapping" });
    obj[key] = {};
  }
};

const serviceUrlIssue = (value, pathName, allowPrivate, issues) => {
  if (!value) return;
  try {
    assertServiceHttpUrl(value, { allowPrivate, what: pathName });
  } catch (e) {
    issues.errors.push({ path: pathName, message: e.message });
  }
};

const cleanVoiceShape = (tts) => {
  if (tts.defaultVoice === undefined || !isObj(tts.defaultVoice)) tts.defaultVoice = { ...DEFAULTS.tts.defaultVoice };
  for (const key of ["refAudioPath", "promptText", "promptLang"]) {
    const value = tts.defaultVoice[key];
    tts.defaultVoice[key] = value === undefined || value === null ? "" : String(value).trim();
  }
};

const resolveDefaultConfigFile = () => {
  const custom = (env("OURNOTES_CONFIG", "OURNOTES_CONFIG_PATH") || "").trim();
  if (custom) return { file: path.resolve(ROOT, custom), isCustom: true };
  return { file: path.join(ROOT, "config.yaml"), isCustom: false };
};

// Apply easy-config hardware/memory profile presets BEFORE fine-grained OURNOTES_* env overrides.
const applyProfilePresets = (cfg, platform = process.platform) => {
  const gpuRaw = String(env("OURNOTES_GPU_PROFILE", "OURNOTES_GPU_MODE") || "").trim().toLowerCase();
  if (gpuRaw === "intel") {
    cfg.video.encoder = "intel";
    if (platform === "linux") {
      cfg.render.gpu = true;
      if (!Array.isArray(cfg.render.chromeArgs) || cfg.render.chromeArgs.length === 0) {
        cfg.render.chromeArgs = [...LINUX_INTEL_CHROME_ARGS];
      }
    }
  } else if (gpuRaw === "nvidia") {
    cfg.video.encoder = "nvidia";
    if (platform === "linux") {
      cfg.render.gpu = true;
      if (!Array.isArray(cfg.render.chromeArgs) || cfg.render.chromeArgs.length === 0) {
        cfg.render.chromeArgs = [...LINUX_NVIDIA_CHROME_ARGS];
      }
    }
  } else if (gpuRaw === "amd") {
    cfg.video.encoder = "amd";
  } else if (gpuRaw === "cpu") {
    cfg.video.encoder = "libx264";
    cfg.render.gpu = false;
  }

  // Memory profile: `low` targets 4-8GB RAM hosts/NAS; `standard` preserves defaults.
  const memRaw = String(env("OURNOTES_MEMORY_PROFILE") || "").trim().toLowerCase();
  if (memRaw === "low") {
    cfg.queue.concurrency = 1;
    cfg.render.preset = "standard";
    cfg.video.width = 1300;
    cfg.video.height = 600;
    cfg.video.fps = 30;
    cfg.llm.concurrency = 1;
    cfg.tts.concurrency = 1;
  }
};

// The loaded config with absolute paths and resolved secrets (secrets stay out of JSON serialization: see public()).
export const loadConfig = ({ file = undefined, logger = console, platform = process.platform } = {}) => {
  const resolvedDefault = file === undefined ? resolveDefaultConfigFile() : { file, isCustom: false };
  const configFile = resolvedDefault.file;
  const errors = [];
  const warnings = [];
  let disk = {};
  let configIsFile = false;
  if (fs.existsSync(configFile)) {
    let stat = null;
    try {
      stat = fs.statSync(configFile);
    } catch (e) {
      throw new Error(`${configFile}: ${e.message}`, { cause: e });
    }
    if (stat.isDirectory()) {
      logger?.warn?.(
        `[config] ${configFile} is a directory, not a file; ignoring it and using built-in defaults and env overrides.`,
      );
      warnings.push({
        path: "configFile",
        message: `${configFile} is a directory, not a file; running with built-in defaults and env overrides`,
      });
    } else {
      configIsFile = true;
      try {
        disk = yaml.load(fs.readFileSync(configFile, "utf8")) || {};
        if (!isObj(disk)) throw new Error("the document is not a mapping");
      } catch (e) {
        throw new Error(`${configFile}: ${e.message}`, { cause: e });
      }
    }
  } else if (resolvedDefault.isCustom) {
    logger?.warn?.(
      `[config] OURNOTES_CONFIG / OURNOTES_CONFIG_PATH points to a missing file (${configFile}); using built-in defaults and env overrides.`,
    );
  }

  // ---- shape, unknown keys and exact type errors ----------------------------------------------------------------
  unknownKeys(disk, DEFAULTS, "", warnings);
  for (const key of Object.keys(DEFAULTS)) {
    if (isObjSection(key) && disk[key] !== undefined && !isObj(disk[key])) {
      errors.push({ path: key, message: "expected a mapping" });
      delete disk[key];
    }
  }
  if (disk.logLevel !== undefined && typeof disk.logLevel !== "string") {
    errors.push({ path: "logLevel", message: "expected a string" });
    delete disk.logLevel;
  }
  for (const [section, key] of [
    ["server", "host"], ["paths", "site"], ["paths", "siteFormat"], ["paths", "output"], ["paths", "cache"],
    ["story", "base"], ["story", "language"], ["story", "font"], ["story", "title"],
    ["llm", "baseUrl"], ["llm", "model"], ["llm", "apiKeyEnv"], ["llm", "reasoningEffort"], ["llm", "pipeline"],
    ["tts", "provider"], ["tts", "baseUrl"], ["tts", "apiKeyEnv"], ["tts", "textLang"], ["tts", "promptLang"],
    ["tts", "voicesFile"], ["tts", "mediaType"], ["video", "ffmpegPath"], ["video", "preset"], ["video", "encoder"],
    ["video", "captureMode"], ["video", "audioBitrate"], ["video", "watermark"], ["render", "preset"], ["render", "chrome"], ["render", "core"],
    ["render", "motionsync"],
  ]) {
    const obj = disk[section];
    if (isObj(obj) && obj[key] !== undefined && typeof obj[key] !== "string") {
      errors.push({ path: `${section}.${key}`, message: "expected a string" });
      delete obj[key];
    }
  }
  const ttsDisk = isObj(disk.tts) ? disk.tts : {};
  const llmDisk = isObj(disk.llm) ? disk.llm : {};
  checkObject(llmDisk, "rag", "llm.rag", { errors });
  if (isObj(llmDisk.rag)) {
    for (const key of ["baseUrl", "apiKeyEnv", "model", "queryInstruct", "cacheDir", "language"]) {
      if (llmDisk.rag[key] !== undefined && typeof llmDisk.rag[key] !== "string") {
        errors.push({ path: `llm.rag.${key}`, message: "expected a string" });
        delete llmDisk.rag[key];
      }
    }
    checkArray(llmDisk.rag, "localDirs", "llm.rag.localDirs", { errors });
    checkObject(llmDisk.rag, "adaptive", "llm.rag.adaptive", { errors });
    checkObject(llmDisk.rag, "rerank", "llm.rag.rerank", { errors });
    if (isObj(llmDisk.rag.rerank)) {
      for (const key of ["model", "baseUrl", "apiKeyEnv", "endpointPath", "instruction"]) {
        if (llmDisk.rag.rerank[key] !== undefined && typeof llmDisk.rag.rerank[key] !== "string") {
          errors.push({ path: `llm.rag.rerank.${key}`, message: "expected a string" });
          delete llmDisk.rag.rerank[key];
        }
      }
    }
  }
  checkArray(ttsDisk, "voices", "tts.voices", { errors });
  const rawYamlPersonaDirs = isObj(disk.story) && Object.prototype.hasOwnProperty.call(disk.story, "personaDirs")
    ? disk.story.personaDirs
    : undefined;
  if (rawYamlPersonaDirs === null) {
    // Treat empty YAML key (`personaDirs:` / `personaDirs: null`) as unset so built-in personas still auto-discover.
    delete disk.story.personaDirs;
  } else {
    checkArray(disk.story || {}, "personaDirs", "story.personaDirs", { errors });
  }
  checkArray(disk.story || {}, "personas", "story.personas", { errors });
  checkArray(disk.story || {}, "cast", "story.cast", { errors });
  checkArray(disk.server || {}, "corsOrigins", "server.corsOrigins", { errors });
  checkObject(ttsDisk, "defaultVoice", "tts.defaultVoice", { errors });
  checkObject(ttsDisk, "emotion", "tts.emotion", { errors });
  checkObject(ttsDisk, "irodori", "tts.irodori", { errors });
  if (isObj(ttsDisk.irodori)) {
    for (const key of ["model", "responseFormat", "defaultLoraAdapter", "defaultCaption", "timbreLockMode"]) {
      if (ttsDisk.irodori[key] !== undefined && typeof ttsDisk.irodori[key] !== "string") {
        errors.push({ path: `tts.irodori.${key}`, message: "expected a string" });
        delete ttsDisk.irodori[key];
      }
    }
    checkArray(ttsDisk.irodori, "emotionLabels", "tts.irodori.emotionLabels", { errors });
  }
  if (ttsDisk.emotion !== undefined && isObj(ttsDisk.emotion)) {
    checkArray(ttsDisk.emotion, "labels", "tts.emotion.labels", { errors });
    checkArray(ttsDisk.emotion, "presets", "tts.emotion.presets", { errors });
  }
  if (Array.isArray(disk.story?.personas)) {
    for (const [index, persona] of disk.story.personas.entries()) {
      if (isObj(persona)) {
        unknownKeys(persona, { name: "", prompt: "", group: "", summary: "", aliases: [], source: "" },
          `story.personas[${index}].`, warnings);
      }
    }
  }
  for (const [oldKey, replacement, where] of [
    ["astrbotConfig", "tts.voicesFile / tts.voices", "AstrBot config reuse was removed"],
    ["characters", "tts.voices", "tts.characters was renamed"],
    ["defaultRefAudioPath", "tts.defaultVoice.refAudioPath", "the flat default voice fields were grouped"],
    ["defaultPromptText", "tts.defaultVoice.promptText", "the flat default voice fields were grouped"],
  ]) {
    if (ttsDisk[oldKey] !== undefined) {
      errors.push({ path: `tts.${oldKey}`, message: `${where}; use ${replacement} (see voices.example.yaml)` });
    }
  }

  const cfg = merge(structuredClone(DEFAULTS), disk);

  // 1. Apply profile presets (OURNOTES_GPU_PROFILE / OURNOTES_GPU_MODE, OURNOTES_MEMORY_PROFILE)
  //    before fine-grained OURNOTES_* env overrides so explicit per-field env vars always win.
  applyProfilePresets(cfg, platform);

  // 2. Fine-grained environment overrides
  const set = (obj, key, value) => { if (value !== undefined) obj[key] = value; };
  set(cfg.server, "port", num(env("OURNOTES_PORT"), undefined));
  set(cfg.server, "host", env("OURNOTES_HOST"));
  if (env("OURNOTES_SERVER_CORS") !== undefined && String(env("OURNOTES_SERVER_CORS")).trim() !== "") {
    cfg.server.cors = parseEnvBool(env("OURNOTES_SERVER_CORS"));
  }
  if (env("OURNOTES_CORS_ORIGINS") !== undefined) {
    const origins = String(env("OURNOTES_CORS_ORIGINS")).split(",").map((s) => s.trim()).filter(Boolean);
    if (origins.length > 0) cfg.server.corsOrigins = origins;
  }
  if (env("OURNOTES_RATE_LIMIT_WINDOW_MS") !== undefined)
    cfg.server.rateLimitWindowMs = num(env("OURNOTES_RATE_LIMIT_WINDOW_MS"), cfg.server.rateLimitWindowMs);
  if (env("OURNOTES_RATE_LIMIT_MAX") !== undefined)
    cfg.server.rateLimitMax = num(env("OURNOTES_RATE_LIMIT_MAX"), cfg.server.rateLimitMax);
  if (
    env("OURNOTES_ALLOW_PRIVATE_SERVICE_ENDPOINTS") !== undefined &&
    String(env("OURNOTES_ALLOW_PRIVATE_SERVICE_ENDPOINTS")).trim() !== ""
  ) {
    cfg.security.allowPrivateServiceEndpoints = parseEnvBool(env("OURNOTES_ALLOW_PRIVATE_SERVICE_ENDPOINTS"));
  }
  set(cfg.paths, "site", env("OURNOTES_SITE"));
  set(cfg.paths, "siteFormat", env("OURNOTES_SITE_FORMAT"));
  set(cfg.paths, "output", env("OURNOTES_OUTPUT"));
  set(cfg.paths, "cache", env("OURNOTES_CACHE"));
  if (env("OURNOTES_ASSETS_CLOUD_ONLY") !== undefined && String(env("OURNOTES_ASSETS_CLOUD_ONLY")).trim() !== "") {
    cfg.assets.cloudOnly = parseEnvBool(env("OURNOTES_ASSETS_CLOUD_ONLY"));
  }
  if (env("OURNOTES_BGM_ENABLED") !== undefined && String(env("OURNOTES_BGM_ENABLED")).trim() !== "") {
    cfg.bgm.enabled = parseEnvBool(env("OURNOTES_BGM_ENABLED"));
  }
  if (env("OURNOTES_BGM_VOLUME") !== undefined && String(env("OURNOTES_BGM_VOLUME")).trim() !== "") {
    const v = Number.parseFloat(env("OURNOTES_BGM_VOLUME"));
    if (Number.isFinite(v)) cfg.bgm.volume = Math.min(Math.max(v, 0), 1);
  }
  const personaDirsEnv = parsePersonaDirsEnv(env("OURNOTES_STORY_PERSONA_DIRS"));
  if (personaDirsEnv.explicit) {
    cfg.story.personaDirs = personaDirsEnv.dirs;
  }
  if (env("OURNOTES_LLM_ENABLED") !== undefined && String(env("OURNOTES_LLM_ENABLED")).trim() !== "") {
    cfg.llm.enabled = parseEnvBool(env("OURNOTES_LLM_ENABLED"));
  }
  set(cfg.llm, "baseUrl", env("OURNOTES_LLM_BASE_URL"));
  set(cfg.llm, "apiKeyEnv", env("OURNOTES_LLM_API_KEY_ENV"));
  set(cfg.llm, "model", env("OURNOTES_LLM_MODEL"));
  set(cfg.llm, "reasoningEffort", env("OURNOTES_LLM_REASONING_EFFORT"));
  set(cfg.llm, "pipeline", env("OURNOTES_LLM_PIPELINE"));
  if (env("OURNOTES_LLM_TRANSLATE") !== undefined && String(env("OURNOTES_LLM_TRANSLATE")).trim() !== "") {
    cfg.llm.translateForTts = parseEnvBool(env("OURNOTES_LLM_TRANSLATE"));
  }
  if (env("OURNOTES_LLM_POLISH_DIALOGUE") !== undefined && String(env("OURNOTES_LLM_POLISH_DIALOGUE")).trim() !== "") {
    cfg.llm.polishDialogue = parseEnvBool(env("OURNOTES_LLM_POLISH_DIALOGUE"));
  }
  if (env("OURNOTES_LLM_DIRECTOR_REVIEW") !== undefined && String(env("OURNOTES_LLM_DIRECTOR_REVIEW")).trim() !== "") {
    cfg.llm.directorReview = parseEnvBool(env("OURNOTES_LLM_DIRECTOR_REVIEW"));
  }
  if (env("OURNOTES_LLM_AGENT_MAX_STEPS") !== undefined)
    cfg.llm.agentMaxSteps = num(env("OURNOTES_LLM_AGENT_MAX_STEPS"), cfg.llm.agentMaxSteps);
  if (env("OURNOTES_LLM_CONCURRENCY") !== undefined)
    cfg.llm.concurrency = num(env("OURNOTES_LLM_CONCURRENCY"), cfg.llm.concurrency);
  if (env("OURNOTES_RAG_ENABLED") !== undefined) {
    cfg.llm.rag.enabled = !/^(0|false|no|off)$/i.test(String(env("OURNOTES_RAG_ENABLED")).trim());
  }
  set(cfg.llm.rag, "baseUrl", env("OURNOTES_RAG_BASE_URL"));
  set(cfg.llm.rag, "apiKeyEnv", env("OURNOTES_RAG_API_KEY_ENV"));
  set(cfg.llm.rag, "model", env("OURNOTES_RAG_MODEL"));
  set(cfg.llm.rag, "cacheDir", env("OURNOTES_RAG_CACHE_DIR"));
  if (env("OURNOTES_RAG_RERANK_ENABLED") !== undefined) {
    cfg.llm.rag.rerank.enabled = !/^(0|false|no|off)$/i.test(String(env("OURNOTES_RAG_RERANK_ENABLED")).trim());
  }
  set(cfg.llm.rag.rerank, "model", env("OURNOTES_RAG_RERANK_MODEL"));
  set(cfg.llm.rag.rerank, "baseUrl", env("OURNOTES_RAG_RERANK_BASE_URL"));
  set(cfg.llm.rag.rerank, "apiKeyEnv", env("OURNOTES_RAG_RERANK_API_KEY_ENV"));
  set(cfg.llm.rag.rerank, "endpointPath", env("OURNOTES_RAG_RERANK_ENDPOINT_PATH"));
  if (env("OURNOTES_TTS_ENABLED") !== undefined && String(env("OURNOTES_TTS_ENABLED")).trim() !== "") {
    cfg.tts.enabled = parseEnvBool(env("OURNOTES_TTS_ENABLED"));
  }
  set(cfg.tts, "provider", env("OURNOTES_TTS_PROVIDER"));
  set(cfg.tts, "baseUrl", env("OURNOTES_TTS_BASE_URL"));
  set(cfg.tts, "apiKeyEnv", env("OURNOTES_TTS_API_KEY_ENV"));
  set(cfg.tts.irodori, "model", env("OURNOTES_IRODORI_MODEL"));
  if (env("OURNOTES_IRODORI_NUM_STEPS") !== undefined) {
    cfg.tts.irodori.numSteps = num(env("OURNOTES_IRODORI_NUM_STEPS"), cfg.tts.irodori.numSteps);
  }
  const encoderEnv = (env("OURNOTES_FFMPEG_ENCODER") || "").trim() || (env("OURNOTES_VIDEO_ENCODER") || "").trim();
  if (encoderEnv) cfg.video.encoder = encoderEnv.toLowerCase();
  const envVideoWidth = env("OURNOTES_VIDEO_WIDTH") !== undefined ? num(env("OURNOTES_VIDEO_WIDTH"), undefined) : undefined;
  const envVideoHeight = env("OURNOTES_VIDEO_HEIGHT") !== undefined ? num(env("OURNOTES_VIDEO_HEIGHT"), undefined) : undefined;
  set(cfg.video, "width", envVideoWidth);
  set(cfg.video, "height", envVideoHeight);
  set(cfg.video, "fps", num(env("OURNOTES_VIDEO_FPS"), undefined));
  set(cfg.video, "crf", num(env("OURNOTES_VIDEO_CRF"), undefined));
  set(cfg.video, "codec", env("OURNOTES_VIDEO_CODEC"));
  set(cfg.render, "preset", env("OURNOTES_RENDER_PRESET"));
  if (env("OURNOTES_RENDER_GPU") !== undefined && String(env("OURNOTES_RENDER_GPU")).trim() !== "") {
    cfg.render.gpu = parseEnvBool(env("OURNOTES_RENDER_GPU"));
  }
  if (env("OURNOTES_CHROME_ARGS") !== undefined) {
    const parsedArgs = String(env("OURNOTES_CHROME_ARGS")).trim().split(/\s+/).filter(Boolean);
    cfg.render.chromeArgs = parsedArgs;
  }
  set(cfg.render, "chrome", env("OURNOTES_CHROME"));
  set(cfg.render, "core", env("OURNOTES_CORE"));
  if (env("OURNOTES_QUEUE_CONCURRENCY") !== undefined) {
    cfg.queue.concurrency = num(env("OURNOTES_QUEUE_CONCURRENCY"), cfg.queue.concurrency);
  }
  set(cfg, "logLevel", env("OURNOTES_LOG_LEVEL"));
  if (env("OURNOTES_FFMPEG")) cfg.video.ffmpegPath = env("OURNOTES_FFMPEG");
  if (env("OURNOTES_CAPTURE_MODE") !== undefined) cfg.video.captureMode = env("OURNOTES_CAPTURE_MODE");

  // Strict cloudOnly isolation: ignore local paths.site / paths.siteFormat so only <paths.cache>/cloud-site is used.
  cfg.assets = isObj(cfg.assets) ? cfg.assets : { cloudOnly: false };
  cfg.assets.cloudOnly = cfg.assets.cloudOnly === true;
  if (cfg.assets.cloudOnly) {
    if (cfg.paths.site || cfg.paths.siteFormat) {
      warnings.push({
        path: "assets.cloudOnly",
        message: "cloudOnly=true ignores local paths.site / paths.siteFormat and uses <paths.cache>/cloud-site exclusively",
      });
    }
    cfg.paths.site = "";
    cfg.paths.siteFormat = "";
  }

  // BGM volume & enabled normalization
  cfg.bgm = isObj(cfg.bgm) ? cfg.bgm : { enabled: true, volume: DEFAULT_BGM_VOLUME };
  cfg.bgm.enabled = cfg.bgm.enabled !== false;
  cfg.bgm.volume = Math.max(0, Math.min(1, num(cfg.bgm.volume, DEFAULT_BGM_VOLUME)));

  // resolve relative paths against the repository root
  const abs = (p) => (p ? path.resolve(ROOT, String(p)) : "");
  cfg.paths.site = abs(cfg.paths.site);
  cfg.paths.siteFormat = abs(cfg.paths.siteFormat);
  cfg.paths.output = abs(cfg.paths.output);
  cfg.paths.cache = abs(cfg.paths.cache);
  if (cfg.render.core && !/^https?:\/\//i.test(cfg.render.core)) cfg.render.core = abs(cfg.render.core);
  if (cfg.render.motionsync && !/^https?:\/\//i.test(cfg.render.motionsync)) cfg.render.motionsync = abs(cfg.render.motionsync);
  if (cfg.render.chrome) cfg.render.chrome = abs(cfg.render.chrome);
  if (cfg.video.ffmpegPath) cfg.video.ffmpegPath = abs(cfg.video.ffmpegPath);
  cfg.tts.voicesFile = cfg.tts.voicesFile ? abs(cfg.tts.voicesFile) : "";

  // render presets and numbers/ranges
  const RENDER_PRESETS = {
    standard: { width: 1300, height: 600 },
    best: { width: 1920, height: 886 },
  };
  const renderPreset = String(cfg.render.preset || "standard").trim().toLowerCase();
  if (!Object.hasOwn(RENDER_PRESETS, renderPreset)) {
    warnings.push({ path: "render.preset",
                    message: `unknown render preset ${JSON.stringify(cfg.render.preset)}; use standard or best` });
    cfg.render.preset = "standard";
  } else {
    cfg.render.preset = renderPreset;
  }
  const presetSize = RENDER_PRESETS[cfg.render.preset];
  const diskVideo = isObj(disk.video) ? disk.video : {};
  const usesStandardDefaults = diskVideo.width === 1300 && diskVideo.height === 600;
  if (cfg.render.preset === "best") {
    if (envVideoWidth === undefined && (diskVideo.width === undefined || usesStandardDefaults)) cfg.video.width = presetSize.width;
    if (envVideoHeight === undefined && (diskVideo.height === undefined || usesStandardDefaults)) cfg.video.height = presetSize.height;
  }
  cfg.server.port = Math.max(1, Math.min(65535, Math.round(num(cfg.server.port, 9881))));
  cfg.server.rateLimitWindowMs = Math.max(1000, Math.min(3600000, Math.round(num(cfg.server.rateLimitWindowMs, 60000))));
  cfg.server.rateLimitMax = Math.max(0, Math.min(10000, Math.round(num(cfg.server.rateLimitMax, 60))));
  cfg.video.width = Math.max(320, Math.min(7680, Math.round(num(cfg.video.width, presetSize.width))));
  cfg.video.height = Math.max(180, Math.min(4320, Math.round(num(cfg.video.height, presetSize.height))));
  cfg.video.fps = Math.max(1, Math.min(30, Math.round(num(cfg.video.fps, 30))));
  cfg.video.jpegQuality = Math.max(30, Math.min(100, Math.round(num(cfg.video.jpegQuality, 98))));
  cfg.video.crf = Math.max(0, Math.min(51, Math.round(num(cfg.video.crf, 20))));
  const codec = String(cfg.video.codec || "h264").trim().toLowerCase();
  if (!["h264", "hevc"].includes(codec)) {
    warnings.push({ path: "video.codec",
                    message: `unknown video codec ${JSON.stringify(cfg.video.codec)}; use h264 or hevc` });
    cfg.video.codec = "h264";
  } else {
    cfg.video.codec = codec;
  }
  const useRustEnv = env("OURNOTES_USE_RUST_EXPORTER");
  if (useRustEnv !== undefined) {
    cfg.video.useRustExporter = useRustEnv !== "0" && useRustEnv.toLowerCase() !== "false";
  } else {
    cfg.video.useRustExporter = cfg.video.useRustExporter !== false;
  }
  const captureMode = String(cfg.video.captureMode || "auto").trim().toLowerCase();
  if (!["auto", "webcodecs", "pipe"].includes(captureMode)) {
    warnings.push({ path: "video.captureMode",
                    message: `unknown captureMode ${JSON.stringify(cfg.video.captureMode)}; use auto, webcodecs or pipe` });
    cfg.video.captureMode = "auto";
  } else {
    cfg.video.captureMode = captureMode;
  }
  cfg.video.maxDurationSec = Math.max(1, num(cfg.video.maxDurationSec, 600));
  cfg.video.audioSampleRate = Math.max(8000, Math.round(num(cfg.video.audioSampleRate, 48000)));
  cfg.llm.concurrency = Math.max(1, Math.min(16, Math.round(num(cfg.llm.concurrency, 2))));
  cfg.render.taskTimeoutMs = Math.max(1000, num(cfg.render.taskTimeoutMs, 1800000));
  cfg.render.settleFrames = Math.max(0, Math.min(120, Math.round(num(cfg.render.settleFrames, 0))));
  checkArray(cfg.render, "chromeArgs", "render.chromeArgs", { errors });
  cfg.render.chromeArgs = (cfg.render.chromeArgs || []).map((value, index) => {
    if (typeof value === "string" && value.trim()) return value.trim();
    errors.push({ path: `render.chromeArgs[${index}]`, message: "expected a non-empty string" });
    return null;
  }).filter(Boolean);
  cfg.queue.concurrency = Math.max(1, Math.min(16, Math.round(num(cfg.queue.concurrency, 1))));
  cfg.queue.maxSize = Math.max(1, Math.round(num(cfg.queue.maxSize, 20)));
  cfg.queue.taskTimeoutMs = Math.max(1000, num(cfg.queue.taskTimeoutMs, 3600000));
  cfg.queue.retentionMs = Math.max(0, num(cfg.queue.retentionMs, 3600000));
  cfg.queue.cleanupIntervalMs = Math.max(1000, num(cfg.queue.cleanupIntervalMs, 600000));
  cfg.queue.outputMaxAgeHours = Math.max(0, num(cfg.queue.outputMaxAgeHours, 24));
  cfg.story.targetMinutes = Math.max(0.5, num(cfg.story.targetMinutes, 3));
  cfg.story.maxModels = Math.max(1, Math.round(num(cfg.story.maxModels, 24)));
  const maxLines = num(cfg.story.maxLines, 120);
  if (!Number.isInteger(maxLines) || maxLines < 2) {
    errors.push({ path: "story.maxLines", message: "must be an integer of at least 2; a one-line story cannot be staged" });
    cfg.story.maxLines = maxLines;
  } else {
    cfg.story.maxLines = Math.min(300, maxLines);
  }
  cfg.story.maxOnStage = Math.max(2, Math.min(3, Math.round(num(cfg.story.maxOnStage, 3))));
  cfg.llm.temperature = Math.max(0, Math.min(2, num(cfg.llm.temperature, 0.85)));
  cfg.llm.maxTokens = Math.max(256, Math.round(num(cfg.llm.maxTokens, 8192)));
  cfg.llm.timeoutMs = Math.max(1000, num(cfg.llm.timeoutMs, 120000));
  cfg.llm.retries = Math.max(0, Math.min(8, Math.round(num(cfg.llm.retries, 2))));
  cfg.llm.repairRounds = Math.max(0, Math.min(4, Math.round(num(cfg.llm.repairRounds, 2))));
  const rawPipeline = String(cfg.llm.pipeline || "staged").trim().toLowerCase();
  if (["single", "staged", "hybrid", "agent"].includes(rawPipeline)) {
    cfg.llm.pipeline = rawPipeline;
  } else {
    warnings.push({ path: "llm.pipeline", message: `unknown pipeline "${cfg.llm.pipeline}"; falling back to "staged"` });
    cfg.llm.pipeline = "staged";
  }
  cfg.llm.agentMaxSteps = Math.max(4, Math.min(32, Math.round(num(cfg.llm.agentMaxSteps, 10))));
  cfg.llm.polishDialogue = cfg.llm.polishDialogue !== false;
  cfg.llm.directorReview = cfg.llm.directorReview === true;
  cfg.llm.condenseDialogue = cfg.llm.condenseDialogue !== false;
  cfg.llm.agentFallbackToStaged = cfg.llm.agentFallbackToStaged !== false;
  cfg.llm.directorPlan = cfg.llm.directorPlan === true;
  cfg.llm.voiceDirection = cfg.llm.voiceDirection !== false;
  cfg.llm.rag = isObj(cfg.llm.rag) ? cfg.llm.rag : { ...DEFAULTS.llm.rag };
  const rag = cfg.llm.rag;
  rag.enabled = rag.enabled !== false;
  rag.baseUrl = String(rag.baseUrl ?? "").trim();
  rag.apiKeyEnv = String(rag.apiKeyEnv ?? "").trim();
  rag.model = String(rag.model ?? "").trim() || "qwen3-embedding-8b";
  rag.dimensions = Math.max(0, Math.min(8192, Math.round(num(rag.dimensions, 0))));
  rag.queryInstruct = String(rag.queryInstruct ?? "").trim();
  rag.timeoutMs = Math.max(1000, Math.min(300000, Math.round(num(rag.timeoutMs, 30000))));
  rag.batchSize = Math.max(1, Math.min(256, Math.round(num(rag.batchSize, 32))));
  rag.cacheDir = rag.cacheDir ? abs(rag.cacheDir) : path.join(cfg.paths.cache, "rag");
  rag.fallbackLexical = rag.fallbackLexical !== false;
  rag.useSiteStories = rag.useSiteStories !== false;
  rag.includePersonas = rag.includePersonas !== false;
  rag.language = String(rag.language ?? "").trim() || "zh-Hans";
  rag.localDirs = Array.isArray(rag.localDirs)
    ? rag.localDirs.map((p) => String(p || "").trim()).filter(Boolean).map((p) => path.resolve(ROOT, p))
    : [];
  rag.rerank = isObj(rag.rerank) ? rag.rerank : { ...DEFAULTS.llm.rag.rerank };
  const rr = rag.rerank;
  rr.enabled = rr.enabled !== false;
  rr.model = String(rr.model ?? "").trim() || "qwen3-reranker-8b";
  rr.baseUrl = String(rr.baseUrl ?? "").trim();
  rr.apiKeyEnv = String(rr.apiKeyEnv ?? "").trim();
  rr.endpointPath = String(rr.endpointPath ?? "").trim() || "/rerank";
  rr.candidatePool = Math.max(4, Math.min(128, Math.round(num(rr.candidatePool, 32))));
  rr.topN = Math.max(1, Math.min(rr.candidatePool, Math.round(num(rr.topN, rr.candidatePool))));
  rr.timeoutMs = Math.max(1000, Math.min(300000, Math.round(num(rr.timeoutMs, 30000))));
  rr.instruction = String(rr.instruction ?? "").trim();
  rag.adaptive = isObj(rag.adaptive) ? rag.adaptive : { ...DEFAULTS.llm.rag.adaptive };
  const ad = rag.adaptive;
  ad.minScore = Math.max(0, Math.min(1, num(ad.minScore, 0.42)));
  ad.highScore = Math.max(ad.minScore + 0.05, Math.min(1, num(ad.highScore, 0.62)));
  ad.relativeDropRatio = Math.max(0.1, Math.min(1, num(ad.relativeDropRatio, 0.78)));
  ad.elbowDropDelta = Math.max(0.01, Math.min(0.5, num(ad.elbowDropDelta, 0.065)));
  ad.minChunks = Math.max(0, Math.min(32, Math.round(num(ad.minChunks, 0))));
  ad.maxChunks = Math.max(Math.max(1, ad.minChunks), Math.min(64, Math.round(num(ad.maxChunks, 12))));
  ad.softCharBudget = Math.max(200, Math.min(20000, Math.round(num(ad.softCharBudget, 1800))));
  ad.maxCharBudget = Math.max(ad.softCharBudget, Math.min(40000, Math.round(num(ad.maxCharBudget, 4800))));
  ad.maxPerStory = Math.max(1, Math.min(16, Math.round(num(ad.maxPerStory, 2))));
  ad.mergeAdjacentGap = Math.max(0, Math.min(20, Math.round(num(ad.mergeAdjacentGap, 4))));
  ad.expandAdjacentContext = ad.expandAdjacentContext !== false;
  const effort = String(cfg.llm.reasoningEffort || "").trim().toLowerCase();
  if (effort && !["minimal", "low", "medium", "high"].includes(effort)) {
    warnings.push({ path: "llm.reasoningEffort",
                    message: `unknown thinking effort ${JSON.stringify(cfg.llm.reasoningEffort)}; use minimal, low, medium or high` });
    cfg.llm.reasoningEffort = "";
  } else {
    cfg.llm.reasoningEffort = effort;
  }
  cfg.tts.concurrency = Math.max(1, Math.min(16, Math.round(num(cfg.tts.concurrency, 2))));
  cfg.tts.timeoutMs = Math.max(1000, num(cfg.tts.timeoutMs, 60000));
  cfg.tts.retries = Math.max(0, Math.min(5, Math.round(num(cfg.tts.retries, 1))));
  cfg.tts.fragmentInterval = Math.max(0, Math.min(2, num(cfg.tts.fragmentInterval, 0.3)));
  const provider = String(cfg.tts.provider || "gpt-sovits").trim().toLowerCase().replace(/_/g, "-");
  if (!["gpt-sovits", "irodori"].includes(provider)) {
    warnings.push({ path: "tts.provider",
                    message: `unknown TTS provider ${JSON.stringify(cfg.tts.provider)}; use gpt-sovits or irodori` });
    cfg.tts.provider = "gpt-sovits";
  } else {
    cfg.tts.provider = provider;
  }
  // Irodori inference defaults, in the same shape as MySekaiStoryteller's tts.irodori block.
  cfg.tts.irodori = isObj(cfg.tts.irodori) ? cfg.tts.irodori : {};
  const irodori = cfg.tts.irodori;
  const stringField = (key, fallback) => {
    const value = String(irodori[key] ?? "").trim();
    irodori[key] = value || fallback;
  };
  stringField("model", "irodori-tts");
  const format = String(irodori.responseFormat || "wav").trim().toLowerCase();
  if (!["wav", "mp3", "ogg"].includes(format)) {
    warnings.push({ path: "tts.irodori.responseFormat",
                    message: `unknown response format ${JSON.stringify(irodori.responseFormat)}; use wav, mp3 or ogg` });
    irodori.responseFormat = "wav";
  } else {
    irodori.responseFormat = format;
  }
  irodori.numSteps = Math.max(1, Math.min(200, Math.round(num(irodori.numSteps, 40))));
  irodori.cfgScaleText = Math.max(0, num(irodori.cfgScaleText, 3));
  irodori.cfgScaleCaption = Math.max(0, num(irodori.cfgScaleCaption, 3));
  irodori.cfgScaleSpeaker = Math.max(0, num(irodori.cfgScaleSpeaker, 5));
  irodori.durationScale = Math.max(0.1, Math.min(10, num(irodori.durationScale, 1)));
  irodori.speakerKvScale = Math.max(0, Math.min(3, num(irodori.speakerKvScale, 1.15)));
  irodori.speakerKvMinT = Math.max(0, Math.min(1, num(irodori.speakerKvMinT, 0.9)));
  irodori.speakerKvMaxLayers = Math.max(0, Math.min(64, Math.round(num(irodori.speakerKvMaxLayers, 0))));
  const timbreLockMode = String(irodori.timbreLockMode || "normal").trim().toLowerCase();
  if (!["normal", "off"].includes(timbreLockMode)) {
    warnings.push({ path: "tts.irodori.timbreLockMode",
                    message: `unknown timbreLockMode ${JSON.stringify(irodori.timbreLockMode)}; use normal or off` });
    irodori.timbreLockMode = "normal";
  } else {
    irodori.timbreLockMode = timbreLockMode;
  }
  irodori.specialSceneCfgScaleCaption = Math.max(0, Math.min(10, num(irodori.specialSceneCfgScaleCaption, 3.6)));
  irodori.chunkingEnabled = irodori.chunkingEnabled !== false;
  irodori.chunkMinChars = Math.max(1, Math.min(1000, Math.round(num(irodori.chunkMinChars, 80))));
  const seed = Math.round(num(irodori.seed, -1));
  irodori.seed = seed >= 0 ? seed : -1;
  stringField("defaultLoraAdapter", "");
  stringField("defaultCaption", "");
  irodori.emotionLabels = Array.isArray(irodori.emotionLabels)
    ? irodori.emotionLabels.map((x) => String(x || "").trim()).filter(Boolean)
    : [];
  cfg.story.cast = Array.isArray(cfg.story.cast) ? cfg.story.cast.map(String) : [];
  cfg.story.personas = Array.isArray(cfg.story.personas) ? cfg.story.personas : [];
  // story.personaDirs precedence (matching MSST 5cf865b):
  // 1. Environment variable OURNOTES_STORY_PERSONA_DIRS (non-empty overrides; "none"/"off" opts out; comma-separated)
  // 2. Explicit story.personaDirs list in config.yaml ([] opts out; [personas, <custom>] extends and overrides; null/omitted falls back to built-in)
  // 3. Built-in default: when neither env nor YAML specifies personaDirs, auto-load built-in `personas/` (29 non-PJSK sheets)
  const hasExplicitYamlPersonaDirs = Array.isArray(rawYamlPersonaDirs);
  const hasExplicitEnvPersonaDirs = personaDirsEnv.explicit;
  const rawPersonaDirs = [];
  if (Array.isArray(cfg.story.personaDirs)) {
    for (const [index, value] of cfg.story.personaDirs.entries()) {
      if (typeof value === "string" && value.trim()) {
        rawPersonaDirs.push(value.trim());
      } else {
        errors.push({ path: `story.personaDirs[${index}]`, message: "expected a non-empty string" });
      }
    }
  }
  const builtinPersonaDir = resolveBuiltinPersonaDir(ROOT);
  if (!hasExplicitEnvPersonaDirs && !hasExplicitYamlPersonaDirs) {
    cfg.story.personaDirs = builtinPersonaDir ? [builtinPersonaDir] : [];
  } else if (rawPersonaDirs.some((p) => p.toLowerCase() === "auto")) {
    const expanded = [];
    for (const entry of rawPersonaDirs) {
      if (entry.toLowerCase() === "auto") {
        if (builtinPersonaDir) expanded.push(builtinPersonaDir);
        else expanded.push(...discoverPersonaDirs());
      } else {
        expanded.push(path.resolve(ROOT, entry));
      }
    }
    cfg.story.personaDirs = [...new Set(expanded)];
  } else {
    cfg.story.personaDirs = [...new Set(rawPersonaDirs.map((p) => path.resolve(ROOT, p)))];
  }
  cfg.story.personas = mergePersonas(loadPersonaDirs(cfg.story.personaDirs, { logger }), cfg.story.personas);
  cfg.tts.emotion = isObj(cfg.tts.emotion) ? cfg.tts.emotion : { enabled: false, labels: [], presets: [] };
  cfg.tts.emotion.enabled = !!cfg.tts.emotion.enabled;
  // With Irodori, `irodori.emotionLabels` (the MSST field) is a complete emotion list on its own; treat it as the
  // switch so copying an MSST irodori block also turns per-line emotion selection on.
  if (cfg.tts.provider === "irodori" && cfg.tts.irodori.emotionLabels.length) cfg.tts.emotion.enabled = true;
  cfg.tts.emotion.labels = Array.isArray(cfg.tts.emotion.labels) ? cfg.tts.emotion.labels.map(String) : [];
  cfg.tts.emotion.presets = Array.isArray(cfg.tts.emotion.presets) ? cfg.tts.emotion.presets : [];
  cfg.server.corsOrigins = Array.isArray(cfg.server.corsOrigins) ? cfg.server.corsOrigins.map(String) : [];
  cfg.server.cors = !!cfg.server.cors && cfg.server.corsOrigins.length > 0;

  // ---- the voice table ---------------------------------------------------------------------------------------
  cleanVoiceShape(cfg.tts);
  const voiceIssues = { errors: [], warnings: [] };
  let fileTable = { defaultVoice: {}, voices: [] };
  if (cfg.tts.voicesFile) {
    if (!fs.existsSync(cfg.tts.voicesFile)) {
      voiceIssues.errors.push({ path: "tts.voicesFile", message: `not found: ${cfg.tts.voicesFile}` });
    } else {
      try {
        const raw = yaml.load(fs.readFileSync(cfg.tts.voicesFile, "utf8"));
        fileTable = normalizeVoiceTable(raw, "voicesFile", voiceIssues);
      } catch (e) {
        voiceIssues.errors.push({ path: "tts.voicesFile", message: `${cfg.tts.voicesFile}: ${e.message}` });
      }
    }
  }
  const inlineTable = normalizeVoiceTable({ defaultVoice: cfg.tts.defaultVoice, voices: cfg.tts.voices },
                                           "tts", voiceIssues);
  const defaultVoice = { ...fileTable.defaultVoice };
  for (const [key, value] of Object.entries(inlineTable.defaultVoice)) {
    if (value !== "") defaultVoice[key] = value;
  }
  cfg.tts.defaultVoice = { refAudioPath: "", promptText: "", promptLang: "", ...defaultVoice };
  cfg.tts.voices = enrichVoiceAliases(mergeVoiceLists(fileTable.voices, inlineTable.voices), cfg.story.personas);
  validateVoices(cfg.tts, voiceIssues);
  errors.push(...voiceIssues.errors);
  warnings.push(...voiceIssues.warnings);

  // ---- service endpoints and security defaults ----------------------------------------------------------------
  const allowPrivate = cfg.security.allowPrivateServiceEndpoints === true;
  if (cfg.llm.enabled) {
    if (!cfg.llm.baseUrl) errors.push({ path: "llm.baseUrl", message: "llm is enabled but no base URL is set" });
    serviceUrlIssue(cfg.llm.baseUrl, "llm.baseUrl", allowPrivate, { errors });
    if (!cfg.llm.model) errors.push({ path: "llm.model", message: "llm is enabled but no model is set" });
  }
  if (cfg.llm.rag?.enabled && cfg.llm.rag.baseUrl) {
    serviceUrlIssue(cfg.llm.rag.baseUrl, "llm.rag.baseUrl", allowPrivate, { errors });
  }
  if (cfg.llm.rag?.enabled && cfg.llm.rag.rerank?.enabled && cfg.llm.rag.rerank.baseUrl) {
    serviceUrlIssue(cfg.llm.rag.rerank.baseUrl, "llm.rag.rerank.baseUrl", allowPrivate, { errors });
  }
  if (cfg.tts.enabled) serviceUrlIssue(cfg.tts.baseUrl, "tts.baseUrl", allowPrivate, { errors });

  // secrets: environment only
  const llmApiKey = cfg.llm.apiKeyEnv ? env(cfg.llm.apiKeyEnv) || "" : "";
  const ragApiKey = cfg.llm.rag?.apiKeyEnv ? env(cfg.llm.rag.apiKeyEnv) || "" : llmApiKey;
  cfg.secrets = {
    llmApiKey,
    ragApiKey,
    ragRerankApiKey: cfg.llm.rag?.rerank?.apiKeyEnv ? env(cfg.llm.rag.rerank.apiKeyEnv) || "" : ragApiKey,
    ttsApiKey: cfg.tts.apiKeyEnv ? env(cfg.tts.apiKeyEnv) || "" : "",
    apiKey: cfg.security.apiKeyEnv ? env(cfg.security.apiKeyEnv) || "" : "",
  };

  if (!["127.0.0.1", "::1", "localhost"].includes(String(cfg.server.host).toLowerCase()) && !cfg.secrets.apiKey) {
    warnings.push({ path: "security.apiKeyEnv",
      message: `server.host is ${cfg.server.host} but ${cfg.security.apiKeyEnv || "the API key variable"} is empty; ` +
        "the API would be reachable without authentication" });
  }
  if (!cfg.paths.site && !cfg.paths.siteFormat) {
    // Cloud-first runtime base will be bootstrapped automatically into `<paths.cache>/cloud-site` on host startup.
  } else if (!cfg.paths.site) {
    warnings.push({ path: "paths.site",
      message: "not set; using paths.siteFormat (a downloaded bdon site) for the full pipeline" });
  }
  if (Math.abs(cfg.video.width / cfg.video.height - 13 / 6) > 0.01) {
    warnings.push({ path: "video.width", message: "the game's ADV viewport is 13:6; other aspect ratios letterbox or crop" });
  }
  const font = String(cfg.story.font || "sans").toLowerCase();
  if (!["sans", "serif", "rounded"].includes(font)) {
    warnings.push({ path: "story.font", message: "expected sans, serif or rounded; the compiler will use it as a family name" });
  }
  cfg.story.font = font;

  cfg.issues = { errors, warnings };
  cfg.voiceSummary = voiceSummary(cfg.tts);
  cfg.configFile = configIsFile ? path.resolve(configFile) : null;
  return cfg;
};

/**
 * Actionable startup configuration hints for operators and newcomers (pure function; does not mutate config).
 * Returns bilingual (ZH + EN) recommendations; returns [] when no common pitfalls are detected.
 */
export const validateConfigHints = (config, envObj = process.env) => {
  const hints = [];
  if (!config || typeof config !== "object") return hints;

  if (config.llm?.enabled) {
    const keyName = config.llm.apiKeyEnv || "OURNOTES_LLM_API_KEY";
    if (!String(envObj?.[keyName] || "").trim()) {
      hints.push(
        `[LLM] 已启用 AI 剧本生成，但环境变量 ${keyName} 未设置；请在 .env 或运行环境中设置 ${keyName}=sk-...（使用本地免鉴权 Ollama/vLLM 可忽略）。(LLM enabled but env ${keyName} is empty)`,
      );
    }
    if (Array.isArray(config.story?.personaDirs) && config.story.personaDirs.length > 0) {
      const missingPersonaDirs = config.story.personaDirs.filter((dir) => {
        try {
          return !fs.existsSync(dir) || !fs.statSync(dir).isDirectory();
        } catch {
          return true;
        }
      });
      if (missingPersonaDirs.length > 0) {
        hints.push(
          `[LLM] story.personaDirs 包含不存在的目录：${missingPersonaDirs.join(", ")}；省略 story.personaDirs 或清空 OURNOTES_STORY_PERSONA_DIRS 将自动加载内置 ${DEFAULT_BUILTIN_PERSONA_DIR}。(Missing story.personaDirs: ${missingPersonaDirs.join(", ")})`,
        );
      }
    }
  }

  if (config.tts?.enabled) {
    const summary = config.voiceSummary || voiceSummary(config.tts);
    const hasIrodoriLora = Boolean(String(config.tts.irodori?.defaultLoraAdapter || "").trim());
    if (config.tts.provider === "gpt-sovits" && !summary.defaultVoice && summary.count === 0) {
      hints.push(
        "[TTS] 已启用 GPT-SoVITS，但未配置 defaultVoice.refAudioPath 且 voices 为空；无配音需求可设 tts.enabled: false 或 OURNOTES_TTS_ENABLED=false。(TTS gpt-sovits has no defaultVoice or voices configured)",
      );
    } else if (config.tts.provider === "irodori" && !summary.defaultVoice && !hasIrodoriLora && summary.count === 0) {
      hints.push(
        "[TTS] 已启用 IrodoriTTS，但未配置 defaultVoice、defaultLoraAdapter 或 voices；无配音需求可设 tts.enabled: false 或 OURNOTES_TTS_ENABLED=false。(TTS irodori has no voice config)",
      );
    }
  }

  if (config.video && (config.video.width % 2 !== 0 || config.video.height % 2 !== 0)) {
    hints.push(
      `[Video] video.width (${config.video.width}) 或 video.height (${config.video.height}) 为奇数；YUV 4:2:0 编码器要求宽高为偶数。(video dimensions must be even)`,
    );
  }

  const host = String(config.server?.host || "").trim().toLowerCase();
  const apiKeyEnvName = config.security?.apiKeyEnv || "OURNOTES_API_KEY";
  const hasApiKey = Boolean(String(envObj?.[apiKeyEnvName] || config.secrets?.apiKey || "").trim());
  if ((host === "0.0.0.0" || host === "::") && !hasApiKey) {
    hints.push(
      `[Security] 服务监听在 ${config.server.host}:${config.server.port} 且未配置 ${apiKeyEnvName}；公网部署请设置鉴权密钥，仅本机使用建议将 server.host 改为 127.0.0.1。(Listening on ${config.server.host} without ${apiKeyEnvName})`,
    );
  }

  if ((config.queue?.concurrency || 1) > 2 && config.render?.preset === "best") {
    hints.push(
      `[Render] queue.concurrency (${config.queue.concurrency}) 搭配 best (1920x886) 预设会显著增加内存占用；低内存主机建议设 OURNOTES_MEMORY_PROFILE=low。(High concurrency with best preset)`,
    );
  }

  if (config.assets?.cloudOnly && (config.paths?.site || config.paths?.siteFormat)) {
    hints.push(
      "[Assets] assets.cloudOnly 已启用，本地 paths.site / paths.siteFormat 将被忽略，仅使用 <paths.cache>/cloud-site。(cloudOnly ignores local site paths)",
    );
  }

  return hints;
};

// The config without secrets and without the multi-KB character sheets, for logs.
export const publicConfig = (cfg) => {
  const { secrets, story, ...rest } = cfg;
  return {
    ...rest,
    story: {
      ...story,
      personas: (story.personas || []).map((p) => ({
        name: p.name, group: p.group, summary: p.summary, aliases: p.aliases, chars: (p.prompt || "").length,
      })),
    },
    tts: {
      ...rest.tts,
      defaultVoice: { refAudioPath: !!rest.tts?.defaultVoice?.refAudioPath, promptText: !!rest.tts?.defaultVoice?.promptText },
      voices: (rest.tts?.voices || []).map((v) => ({
        name: v.name, aliases: v.aliases,
        ref: !!(v.refAudioPath || (v.refAudioPaths || []).length),
        weights: !!(v.gptWeightsPath || v.sovitsWeightsPath), lora: !!v.loraAdapter,
        emotions: (v.emotions || []).map((e) => e.label),
      })),
    },
    issues: { errors: cfg.issues?.errors?.length || 0, warnings: cfg.issues?.warnings?.length || 0 },
    secrets: { llmApiKey: !!secrets.llmApiKey, ttsApiKey: !!secrets.ttsApiKey, apiKey: !!secrets.apiKey },
  };
};

export const ensureDirs = (cfg) => {
  for (const d of [cfg.paths.output, cfg.paths.cache]) fs.mkdirSync(d, { recursive: true });
};

export const requireSite = (cfg) => {
  if (!cfg.paths.site) throw new Error("paths.site is not set: point it at an nnnotes-built story site");
  if (!fs.existsSync(cfg.paths.site) || !fs.statSync(cfg.paths.site).isDirectory())
    throw new Error(`paths.site is not a directory: ${cfg.paths.site}`);
  return cfg.paths.site;
};
