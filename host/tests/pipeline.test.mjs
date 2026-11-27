import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { Pipeline } from "../pipeline.js";
import { VoiceBook } from "../tts/tts.js";
import { quietLogger, sineWav, tmpDir } from "./helpers.mjs";

const CATALOG = {
  manifest: "stories/1.json", language: "zh-Hans", languages: ["zh-Hans"],
  stages: [{ id: "stage_a", caption: "教室" }], music: [],
  models: [{ id: "m_a", name: "灯", character: "tomori", group: "g", motions: ["mtn_idle01_C"],
             expressions: ["exp_idle01"], defaultMotion: "mtn_idle01_C", defaultExpression: "exp_idle01" }],
};

const SCRIPT = {
  format: "ournotes.story-script/1", base: "stories/1.json", language: "zh-Hans", title: "T",
  cast: { a: { model: "m_a", name: "灯" } },
  beats: [{ scene: "stage_a", positions: { a: "center" } }, { say: "a", text: "你好。" }],
};

const configFor = (output) => ({
  paths: { output, cache: output },
  story: { maxLines: 120, font: "sans", title: "" },
  tts: { enabled: false, concurrency: 1, textLang: "zh", promptLang: "ja", translateForTts: false, voices: [] },
  llm: { repairRounds: 0, pipeline: "single" },
  video: { width: 640, height: 360 },
});

const stubCatalog = () => ({
  async catalog() { return CATALOG; },
  async compose(script, { extraEpisode }) {
    const compiled = {
      story: { format: 1, parts: { sounds: {}, models: {}, assets: {} } },
      episode: {
        sounds: {}, cuesheets: {},
        commands: (script.beats || []).map((b, i) => (b && b.say
          ? { i, cmd: "Talk", AdvTextID: `custom_line_${i}`, TargetName: b.say }
          : null)).filter(Boolean),
      },
      lines: [],
    };
    extraEpisode?.(compiled);
    return { manifest: { schema: "nnnotes.product/1", files: {}, parts: compiled.story.parts }, assets: new Map(), compiled,
             language: "zh-Hans", warnings: [] };
  },
});

test("a supplied script is compiled, rendered and recorded", async () => {
  const output = tmpDir();
  let captured = null;
  const renderer = {
    async render({ story }) {
      captured = story;
      const file = path.join(output, "task-test.mp4");
      fs.writeFileSync(file, "video");
      return { output: file, report: { frames: 90, seconds: 1 }, duration: 3, audio: null, pageErrors: [] };
    },
  };
  const pipeline = new Pipeline({ config: configFor(output), catalog: stubCatalog(), llm: null, tts: null,
                                  renderer, logger: quietLogger() });
  const result = await pipeline.run({ script: SCRIPT }, { signal: null, jobId: "task-test", progress: () => {} });
  assert.equal(result.success, true);
  assert.equal(result.duration, 3);
  assert.equal(result.frameCount, 90);
  assert.equal(result.tts.voiced, 0);
  assert.ok(fs.existsSync(result.storyPath));
  const saved = JSON.parse(fs.readFileSync(result.storyPath, "utf8"));
  assert.equal(saved.script.title, "T");
  assert.ok(captured.manifest);
  assert.ok(captured.files instanceof Map);
  assert.equal(captured.language, "zh-Hans");
});

test("TTS voices become a sound product and VoiceIDs before rendering", async () => {
  const output = tmpDir();
  const wav = path.join(output, "line.wav");
  sineWav(wav, { seconds: 1 });
  let captured = null;
  const pipeline = new Pipeline({
    config: { ...configFor(output), tts: { enabled: true, concurrency: 1, textLang: "zh", promptLang: "ja",
                                          translateForTts: false, voices: [] } },
    catalog: stubCatalog(), llm: null,
    tts: {
      client: { async synthesize() { const b = fs.readFileSync(wav); return { file: wav, sampleRate: 48000,
        samples: 48000, channels: 1, bytes: b.length }; } },
      voiceBook: new VoiceBook({ voices: [], defaultVoice: { refAudioPath: "/ref.wav" }, promptLang: "ja" }),
    },
    renderer: {
      async render({ story }) {
        captured = story;
        const file = path.join(output, "task-tts.mp4");
        fs.writeFileSync(file, "video");
        return { output: file, report: { frames: 90, seconds: 1 }, duration: 3, audio: null, pageErrors: [] };
      },
    },
    logger: quietLogger(),
  });
  const result = await pipeline.run({ script: SCRIPT }, { signal: null, jobId: "task-tts", progress: () => {} });
  assert.equal(result.tts.voiced, 1);
  assert.equal(captured.manifest.parts.sounds.ournotes_tts, "cuesheets/ournotes_tts.json");
  assert.ok(captured.files.has("cuesheets/ournotes_tts.json"));
  const story = JSON.parse(fs.readFileSync(path.join(output, "task-tts.story.json"), "utf8"));
  assert.equal(story.tts.voiced, 1);
});

test("an invalid supplied script is rejected before rendering", async () => {
  const output = tmpDir();
  let rendered = false;
  const pipeline = new Pipeline({
    config: configFor(output), catalog: stubCatalog(), llm: null, tts: null,
    renderer: { async render() { rendered = true; return {}; } }, logger: quietLogger(),
  });
  await assert.rejects(
    () => pipeline.run({ script: { ...SCRIPT, beats: [{ say: "a", text: "x" }] } },
                       { signal: null, jobId: "bad", progress: () => {} }),
    (e) => e.status === 400 && e.code === "invalid_script");
  assert.equal(rendered, false);
});

test("a prompt without a configured LLM is refused with 503", async () => {
  const output = tmpDir();
  const pipeline = new Pipeline({
    config: configFor(output), catalog: stubCatalog(), llm: null, tts: null,
    renderer: { async render() { throw new Error("must not render"); } }, logger: quietLogger(),
  });
  await assert.rejects(
    () => pipeline.run({ prompt: "写点东西" }, { signal: null, jobId: "no-llm", progress: () => {} }),
    (e) => e.status === 503 && e.code === "llm_missing");
});

test("maxLines below two or non-integer is rejected before generation", async () => {
  const output = tmpDir();
  let calls = 0;
  const llm = { available: true, async json() { calls++; return { content: JSON.stringify(SCRIPT) }; } };
  const pipeline = new Pipeline({
    config: configFor(output), catalog: stubCatalog(), llm, tts: null,
    renderer: { async render() { throw new Error("must not render"); } }, logger: quietLogger(),
  });
  const badCap = (e) => e.status === 400 && e.code === "bad_request" &&
    /maxLines/.test(e.message) && /at least 2/.test(e.message);
  for (const maxLines of [1, 2.5]) {
    await assert.rejects(() => pipeline.generateScriptOnly({ prompt: "写一场对话", maxLines }), badCap);
    await assert.rejects(
      () => pipeline.run({ prompt: "写一场对话", maxLines }, { signal: null, jobId: "bad-max", progress: () => {} }),
      badCap);
  }
  assert.equal(calls, 0, "neither path reaches the LLM");
});

test("an AI job persists diagnostics without changing the public result fields", async () => {
  const output = tmpDir();
  const doc = { ...SCRIPT, beats: [...SCRIPT.beats, { say: "a", text: "今天也练习吧。" }] };
  const llm = { available: true, async json() { return { content: JSON.stringify(doc) }; } };
  const renderer = {
    async render() {
      const file = path.join(output, "task-ai.mp4");
      fs.writeFileSync(file, "video");
      return { output: file, report: { frames: 90, seconds: 1 }, duration: 3, audio: null, pageErrors: [] };
    },
  };
  const pipeline = new Pipeline({ config: configFor(output), catalog: stubCatalog(), llm, tts: null,
                                  renderer, logger: quietLogger() });
  const result = await pipeline.run({ prompt: "写一场对话" }, { signal: null, jobId: "task-ai", progress: () => {} });
  assert.equal(result.success, true);
  assert.deepEqual(result.diagnostics, { stages: null, plan: null, dialogue: null, usage: null });
  assert.equal(result.story.title, "T");
  const saved = JSON.parse(fs.readFileSync(result.storyPath, "utf8"));
  assert.deepEqual(saved.diagnostics, result.diagnostics);
  assert.equal(saved.script.title, "T");
  assert.equal(saved.tts.voiced, 0);
});

test("the AI stage can return a script without rendering", async () => {
  const output = tmpDir();
  const doc = { ...SCRIPT, beats: [...SCRIPT.beats, { narrate: "安静的夜晚。" }] };
  const llm = {
    available: true,
    async json() { return { content: JSON.stringify(doc) }; },
  };
  const pipeline = new Pipeline({
    config: configFor(output), catalog: stubCatalog(), llm, tts: null,
    renderer: { async render() { throw new Error("must not render"); } }, logger: quietLogger(),
  });
  const out = await pipeline.generateScriptOnly({ prompt: "写一场对话" });
  assert.equal(out.ok, true);
  assert.equal(out.script.cast.a.model, "m_a");
  assert.equal(out.script.beats.length, 3);
});

test("history and pipeline request fields are validated before the LLM is called", async () => {
  const output = tmpDir();
  let calls = 0;
  const llm = { available: true, async json() { calls++; return { content: JSON.stringify(SCRIPT) }; } };
  const pipeline = new Pipeline({
    config: configFor(output), catalog: stubCatalog(), llm, tts: null,
    renderer: { async render() { throw new Error("must not render"); } }, logger: quietLogger(),
  });
  const badHistory = (e) => e.status === 400 && e.code === "bad_request" && /history/.test(e.message);
  await assert.rejects(() => pipeline.generateScriptOnly({ prompt: "写一场对话", history: "nope" }), badHistory);
  await assert.rejects(
    () => pipeline.generateScriptOnly({ prompt: "写一场对话", history: [{ role: "user" }] }), badHistory);
  await assert.rejects(
    () => pipeline.generateScriptOnly({ prompt: "写一场对话", pipeline: "auto" }),
    (e) => e.status === 400 && /pipeline/.test(e.message));
  assert.equal(calls, 0);
});

test("pipeline accepts hybrid and forwards directorReview and maxToolTurns to generateScript", async () => {
  const output = tmpDir();
  const seenLabels = [];
  let sawDirectorReview = false;
  const llm = {
    available: true,
    async chat(_msgs, opts) {
      seenLabels.push(opts?.label || "chat");
      return { content: JSON.stringify({ researchBrief: "核实完成。" }), toolCalls: [] };
    },
    async json(_msgs, opts) {
      seenLabels.push(opts?.label || "json");
      if (opts?.label === "cast") {
        return { content: JSON.stringify({ title: "测试", event: "聊天", cast: [{ id: "a", model: "m_a", name: "角色甲" }] }) };
      }
      if (opts?.label === "dialogue") {
        return {
          content: JSON.stringify({
            title: "测试",
            turns: [{ speaker: "a", lines: ["今天天气不错。", "走吧。"] }],
          }),
        };
      }
      if (opts?.label === "storyboard") {
        return {
          content: JSON.stringify({
            beats: [
              { scene: "stage_a", positions: { a: "center" } },
              { line: "l1", motion: "mtn_idle01_C", expression: "exp_idle01" },
              { line: "l2", motion: "mtn_idle01_C", expression: "exp_idle01" },
            ],
          }),
        };
      }
      if (opts?.label === "director-review") {
        sawDirectorReview = true;
        return { content: JSON.stringify({ passed: true, score: 92, summary: "ok", issues: [], patches: [] }) };
      }
      return { content: "{}" };
    },
  };
  const cfg = configFor(output);
  cfg.llm = { ...cfg.llm, pipeline: "staged", voiceDirection: false, polishDialogue: false, directorReview: false };
  cfg.story = { ...cfg.story, targetMinutes: 0.3 };
  const pipeline = new Pipeline({
    config: cfg, catalog: stubCatalog(), llm, tts: null,
    renderer: { async render() { throw new Error("must not render"); } }, logger: quietLogger(),
  });
  const out = await pipeline.generateScriptOnly({
    prompt: "写一场对话",
    pipeline: "hybrid",
    directorReview: true,
    maxToolTurns: 2,
    maxLines: 4,
  });
  assert.equal(out.ok, true);
  assert.equal(out.agentMode, "native");
  assert.equal(sawDirectorReview, true, "request.directorReview=true must be forwarded through Pipeline");
  assert.ok(seenLabels.includes("hybrid-explore"));
});

test("chat mode clamps the target length and puts the history into the story prompt", async () => {
  const output = tmpDir();
  const prompts = [];
  const doc = { ...SCRIPT, beats: [...SCRIPT.beats, { say: "a", text: "今天也练习吧。" }] };
  const llm = { available: true, async json(messages) {
    prompts.push(messages.map((m) => m.content).join("\n"));
    return { content: JSON.stringify(doc) };
  } };
  const pipeline = new Pipeline({
    config: configFor(output), catalog: stubCatalog(), llm, tts: null,
    renderer: { async render() { throw new Error("must not render"); } }, logger: quietLogger(),
  });
  const out = await pipeline.generateScriptOnly({
    prompt: "在吗？", mode: "chat", targetMinutes: 8, maxLines: 2,
    history: [{ role: "用户", content: "昨天练到很晚" }],
  });
  assert.equal(out.ok, true);
  assert.equal(prompts.length, 1, "one open model needs no quick-cast call");
  assert.match(prompts[0], /写一小段约 1\.5 分钟/);
  assert.match(prompts[0], /昨天练到很晚/);
  assert.match(prompts[0], /即时对话回复/);
});

test("site index writes are serialized across concurrent jobs", async () => {
  const output = tmpDir();
  const pipeline = new Pipeline({
    config: configFor(output), catalog: null, llm: null, tts: null, renderer: null, logger: quietLogger(),
  });
  const order = [];
  const step = (name, ms) => async () => {
    order.push(`${name}:start`);
    await new Promise((resolve) => setTimeout(resolve, ms));
    order.push(`${name}:end`);
    return name;
  };
  const first = pipeline._withSiteWrite(step("a", 20));
  const second = pipeline._withSiteWrite(step("b", 1));
  assert.deepEqual(await Promise.all([first, second]), ["a", "b"]);
  assert.deepEqual(order, ["a:start", "a:end", "b:start", "b:end"]);
});

test("site-format pipeline validates maxLines >= 2, runs materializeAssets outside _withSiteWrite, and does not pollute stories.json", async () => {
  const output = tmpDir();
  const siteDir = tmpDir("ournotes-site-nopollute-");
  fs.mkdirSync(path.join(siteDir, "stories"), { recursive: true });
  fs.mkdirSync(path.join(siteDir, "models"), { recursive: true });
  const zlib = await import("node:zlib");
  const crypto = await import("node:crypto");
  const putGz = (data) => {
    const bytes = Buffer.from(JSON.stringify(data));
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    const gz = zlib.gzipSync(bytes);
    fs.mkdirSync(path.join(siteDir, "assets"), { recursive: true });
    const rel = `assets/${sha}.json.gz`;
    fs.writeFileSync(path.join(siteDir, rel), gz);
    return { asset: rel, size: bytes.length, stored: gz.length };
  };
  const sceneE = putGz({ stages: { "adv_bkg_stage_000010": { nodes: [] } } });
  const storyE = putGz({ models: { tomori: "adv_live2d_tomori_001_live_01" } });
  const epE = putGz({ advId: 100, commands: [{ cmd: "Stage", TargetAssetName: "adv_bkg_stage_000010" }], text: {}, sounds: {}, cuesheets: {} });
  const fontsE = putGz({ texts: {}, textures: {}, materials: {}, materialKeywords: {} });
  const uiE = putGz({ transitions: {}, textures: {} });
  fs.writeFileSync(path.join(siteDir, "stories", "100.json"), JSON.stringify({
    format: "ournotes.story-manifest/2", advId: 100, language: "ja",
    files: { "scene.json": sceneE, "story.json": storyE, "episode.json": epE },
    languages: { ja: { files: { "ui/fonts.json": fontsE, "ui/ui.json": uiE } } },
  }));
  const initialIndex = JSON.stringify({
    format: "ournotes.stories/1",
    stories: [{ id: "100", advId: 100, manifest: "stories/100.json", languages: ["ja"], titles: { ja: "Base" } }],
  });
  fs.writeFileSync(path.join(siteDir, "stories.json"), initialIndex);
  const modelPrefab = putGz({ nodes: [{ components: [{ class: "Live2DCharacter", _motionList: ["idle01_C"], _expressionList: ["idle01"], DefaultMotionName: "idle01_C", DefaultExpressionName: "idle01" }] }] });
  fs.writeFileSync(path.join(siteDir, "models", "adv_live2d_tomori_001_live_01.json"), JSON.stringify({
    key: "tomori", files: { "tomori.prefab.json": modelPrefab },
  }));

  let materializeEntered = false;
  let siteWriteRanDuringMaterialize = false;
  let releaseMaterialize;
  const materializeGate = new Promise((r) => { releaseMaterialize = r; });

  const siteCatalog = {
    kind: "site-format",
    dir: siteDir,
    async catalog() {
      return {
        manifest: "stories/100.json", language: "ja", languages: ["ja"],
        stages: [{ id: "adv_bkg_stage_000010", caption: "" }], music: [], sounds: [],
        models: [{ id: "adv_live2d_tomori_001_live_01", name: "高松灯", character: "高松灯", key: "tomori",
                   motions: ["idle01_C"], expressions: ["idle01"], defaultMotion: "idle01_C", defaultExpression: "idle01", actionsKnown: true }],
      };
    },
    async materializeAssets() {
      materializeEntered = true;
      await materializeGate;
    },
  };
  const pipeline = new Pipeline({
    config: configFor(output),
    catalog: siteCatalog,
    llm: null, tts: null,
    renderer: {
      async render({ story }) {
        assert.ok(story.manifest && story.manifestPath);
        const file = path.join(output, "site-job.mp4");
        fs.writeFileSync(file, "video");
        return { output: file, report: { frames: 30, ended: true, seconds: 1 }, duration: 1, audio: null, pageErrors: [] };
      },
    },
    logger: quietLogger(),
  });

  await assert.rejects(
    () => pipeline.run({ prompt: "hi", maxLines: 1 }, { signal: null, jobId: "bad-site-max", progress: () => {} }),
    (e) => e.status === 400 && e.code === "bad_request" && /at least 2/.test(e.message));

  const siteScript = {
    format: "ournotes.story-script/1", base: "stories/100.json", language: "ja", title: "NoPollute",
    cast: { a: { model: "adv_live2d_tomori_001_live_01", name: "高松灯" } },
    beats: [{ scene: "adv_bkg_stage_000010", positions: { a: "center" } }, { say: "a", text: "こんにちは。" }],
  };
  const jobPromise = pipeline.run({ script: siteScript, tts: false }, { signal: null, jobId: "site-job", progress: () => {} });
  let earlyErr = null;
  jobPromise.catch((e) => { earlyErr = e; });
  while (!materializeEntered && !earlyErr) await new Promise((r) => setTimeout(r, 5));
  if (earlyErr) throw earlyErr;
  try {
    await pipeline._withSiteWrite(async () => { siteWriteRanDuringMaterialize = true; });
    assert.equal(siteWriteRanDuringMaterialize, true, "materializeAssets must not hold _withSiteWrite lock");
  } finally {
    releaseMaterialize();
  }
  const res = await jobPromise;
  assert.equal(res.success, true);
  assert.equal(fs.readFileSync(path.join(siteDir, "stories.json"), "utf8"), initialIndex, "stories.json must remain unpolluted");
  assert.deepEqual(fs.readdirSync(path.join(siteDir, "stories")), ["100.json"], "ephemeral manifest not left in stories/");
});

const makeMiniSiteFixture = async (prefix) => {
  const siteDir = tmpDir(prefix);
  fs.mkdirSync(path.join(siteDir, "stories"), { recursive: true });
  fs.mkdirSync(path.join(siteDir, "models"), { recursive: true });
  fs.mkdirSync(path.join(siteDir, "assets"), { recursive: true });
  const zlib = await import("node:zlib");
  const crypto = await import("node:crypto");
  const putGz = (data) => {
    const bytes = Buffer.from(JSON.stringify(data));
    const sha = crypto.createHash("sha256").update(bytes).digest("hex");
    const gz = zlib.gzipSync(bytes);
    const rel = `assets/${sha}.json.gz`;
    fs.writeFileSync(path.join(siteDir, rel), gz);
    return { asset: rel, size: bytes.length, stored: gz.length };
  };
  const sceneE = putGz({ stages: { adv_bkg_stage_000010: { nodes: [] } } });
  const storyE = putGz({ models: { tomori: "adv_live2d_tomori_001_live_01" } });
  const epE = putGz({ advId: 100, commands: [{ cmd: "Stage", TargetAssetName: "adv_bkg_stage_000010" }], text: {}, sounds: {}, cuesheets: {} });
  const fontsE = putGz({ texts: {}, textures: {}, materials: {}, materialKeywords: {} });
  const uiE = putGz({ transitions: {}, textures: {} });
  fs.writeFileSync(path.join(siteDir, "stories", "100.json"), JSON.stringify({
    format: "ournotes.story-manifest/2", advId: 100, language: "ja",
    files: { "scene.json": sceneE, "story.json": storyE, "episode.json": epE },
    languages: { ja: { files: { "ui/fonts.json": fontsE, "ui/ui.json": uiE } } },
  }));
  const modelPrefab = putGz({
    nodes: [{ components: [{ class: "Live2DCharacter", _motionList: ["idle01_C"], _expressionList: ["idle01"],
      DefaultMotionName: "idle01_C", DefaultExpressionName: "idle01" }] }],
  });
  fs.writeFileSync(path.join(siteDir, "models", "adv_live2d_tomori_001_live_01.json"), JSON.stringify({
    key: "tomori", files: { "tomori.prefab.json": modelPrefab },
  }));
  return siteDir;
};

test("site-format pipeline overlaps TTS, materializeAssets and renderer.warm", async () => {
  const output = tmpDir();
  const siteDir = await makeMiniSiteFixture("ournotes-site-overlap-");
  const wav = path.join(output, "voice.wav");
  sineWav(wav, { seconds: 1 });
  const order = [];
  let releaseTts;
  const ttsGate = new Promise((r) => { releaseTts = r; });
  let warmCount = 0;
  let warmDisposed = 0;
  let warmSeenInRender = null;
  let matSeenSignal = null;

  const pipeline = new Pipeline({
    config: { ...configFor(output), tts: { ...configFor(output).tts, enabled: true } },
    catalog: {
      kind: "site-format",
      dir: siteDir,
      async catalog() {
        return {
          manifest: "stories/100.json", language: "ja", languages: ["ja"],
          stages: [{ id: "adv_bkg_stage_000010", caption: "" }], music: [], sounds: [],
          models: [{ id: "adv_live2d_tomori_001_live_01", name: "高松灯", character: "高松灯", key: "tomori",
                     motions: ["idle01_C"], expressions: ["idle01"], defaultMotion: "idle01_C", defaultExpression: "idle01", actionsKnown: true }],
        };
      },
      async materializeAssets({ signal }) {
        matSeenSignal = signal;
        order.push("materialize:start");
        await new Promise((r) => setTimeout(r, 15));
        order.push("materialize:end");
      },
    },
    llm: null,
    tts: {
      voiceBook: new VoiceBook({ voices: [{ name: "高松灯", refAudioPath: wav }], promptLang: "ja" }),
      client: {
        async synthesize() {
          order.push("tts:start");
          await ttsGate;
          order.push("tts:end");
          return { file: wav, sampleRate: 48000, samples: 48000, channels: 1 };
        },
      },
    },
    renderer: {
      warm({ site, siteEngine }) {
        warmCount++;
        order.push(`warm:${siteEngine}:${site === siteDir}`);
        return {
          key: "mock-warm",
          async dispose() { warmDisposed++; },
        };
      },
      async render({ warm }) {
        warmSeenInRender = warm;
        const file = path.join(output, "overlap.mp4");
        fs.writeFileSync(file, "video");
        return { output: file, duration: 1, report: { frames: 30, ended: true, captureMode: "webcodecs", seconds: 0.2 }, pageErrors: [] };
      },
    },
    logger: quietLogger(),
  });

  const script = {
    format: "ournotes.story-script/1", base: "stories/100.json", language: "ja", title: "Overlap",
    cast: { a: { model: "adv_live2d_tomori_001_live_01", name: "高松灯" } },
    beats: [{ scene: "adv_bkg_stage_000010", positions: { a: "center" } }, { say: "a", text: "こんにちは。" }],
  };
  const jobPromise = pipeline.run({ script, tts: true }, { signal: null, jobId: "overlap-job", progress: () => {} });
  while (!order.includes("materialize:end") || !order.includes("tts:start")) {
    await new Promise((r) => setTimeout(r, 5));
  }
  assert.ok(order.includes("warm:true:true"), "warm started alongside TTS and materialize");
  assert.equal(order.includes("tts:end"), false, "materializeAssets finished while TTS was still running");
  releaseTts();
  const res = await jobPromise;
  assert.equal(res.success, true);
  assert.equal(warmCount, 1);
  assert.equal(warmDisposed, 1, "warm handle is disposed in finally");
  assert.equal(warmSeenInRender?.key, "mock-warm");
  assert.ok(matSeenSignal instanceof AbortSignal);
});

test("site-format pipeline aborts sibling materializeAssets and disposes warm when TTS fails or signal aborts", async () => {
  const output = tmpDir();
  const siteDir = await makeMiniSiteFixture("ournotes-site-abort-");
  const wav = path.join(output, "voice.wav");
  sineWav(wav, { seconds: 1 });
  let matAborted = false;
  let warmDisposed = 0;
  let renderCalled = false;

  const pipeline = new Pipeline({
    config: { ...configFor(output), tts: { ...configFor(output).tts, enabled: true, required: true } },
    catalog: {
      kind: "site-format",
      dir: siteDir,
      async catalog() {
        return {
          manifest: "stories/100.json", language: "ja", languages: ["ja"],
          stages: [{ id: "adv_bkg_stage_000010", caption: "" }], music: [], sounds: [],
          models: [{ id: "adv_live2d_tomori_001_live_01", name: "高松灯", character: "高松灯", key: "tomori",
                     motions: ["idle01_C"], expressions: ["idle01"], defaultMotion: "idle01_C", defaultExpression: "idle01", actionsKnown: true }],
        };
      },
      materializeAssets({ signal }) {
        return new Promise((_resolve, reject) => {
          if (signal?.aborted) { matAborted = true; return reject(new Error("aborted")); }
          signal?.addEventListener("abort", () => { matAborted = true; reject(new Error("aborted")); }, { once: true });
        });
      },
    },
    llm: null,
    tts: {
      voiceBook: new VoiceBook({ voices: [{ name: "高松灯", refAudioPath: wav }], promptLang: "ja" }),
      client: {
        async synthesize() {
          await new Promise((r) => setTimeout(r, 15));
          throw new Error("tts service down");
        },
      },
    },
    renderer: {
      warm() {
        return { key: "mock", async dispose() { warmDisposed++; } };
      },
      async render() {
        renderCalled = true;
        return {};
      },
    },
    logger: quietLogger(),
  });

  const script = {
    format: "ournotes.story-script/1", base: "stories/100.json", language: "ja", title: "Abort",
    cast: { a: { model: "adv_live2d_tomori_001_live_01", name: "高松灯" } },
    beats: [{ scene: "adv_bkg_stage_000010", positions: { a: "center" } }, { say: "a", text: "こんにちは。" }],
  };
  await assert.rejects(() => pipeline.run({ script, tts: true }, { signal: null, jobId: "abort-job", progress: () => {} }),
    /tts service down/);
  assert.equal(matAborted, true, "sibling materializeAssets receives abort when TTS fails");
  assert.equal(warmDisposed, 1, "warm handle is disposed on failure");
  assert.equal(renderCalled, false);
});

