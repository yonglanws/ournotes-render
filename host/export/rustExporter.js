// In-process NAPI-RS + CLI bridge for ournotes-export-rs.
// Prefers `ournotes-export-napi.node` (zero-spawn in-process libuv tasks) and falls back cleanly
// to `ournotes-export-rs[.exe]` CLI or returns null/throws so callers fall back to JS/ffmpeg.
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { validateFfmpeg } from "../render/ffmpeg.js";

const execFileAsync = promisify(execFile);
const localRequire = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

let cachedBinaryPath;
let cachedNapiPath;
let cachedNapiModule;
let cachedVersion;
let configuredFfmpegBinary = "";

export const setRustExporterFfmpeg = (explicit = "") => {
  configuredFfmpegBinary = explicit ? validateFfmpeg(explicit) : "";
  return configuredFfmpegBinary;
};

const getFfmpeg = (explicit = "") => {
  if (explicit) return validateFfmpeg(explicit);
  if (configuredFfmpegBinary) return configuredFfmpegBinary;
  try {
    return validateFfmpeg(process.env.OURNOTES_FFMPEG || "");
  } catch {
    return process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";
  }
};

export const normalizeVideoCodec = (value) => {
  const raw = String(value || "").trim().toLowerCase();
  return raw === "hevc" || raw === "h265" || raw === "h.265" || raw === "x265" ? "hevc" : "h264";
};

const isEnvDisabled = (raw) => {
  if (raw === undefined) return false;
  return ["0", "false", "no", "off"].includes(String(raw).trim().toLowerCase());
};

const isRustEnabledByEnv = () => !isEnvDisabled(process.env.OURNOTES_USE_RUST_EXPORTER);
const isRustNapiEnabledByEnv = () => isRustEnabledByEnv() && !isEnvDisabled(process.env.OURNOTES_USE_RUST_NAPI);

const resolveRepoRoot = () => {
  const root = path.resolve(__dirname, "../..");
  if (fs.existsSync(path.join(root, "package.json"))) return root;
  return process.cwd();
};

export const resetRustExporterCache = () => {
  cachedBinaryPath = undefined;
  cachedNapiPath = undefined;
  cachedNapiModule = undefined;
  cachedVersion = undefined;
};

export const resolveRustNapiAddon = () => {
  if (cachedNapiPath !== undefined) return cachedNapiPath;
  const rootDir = resolveRepoRoot();
  const candidates = [];
  if (process.env.OURNOTES_RUST_NAPI_PATH) candidates.push(process.env.OURNOTES_RUST_NAPI_PATH);
  candidates.push(
    path.join(rootDir, "native", "ournotes-export-rs", "target", "release", "ournotes-export-napi.node"),
    path.join(rootDir, "native", "ournotes-export-rs", "target", "debug", "ournotes-export-napi.node"),
    path.join(rootDir, "native", "ournotes-export-rs", "ournotes-export-napi.node"),
  );
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) {
        cachedNapiPath = candidate;
        return candidate;
      }
    } catch { /* absent */ }
  }
  cachedNapiPath = null;
  return null;
};

const loadNapiBindings = () => {
  if (!isRustNapiEnabledByEnv()) return null;
  if (cachedNapiModule !== undefined) return cachedNapiModule;
  const addonPath = resolveRustNapiAddon();
  if (!addonPath) {
    cachedNapiModule = null;
    return null;
  }
  try {
    const loaded = localRequire(addonPath);
    if (loaded && typeof loaded.version === "function") {
      cachedNapiModule = loaded;
      return loaded;
    }
  } catch { /* ABI/load failure -> CLI fallback */ }
  cachedNapiModule = null;
  return null;
};

export const resolveRustExporterBinary = () => {
  if (cachedBinaryPath !== undefined) return cachedBinaryPath;
  const exe = process.platform === "win32" ? "ournotes-export-rs.exe" : "ournotes-export-rs";
  const rootDir = resolveRepoRoot();
  const candidates = [];
  if (process.env.OURNOTES_RUST_EXPORTER_PATH) candidates.push(process.env.OURNOTES_RUST_EXPORTER_PATH);
  candidates.push(
    path.join(rootDir, "native", "ournotes-export-rs", "target", "release", exe),
    path.join(rootDir, "native", "ournotes-export-rs", "target", "debug", exe),
  );
  for (const candidate of candidates) {
    try {
      const st = fs.statSync(candidate);
      const ok = process.platform === "win32" ? st.isFile() : st.isFile() && (st.mode & 0o111) !== 0;
      if (ok) {
        cachedBinaryPath = candidate;
        return candidate;
      }
    } catch { /* absent */ }
  }
  cachedBinaryPath = null;
  return null;
};

export const isRustExporterAvailable = (configEnabled = true) => {
  if (!configEnabled || !isRustEnabledByEnv()) return false;
  return loadNapiBindings() !== null || resolveRustExporterBinary() !== null;
};

export const getRustExporterInfo = async (configEnabled = true) => {
  const enabled = configEnabled && isRustEnabledByEnv();
  const napiPath = resolveRustNapiAddon();
  const binaryPath = resolveRustExporterBinary();
  if (!enabled) {
    return { available: false, enabled: false, binaryPath, napiPath, mode: "unavailable", version: null };
  }
  const napiMod = loadNapiBindings();
  if (napiMod) {
    try {
      const ver = napiMod.version();
      cachedVersion = ver;
      return { available: true, enabled: true, binaryPath, napiPath, mode: "napi", version: ver };
    } catch { /* fall through to CLI */ }
  }
  if (!binaryPath) {
    return { available: false, enabled: true, binaryPath: null, napiPath, mode: "unavailable", version: null };
  }
  if (cachedVersion === undefined) {
    try {
      const { stdout } = await execFileAsync(binaryPath, ["version"], { timeout: 5000, windowsHide: true });
      const parsed = JSON.parse(stdout.trim());
      cachedVersion = parsed.version ?? "unknown";
    } catch {
      cachedVersion = null;
    }
  }
  return {
    available: cachedVersion !== null,
    enabled: true,
    binaryPath,
    napiPath,
    mode: cachedVersion !== null ? "cli" : "unavailable",
    version: cachedVersion,
  };
};

export const getRustExporterInfoSync = (configEnabled = true) => {
  const enabled = configEnabled && isRustEnabledByEnv();
  const napiMod = enabled ? loadNapiBindings() : null;
  const napiPath = resolveRustNapiAddon();
  const binaryPath = resolveRustExporterBinary();
  const mode = !enabled ? "unavailable" : napiMod ? "napi" : binaryPath ? "cli" : "unavailable";
  return {
    available: mode !== "unavailable",
    enabled,
    binaryPath,
    napiPath,
    mode,
    version: napiMod ? napiMod.version() : (cachedVersion ?? null),
  };
};

const spawnWithStdin = (binary, args, stdinData, timeoutMs) =>
  new Promise((resolve, reject) => {
    const child = spawn(binary, args, { windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill("SIGKILL"); } catch { /* ignore */ }
        reject(new Error(`ournotes-export-rs ${args[0]} timed out`));
      }
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.on("data", (d) => { stdout += d.toString(); });
    child.stderr?.on("data", (d) => { stderr = (stderr + d.toString()).slice(-16 * 1024); });
    child.once("error", (err) => {
      clearTimeout(timer);
      if (!settled) { settled = true; reject(err); }
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      if (settled) return;
      settled = true;
      if (code === 0) resolve(stdout);
      else reject(new Error(`ournotes-export-rs ${args[0]} exited with ${code}: ${stderr.trim()}`));
    });
    child.stdin?.end(stdinData);
  });

export const probeRustHardwareEncoders = async (codec = "h264", ffmpegExplicit = "") => {
  if (!isRustEnabledByEnv()) return null;
  const normCodec = normalizeVideoCodec(codec);
  const ff = getFfmpeg(ffmpegExplicit);
  const napiMod = loadNapiBindings();
  if (napiMod) {
    try {
      return JSON.parse(napiMod.probeEncoders(ff, normCodec));
    } catch { /* fall through to CLI */ }
  }
  const binary = resolveRustExporterBinary();
  if (!binary) return null;
  try {
    const { stdout } = await execFileAsync(
      binary,
      ["probe-encoders", "--ffmpeg", ff, "--codec", normCodec],
      { timeout: 15_000, windowsHide: true },
    );
    const parsed = JSON.parse(stdout.trim());
    return parsed.ok && Array.isArray(parsed.hardware) ? parsed.hardware : null;
  } catch {
    return null;
  }
};

export const probeEncoders = probeRustHardwareEncoders;

export const planRustSegments = async (startFrame, endFrame, jobs, fps = 30, minSegmentFrames = 300) => {
  if (!isRustEnabledByEnv()) return null;
  const s = Math.max(0, Math.floor(startFrame));
  const e = Math.max(0, Math.floor(endFrame));
  const j = Math.max(1, Math.floor(jobs));
  const minF = Math.max(1, Math.floor(minSegmentFrames));
  const napiMod = loadNapiBindings();
  if (napiMod) {
    try {
      return JSON.parse(napiMod.planSegments(s, e, j, minF));
    } catch { /* fall through to CLI */ }
  }
  const binary = resolveRustExporterBinary();
  if (!binary) return null;
  try {
    const { stdout } = await execFileAsync(
      binary,
      ["plan-segments", "--start", String(s), "--end", String(e), "--fps", String(Math.max(1, Math.round(fps))), "--jobs", String(j)],
      { timeout: 5000, windowsHide: true },
    );
    const parsed = JSON.parse(stdout.trim());
    return parsed.ok && Array.isArray(parsed.segments) ? parsed.segments : null;
  } catch {
    return null;
  }
};

export const planSegments = planRustSegments;

export const bakeStoryPlanRust = async (input) => {
  if (!isRustEnabledByEnv()) return null;
  const payload = JSON.stringify(input);
  const napiMod = loadNapiBindings();
  if (napiMod) return JSON.parse(napiMod.bakeStoryPlan(payload));
  const binary = resolveRustExporterBinary();
  if (!binary) return null;
  const stdout = await spawnWithStdin(binary, ["bake-plan"], payload, 15_000);
  return JSON.parse(stdout.trim());
};

export const analyzeStaticSpansRust = async (plan) => {
  if (!isRustEnabledByEnv()) return null;
  const napiMod = loadNapiBindings();
  if (!napiMod) return null;
  return JSON.parse(napiMod.analyzeStaticSpansJson(JSON.stringify(plan)));
};

export const mixRecordingEventsRust = async (input) => {
  if (!isRustEnabledByEnv()) throw new Error("Rust exporter disabled by environment");
  let plan = input;
  if (input?.report) {
    const {
      report, cuesDir = "", sampleRate = 48000,
      bgmEnabled = true, bgmVolume = 0.7, outWavPath,
    } = input;
    const cues = [];
    for (const [soundId, cue] of Object.entries(report.cues || {})) {
      if (!cue) continue;
      let resolvedPath = "";
      if (cue.hostFile && fs.existsSync(cue.hostFile)) resolvedPath = cue.hostFile;
      else if (cue.file && cuesDir) resolvedPath = path.join(cuesDir, cue.file);
      if (!resolvedPath || !fs.existsSync(resolvedPath)) continue;
      cues.push({
        soundId: String(soundId),
        path: resolvedPath,
        sampleRate: cue.sampleRate ?? 48000,
        loopStart: cue.loopStart ?? undefined,
        loopEnd: cue.loopEnd ?? undefined,
      });
    }
    plan = {
      frames: Math.max(1, Math.round(report.frames || 1)),
      fps: Math.max(1, Math.round(report.fps || 30)),
      sampleRate: Math.max(8000, Math.round(sampleRate || 48000)),
      bgmEnabled: bgmEnabled !== false,
      bgmVolume: Number.isFinite(Number(bgmVolume)) ? Math.max(0, Math.min(1, Number(bgmVolume))) : 0.7,
      outputPath: outWavPath || path.join(cuesDir, "..", "audio.wav"),
      cues,
      events: report.events || [],
    };
  }
  const serialized = JSON.stringify({
    ...plan,
    ffmpegPath: plan.ffmpegPath ?? getFfmpeg(),
  });
  const napiMod = loadNapiBindings();
  let raw;
  let backend = "cli";
  if (napiMod) {
    raw = await napiMod.mixRecordingEventsAsync(serialized);
    backend = "napi";
  } else {
    const binary = resolveRustExporterBinary();
    if (!binary) throw new Error("ournotes-export-rs binary not found");
    raw = await spawnWithStdin(binary, ["mix-events"], serialized, 180_000);
  }
  const parsed = JSON.parse(raw.trim());
  return {
    ...parsed,
    wavPath: parsed.outputPath,
    mixedCount: parsed.mixed,
    backend,
  };
};

export const mixAudioPlan = async (plan) => {
  if (!isRustEnabledByEnv()) throw new Error("Rust exporter disabled by environment");
  const serialized = JSON.stringify({
    ...plan,
    ffmpegPath: plan.ffmpegPath ?? getFfmpeg(),
    voices: plan.voices?.map((v) => ({
      ...v,
      audioBytes: v.audioBytes ? Array.from(v.audioBytes) : undefined,
    })),
  });
  const napiMod = loadNapiBindings();
  let raw;
  if (napiMod) {
    raw = await napiMod.mixAudioPlanAsync(serialized);
  } else {
    const binary = resolveRustExporterBinary();
    if (!binary) throw new Error("ournotes-export-rs binary not found");
    raw = await spawnWithStdin(binary, ["mix-plan"], serialized, 180_000);
  }
  const parsed = JSON.parse(raw.trim());
  return {
    ...parsed,
    lipSyncs: parsed.lipSyncs?.map((l) => ({ ...l, values: Float32Array.from(l.values) })),
  };
};

export const computeLipSync = async (input) => {
  const napiMod = loadNapiBindings();
  if (napiMod) {
    if (input.pcm) {
      const res = napiMod.computeLipSyncFromPcm(
        input.pcm,
        input.sampleRate ?? 48_000,
        input.channels ?? 1,
        input.targetValueScale,
      );
      return { ...res, values: new Float32Array(res.values) };
    }
    if (input.audioBytes) {
      const buf = Buffer.isBuffer(input.audioBytes)
        ? input.audioBytes
        : Buffer.from(input.audioBytes.buffer, input.audioBytes.byteOffset, input.audioBytes.byteLength);
      const res = napiMod.computeLipSyncFromBytes(buf, input.targetValueScale);
      return { ...res, values: new Float32Array(res.values) };
    }
    if (input.path) {
      const res = napiMod.computeLipSyncFromFile(input.path, input.targetValueScale);
      return { ...res, values: new Float32Array(res.values) };
    }
    throw new Error("computeLipSync requires path, audioBytes, or pcm");
  }
  const binary = resolveRustExporterBinary();
  if (!binary || !input.path) {
    throw new Error("ournotes-export-napi.node or CLI --input file path required for computeLipSync");
  }
  const args = ["lip-sync", "--input", input.path];
  if (input.targetValueScale !== undefined) args.push("--scale", String(input.targetValueScale));
  const { stdout } = await execFileAsync(binary, args, { timeout: 30_000, windowsHide: true });
  const parsed = JSON.parse(stdout.trim());
  return { ...parsed, values: Float32Array.from(parsed.values) };
};

export const runRustRemux = async (options) => {
  const codec = normalizeVideoCodec(options.codec);
  const crf = options.quality ?? options.crf ?? 20;
  const lowPower = options.lowPower ?? true;
  const ff = getFfmpeg(options.ffmpegPath);

  const napiMod = loadNapiBindings();
  if (napiMod) {
    const raw = await napiMod.runRemuxAsync(JSON.stringify({
      ffmpegPath: ff,
      videoPath: options.videoPath,
      audioPath: options.audioPath,
      outputPath: options.outputPath,
      audioBitrate: options.audioBitrate || "192k",
      frameCount: options.frameCount,
      fps: Math.max(1, Math.round(options.fps || 30)),
      startFrame: options.startFrame ? Math.round(options.startFrame) : 0,
      transcode: Boolean(options.transcode),
      codec,
      inputCodec: options.inputCodec ? normalizeVideoCodec(options.inputCodec) : undefined,
      encoder: options.encoder || "auto",
      crf,
      preset: options.preset,
      width: options.width || 1300,
      height: options.height || 600,
      inputWidth: options.inputWidth ?? options.width ?? 1300,
      inputHeight: options.inputHeight ?? options.height ?? 600,
      gop: options.gop ? Math.round(options.gop) : undefined,
      maxOutputMbps: options.maxOutputMbps ?? 0,
      lowPower,
    }));
    return JSON.parse(raw);
  }

  const binary = resolveRustExporterBinary();
  if (!binary) throw new Error("ournotes-export-rs binary not found");
  const args = [
    "remux",
    "--ffmpeg", ff,
    "--video", options.videoPath,
    "--output", options.outputPath,
    "--audio-bitrate", options.audioBitrate || "192k",
    "--fps", String(Math.max(1, Math.round(options.fps || 30))),
    "--codec", codec,
    "--encoder", options.encoder || "auto",
    "--crf", String(crf),
    "--width", String(options.width || 1300),
    "--height", String(options.height || 600),
    "--input-width", String(options.inputWidth ?? options.width ?? 1300),
    "--input-height", String(options.inputHeight ?? options.height ?? 600),
    lowPower ? "--low-power" : "--no-low-power",
  ];
  if (options.audioPath) args.push("--audio", options.audioPath);
  if (options.frameCount && options.frameCount > 0) args.push("--frames", String(Math.round(options.frameCount)));
  if (options.startFrame && options.startFrame > 0) args.push("--start-frame", String(Math.round(options.startFrame)));
  if (options.inputCodec) args.push("--input-codec", normalizeVideoCodec(options.inputCodec));
  if (options.transcode) args.push("--transcode");
  if (options.preset) args.push("--preset", options.preset);
  if (options.gop && options.gop > 0) args.push("--gop", String(Math.round(options.gop)));
  if (options.maxOutputMbps && options.maxOutputMbps > 0) args.push("--max-mbps", String(options.maxOutputMbps));

  const durationSec = options.frameCount && options.fps > 0 ? options.frameCount / options.fps : 120;
  const timeoutMs = Math.max(durationSec * 3, 180) * 1000;
  const { stdout } = await execFileAsync(binary, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  return JSON.parse(stdout.trim());
};

export const runRemux = runRustRemux;

export const runRustConcatSegments = async (options) => {
  const codec = normalizeVideoCodec(options.codec);
  const ff = getFfmpeg(options.ffmpegPath);
  const napiMod = loadNapiBindings();
  if (napiMod) {
    const raw = await napiMod.concatSegmentsAsync(JSON.stringify({
      ffmpegPath: ff,
      outputPath: options.outputPath,
      fps: Math.max(1, Math.round(options.fps || 30)),
      codec,
      audioPath: options.audioPath,
      audioBitrate: options.audioBitrate || "192k",
      segments: options.segments.map((s) => ({
        videoPath: s.videoPath,
        frameCount: Math.round(s.frameCount),
      })),
    }));
    return JSON.parse(raw);
  }
  const binary = resolveRustExporterBinary();
  if (!binary) throw new Error("ournotes-export-rs binary not found");
  const args = [
    "concat-mix",
    "--ffmpeg", ff,
    "--output", options.outputPath,
    "--fps", String(Math.max(1, Math.round(options.fps || 30))),
    "--codec", codec,
    "--audio-bitrate", options.audioBitrate || "192k",
  ];
  if (options.audioPath) args.push("--audio", options.audioPath);
  for (const seg of options.segments) args.push("--segment", `${seg.videoPath}:${Math.round(seg.frameCount)}`);
  const { stdout } = await execFileAsync(binary, args, { timeout: 300_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  return JSON.parse(stdout.trim());
};

export const runRustMixWav = async (options) => {
  const napiMod = loadNapiBindings();
  if (napiMod) {
    const raw = await napiMod.mixWavAsync(
      Math.max(0, options.durationMs),
      options.outputPath,
      JSON.stringify(options.tracks),
    );
    return JSON.parse(raw);
  }
  const binary = resolveRustExporterBinary();
  if (!binary) throw new Error("ournotes-export-rs binary not found");
  const args = [
    "mix-wav",
    "--output", options.outputPath,
    "--duration-ms", String(Math.max(0, options.durationMs)),
  ];
  for (const t of options.tracks) {
    args.push("--track", [
      t.path,
      String(t.startMs),
      t.endMs !== undefined ? String(t.endMs) : "",
      String(t.volume),
      t.looping ? "1" : "0",
      t.fadeInMs ? String(t.fadeInMs) : "",
      t.fadeOutMs ? String(t.fadeOutMs) : "",
    ].join("|"));
  }
  const { stdout } = await execFileAsync(binary, args, { timeout: 180_000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  return JSON.parse(stdout.trim());
};

export const startRustBridgeServer = (options) => {
  if (options.port === 9881) throw new Error("Port 9881 is reserved for the main API server");
  const napiMod = loadNapiBindings();
  if (!napiMod) throw new Error("ournotes-export-napi.node is required for in-process Rust binary bridge");
  const raw = napiMod.startBridgeServer(JSON.stringify({
    ...options,
    ffmpegPath: options.ffmpegPath ?? getFfmpeg(),
  }));
  return JSON.parse(raw);
};

export const getRustBridgeServerInfo = () => {
  const napiMod = loadNapiBindings();
  if (!napiMod) return null;
  const raw = napiMod.getBridgeServerInfo();
  return raw ? JSON.parse(raw) : null;
};

export const stopRustBridgeServer = () => {
  const napiMod = loadNapiBindings();
  if (!napiMod) return;
  napiMod.stopBridgeServer();
};

export class RustFramesPipeSession {
  constructor(params) {
    this.outputPath = params.outputPath;
    this.frameBytes = params.frameBytes;
    this.napiMod = params.napiMod;
    this.sessionId = params.sessionId;
    this.child = params.child;
    this.stderr = "";
    this.error = null;
    this.settled = false;
    this.eofSent = false;
    this.queue = Promise.resolve();
    this.frames = 0;
    this.lastChunk = null;
    this.lastResult = null;

    if (this.child) {
      this.done = new Promise((resolve, reject) => {
        this.child.stdin?.on("error", (err) => { this.error ??= err; });
        this.child.stderr?.on("data", (chunk) => {
          this.stderr = (this.stderr + chunk.toString()).slice(-16 * 1024);
        });
        this.child.once("error", (err) => { this.error ??= err; });
        this.child.once("close", (code, signal) => {
          if (this.settled) return;
          this.settled = true;
          if (code === 0 && this.eofSent && !this.error) return resolve();
          const baseMsg = this.error?.message ??
            (code !== 0
              ? `ournotes-export-rs pipe-encode exited with code ${code} (${signal ?? "no signal"})`
              : "ournotes-export-rs pipe-encode closed before EOF");
          reject(new Error(`${baseMsg}\n${this.stderr}`));
        });
      });
      void this.done.catch(() => {});
    } else {
      this.done = Promise.resolve();
    }
  }

  get frameCount() {
    return this.frames;
  }

  static create(options) {
    const w = options.width;
    const h = options.height;
    if (!Number.isInteger(w) || !Number.isInteger(h) || w <= 0 || h <= 0 || w % 2 !== 0 || h % 2 !== 0) {
      throw new Error(`Invalid encode size: ${w}x${h}; width and height must be positive even integers.`);
    }
    const rawFmt = options.inputFormat ?? options.format ?? (options.frameFormat === "rawvideo" ? "yuv420p" : "mjpeg");
    const codec = normalizeVideoCodec(options.codec);
    const crf = options.quality ?? options.crf ?? 20;
    const fps = Math.max(1, Math.round(options.fps || 30));
    const gop = options.gop ?? Math.max(1, fps * 4);
    const lowPower = options.lowPower ?? true;
    const dedup = options.dedup ?? false;
    const ff = getFfmpeg(options.ffmpegPath);
    const frameBytes = rawFmt === "yuv420p" ? (w * h * 3) / 2 : rawFmt === "rgba" ? w * h * 4 : 0;

    const napiMod = loadNapiBindings();
    if (napiMod) {
      const sessionId = napiMod.openPipeSession(JSON.stringify({
        ffmpegPath: ff,
        outputPath: options.outputPath,
        width: w,
        height: h,
        fps,
        format: rawFmt,
        codec,
        encoder: options.encoder ?? "auto",
        crf,
        preset: options.preset,
        gop,
        faststart: Boolean(options.faststart),
        rustYuvConvert: true,
        lowPower,
        dedup,
      }));
      return new RustFramesPipeSession({
        outputPath: options.outputPath,
        frameBytes,
        napiMod,
        sessionId,
        child: null,
      });
    }

    const binary = resolveRustExporterBinary();
    if (!binary) throw new Error("ournotes-export-rs binary not available");
    const args = [
      "pipe-encode",
      "--ffmpeg", ff,
      "--output", options.outputPath,
      "--width", String(w),
      "--height", String(h),
      "--fps", String(fps),
      "--format", rawFmt,
      "--codec", codec,
      "--encoder", options.encoder ?? "auto",
      "--crf", String(crf),
      "--gop", String(gop),
      lowPower ? "--low-power" : "--no-low-power",
    ];
    if (options.preset) args.push("--preset", options.preset);
    if (options.faststart) args.push("--faststart");
    if (dedup) args.push("--dedup");

    const child = spawn(binary, args, { windowsHide: true, stdio: ["pipe", "ignore", "pipe"] });
    return new RustFramesPipeSession({
      outputPath: options.outputPath,
      frameBytes,
      napiMod: null,
      sessionId: null,
      child,
    });
  }

  write(chunk, fromFrame, opts) {
    const repeatCount = Math.max(1, Math.round(opts?.repeatCount ?? 1));
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);

    if (this.napiMod && this.sessionId !== null) {
      const op = this.queue.then(async () => {
        if (buf.byteLength === 0) return;
        const framesInChunk = this.frameBytes > 0
          ? Math.max(1, Math.floor(buf.byteLength / this.frameBytes))
          : 1;
        this.frames = await this.napiMod.writePipeFrameAsync(
          this.sessionId,
          buf,
          framesInChunk,
          repeatCount,
          opts?.dedup,
        );
      });
      this.queue = op.catch(() => {});
      return op;
    }

    const op = this.queue.then(async () => {
      if (this.error) throw this.error;
      if (this.settled) throw new Error("ournotes-export-rs pipe-encode closed before write");
      if (buf.byteLength === 0) return;
      if (this.frameBytes > 0 && buf.byteLength >= this.frameBytes && buf.byteLength % this.frameBytes === 0) {
        if (!this.lastChunk || this.lastChunk.byteLength !== this.frameBytes) {
          this.lastChunk = Buffer.allocUnsafe(this.frameBytes);
        }
        buf.copy(this.lastChunk, 0, buf.byteLength - this.frameBytes);
      } else {
        this.lastChunk = Buffer.from(buf);
      }
      for (let r = 0; r < repeatCount; r++) {
        if (!this.child.stdin.write(buf)) {
          await new Promise((resolve) => this.child.stdin.once("drain", resolve));
        }
        const n = this.frameBytes > 0 ? Math.max(1, Math.floor(buf.byteLength / this.frameBytes)) : 1;
        this.frames += n;
      }
    });
    this.queue = op.catch(() => {});
    return op;
  }

  writeFrame(buf) {
    return this.write(buf);
  }

  repeatLastFrame(count) {
    const n = Math.max(0, Math.round(count ?? 1));
    if (n === 0) return Promise.resolve();
    if (this.napiMod && this.sessionId !== null) {
      const op = this.queue.then(async () => {
        this.frames = await this.napiMod.repeatPipeFrameAsync(this.sessionId, n);
      });
      this.queue = op.catch(() => {});
      return op;
    }
    const op = this.queue.then(async () => {
      if (this.error) throw this.error;
      if (this.settled) throw new Error("ournotes-export-rs pipe-encode closed before repeat");
      if (!this.lastChunk) throw new Error("cannot repeatLastFrame before any frame was written");
      for (let r = 0; r < n; r++) {
        if (!this.child.stdin.write(this.lastChunk)) {
          await new Promise((resolve) => this.child.stdin.once("drain", resolve));
        }
        this.frames += 1;
      }
    });
    this.queue = op.catch(() => {});
    return op;
  }

  async finish() {
    await this.queue;
    if (this.napiMod && this.sessionId !== null) {
      const raw = await this.napiMod.finishPipeSessionAsync(this.sessionId);
      this.sessionId = null;
      this.lastResult = JSON.parse(raw);
      return this.lastResult;
    }
    if (this.error) throw this.error;
    this.eofSent = true;
    await new Promise((resolve) => {
      if (!this.child?.stdin || this.child.stdin.destroyed) return resolve();
      this.child.stdin.end(resolve);
    });
    await this.done;
    this.lastResult = { ok: true, outputPath: this.outputPath, frames: this.frames, encoder: "cli" };
    return this.lastResult;
  }

  async abort(reason) {
    this.error ??= reason || new Error("RustFramesPipeSession aborted");
    if (this.napiMod && this.sessionId !== null) {
      try { this.napiMod.abortPipeSession(this.sessionId); } catch { /* ignore */ }
      this.sessionId = null;
    } else if (this.child && !this.settled) {
      try { this.child.kill("SIGKILL"); } catch { /* ignore */ }
      await this.done.catch(() => {});
    }
  }
}
