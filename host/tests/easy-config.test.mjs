import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { ApiServer } from "../api/server.js";
import { DEFAULT_BGM_VOLUME, ROOT, loadConfig, validateConfigHints } from "../config.js";
import { runDoctor } from "../doctor.js";
import { TaskQueue } from "../queue/taskQueue.js";
import { mixAudio } from "../render/audioMix.js";
import { configureFfmpeg } from "../render/ffmpeg.js";
import {
  buildConfigYaml,
  buildDotEnv,
  parseCliArgs,
  runInitConfig,
} from "../../scripts/init-config.mjs";
import { quietLogger, sineWav, tmpDir } from "./helpers.mjs";

configureFfmpeg();

const withEnv = async (vars, fn) => {
  const saved = {};
  for (const k of Object.keys(vars)) {
    saved[k] = process.env[k];
    if (vars[k] === undefined) delete process.env[k];
    else process.env[k] = vars[k];
  }
  try {
    return await fn();
  } finally {
    for (const k of Object.keys(vars)) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
};

test("GPU profile presets apply platform-appropriate defaults and yield to explicit env overrides", async () => {
  const missingFile = path.join(tmpDir(), "none.yaml");

  // Linux intel profile
  await withEnv({
    OURNOTES_GPU_PROFILE: "intel",
    OURNOTES_GPU_MODE: "nvidia", // GPU_PROFILE must take precedence over GPU_MODE
    OURNOTES_FFMPEG_ENCODER: undefined,
    OURNOTES_VIDEO_ENCODER: undefined,
    OURNOTES_CHROME_ARGS: undefined,
    OURNOTES_RENDER_GPU: undefined,
  }, () => {
    const cfg = loadConfig({ file: missingFile, platform: "linux", logger: quietLogger() });
    assert.equal(cfg.video.encoder, "intel");
    assert.equal(cfg.render.gpu, true);
    assert.deepEqual(cfg.render.chromeArgs, ["--use-gl=angle", "--use-angle=vulkan", "--enable-features=Vulkan"]);
  });

  // Linux nvidia profile via alias OURNOTES_GPU_MODE
  await withEnv({
    OURNOTES_GPU_PROFILE: undefined,
    OURNOTES_GPU_MODE: "nvidia",
    OURNOTES_FFMPEG_ENCODER: undefined,
    OURNOTES_VIDEO_ENCODER: undefined,
    OURNOTES_CHROME_ARGS: undefined,
    OURNOTES_RENDER_GPU: undefined,
  }, () => {
    const cfg = loadConfig({ file: missingFile, platform: "linux", logger: quietLogger() });
    assert.equal(cfg.video.encoder, "nvidia");
    assert.equal(cfg.render.gpu, true);
    assert.deepEqual(cfg.render.chromeArgs, ["--use-angle=vulkan"]);
  });

  // Fine-grained overrides win over profile preset
  await withEnv({
    OURNOTES_GPU_PROFILE: "intel",
    OURNOTES_VIDEO_ENCODER: "libx264",
    OURNOTES_RENDER_GPU: "false",
    OURNOTES_CHROME_ARGS: "--custom-flag",
  }, () => {
    const cfg = loadConfig({ file: missingFile, platform: "linux", logger: quietLogger() });
    assert.equal(cfg.video.encoder, "libx264");
    assert.equal(cfg.render.gpu, false);
    assert.deepEqual(cfg.render.chromeArgs, ["--custom-flag"]);
  });

  // cpu profile
  await withEnv({
    OURNOTES_GPU_PROFILE: "cpu",
    OURNOTES_FFMPEG_ENCODER: undefined,
    OURNOTES_VIDEO_ENCODER: undefined,
  }, () => {
    const cfg = loadConfig({ file: missingFile, platform: "win32", logger: quietLogger() });
    assert.equal(cfg.video.encoder, "libx264");
    assert.equal(cfg.render.gpu, false);
  });
});

test("memory profile low constrains concurrency and resolution while honoring explicit overrides", async () => {
  const file = path.join(tmpDir(), "config.yaml");
  fs.writeFileSync(file, [
    "render: { preset: best }",
    "queue: { concurrency: 4 }",
    "llm: { concurrency: 4 }",
    "tts: { concurrency: 4 }",
  ].join("\n"));

  await withEnv({
    OURNOTES_MEMORY_PROFILE: "low",
    OURNOTES_QUEUE_CONCURRENCY: undefined,
    OURNOTES_RENDER_PRESET: undefined,
  }, () => {
    const cfg = loadConfig({ file, logger: quietLogger() });
    assert.equal(cfg.queue.concurrency, 1);
    assert.equal(cfg.llm.concurrency, 1);
    assert.equal(cfg.tts.concurrency, 1);
    assert.equal(cfg.render.preset, "standard");
    assert.equal(cfg.video.width, 1300);
    assert.equal(cfg.video.height, 600);
    assert.equal(cfg.video.fps, 30);
  });

  await withEnv({
    OURNOTES_MEMORY_PROFILE: "low",
    OURNOTES_QUEUE_CONCURRENCY: "2",
    OURNOTES_VIDEO_WIDTH: "1920",
    OURNOTES_VIDEO_HEIGHT: "886",
  }, () => {
    const cfg = loadConfig({ file, logger: quietLogger() });
    assert.equal(cfg.queue.concurrency, 2);
    assert.equal(cfg.video.width, 1920);
    assert.equal(cfg.video.height, 886);
  });
});

test("OURNOTES_CONFIG_PATH loads custom file and warns when custom path is missing", async () => {
  const dir = tmpDir();
  const customFile = path.join(dir, "custom.yaml");
  fs.writeFileSync(customFile, "server: { port: 9912 }\nbgm: { volume: 0.45 }\n");

  await withEnv({ OURNOTES_CONFIG: undefined, OURNOTES_CONFIG_PATH: customFile }, () => {
    const cfg = loadConfig({ logger: quietLogger() });
    assert.equal(cfg.server.port, 9912);
    assert.equal(cfg.bgm.volume, 0.45);
    assert.equal(cfg.configFile, path.resolve(customFile));
  });

  const warnings = [];
  const missingCustom = path.join(dir, "does-not-exist.yaml");
  await withEnv({ OURNOTES_CONFIG: undefined, OURNOTES_CONFIG_PATH: missingCustom }, () => {
    const cfg = loadConfig({ logger: { warn: (m) => warnings.push(m) } });
    assert.equal(cfg.configFile, null);
    assert.ok(warnings.some((w) => w.includes("does-not-exist.yaml")));
  });
});

test("assets.cloudOnly enforces strict cloud-only isolation and ignores local paths.site / paths.siteFormat", async () => {
  const dir = tmpDir();
  const localSite = path.join(dir, "local-site");
  fs.mkdirSync(localSite);
  const file = path.join(dir, "config.yaml");
  fs.writeFileSync(file, [
    `paths: { site: ${JSON.stringify(localSite)}, cache: ${JSON.stringify(path.join(dir, "cache"))} }`,
    "assets: { cloudOnly: true }",
  ].join("\n"));

  const cfg = loadConfig({ file, logger: quietLogger() });
  assert.equal(cfg.assets.cloudOnly, true);
  assert.equal(cfg.paths.site, "");
  assert.equal(cfg.paths.siteFormat, "");
  assert.ok(cfg.issues.warnings.some((w) => w.path === "assets.cloudOnly"));

  const report = runDoctor(cfg, { logger: quietLogger() });
  assert.equal(report.checks.site.ok, true);
  assert.equal(report.checks.site.mode, "cloud-only");
  assert.match(report.checks.site.detail, /cloud-only/);

  // Env override OURNOTES_ASSETS_CLOUD_ONLY=true overrides file cloudOnly: false
  const file2 = path.join(dir, "config2.yaml");
  fs.writeFileSync(file2, `paths: { siteFormat: ${JSON.stringify(localSite)} }\nassets: { cloudOnly: false }\n`);
  await withEnv({ OURNOTES_ASSETS_CLOUD_ONLY: "true" }, () => {
    const cfg2 = loadConfig({ file: file2, logger: quietLogger() });
    assert.equal(cfg2.assets.cloudOnly, true);
    assert.equal(cfg2.paths.siteFormat, "");
  });
});

test("BGM env overrides clamp volume and mixAudio honors bgmEnabled / bgmVolume in both JS and Rust", async () => {
  const missingFile = path.join(tmpDir(), "none.yaml");
  const defaultCfg = loadConfig({ file: missingFile, logger: quietLogger() });
  assert.equal(defaultCfg.bgm.enabled, true);
  assert.equal(defaultCfg.bgm.volume, DEFAULT_BGM_VOLUME);

  await withEnv({ OURNOTES_BGM_ENABLED: "false", OURNOTES_BGM_VOLUME: "1.8" }, () => {
    const cfg = loadConfig({ file: missingFile, logger: quietLogger() });
    assert.equal(cfg.bgm.enabled, false);
    assert.equal(cfg.bgm.volume, 1);
  });

  await withEnv({ OURNOTES_BGM_ENABLED: "true", OURNOTES_BGM_VOLUME: "-0.5" }, () => {
    const cfg = loadConfig({ file: missingFile, logger: quietLogger() });
    assert.equal(cfg.bgm.enabled, true);
    assert.equal(cfg.bgm.volume, 0);
  });

  // Verify JS and Rust mixAudio parity for custom bgmVolume and bgmEnabled=false
  const rmsOfWav = (wavPath) => {
    const buf = fs.readFileSync(wavPath);
    let sum = 0;
    let n = 0;
    for (let off = 44; off + 2 <= buf.length; off += 4) {
      const s = buf.readInt16LE(off);
      sum += s * s;
      n += 1;
    }
    return Math.sqrt(sum / Math.max(1, n));
  };

  for (const useRustExporter of [false, true]) {
    const dir = tmpDir();
    const cues = path.join(dir, "cues");
    fs.mkdirSync(cues);
    sineWav(path.join(cues, "1.wav"), { freq: 440, seconds: 1, sampleRate: 48000, channels: 1 });
    const report = {
      frames: 30,
      fps: 30,
      events: [
        {
          type: "play", t: 0, id: 1, soundId: 1, startSec: 0, loop: false, speed: 1,
          category: 0, cueCategories: ["Bgm"], volume: 1,
        },
      ],
      cues: { "1": { file: "1.wav", sampleRate: 48000, samples: 48000, channels: 1, categories: ["Bgm"] } },
    };

    const loud = await mixAudio({
      report, cuesDir: cues, sampleRate: 48000, bgmEnabled: true, bgmVolume: 0.8,
      useRustExporter, logger: quietLogger(),
    });
    const loudRms = rmsOfWav(loud.file);

    const quiet = await mixAudio({
      report, cuesDir: cues, sampleRate: 48000, bgmEnabled: true, bgmVolume: 0.2,
      useRustExporter, logger: quietLogger(),
    });
    const quietRms = rmsOfWav(quiet.file);

    assert.ok(
      Math.abs(loudRms / quietRms - 4) < 0.15,
      `useRust=${useRustExporter}: expected ~4x RMS ratio (got ${(loudRms / quietRms).toFixed(2)})`,
    );

    const muted = await mixAudio({
      report, cuesDir: cues, sampleRate: 48000, bgmEnabled: false, bgmVolume: 0.7,
      useRustExporter, logger: quietLogger(),
    });
    assert.equal(muted, null, `useRust=${useRustExporter}: bgmEnabled=false should skip BGM-only timeline`);
  }
});

test("validateConfigHints detects common operator pitfalls and stays silent on clean config", () => {
  const cfg = loadConfig({ file: path.join(tmpDir(), "none.yaml"), logger: quietLogger() });
  cfg.server.host = "0.0.0.0";
  cfg.video.width = 1301; // odd width
  cfg.queue.concurrency = 3;
  cfg.render.preset = "best";

  const hints = validateConfigHints(cfg, {});
  assert.ok(hints.some((h) => h.startsWith("[LLM]")));
  assert.ok(hints.some((h) => h.startsWith("[TTS]")));
  assert.ok(hints.some((h) => h.startsWith("[Video]")));
  assert.ok(hints.some((h) => h.startsWith("[Security]")));
  assert.ok(hints.some((h) => h.startsWith("[Render]")));

  // Clean config produces zero hints (including with built-in personas/)
  const cleanCfg = loadConfig({ file: path.join(tmpDir(), "none2.yaml"), logger: quietLogger() });
  cleanCfg.tts.enabled = false;
  const cleanHints = validateConfigHints(cleanCfg, { OURNOTES_LLM_API_KEY: "sk-test-123" });
  assert.deepEqual(cleanHints, []);

  // Non-existent story.personaDirs entry produces a clear hint
  const badPersona = structuredClone(cleanCfg);
  badPersona.story.personaDirs = [path.join(ROOT, "does-not-exist-personas")];
  const badPersonaHints = validateConfigHints(badPersona, { OURNOTES_LLM_API_KEY: "sk-test-123" });
  assert.ok(
    badPersonaHints.some((h) => h.includes("story.personaDirs") && h.includes("personas")),
    `expected missing personaDirs hint, got: ${badPersonaHints.join(" | ")}`,
  );
});

test("scripts/init-config.mjs generates valid config.yaml & .env without leaking secrets into YAML", async () => {
  const parsed = parseCliArgs([
    "--non-interactive",
    "--gpu", "intel",
    "--memory", "low",
    "--preset", "best",
    "--fps", "30",
    "--llm-url", "https://llm.example.com/v1",
    "--llm-model", "deepseek-chat",
    "--llm-key", "sk-super-secret-llm",
    "--pipeline", "hybrid",
    "--tts", "irodori",
    "--tts-url", "http://127.0.0.1:8088",
    "--cloud-only", "true",
    "--bgm-volume", "0.65",
    "--api-key", "bearer-secret-token",
  ]);
  assert.equal(parsed.gpu, "intel");
  assert.equal(parsed.memory, "low");
  assert.equal(parsed.pipeline, "hybrid");
  assert.equal(parsed.bgmVolume, 0.65);

  const dir = tmpDir();
  const outConfig = path.join(dir, "config.yaml");
  const outEnv = path.join(dir, ".env");

  const res = await runInitConfig([
    "--non-interactive",
    "--gpu", "nvidia",
    "--memory", "standard",
    "--preset", "best",
    "--fps", "30",
    "--llm-url", "https://api.example.com/v1",
    "--llm-model", "gpt-4.1-mini",
    "--llm-key", "sk-never-in-yaml",
    "--pipeline", "hybrid",
    "--tts", "none",
    "--cloud-only", "true",
    "--bgm-volume", "0.6",
    "--api-key", "api-never-in-yaml",
    "--out-config", outConfig,
    "--out-env", outEnv,
  ], dir);
  assert.equal(res.status, "ok");

  const yamlText = fs.readFileSync(outConfig, "utf8");
  const envText = fs.readFileSync(outEnv, "utf8");

  // Secrets MUST NOT appear in config.yaml, and MUST appear in .env
  assert.ok(!yamlText.includes("sk-never-in-yaml"));
  assert.ok(!yamlText.includes("api-never-in-yaml"));
  assert.ok(envText.includes("OURNOTES_LLM_API_KEY=sk-never-in-yaml"));
  assert.ok(envText.includes("OURNOTES_API_KEY=api-never-in-yaml"));

  // Generated config.yaml loads cleanly with ZERO schema errors and built-in 29 personas
  const loaded = loadConfig({ file: outConfig, logger: quietLogger() });
  assert.deepEqual(loaded.issues.errors, []);
  assert.deepEqual(loaded.story.personaDirs, [path.resolve(ROOT, "personas")]);
  assert.equal(loaded.story.personas.length, 29);
  assert.equal(loaded.llm.pipeline, "hybrid");
  assert.equal(loaded.assets.cloudOnly, true);
  assert.equal(loaded.bgm.volume, 0.6);
  assert.equal(loaded.video.encoder, "nvidia");
  assert.equal(loaded.render.preset, "best");
  assert.equal(loaded.video.width, 1920);
  assert.equal(loaded.video.height, 886);

  // Refuses overwrite without --force, succeeds with --force
  await assert.rejects(
    () => runInitConfig(["--non-interactive", "--out-config", outConfig, "--out-env", outEnv], dir),
    /already exist/,
  );
  const res2 = await runInitConfig([
    "--non-interactive", "--force", "--out-config", outConfig, "--out-env", outEnv,
  ], dir);
  assert.equal(res2.status, "ok");

  // Pure builder helpers
  assert.ok(buildConfigYaml({
    gpu: "cpu", memory: "low", preset: "best", fps: 30,
    llmUrl: "https://api.openai.com/v1", llmModel: "gpt-4.1-mini", llmKey: "",
    pipeline: "staged", tts: "none", ttsUrl: "", cloudOnly: true, bgmVolume: 0.7, apiKey: "",
  }).includes("encoder: libx264"));
  assert.ok(buildDotEnv({
    gpu: "auto", memory: "standard", preset: "standard", fps: 30,
    llmUrl: "https://api.openai.com/v1", llmModel: "gpt-4.1-mini", llmKey: "",
    pipeline: "staged", tts: "none", ttsUrl: "", cloudOnly: true, bgmVolume: 0.7, apiKey: "",
  }).includes("OURNOTES_ASSETS_CLOUD_ONLY=true"));
});

test("loadConfig ignores directory configFile (Docker mount pitfall) and honors OURNOTES_ALLOW_PRIVATE_SERVICE_ENDPOINTS", async () => {
  const dir = tmpDir();
  const cfgDir = path.join(dir, "config.yaml");
  fs.mkdirSync(cfgDir);

  const warnings = [];
  const cfg = loadConfig({ file: cfgDir, logger: { warn: (m) => warnings.push(m) } });
  assert.equal(cfg.configFile, null);
  assert.ok(warnings.some((w) => w.includes("is a directory")));
  assert.ok(cfg.issues.warnings.some((w) => w.path === "configFile"));

  // Pure-env mode with default local TTS (127.0.0.1) succeeds when OURNOTES_ALLOW_PRIVATE_SERVICE_ENDPOINTS=true
  await withEnv({
    OURNOTES_ALLOW_PRIVATE_SERVICE_ENDPOINTS: "true",
    OURNOTES_TTS_ENABLED: "true",
    OURNOTES_TTS_BASE_URL: "http://127.0.0.1:8088",
  }, () => {
    const privCfg = loadConfig({ file: path.join(dir, "none.yaml"), logger: quietLogger() });
    assert.equal(privCfg.security.allowPrivateServiceEndpoints, true);
    assert.deepEqual(privCfg.issues.errors, []);
  });
});

test("ApiServer /api/v1/health reports cloud-only and cloud-auto site status when cloud-site catalog is active", async () => {
  const dir = tmpDir();
  const cfg = loadConfig({ file: path.join(dir, "none.yaml"), logger: quietLogger() });
  cfg.server.port = 0;
  cfg.assets.cloudOnly = true;
  cfg.paths.site = "";
  cfg.paths.siteFormat = "";

  const queue = new TaskQueue({ concurrency: 1, maxSize: 4, logger: quietLogger() });
  const api = new ApiServer({
    config: cfg,
    queue,
    pipeline: null,
    catalog: { dir: path.join(dir, "cloud-site") },
    llm: null,
    logger: quietLogger(),
  });
  try {
    const addr = await api.listen();
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/v1/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.success, true);
    assert.deepEqual(body.site, { configured: true, kind: "cloud-only" });
    assert.equal(body.llm.personas, 29);
  } finally {
    await api.close();
    await queue.close();
  }
});

test("scripts/init-config.mjs interactive wizard handles piped stdin cleanly and rejects premature EOF", () => {
  const dir = tmpDir();
  const outConfig = path.join(dir, "config.yaml");
  const outEnv = path.join(dir, ".env");
  const scriptPath = path.join(ROOT, "scripts", "init-config.mjs");

  const answers = [
    "https://llm.local.test/v1",
    "gemini-test",
    "sk-piped-secret",
    "hybrid",
    "intel",
    "low",
    "best",
    "30",
    "irodori",
    "http://127.0.0.1:8088",
    "true",
    "0.55",
    "bearer-piped-secret",
    "",
  ].join("\n");

  const okRun = spawnSync(process.execPath, [
    scriptPath, "--out-config", outConfig, "--out-env", outEnv,
  ], { input: answers, encoding: "utf8" });
  assert.equal(okRun.status, 0, okRun.stderr);
  assert.ok(fs.existsSync(outConfig));
  assert.ok(fs.existsSync(outEnv));
  assert.ok(okRun.stdout.includes("preset=standard"), "low memory profile should report effective standard preset");
  const yamlText = fs.readFileSync(outConfig, "utf8");
  const envText = fs.readFileSync(outEnv, "utf8");
  assert.ok(!yamlText.includes("sk-piped-secret"));
  assert.ok(envText.includes("OURNOTES_LLM_API_KEY=sk-piped-secret"));
  assert.ok(envText.includes("OURNOTES_API_KEY=bearer-piped-secret"));
  assert.ok(envText.includes("OURNOTES_ALLOW_PRIVATE_SERVICE_ENDPOINTS=true"));

  const loaded = loadConfig({ file: outConfig, logger: quietLogger() });
  assert.deepEqual(loaded.issues.errors, []);
  assert.equal(loaded.llm.pipeline, "hybrid");
  assert.equal(loaded.bgm.volume, 0.55);

  // Premature EOF must fail non-zero rather than exiting 0 silently
  const eofRun = spawnSync(process.execPath, [
    scriptPath, "--out-config", path.join(dir, "eof.yaml"), "--out-env", path.join(dir, "eof.env"),
  ], { input: "https://llm.local.test/v1\n", encoding: "utf8" });
  assert.notEqual(eofRun.status, 0);
  assert.ok(!fs.existsSync(path.join(dir, "eof.yaml")));
});

test("story.personaDirs defaults to built-in personas when omitted, respects blank env, and ships in config.example.yaml", async () => {
  const missingFile = path.join(tmpDir(), "none.yaml");
  const builtinDir = path.resolve(ROOT, "personas");

  await withEnv({ OURNOTES_STORY_PERSONA_DIRS: undefined }, () => {
    const defaultCfg = loadConfig({ file: missingFile, logger: quietLogger() });
    assert.deepEqual(defaultCfg.story.personaDirs, [builtinDir]);
    assert.equal(defaultCfg.story.personas.length, 29);
  });

  // Blank env var does not clobber built-in default
  await withEnv({ OURNOTES_STORY_PERSONA_DIRS: "   " }, () => {
    const blankEnvCfg = loadConfig({ file: missingFile, logger: quietLogger() });
    assert.deepEqual(blankEnvCfg.story.personaDirs, [builtinDir]);
    assert.equal(blankEnvCfg.story.personas.length, 29);
  });

  // Explicit env opt-out via "none" clears personaDirs
  await withEnv({ OURNOTES_STORY_PERSONA_DIRS: "none" }, () => {
    const optOutCfg = loadConfig({ file: missingFile, logger: quietLogger() });
    assert.deepEqual(optOutCfg.story.personaDirs, []);
    assert.equal(optOutCfg.story.personas.length, 0);
  });

  // config.example.yaml loads cleanly with built-in personas
  await withEnv({ OURNOTES_STORY_PERSONA_DIRS: undefined }, () => {
    const exCfg = loadConfig({ file: path.join(ROOT, "config.example.yaml"), logger: quietLogger() });
    assert.deepEqual(exCfg.issues.errors, []);
    assert.deepEqual(exCfg.story.personaDirs, [builtinDir]);
    assert.equal(exCfg.story.personas.length, 29);
  });

  // YAML null (`personaDirs:` with no items) falls back to built-in personas cleanly with zero errors
  const nullFile = path.join(tmpDir(), "null-persona.yaml");
  fs.writeFileSync(nullFile, "security: { allowPrivateServiceEndpoints: true }\nstory:\n  personaDirs:\n");
  await withEnv({ OURNOTES_STORY_PERSONA_DIRS: undefined }, () => {
    const nullCfg = loadConfig({ file: nullFile, logger: quietLogger() });
    assert.deepEqual(nullCfg.issues.errors, []);
    assert.deepEqual(nullCfg.story.personaDirs, [builtinDir]);
    assert.equal(nullCfg.story.personas.length, 29);
  });

  // Non-string items in personaDirs report validation errors instead of resolving "[object Object]",
  // and duplicate entries are deduplicated
  const badItemsFile = path.join(tmpDir(), "bad-items.yaml");
  fs.writeFileSync(badItemsFile, "security: { allowPrivateServiceEndpoints: true }\nstory:\n  personaDirs: [123, {}, null, personas, ./personas]\n");
  await withEnv({ OURNOTES_STORY_PERSONA_DIRS: undefined }, () => {
    const badCfg = loadConfig({ file: badItemsFile, logger: quietLogger() });
    assert.deepEqual(badCfg.story.personaDirs, [builtinDir]);
    assert.equal(badCfg.story.personas.length, 29);
    const paths = badCfg.issues.errors.map((e) => e.path);
    assert.ok(paths.includes("story.personaDirs[0]"));
    assert.ok(paths.includes("story.personaDirs[1]"));
    assert.ok(paths.includes("story.personaDirs[2]"));
  });

  // Mixed valid + missing personaDirs warns in runDoctor so broken custom overrides are never hidden
  const mixedFile = path.join(tmpDir(), "mixed-persona.yaml");
  fs.writeFileSync(mixedFile, "security: { allowPrivateServiceEndpoints: true }\nstory:\n  personaDirs: [personas, does-not-exist-custom]\n");
  await withEnv({ OURNOTES_STORY_PERSONA_DIRS: undefined }, () => {
    const mixedCfg = loadConfig({ file: mixedFile, logger: quietLogger() });
    assert.equal(mixedCfg.story.personas.length, 29);
    const report = runDoctor(mixedCfg, { logger: quietLogger() });
    assert.equal(report.checks.personas.ok, true);
    assert.ok(
      report.warnings.some((w) => w.path === "story.personaDirs" && w.message.includes("does-not-exist-custom")),
      `expected missing personaDirs warning in doctor report, got: ${JSON.stringify(report.warnings)}`,
    );
  });
});
