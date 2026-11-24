// Integrated TTS: two providers behind one line-oriented API. `gpt-sovits` speaks the api_v2 `/tts` endpoint and
// switches server-wide weights; `irodori` speaks the OpenAI-compatible `/v1/audio/speech` endpoint and carries its
// reference audio / LoRA adapter / caption in every request. Both share the voice table, the disk cache, WAV
// normalization and line-by-line text selection (with optional LLM translation). The renderer later turns these files
// into a story cue sheet.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { assertServiceHttpUrl } from "../net/urlGuard.js";
import { extractJson } from "../ai/json.js";
import { normalizeWav, probeWav } from "../render/ffmpeg.js";
import { hasVoiceReference, normName } from "./voices.js";
import {
  IRODORI_DEFAULT_SPECIAL_CFG_CAPTION,
  IRODORI_MIN_SPEAKER_CFG_SPECIAL,
  capSpecialScenes,
  clampIrodoriSpeed,
  normalizeIrodoriSpeechText,
  sanitizeIrodoriCaption,
} from "./irodoriControl.js";

export { capSpecialScenes, clampIrodoriSpeed, normalizeIrodoriSpeechText, sanitizeIrodoriCaption };

const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");

const langBase = (code) => {
  const c = String(code || "").toLowerCase();
  if (c.startsWith("zh")) return "zh";
  if (c.startsWith("ja")) return "ja";
  if (c.startsWith("en")) return "en";
  if (c.startsWith("ko")) return "ko";
  return c;
};

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason || new Error("aborted"));
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason || new Error("aborted")); }, { once: true });
});

export class TTSError extends Error {
  constructor(message, { status = null, retryable = false } = {}) {
    super(message);
    this.name = "TTSError";
    this.code = "tts";
    this.status = status;
    this.retryable = retryable;
  }
}

const namesOf = (c) => [c?.name, ...(Array.isArray(c?.aliases) ? c.aliases : [])]
  .map(normName).filter(Boolean);

export class VoiceBook {
  constructor(config) {
    this.config = config;
    this.voices = (config.voices || []).map((c) => ({ ...c, aliases: [...(c.aliases || [])],
                                                       emotions: [...(c.emotions || [])] }));
  }

  // exact name or alias, then a containment match either way (full name / short name). Spaces and half/full-width
  // variants are ignored, so 高松 燈 and 高松燈 find the same voice.
  voiceFor(...names) {
    for (const raw of names) {
      const n = normName(raw);
      if (!n) continue;
      const exact = this.voices.find((c) => namesOf(c).includes(n));
      if (exact) return exact;
      const near = this.voices.find((c) => namesOf(c).some((cn) => cn && (cn.includes(n) || n.includes(cn))));
      if (near) return near;
    }
    return null;
  }

  // The emotion labels this character can speak: its own mappings, then the global presets and labels.
  labelsFor(...names) {
    const v = this.voiceFor(...names);
    const labels = [
      ...((v && v.emotions) || []).map((e) => e && e.label),
      ...((this.config.emotion && this.config.emotion.presets) || []).map((e) => e && e.label),
      ...((this.config.emotion && this.config.emotion.labels) || []),
      ...((this.config.provider === "irodori" && this.config.irodori && this.config.irodori.emotionLabels) || []),
    ];
    return [...new Set(labels.map((x) => String(x || "").trim()).filter(Boolean))];
  }

  resolve(...names) { return this.resolveFor("", names); }

  // `emotion` picks a per-character mapping first, then a global preset. A mapping may override the reference audio
  // (true emotional timbre) and/or the synthesis parameters (pacing and temperature when no reference exists).
  // For Irodori with timbreLockMode === "normal", normal lines (!specialScene) keep the character's base reference
  // audio locked while applying per-line sanitized `ttsCaption` and clamped `speed`; `specialScene: true` unlocks
  // emotion-specific reference overrides and a wider speed range.
  resolveFor(emotion, names, options = {}) {
    const v = this.voiceFor(...names);
    const cfg = this.config;
    const lab = String(emotion || "").trim();
    const entry = lab
      ? ((v && v.emotions) || []).find((e) => e && String(e.label || "").trim() === lab) ||
        ((cfg.emotion && cfg.emotion.presets) || []).find((e) => e && String(e.label || "").trim() === lab)
      : null;
    const pick = (key, fallback) => {
      const value = entry && entry[key];
      return value !== undefined && value !== null && value !== "" ? value : fallback;
    };
    const fallback = cfg.defaultVoice || {};
    const isIrodori = String(cfg.provider || "").toLowerCase() === "irodori";
    const specialScene = options?.specialScene === true;
    const lockMode = options?.timbreLockMode !== undefined
      ? String(options.timbreLockMode || "").toLowerCase()
      : (cfg.irodori?.timbreLockMode !== undefined ? String(cfg.irodori.timbreLockMode || "").toLowerCase() : "");
    const lockTimbre = isIrodori && lockMode === "normal" && !specialScene;

    const baseRefAudioPath = v?.refAudioPath || fallback.refAudioPath || "";
    const baseRefAudioPaths = (v?.refAudioPaths || fallback.refAudioPaths || [])
      .map((p) => String(p || "").trim()).filter(Boolean);
    const hitRefs = (entry?.refAudioPaths || []).map((p) => String(p || "").trim()).filter(Boolean);

    const refAudioPath = lockTimbre ? baseRefAudioPath : pick("refAudioPath", baseRefAudioPath);
    const refAudioPaths = lockTimbre ? baseRefAudioPaths : (hitRefs.length ? hitRefs : baseRefAudioPaths);
    const loraAdapter = String(pick("loraAdapter", v?.loraAdapter || cfg.irodori?.defaultLoraAdapter || "") || "");

    const rawLineCaption = typeof options?.ttsCaption === "string" ? options.ttsCaption.trim() : "";
    const fallbackCaption = String(pick("caption", v?.caption || v?.promptText || cfg.irodori?.defaultCaption || "") || "");
    const shouldSanitize = isIrodori && (!!rawLineCaption || lockMode === "normal" || specialScene);
    const sanitizedLineCaption = rawLineCaption ? sanitizeIrodoriCaption(rawLineCaption) : "";
    const caption = sanitizedLineCaption || (shouldSanitize ? sanitizeIrodoriCaption(fallbackCaption) : fallbackCaption);

    // `speed` is Irodori's own field; a preset's speedFactor also drives it so the existing pacing presets keep working.
    const hasLineSpeed = options?.ttsSpeed !== undefined && options?.ttsSpeed !== null && Number.isFinite(Number(options.ttsSpeed));
    const rawSpeed = hasLineSpeed
      ? Number(options.ttsSpeed)
      : Number(pick("speed", pick("speedFactor", v?.speed ?? v?.speedFactor ?? cfg.speedFactor ?? 1)));
    const shouldClampSpeed = isIrodori && (hasLineSpeed || lockMode === "normal" || specialScene);
    const speed = shouldClampSpeed ? (clampIrodoriSpeed(rawSpeed, { specialScene }) ?? 1) : rawSpeed;

    const numSteps = Number(pick("numSteps", v?.numSteps ?? 0));
    const promptText = pick("promptText", v?.promptText || fallback.promptText || "");
    const promptLang = pick("promptLang", v?.promptLang || fallback.promptLang || cfg.promptLang || "ja");
    const speedFactor = Number(pick("speedFactor", v?.speedFactor ?? speed ?? 1));
    const temperature = Number(pick("temperature", v?.temperature ?? cfg.temperature ?? 1));
    const topK = Number(pick("topK", v?.topK ?? cfg.topK ?? 5));
    const topP = Number(pick("topP", v?.topP ?? cfg.topP ?? 1));
    const repetitionPenalty = Number(pick("repetitionPenalty", v?.repetitionPenalty ?? cfg.repetitionPenalty ?? 1.35));
    const fragmentInterval = Number(pick("fragmentInterval", v?.fragmentInterval ?? cfg.fragmentInterval ?? 0.3));
    const gptWeightsPath = pick("gptWeightsPath", v?.gptWeightsPath || "");
    const sovitsWeightsPath = pick("sovitsWeightsPath", v?.sovitsWeightsPath || "");
    const cfgScaleCaption = pick("cfgScaleCaption", v?.cfgScaleCaption);
    const cfgScaleSpeaker = pick("cfgScaleSpeaker", v?.cfgScaleSpeaker);
    const speakerKvScale = v?.speakerKvScale;
    const speakerKvMinT = v?.speakerKvMinT;
    const speakerKvMaxLayers = v?.speakerKvMaxLayers;
    return {
      name: v?.name || "",
      matched: !!v,
      emotion: lab,
      specialScene,
      refAudioPath,
      refAudioPaths,
      baseRefAudioPath,
      baseRefAudioPaths,
      loraAdapter,
      caption,
      speed,
      numSteps,
      promptText,
      promptLang,
      gptWeightsPath,
      sovitsWeightsPath,
      speedFactor,
      temperature,
      topK,
      topP,
      repetitionPenalty,
      fragmentInterval,
      ...(Number.isFinite(cfgScaleCaption) ? { cfgScaleCaption } : {}),
      ...(Number.isFinite(cfgScaleSpeaker) ? { cfgScaleSpeaker } : {}),
      ...(Number.isFinite(speakerKvScale) ? { speakerKvScale } : {}),
      ...(Number.isFinite(speakerKvMinT) ? { speakerKvMinT } : {}),
      ...(Number.isInteger(speakerKvMaxLayers) ? { speakerKvMaxLayers } : {}),
      key: `${v?.name || "default"}|${lab}|${specialScene ? "special" : "normal"}|${refAudioPath}|${refAudioPaths.join(",")}|` +
           `${loraAdapter}|${caption}|${speed}|${numSteps}|${promptText}|${promptLang}|` +
           `${gptWeightsPath}|${sovitsWeightsPath}|${speedFactor}|${temperature}|${topK}|${topP}|${repetitionPenalty}|` +
           `${fragmentInterval}|${cfgScaleCaption ?? ""}|${cfgScaleSpeaker ?? ""}|${speakerKvScale ?? ""}|` +
           `${speakerKvMinT ?? ""}|${speakerKvMaxLayers ?? ""}`,
    };
  }
}

export const ttsAvailable = (config) => !!(config.enabled && config.baseUrl);

// Irodori reads Japanese only. A line without kana or CJK would be read with the wrong phonemes, so it is never
// sent; the caller skips it (or fails when tts.required is set). Kanji-only lines such as 「了解」 are valid
// Japanese, so the check accepts CJK ideographs too; the source-language guard in synthesizeStory still keeps
// untranslated Chinese out of Irodori.
export const hasKana = (text) => /[\u3040-\u30ff\u31f0-\u31ff]/.test(String(text || ""));
export const isJapaneseSpeechText = (text) => hasKana(text) || /[\u3400-\u9fff]/.test(String(text || ""));

const cachedAudio = (cacheDir, key) => {
  const file = path.join(cacheDir, `${key}.wav`);
  try { return { file, ...probeWav(file) }; } catch { return null; }
};

// Both providers return WAV in practice; anything else (mp3/ogg from Irodori) is normalized through ffmpeg.
const storeAudio = async (cacheDir, key, raw, signal) => {
  const wav = path.join(cacheDir, `${key}.wav`);
  const tmp = path.join(cacheDir, `${key}.raw`);
  const norm = path.join(cacheDir, `${key}.norm.wav`);
  fs.writeFileSync(tmp, raw);
  const looksWav = raw.length > 12 && raw.toString("latin1", 0, 4) === "RIFF" &&
    raw.toString("latin1", 8, 12) === "WAVE";
  try {
    if (looksWav) fs.renameSync(tmp, wav);
    else {
      // Normalize to a side file and rename only on success: a killed ffmpeg must not leave a header-only .wav
      // that the next run mistakes for a cache hit.
      await normalizeWav({ input: tmp, output: norm, sampleRate: 48000, signal });
      fs.renameSync(norm, wav);
    }
  } finally {
    for (const file of [tmp, norm]) {
      try { if (fs.existsSync(file)) fs.unlinkSync(file); } catch { /* gone */ }
    }
  }
  return { file: wav, ...probeWav(wav) };
};

export class GptSovitsClient {
  constructor(config, { apiKey = "", logger = console, allowPrivate = true } = {}) {
    this.config = config;
    this.apiKey = apiKey;
    this.logger = logger;
    this.base = String(config.baseUrl || "").replace(/\/+$/, "");
    if (this.base) assertServiceHttpUrl(this.base, { allowPrivate, what: "tts.baseUrl" });
    this.cacheDir = "";
    this._inflight = new Map();
    this._weightsKey = "";
  }

  setCacheDir(dir) { this.cacheDir = dir; fs.mkdirSync(dir, { recursive: true }); }

  requestBody(text, voice, textLang = null) {
    const c = this.config;
    const lang = String(textLang || c.textLang || "ja").toLowerCase();
    const body = {
      text,
      text_lang: !lang || lang === "auto" ? "ja" : lang,
      ref_audio_path: voice.refAudioPath,
      aux_ref_audio_paths: [],
      prompt_text: voice.promptText || "",
      prompt_lang: String(voice.promptLang || c.promptLang || "ja").toLowerCase(),
      top_k: Number(voice.topK ?? c.topK ?? 5), top_p: Number(voice.topP ?? c.topP ?? 1),
      temperature: Number(voice.temperature ?? c.temperature ?? 1),
      text_split_method: "cut5", batch_size: 1, batch_threshold: 0.75, split_bucket: true,
      speed_factor: Number(voice.speedFactor ?? c.speedFactor ?? 1), fragment_interval: Number(voice.fragmentInterval ?? c.fragmentInterval ?? 0.3), seed: -1,
      media_type: c.mediaType || "wav", streaming_mode: false, parallel_infer: true,
      repetition_penalty: Number(voice.repetitionPenalty ?? c.repetitionPenalty ?? 1.35),
    };
    if (voice.gptWeightsPath) body.gpt_weights = voice.gptWeightsPath;
    if (voice.sovitsWeightsPath) body.sovits_weights = voice.sovitsWeightsPath;
    return body;
  }

  async synthesize(text, voice, { signal = null, textLang = null } = {}) {
    if (!this.config.enabled) throw new TTSError("TTS is disabled");
    if (!voice.refAudioPath) throw new TTSError(`no reference audio for ${voice.name || "the default voice"}`);
    return this._cached(text, voice, signal, textLang);
  }

  async _cached(text, voice, signal, textLang) {
    const c = this.config;
    const key = sha256(JSON.stringify({ text, v: voice.key, lang: textLang || c.textLang, promptLang: voice.promptLang,
      speed: c.speedFactor, topK: c.topK, topP: c.topP, temp: c.temperature, rep: c.repetitionPenalty,
      media: c.mediaType }));
    if (this._inflight.has(key)) return this._inflight.get(key);
    const job = this._synthesize(key, text, voice, signal, textLang).finally(() => this._inflight.delete(key));
    this._inflight.set(key, job);
    return job;
  }

  async _synthesize(key, text, voice, signal, textLang) {
    const hit = cachedAudio(this.cacheDir, key);
    if (hit) return hit;
    await this._ensureWeights(voice, signal);
    const raw = await this._fetch(text, voice, signal, textLang);
    return storeAudio(this.cacheDir, key, raw, signal);
  }

  // GPT-SoVITS loads one GPT/SoVITS weight pair at a time; switch it before a line that names different weights.
  // (The /tts body does not carry weights in api_v2, so they are set through the server's endpoints.)
  async _ensureWeights(voice, signal) {
    const key = `${voice.gptWeightsPath || ""}|${voice.sovitsWeightsPath || ""}`;
    if (key === "|" || !key) return;
    if (this._weightsKey === key) return;
    const timeout = Math.max(1000, Number(this.config.timeoutMs || 120000));
    for (const [endpoint, value] of [["set_gpt_weights", voice.gptWeightsPath],
                                     ["set_sovits_weights", voice.sovitsWeightsPath]]) {
      if (!value) continue;
      const controller = new AbortController();
      const onAbort = () => controller.abort(signal.reason || new Error("aborted"));
      if (signal) {
        if (signal.aborted) throw signal.reason || new Error("aborted");
        signal.addEventListener("abort", onAbort, { once: true });
      }
      const timer = setTimeout(() => controller.abort(new TTSError(`${endpoint} timed out`, { retryable: true })), timeout);
      try {
        const url = `${this.base}/${endpoint}?weights_path=${encodeURIComponent(value)}`;
        const response = await fetch(url, { signal: controller.signal });
        const body = await response.text();
        if (!response.ok)
          throw new TTSError(`${endpoint} failed: HTTP ${response.status} ${body.slice(0, 200)}`,
                             { status: response.status, retryable: response.status >= 500 });
      } catch (e) {
        if (controller.signal.aborted) throw controller.signal.reason || e;
        throw e instanceof TTSError ? e : new TTSError(`${endpoint} failed: ${e.message}`, { retryable: true });
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", onAbort);
      }
    }
    this._weightsKey = key;
  }

  async _fetch(text, voice, signal, textLang) {
    const c = this.config;
    const timeout = Math.max(1000, Number(c.timeoutMs || 60000));
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason || new Error("aborted"));
    if (signal) {
      if (signal.aborted) throw signal.reason || new Error("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(new TTSError(`TTS timed out after ${Math.round(timeout / 1000)} s`,
                                                              { retryable: true })), timeout);
    const headers = { "content-type": "application/json", accept: "audio/*,application/octet-stream" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    let response, rawBuf;
    try {
      response = await fetch(`${this.base}/tts`, { method: "POST", headers,
        body: JSON.stringify(this.requestBody(text, voice, textLang)),
                                                   signal: controller.signal });
      rawBuf = Buffer.from(await response.arrayBuffer());
    } catch (e) {
      if (controller.signal.aborted) throw controller.signal.reason || e;
      throw new TTSError(`TTS connection failed: ${e.message}`, { retryable: true });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    }
    const type = response.headers.get("content-type") || "";
    if (!response.ok || type.includes("application/json")) {
      const body = rawBuf.toString("utf8").slice(0, 500);
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw new TTSError(`TTS HTTP ${response.status}: ${body}`, { status: response.status, retryable });
    }
    if (!rawBuf.length) throw new TTSError("TTS returned empty audio", { retryable: true });
    return rawBuf;
  }
}

// Irodori-TTS-Server: OpenAI-compatible `POST /v1/audio/speech`. Every request names its own reference audio, LoRA
// adapter and caption, so there is no server-side weight state and lines may run concurrently.
export class IrodoriClient {
  constructor(config, { apiKey = "", logger = console, allowPrivate = true } = {}) {
    this.config = config;
    this.apiKey = apiKey;
    this.logger = logger;
    this.base = String(config.baseUrl || "").replace(/\/+$/, "");
    if (this.base) assertServiceHttpUrl(this.base, { allowPrivate, what: "tts.baseUrl" });
    this.cacheDir = "";
  }

  setCacheDir(dir) { this.cacheDir = dir; fs.mkdirSync(dir, { recursive: true }); }

  // Top level is the OpenAI speech shape; inference parameters live under `irodori`. `ref_wavs` and `ref_wav` are
  // mutually exclusive (several clips win); blank values and a random seed are omitted so the server keeps its
  // defaults. When `timbreLockMode !== "off"` and `!voice.specialScene`, the character's base reference audio stays
  // locked and speed is clamped to [0.92, 1.08]; `specialScene: true` unlocks emotion refs, widens speed to
  // [0.85, 1.18], and boosts `cfg_scale_caption` while keeping `cfg_scale_speaker >= 4.5`.
  requestBody(text, voice) {
    const d = this.config.irodori || {};
    const specialScene = voice.specialScene === true;
    const lockMode = String(d.timbreLockMode || "").trim().toLowerCase();
    const lockTimbre = lockMode !== "off" && !specialScene;
    const baseRefs = (voice.baseRefAudioPaths || []).map((p) => String(p || "").trim()).filter(Boolean);
    const activeRefs = (voice.refAudioPaths || []).map((p) => String(p || "").trim()).filter(Boolean);
    const refs = lockTimbre && baseRefs.length ? baseRefs : activeRefs;
    const singleRef = lockTimbre && voice.baseRefAudioPath ? voice.baseRefAudioPath : voice.refAudioPath;

    const normalizedText = normalizeIrodoriSpeechText(text, { caption: voice.caption, emotion: voice.emotion });
    const body = {
      model: String(d.model || "irodori-tts"),
      input: normalizedText,
      response_format: String(d.responseFormat || "wav"),
    };
    const rawSpeed = Number(voice.speed ?? this.config.speedFactor ?? 1);
    if (Number.isFinite(rawSpeed)) {
      body.speed = specialScene
        ? clampIrodoriSpeed(rawSpeed, { specialScene: true })
        : (lockMode === "normal" ? clampIrodoriSpeed(rawSpeed, { specialScene: false }) : rawSpeed);
    }
    const irodori = {};
    if (refs.length) irodori.ref_wavs = refs;
    else if (singleRef) irodori.ref_wav = singleRef;
    if (voice.loraAdapter) irodori.lora_adapter = voice.loraAdapter;
    if (voice.caption) {
      const sanitized = sanitizeIrodoriCaption(voice.caption);
      if (sanitized) irodori.caption = sanitized;
    }
    const numSteps = Number(voice.numSteps || d.numSteps || 0);
    if (Number.isFinite(numSteps) && numSteps > 0) irodori.num_steps = numSteps;

    const cfgCaption = Number.isFinite(voice.cfgScaleCaption) ? voice.cfgScaleCaption : d.cfgScaleCaption;
    const cfgSpeaker = Number.isFinite(voice.cfgScaleSpeaker) ? voice.cfgScaleSpeaker : d.cfgScaleSpeaker;
    for (const [key, value] of [["cfg_scale_text", d.cfgScaleText], ["cfg_scale_caption", cfgCaption],
                                ["cfg_scale_speaker", cfgSpeaker], ["duration_scale", d.durationScale]]) {
      if (Number.isFinite(value)) irodori[key] = value;
    }
    if (specialScene) {
      const targetSpecialCaption = Number.isFinite(d.specialSceneCfgScaleCaption)
        ? d.specialSceneCfgScaleCaption
        : IRODORI_DEFAULT_SPECIAL_CFG_CAPTION;
      irodori.cfg_scale_caption = Math.max(Number(irodori.cfg_scale_caption ?? 3), targetSpecialCaption);
      irodori.cfg_scale_speaker = Math.max(Number(irodori.cfg_scale_speaker ?? 5), IRODORI_MIN_SPEAKER_CFG_SPECIAL);
    }

    const kvScale = Number.isFinite(voice.speakerKvScale) ? voice.speakerKvScale : d.speakerKvScale;
    if (Number.isFinite(kvScale) && kvScale > 0) {
      irodori.speaker_kv_scale = kvScale;
      const kvMinT = Number.isFinite(voice.speakerKvMinT) ? voice.speakerKvMinT : d.speakerKvMinT;
      if (Number.isFinite(kvMinT)) irodori.speaker_kv_min_t = kvMinT;
      const kvMaxLayers = Number.isInteger(voice.speakerKvMaxLayers) ? voice.speakerKvMaxLayers : d.speakerKvMaxLayers;
      if (Number.isInteger(kvMaxLayers) && kvMaxLayers > 0) irodori.speaker_kv_max_layers = kvMaxLayers;
    }

    irodori.chunking_enabled = d.chunkingEnabled !== false;
    if (Number.isFinite(d.chunkMinChars) && d.chunkMinChars > 0) irodori.chunk_min_chars = d.chunkMinChars;
    if (Number.isInteger(d.seed) && d.seed >= 0) irodori.seed = d.seed;
    if (Object.keys(irodori).length) body.irodori = irodori;
    return body;
  }

  async synthesize(text, voice, { signal = null } = {}) {
    if (!this.config.enabled) throw new TTSError("TTS is disabled");
    if (!hasVoiceReference(voice)) throw new TTSError(`no reference audio for ${voice.name || "the default voice"}`);
    const normalizedText = normalizeIrodoriSpeechText(text, { caption: voice.caption, emotion: voice.emotion });
    // Last line of defense; synthesizeStory checks the language first so it can skip the line and keep the report.
    if (!isJapaneseSpeechText(normalizedText))
      throw new TTSError(`Irodori reads Japanese only; refusing "${String(normalizedText).slice(0, 30)}"`);
    return this._cached(normalizedText, voice, signal);
  }

  async _cached(text, voice, signal) {
    const key = sha256(JSON.stringify({ provider: "irodori", text, voice: voice.key, irodori: this.config.irodori || {} }));
    // Do not merge calls from different jobs: the in-flight promise would inherit the first caller's abort signal,
    // so cancelling one job would cancel an identical line another job is waiting for. The disk cache still covers
    // repeated lines once the first synthesis completes.
    return this._synthesize(key, text, voice, signal);
  }

  async _synthesize(key, text, voice, signal) {
    const hit = cachedAudio(this.cacheDir, key);
    if (hit) return hit;
    const raw = await this._fetch(text, voice, signal);
    return storeAudio(this.cacheDir, key, raw, signal);
  }

  async _fetch(text, voice, signal) {
    const c = this.config;
    const timeout = Math.max(1000, Number(c.timeoutMs || 60000));
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason || new Error("aborted"));
    if (signal) {
      if (signal.aborted) throw signal.reason || new Error("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(new TTSError(`TTS timed out after ${Math.round(timeout / 1000)} s`,
                                                              { retryable: true })), timeout);
    const headers = { "content-type": "application/json", accept: "audio/*,application/octet-stream" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;
    let response, rawBuf;
    try {
      response = await fetch(`${this.base}/v1/audio/speech`, { method: "POST", headers,
        body: JSON.stringify(this.requestBody(text, voice)),
                                                             signal: controller.signal });
      rawBuf = Buffer.from(await response.arrayBuffer());
    } catch (e) {
      if (controller.signal.aborted) throw controller.signal.reason || e;
      throw new TTSError(`TTS connection failed: ${e.message}`, { retryable: true });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    }
    const type = response.headers.get("content-type") || "";
    if (!response.ok || type.includes("application/json")) {
      const body = rawBuf.toString("utf8").slice(0, 500);
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw new TTSError(`TTS HTTP ${response.status}: ${body}`, { status: response.status, retryable });
    }
    if (!rawBuf.length) throw new TTSError("TTS returned empty audio", { retryable: true });
    return rawBuf;
  }
}

// The provider switch lives here so the host, tts:check and tests construct the same client.
export const createTtsClient = (config, options = {}) =>
  (String(config.provider || "gpt-sovits").toLowerCase() === "irodori"
    ? new IrodoriClient(config, options)
    : new GptSovitsClient(config, options));

const mapLimit = async (items, limit, fn, signal) => {
  const out = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, async () => {
    for (;;) {
      if (signal?.aborted) throw signal.reason || new Error("aborted");
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i], i);
    }
  });
  await Promise.all(workers);
  return out;
};

const personaHintFor = (line, personas) => {
  if (!Array.isArray(personas) || !personas.length || !line) return "";
  const targets = [line.voiceName, line.speakerName, line.castId].map(normName).filter(Boolean);
  if (!targets.length) return "";
  const hit = personas.find((p) => {
    const names = [p?.name, ...(Array.isArray(p?.aliases) ? p.aliases : [])].map(normName).filter(Boolean);
    return names.some((n) => targets.some((t) => n === t || n.includes(t) || t.includes(n)));
  });
  if (!hit) return "";
  const raw = String(hit.summary || hit.prompt || "").replace(/\s+/g, " ").trim();
  return raw ? raw.slice(0, 80) : "";
};

export const translateLines = async ({ llm, texts, lines = null, from, to, signal, logger,
                                       provider = "", personas = null, pairwiseAddress = null, jpExemplars = null }) => {
  const inputTexts = Array.isArray(texts) ? texts : (Array.isArray(lines) ? lines.map((l) => l.text) : []);
  if (!llm?.available || !inputTexts.length) return inputTexts;
  const hasContext = Array.isArray(lines) && lines.length === inputTexts.length;
  const isIrodoriJa = String(provider || "").toLowerCase() === "irodori" && langBase(to) === "ja";

  const numbered = inputTexts.map((t, i) => {
    if (!hasContext) return `${i + 1}. ${t}`;
    const line = lines[i] || {};
    const speaker = line.speakerName || line.castId || "";
    const meta = [];
    if (line.emotion) meta.push(`emotion=${line.emotion}`);
    if (line.ttsCaption) meta.push(`direction=${line.ttsCaption}`);
    if (line.specialScene) meta.push("specialScene=true");
    const hint = personaHintFor(line, personas);
    if (hint) meta.push(`persona=${hint}`);
    const prefix = speaker ? `[${speaker}${meta.length ? ` | ${meta.join("; ")}` : ""}] ` : "";
    return `${i + 1}. ${prefix}${t}`;
  }).join("\n");

  const rules = [
    `You are a professional voice-acting translator. Translate each numbered ${from} dialogue line into natural spoken ${to}.`,
    "Return ONLY a JSON array of strings, one translation per input line, same order and count. Do not include speaker names, brackets, numbering, explanations, or markdown.",
    "Match each speaker's register, tone, politeness, and emotional direction when provided in brackets.",
    "Keep every speaker's voice distinct: preserve their first-person pronoun, sentence-final particles, nickname/honorific habits and level of politeness. Never normalise all characters into the same neutral polite register.",
    "Keep names and nicknames exactly as the pairwise address anchors say (e.g. 〇〇ちゃん / 〇〇先輩); never swap a nickname for a full name or a surname.",
    "Preserve the line's shape: a 2~6 character reaction stays a short 「……うん。」 rather than growing into a full sentence; a mid-sentence dash or ellipsis stays an unfinished, trailing-off line.",
  ];
  if (Array.isArray(pairwiseAddress) && pairwiseAddress.length) {
    const addrRows = pairwiseAddress
      .filter((a) => a && a.from && a.to && (a.ja || a.zh))
      .slice(0, 10)
      .map((a) => `- ${a.from} -> ${a.to}: ${a.ja || a.zh}`)
      .join("\n");
    if (addrRows) {
      rules.push(`Enforce these character pairwise address / honorific anchors:\n${addrRows}`);
    }
  }
  if (Array.isArray(jpExemplars) && jpExemplars.length && langBase(to) === "ja") {
    let budget = 500;
    const samples = [];
    for (const ex of jpExemplars) {
      const s = String(typeof ex === "string" ? ex : (ex?.jpText || ex?.text || "")).trim();
      if (!s) continue;
      if (samples.length && s.length > budget) break;
      samples.push(s.slice(0, budget));
      budget -= s.length;
      if (samples.length >= 2 || budget <= 60) break;
    }
    if (samples.length) {
      rules.push(`Official Japanese voice-register reference (for pronouns/cadence only; never copy lines):\n${samples.join("\n---\n")}`);
    }
  }
  if (isIrodoriJa) {
    rules.push(
      "Output natural Japanese acting text suitable for Irodori-TTS. Optionally place 0-1 curated inline emoji at a natural clause boundary when it genuinely enhances vocal acting: 🤭 (chuckle), 😮‍💨 (sigh), 😮 (gasp), 🌬️ (panting), 😭 (sob), 🥺 (trembling), 😰 (flustered), 😆 (joy), 😊 (warm), 😠 (angry), 😲 (surprised), 🫣 (shy), 😌 (relieved), 😏 (teasing), 🫶 (gentle), ⏸️ (pause), 👂 (whisper). NEVER use ASMR emojis (🥵, 👅, 💋, 😴, 🥤, 🥴, 👃).",
      "NEVER output bare punctuation or a lone sokuon (e.g. ……っ, ……！, …………っ！！) — convert pure non-verbal gasps/sighs/sobs/panting into natural vocal cues such as 😮 あっ……, 😮‍💨 ふぅ……, 😭 うっ……, or 🌬️ はっ…….",
    );
  }
  const system = rules.join("\n");

  try {
    const answer = await llm.json([{ role: "system", content: system }, { role: "user", content: numbered }],
                                  { signal, label: "tts-translate", temperature: 0.25 });
    const arr = extractJson(answer.content);
    if (Array.isArray(arr) && arr.length === inputTexts.length && arr.every((x) => typeof x === "string" && x.trim()))
      return arr.map((x) => x.trim());
    logger?.warn?.(`TTS translation returned ${Array.isArray(arr) ? arr.length : "no"} lines for ${inputTexts.length}; using the original text`);
  } catch (e) {
    if (signal?.aborted) throw signal.reason || e;
    logger?.warn?.(`TTS translation failed, using the original text: ${e.message}`);
  }
  return inputTexts;
};

// One LLM call labels every line with one of `labels`, so each character can use its emotional reference/pacing.
// Failure is not fatal: every line falls back to its normal voice.
const judgeEmotions = async ({ llm, lines, labels, signal, logger }) => {
  const empty = lines.map(() => "");
  if (!llm?.available || !labels.length || !lines.length) return empty;
  const list = labels.map((x) => `- ${x}`).join("\n");
  const numbered = lines.map((l, i) => `${i + 1}. ${l.speakerName || l.castId}：${String(l.text).replace(/\n/g, " ")}`).join("\n");
  const system = [
    "你是配音情绪标注员。请结合整段对话的上下文与情绪走向，为每一句台词挑选最合适的语气标签。",
    "只能从下面的标签中选：", list,
    "情绪平淡、普通陈述时，选列表里最接近“平静”的标签，不要过度表演。",
    "注意同一角色相邻台词的情绪连贯性：若语境没有明显转折，同一角色的连续台词应保持相近语气，避免无故单句跳变导致音色断裂。",
    '只输出一个 JSON 对象：{"emotions":["标签1","标签2",...]}，数量必须与台词条数一致。',
  ].join("\n");
  try {
    const answer = await llm.json([{ role: "system", content: system }, { role: "user", content: numbered }],
                                  { signal, label: "tts-emotion", temperature: 0.2 });
    const data = extractJson(answer.content);
    const arr = Array.isArray(data) ? data : data && Array.isArray(data.emotions) ? data.emotions : null;
    if (!arr || arr.length !== lines.length) {
      logger.warn?.(`TTS emotion: expected ${lines.length} labels, got ${arr ? arr.length : "none"}; using normal voices`);
      return empty;
    }
    return arr.map((x) => (typeof x === "string" && labels.includes(x.trim()) ? x.trim() : ""));
  } catch (e) {
    if (signal?.aborted) throw signal.reason || e;
    logger.warn?.(`TTS emotion judge failed, using normal voices: ${e.message}`);
    return empty;
  }
};

const SHARP_EMOTION_RE = /[!！?？]/;

// Smooth single-beat A-B-A same-speaker emotion flickers while preserving genuine exclamation/question turns
// and sustained multi-line emotional shifts.
export const smoothEmotions = (lines, emotions, { voiceBook } = {}) => {
  const out = Array.isArray(emotions) ? emotions.slice() : [];
  if (!Array.isArray(lines) || out.length !== lines.length || lines.length < 3) return out;
  const speakerKey = (l) => String(l?.castId || l?.voiceName || l?.speakerName || "");
  const supportsLabel = (l, label) => {
    if (!label || !voiceBook?.labelsFor) return true;
    return voiceBook.labelsFor(l.voiceName, l.speakerName, l.castId).includes(label);
  };
  for (let i = 0; i < lines.length; i++) {
    const key = speakerKey(lines[i]);
    if (!key) continue;
    let prev = -1, next = -1;
    for (let j = i - 1; j >= 0 && i - j <= 3; j--) {
      if (speakerKey(lines[j]) === key) { prev = j; break; }
    }
    for (let j = i + 1; j < lines.length && j - i <= 3; j++) {
      if (speakerKey(lines[j]) === key) { next = j; break; }
    }
    if (prev < 0 || next < 0) continue;
    const anchor = out[prev];
    if (!anchor || anchor !== out[next] || out[i] === anchor) continue;
    if (out[i] && SHARP_EMOTION_RE.test(String(lines[i]?.text || ""))) continue;
    if (supportsLabel(lines[i], anchor)) out[i] = anchor;
  }
  return out;
};

// Lines that speak: [{beat, castId, speakerName, text, modelId, voiceName, emotion, ttsText, ttsCaption, ttsSpeed, specialScene}]
export const speakingLines = (script, catalog) => {
  const cast = new Map((script.cast || []).map((c) => [c.id, c]));
  const models = new Map((catalog?.models || []).map((m) => [m.id, m]));
  const out = [];
  for (const b of script.beats || []) {
    if (b.kind !== "say" || !b.speaker) continue;
    const c = cast.get(b.speaker);
    if (!c) continue;
    const m = models.get(c.model);
    out.push({
      beat: b.index, castId: c.id, speakerName: c.name, text: b.text, modelId: c.model,
      voiceName: m?.name || c.name,
      emotion: typeof b.emotion === "string" ? b.emotion.trim() : "",
      ttsText: typeof b.ttsText === "string" ? b.ttsText.trim() : "",
      ttsCaption: typeof b.ttsCaption === "string" ? b.ttsCaption.trim() : "",
      ttsSpeed: typeof b.ttsSpeed === "number" && Number.isFinite(b.ttsSpeed) ? b.ttsSpeed : undefined,
      specialScene: b.specialScene === true,
    });
  }
  return out;
};

// Synthesizes every speaking line. -> Map(beat index -> {file, sampleRate, samples, channels, cueName, text, ...})
// The returned Map also carries `report`: how many lines used a named voice, how many fell back to the default voice,
// and which speakers were left silent. That is what makes a missing reference audio visible in the API result instead
// of only in a log line.
export const synthesizeStory = async ({ script, catalog, config, client, voiceBook, llm, signal, logger,
                                        personas = null, pairwiseAddress = null, jpExemplars = null,
                                        onProgress = () => {} }) => {
  const lines = speakingLines(script, catalog);
  const result = new Map();
  const report = {
    lines: lines.length, voiced: 0, voices: {}, fallbackLines: 0, silentLines: 0, failedLines: 0,
    nonJapaneseLines: 0, fallbackSpeakers: [], silentSpeakers: [], failedSpeakers: [], nonJapaneseSpeakers: [],
  };
  result.report = report;
  if (!lines.length || !config.enabled) {
    report.silentLines = lines.length;
    return result;
  }
  const provider = String(config.provider || "gpt-sovits").toLowerCase();
  const from = langBase(script.language || catalog.language) || "ja";
  const configured = langBase(config.textLang);
  // "auto" (the default) synthesizes the story's own language; a concrete code translates the lines for that voice.
  // Irodori speaks Japanese only, so its target is always ja.
  const to = provider === "irodori" ? "ja" : (!configured || configured === "auto" ? from : configured);

  // Beat-level `ttsText` bypasses translation; only lines lacking `ttsText` are sent to context-aware `translateLines`.
  let texts = lines.map((l) => (l.ttsText || l.text).replace(/\r\n?/g, "\n"));
  const needsTranslateIdx = [];
  if (config.translateForTts !== false && from !== to) {
    for (let i = 0; i < lines.length; i++) {
      if (!lines[i].ttsText) needsTranslateIdx.push(i);
    }
  }
  let translated = false;
  if (needsTranslateIdx.length) {
    onProgress(0, "翻译 TTS 台词");
    const subLines = needsTranslateIdx.map((i) => lines[i]);
    const subTexts = needsTranslateIdx.map((i) => texts[i]);
    const outTexts = await translateLines({
      llm, texts: subTexts, lines: subLines, from, to, signal, logger, provider,
      personas: personas || config.personas || null,
      pairwiseAddress,
      jpExemplars,
    });
    for (let k = 0; k < needsTranslateIdx.length; k++) texts[needsTranslateIdx[k]] = outTexts[k];
    translated = true;
  }
  // A line only goes to Irodori when the story is Japanese, the beat provided Japanese ttsText, or translation ran.
  const speaksJapanese = to === "ja" && (from === "ja" || translated);

  // Use Harness beat-level emotion/ttsCaption when present; only fall back to judgeEmotions for hand-written scripts.
  let emotions = lines.map((l) => l.emotion || "");
  const hasHarnessDirection = lines.some((l) => l.emotion || l.ttsCaption);
  if (config.emotion?.enabled && !hasHarnessDirection) {
    const offered = [...new Set(lines.flatMap((l) => voiceBook.labelsFor(l.voiceName, l.speakerName, l.castId)))];
    let labels = offered;
    if (provider === "irodori") {
      // Only offer labels that some voice can turn into Irodori audio. Otherwise the judge picks a global label
      // (日常平静 / 开心喜悦 …) that resolves to no caption/reference and the line loses its emotional timbre.
      const usable = new Set();
      for (const voice of config.voices || []) {
        for (const entry of voice.emotions || []) {
          if (entry && (entry.caption || entry.refAudioPath || (entry.refAudioPaths || []).length))
            usable.add(String(entry.label || "").trim());
        }
      }
      if (usable.size) labels = offered.filter((label) => usable.has(label));
    }
    if (labels.length) {
      onProgress(0, "判断台词情绪");
      emotions = smoothEmotions(
        lines,
        await judgeEmotions({ llm, lines, labels, signal, logger }),
        { voiceBook },
      );
      const judged = emotions.filter(Boolean).length;
      logger.info?.(`TTS emotion: ${judged}/${lines.length} line(s) labelled`);
    }
  }
  let done = 0;
  const usage = new Map();
  const fallbackSpeakers = new Set();
  const silentSpeakers = new Set();
  const failedSpeakers = new Set();
  const nonJapaneseSpeakers = new Set();
  // GPT-SoVITS switches GPT/SoVITS weights as global server state: do not parallelize when any voice names weights.
  // Irodori keeps no server-side state, so it always runs at the configured concurrency.
  const switchesWeights = provider !== "irodori" &&
    (config.voices || []).some((c) => c.gptWeightsPath || c.sovitsWeightsPath);
  const limit = switchesWeights ? 1 : (config.concurrency || 2);
  const timbreLockMode = config.irodori?.timbreLockMode ?? "normal";
  await mapLimit(lines, limit, async (line, i) => {
    if (signal?.aborted) throw signal.reason || new Error("aborted");
    const voice = voiceBook.resolveFor(
      emotions[i],
      [line.voiceName, line.speakerName, line.castId],
      {
        ttsCaption: line.ttsCaption,
        ttsSpeed: line.ttsSpeed,
        specialScene: line.specialScene,
        timbreLockMode,
      },
    );
    if (!voice.matched) {
      report.fallbackLines++;
      fallbackSpeakers.add(line.speakerName);
    }
    const synthText = provider === "irodori"
      ? normalizeIrodoriSpeechText(texts[i], { caption: line.ttsCaption || voice.caption, emotion: emotions[i] || line.emotion })
      : texts[i];
    // Irodori cannot read a line without Japanese text. A line that already carries kana is Japanese even inside a
    // Chinese story (mixed lines are common); a kanji-only line is only trusted when the story is Japanese, the beat
    // supplied `ttsText`, or the translation step produced it. Skipping is better than synthesizing Chinese phonemes;
    // tts.required is fatal.
    const japaneseLine = hasKana(synthText) || ((speaksJapanese || !!line.ttsText) && isJapaneseSpeechText(synthText));
    if (provider === "irodori" && !japaneseLine) {
      if (config.required)
        throw new TTSError(`Irodori reads Japanese only; ${line.speakerName} line ${line.beat} has no Japanese text: ` +
          `"${String(synthText).slice(0, 30)}"`);
      report.nonJapaneseLines++;
      nonJapaneseSpeakers.add(line.speakerName);
      logger.warn?.(`TTS: Irodori reads Japanese only; ${line.speakerName} line ${line.beat} has no Japanese text ` +
        "and is silent (enable tts.translateForTts or write the story in Japanese)");
    } else if (!hasVoiceReference(voice)) {
      if (config.required)
        throw new TTSError(`no reference audio for ${line.speakerName}: set tts.defaultVoice or add a voice entry`);
      report.silentLines++;
      silentSpeakers.add(line.speakerName);
    } else {
      try {
        const audio = await withRetry(() => client.synthesize(synthText, voice, { signal, textLang: to }), {
          retries: config.retries ?? 1, signal,
          onRetry: (e, attempt) => logger.warn?.(`TTS ${line.speakerName} line ${line.beat} attempt ${attempt} failed: ` +
            `${e.message}; retrying`),
        });
        result.set(line.beat, {
          file: audio.file, sampleRate: audio.sampleRate, samples: audio.samples, channels: audio.channels,
          cueName: `tts_line_${line.beat}`, text: synthText, speakerId: line.castId, speakerName: line.speakerName,
          voiceName: voice.name || "default", emotion: voice.emotion || "",
          ...(voice.caption ? { ttsCaption: voice.caption } : {}),
          ...(voice.specialScene ? { specialScene: true } : {}),
        });
        const key = voice.name || "default";
        usage.set(key, (usage.get(key) || 0) + 1);
      } catch (e) {
        if (signal?.aborted) throw signal.reason || e;
        if (config.required) throw e;
        report.failedLines++;
        failedSpeakers.add(line.speakerName);
        logger.warn?.(`TTS skipped for ${line.speakerName} line ${line.beat}: ${e.message}`);
      }
    }
    done++;
    onProgress(done / lines.length, `TTS ${done}/${lines.length}`);
  }, signal);
  report.voiced = result.size;
  report.voices = Object.fromEntries([...usage].sort((a, b) => b[1] - a[1]));
  report.fallbackSpeakers = [...fallbackSpeakers];
  report.silentSpeakers = [...silentSpeakers];
  report.failedSpeakers = [...failedSpeakers];
  report.nonJapaneseSpeakers = [...nonJapaneseSpeakers];
  if (report.silentLines)
    logger.warn?.(`TTS: ${report.silentLines} line(s) have no reference audio and are silent: ` +
      report.silentSpeakers.join("、"));
  if (report.nonJapaneseLines)
    logger.warn?.(`TTS: ${report.nonJapaneseLines} line(s) had no Japanese text for Irodori and are silent: ` +
      report.nonJapaneseSpeakers.join("、"));
  if (report.failedLines)
    logger.warn?.(`TTS: ${report.failedLines} line(s) failed after retries and are silent: ` +
      report.failedSpeakers.join("、"));
  if (report.fallbackLines)
    logger.info?.(`TTS: ${report.fallbackLines} line(s) used the default voice (no named voice matched): ` +
      report.fallbackSpeakers.join("、"));
  logger.info?.(`TTS: ${result.size}/${lines.length} line(s) voiced` +
    (Object.keys(report.voices).length ? ` (${Object.entries(report.voices).map(([n, c]) => `${n}:${c}`).join(", ")})` : ""));
  return result;
};

// Retry helper for transient TTS failures.
export const withRetry = async (fn, { retries = 2, signal, onRetry = null } = {}) => {
  let last;
  for (let i = 0; i <= retries; i++) {
    try { return await fn(); } catch (e) {
      last = e;
      if (signal?.aborted) throw signal.reason || e;
      if (!e.retryable || i === retries) throw e;
      onRetry?.(e, i + 1);
      await sleep(500 * 2 ** i, signal);
    }
  }
  throw last;
};
