import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { BENCH_STORIES, extractEpisodeMetadata } from "./bench-corpus.mjs";
import {
  analyzeEpisodeDirecting, compareStoryPair, extractShortRestorationPrompt,
  extractTopicKeywords, loadNonPjskPersonas, scaleStoryBudget,
} from "./official-bench.mjs";

const makeTempDir = () => fs.mkdtempSync(path.join(os.tmpdir(), "ournotes-bench-test-"));

const sampleOfficialEpisode = () => ({
  commands: [
    { i: 0, cmd: "Stage", TargetAssetName: "adv_bkg_stage_000100" },
    { i: 1, cmd: "Location", AdvTextID: "loc1" },
    { i: 2, cmd: "Bgm", BgmID: 1 },
    { i: 3, cmd: "In", TargetName: "adv_live2d_tomori_001_school_winter_hs_1st", PositionType: 3 },
    { i: 4, cmd: "Focus", CameraDistance: 2, PositionType: 5 },
    { i: 5, cmd: "Motion", TargetName: "adv_live2d_tomori_001_school_winter_hs_1st", MotionName: "mtn_thinking01_L", ExpressionName: "exp_idle01" },
    { i: 6, cmd: "Talk", TargetName: "adv_live2d_tomori_001_school_winter_hs_1st", AdvTextID: "t1" },
    { i: 7, cmd: "In", TargetName: "adv_live2d_anon_002_school_winter_hs_1st", PositionType: 7 },
    { i: 8, cmd: "Motion", TargetName: "adv_live2d_anon_002_school_winter_hs_1st", MotionName: "mtn_smile01_R", ExpressionName: "exp_smile01" },
    { i: 9, cmd: "LookTarget", TargetName: "adv_live2d_anon_002_school_winter_hs_1st", PositionType: 3 },
    { i: 10, cmd: "Talk", TargetName: "adv_live2d_anon_002_school_winter_hs_1st", AdvTextID: "t2" },
    { i: 11, cmd: "Focus", CameraDistance: 4, PositionType: 3 },
    { i: 12, cmd: "Zoom", Parameter1: 1.08, Duration: 3.5 },
    { i: 13, cmd: "Motion", TargetName: "adv_live2d_tomori_001_school_winter_hs_1st", MotionName: "mtn_nod01_L", ExpressionName: "exp_shy01" },
    { i: 14, cmd: "Se", SeID: 2 },
    { i: 15, cmd: "Talk", TargetName: "adv_live2d_tomori_001_school_winter_hs_1st", AdvTextID: "t3" },
    { i: 16, cmd: "Focus", CameraDistance: 2, PositionType: 5 },
    { i: 17, cmd: "Motion", TargetName: "adv_live2d_anon_002_school_winter_hs_1st", MotionName: "mtn_kime01_R", ExpressionName: "exp_smile02" },
    { i: 18, cmd: "Talk", TargetName: "adv_live2d_anon_002_school_winter_hs_1st", AdvTextID: "t4" },
  ],
  text: {
    loc1: { simplifiedChinese: "羽丘天文部活动室" },
    t1: { simplifiedChinese: "那个……星象仪的说明书，好像不见了……" },
    t2: { simplifiedChinese: "诶？刚才不是还放在企鹅创可贴盒子旁边吗！\n我们再一起找找看吧！" },
    t3: { simplifiedChinese: "……嗯。找到说明书了，谢谢小爱音。" },
    t4: { simplifiedChinese: "小事一桩啦！\n明天放学后我们再一起看星象仪吧！" },
  },
  sounds: {
    1: { _cueName: "sound_bgm_adv_the_tender_light" },
    2: { _cueName: "sound_se_adv_paper_rustle" },
  },
  cuesheets: {},
  videos: {},
  resources: [],
  commandCount: 19,
});

const sampleManifest = () => ({
  advId: 10459,
  story: { titles: { "zh-Hans": "灯&爱音 1" } },
  models: {
    adv_live2d_tomori_001_school_winter_hs_1st: "models/tomori.json",
    adv_live2d_anon_002_school_winter_hs_1st: "models/anon.json",
  },
});

test("BENCH_STORIES spans all 5 non-PJSK bands with 15 official stories", () => {
  assert.equal(BENCH_STORIES.length, 15);
  const bands = new Set(BENCH_STORIES.map((s) => s.band));
  assert.deepEqual([...bands].sort(), ["Ave Mujica", "MyGO!!!!!", "家团", "梦限大", "茉团"].sort());
});

test("loadNonPjskPersonas loads non-PJSK sheets and excludes PJSK", () => {
  const tmp = makeTempDir();
  try {
    fs.mkdirSync(path.join(tmp, "PJSK"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "鸡狗"), { recursive: true });
    fs.mkdirSync(path.join(tmp, "梦限大"), { recursive: true });
    fs.writeFileSync(path.join(tmp, "PJSK", "初音未来.md"), "# 初音未来\n## 语言与风格\n世界计划");
    fs.writeFileSync(path.join(tmp, "鸡狗", "高松灯.md"), "# 高松灯\n- 姓名：高松灯（高松 燈 / Takamatsu Tomori）\n## 语言与风格\n「……大概，是我的错……」");
    fs.writeFileSync(path.join(tmp, "梦限大", "仲町阿拉蕾.md"), "# 仲町阿拉蕾\n## 语言与风格\n活力满满");

    const loaded = loadNonPjskPersonas(tmp);
    assert.equal(loaded.length, 2);
    assert.ok(!loaded.some((p) => p.name.includes("初音未来")));
    const tomori = loaded.find((p) => p.name === "高松灯");
    assert.ok(tomori);
    assert.equal(tomori.bandDir, "鸡狗");
    assert.ok(tomori.aliases.includes("tomori"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("extractShortRestorationPrompt creates ultra-short 1-3 sentence prompt without copying lines", () => {
  const episode = sampleOfficialEpisode();
  const manifest = sampleManifest();
  const meta = extractEpisodeMetadata(episode, manifest, { advId: 10459, band: "MyGO!!!!!", category: "linkstory", label: "test" });
  const out = extractShortRestorationPrompt({ episode, manifest, meta });
  assert.ok(out.promptChars > 10 && out.promptChars <= 125);
  assert.ok(out.promptSentences >= 1 && out.promptSentences <= 3);
  assert.ok(out.prompt.includes("高松灯") && out.prompt.includes("千早爱音"));
  assert.ok(out.prompt.includes("羽丘天文部活动室"));
  assert.ok(!out.prompt.includes("刚才不是还放在"));
  const kws = extractTopicKeywords(meta.dialogue, { castNames: out.castNames });
  assert.ok(kws.includes("说明书"));
});

test("compareStoryPair scores high parity when matching official structure and flags PJSK/shadow/cliche gaps", () => {
  const officialEpisode = sampleOfficialEpisode();
  const officialManifest = sampleManifest();

  const goodParity = compareStoryPair({
    entry: { advId: 10459, band: "MyGO!!!!!", category: "linkstory", label: "mygo-test" },
    officialEpisode,
    officialManifest,
    generatedEpisode: officialEpisode,
    generatedManifest: officialManifest,
    compiledAudit: { failures: [] },
  });
  assert.ok(goodParity.overallScore >= 90, `expected >= 90, got ${goodParity.overallScore}`);
  assert.equal(goodParity.gaps.length, 0);

  const badEpisode = {
    commands: [
      { i: 0, cmd: "Stage", TargetAssetName: "adv_bkg_stage_999999" },
      { i: 1, cmd: "In", TargetName: "adv_live2d_tomori_001_school_winter_hs_1st", PositionType: 3 },
      { i: 2, cmd: "In", TargetName: "adv_live2d_anon_002_live_01", PositionType: 7 },
      { i: 3, cmd: "Shake", Parameter1: 5 },
      { i: 4, cmd: "Shake", Parameter1: 5 },
      { i: 5, cmd: "Shake", Parameter1: 5 },
      { i: 6, cmd: "Motion", TargetName: "adv_live2d_tomori_001_school_winter_hs_1st", MotionName: "mtn_smile01_L", ExpressionName: "exp_grinning01" },
      { i: 7, cmd: "Talk", TargetName: "adv_live2d_tomori_001_school_winter_hs_1st", AdvTextID: "b1" },
    ],
    text: {
      b1: { simplifiedChinese: "谢谢你总是这么温柔，我心里暖暖的，简直像在世界计划SEKAI里一样开心！" },
    },
    sounds: {},
    commandCount: 8,
  };
  const badScript = {
    cast: {
      tomori: { model: "adv_live2d_tomori_001_school_winter_hs_1st", name: "高松灯" },
      anon: { model: "adv_live2d_anon_002_live_01", name: "千早爱音" },
    },
  };
  const badParity = compareStoryPair({
    entry: { advId: 10459, band: "MyGO!!!!!", category: "linkstory", label: "mygo-bad" },
    officialEpisode,
    officialManifest,
    generatedScript: badScript,
    generatedEpisode: badEpisode,
    generatedManifest: { models: { adv_live2d_tomori_001_school_winter_hs_1st: "m1", adv_live2d_anon_002_live_01: "m2" } },
    compiledAudit: { failures: [{ code: "unclosedEffect", message: "test" }] },
    generatedFrameReport: { checks: [{ visual: true, changed: false }], failures: [{ code: "cameraUnchanged", message: "static" }], video: { duration: 10 } },
  });
  const gapAreas = new Set(badParity.gaps.map((g) => g.area));
  assert.ok(gapAreas.has("pjsk-leak"));
  assert.ok(gapAreas.has("speech-cliche"));
  assert.ok(gapAreas.has("costume"));
  assert.ok(gapAreas.has("expression-mismatch"));
  assert.ok(gapAreas.has("shake-restraint"));
  assert.ok(gapAreas.has("compiled-audit"));
  assert.ok(gapAreas.has("frame-audit"));
  assert.ok(badParity.overallScore < 55);
  const direct = analyzeEpisodeDirecting(badEpisode);
  assert.equal(direct.expressions.shadowOnPositive, 1);
  assert.equal(typeof direct.motions.stems[0], "string");
  assert.equal(direct.motions.stems[0], "mtn_smile01");
});

test("scaleStoryBudget scales long official episodes while respecting custom --max-lines", () => {
  assert.deepEqual(scaleStoryBudget({ officialLines: 38, targetMinutes: 2, maxLines: 40 }), { targetMinutes: 2, maxLines: 40 });
  assert.deepEqual(scaleStoryBudget({ officialLines: 92, targetMinutes: 2, maxLines: 40 }), { targetMinutes: 4.6, maxLines: 102 });
  assert.deepEqual(scaleStoryBudget({ officialLines: 121, targetMinutes: 2, maxLines: 40 }), { targetMinutes: 6.1, maxLines: 125 });
  assert.deepEqual(scaleStoryBudget({ officialLines: 121, targetMinutes: 2, maxLines: 45, customMaxLines: true }), { targetMinutes: 2, maxLines: 45 });
});

test("extractShortRestorationPrompt falls back from time-only Location to Map stage guide name", () => {
  const episode = sampleOfficialEpisode();
  episode.text.loc1.simplifiedChinese = "一周前";
  const manifest = sampleManifest();
  const guide = { stages: new Map([["adv_bkg_stage_000100", { name: "RiNG 入口大厅" }]]) };
  const out = extractShortRestorationPrompt({ episode, manifest, guide });
  assert.equal(out.location, "RiNG 入口大厅");
  assert.ok(out.prompt.includes("在RiNG 入口大厅"));
});
