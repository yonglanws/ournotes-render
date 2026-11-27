import assert from "node:assert/strict";
import { test } from "node:test";
import {
  auditStoryActingAndFidelity,
  lintOfficialScript,
  repairActingHygieneInvariants,
  syncBeatEmotionContinuity,
} from "../ai/officialLinter.js";
import { sanitizeBeatFocusTargets, validateAndFixStory } from "../ai/validate.js";
import { parseScript } from "../../scripts/lib/story-author/script.js";

const CATALOG = {
  manifest: "stories/1.json",
  language: "zh-Hans",
  stages: [{ id: "stage_cafe", caption: "咖啡店" }],
  music: [{ id: "bgm_daily", caption: "日常" }],
  models: [
    {
      id: "m_tomori",
      name: "灯",
      character: "tomori",
      motions: ["mtn_idle01_L", "mtn_nod01_L", "mtn_sad01_L", "mtn_note01_L"],
      expressions: ["exp_idle01", "exp_sad01", "exp_serious01", "exp_smile01"],
      defaultMotion: "mtn_idle01_L",
      defaultExpression: "exp_idle01",
    },
    {
      id: "m_anon",
      name: "爱音",
      character: "anon",
      motions: ["mtn_idle01_R", "mtn_nod01_R", "mtn_smile01_R", "mtn_surprised01_R", "mtn_haruhikage01_R"],
      expressions: ["exp_idle01", "exp_smile01", "exp_bsmile01", "exp_serious01", "exp_nervous01"],
      defaultMotion: "mtn_idle01_R",
      defaultExpression: "exp_idle01",
    },
  ],
};

test("lintOfficialScript detects collision, frozen listener, tense smile, unclosed FX, and duplicate BGM", () => {
  const doc = {
    format: "ournotes.story-script/1",
    cast: {
      a: { model: "m_tomori", name: "灯" },
      b: { model: "m_anon", name: "爱音" },
    },
    beats: [
      { scene: "stage_cafe", bgm: "bgm_daily", positions: { a: "left", b: "right" } },
      { frame: "frame_vignette" },
      { say: "a", text: "（叹气）为什么不理我……我好难过。", motion: "mtn_sad01_L", expression: "exp_sad01",
        actions: [{ at: 0, cast: "b", motion: "mtn_surprised01_R", expression: "exp_bsmile01" }] },
      { bgm: "bgm_daily" },
      { say: "a", text: "一直在等你的回复。" },
      { say: "a", text: "今天排练也结束得很快。" },
      { say: "a", text: "雨好像停了。" },
      { say: "a", text: "嗯。" },
    ],
  };

  const lint = lintOfficialScript(doc, { catalog: CATALOG, prompt: "排练后争吵" });
  const codes = new Set([...lint.errors, ...lint.warnings].map((i) => i.code));
  assert.ok(codes.has("stage_direction_leak"));
  assert.ok(codes.has("simultaneous_body_motion_collision"));
  assert.ok(codes.has("listener_tense_forced_smile"));
  assert.ok(codes.has("duplicate_bgm"));
  assert.ok(codes.has("listener_frozen"));
  assert.ok(codes.has("unclosed_effect"));
});

test("syncBeatEmotionContinuity and repairActingHygieneInvariants clean hygiene and acting conflicts", () => {
  const doc = {
    format: "ournotes.story-script/1",
    title: "标题\u200B",
    cast: {
      a: { model: "m_tomori", name: "灯" },
      b: { model: "m_anon", name: "爱音" },
    },
    beats: [
      { scene: "stage_cafe", bgm: "bgm_daily", positions: { a: "left", b: "right" } },
      { frame: "frame_memory" },
      { bgm: "bgm_daily" },
      { say: "a", text: "（哽咽）我真的好难过……", motion: "mtn_sad01_L", expression: "exp_sad01",
        actions: [{ at: 0, cast: "b", motion: "mtn_surprised01_R", expression: "exp_bsmile01" }] },
      { say: "b", text: "嗯。", motion: "mtn_haruhikage01_R", expression: "exp_smile01" },
    ],
  };

  const res = repairActingHygieneInvariants(doc, { catalog: CATALOG, prompt: "排练后" });
  assert.ok(res.fixedCount >= 4);
  assert.equal(doc.title, "标题");
  const beatA = doc.beats.find((b) => b && b.say === "a");
  const beatB = doc.beats.find((b) => b && b.say === "b");
  assert.equal(beatA.text, "我真的好难过……");
  // Listener forced smile replaced and simultaneous heavy motion softened.
  assert.notEqual(beatA.actions[0].expression, "exp_bsmile01");
  assert.notEqual(beatA.actions[0].motion, "mtn_surprised01_R");
  // Character-exclusive haruhikage stripped from Anon.
  assert.notEqual(beatB.motion, "mtn_haruhikage01_R");
  // Unclosed frame auto-closed at tail.
  assert.deepEqual(doc.beats[doc.beats.length - 1], { frameStop: true });
  const secondPass = syncBeatEmotionContinuity(doc, { catalog: CATALOG, prompt: "排练后" });
  assert.equal(secondPass.fixedCount, 0);
});

test("validateAndFixStory fixes unknown/incompatible assets and returns clean acting audit", () => {
  const richCatalog = {
    ...CATALOG,
    models: [
      ...CATALOG.models,
      {
        id: "m_yuno_live",
        name: "由乃",
        character: "yuno",
        band: "梦限大",
        costume: "live_01",
        motions: ["mtn_idle01_L", "mtn_nod01_L"],
        expressions: ["exp_idle01", "exp_smile01"],
      },
      {
        id: "m_yuno_casual",
        name: "由乃",
        character: "yuno",
        band: "梦限大",
        costume: "casual_spring_01",
        motions: ["mtn_idle01_L", "mtn_nod01_L"],
        expressions: ["exp_idle01", "exp_smile01"],
      },
      {
        id: "m_arale_casual",
        name: "阿拉蕾",
        character: "arale",
        band: "梦限大",
        costume: "casual_spring_01",
        motions: ["mtn_idle01_R"],
        expressions: ["exp_idle01"],
      },
      {
        id: "m_nonoka_casual",
        name: "野乃花",
        character: "nonoka",
        band: "梦限大",
        costume: "casual_spring_01",
        motions: ["mtn_idle01_C"],
        expressions: ["exp_idle01"],
      },
    ],
  };
  const doc = {
    format: "ournotes.story-script/1",
    title: "测试",
    cast: {
      a: { model: "m_tomori", name: "灯" },
      b: { model: "m_anon", name: "爱音" },
      c: { model: "m_yuno_live", name: "由乃" },
      d: { model: "m_arale_casual", name: "阿拉蕾" },
      e: { model: "m_nonoka_casual", name: "野乃花" },
    },
    beats: [
      { scene: "stage_cafe", positions: { a: "left", b: "right" } },
      { say: "a", text: "对不起，今天真的太难过了……", motion: "mtn_haruhikage01_L", expression: "exp_smile01", lookAt: 5, dof: true },
      { say: "b", text: "别这么说，我们一起想想办法！", motion: "mtn_nod01_R", expression: "exp_idle01", zoom: "bad" },
    ],
  };

  const out = validateAndFixStory(doc, { catalog: richCatalog, prompt: "排练沟通", fix: true });
  assert.equal(out.fixed, true);
  assert.notEqual(out.doc.beats[1].expression, "exp_smile01");
  assert.notEqual(out.doc.beats[1].motion, "mtn_haruhikage01_L");
  assert.equal(out.doc.beats[1].lookAt, "b", "orphan lookAt PositionType 5 redirected to on-stage partner");
  assert.equal(out.doc.beats[1].dof, 0.5, "boolean dof=true coerced to finite number");
  assert.equal(out.doc.beats[2].dof, 0, "beat following dof > 0 auto-resets dof=0");
  assert.equal("zoom" in out.doc.beats[2], false, "invalid string zoom removed");
  assert.equal(out.doc.cast.c.model, "m_yuno_casual", "mixed live outfit snapped to same-band casual_spring majority");
  const audit = auditStoryActingAndFidelity(out.doc, { catalog: richCatalog, prompt: "排练沟通" });
  assert.equal(audit.ok, true);
  assert.ok(audit.score >= 85);
});

test("sanitizeBeatFocusTargets and validateAndFixStory coerce cast-index focus (1/2/3) and auto-reset dof", () => {
  const doc = {
    format: "ournotes.story-script/1",
    base: "stories/1.json",
    language: "zh-Hans",
    title: "焦点与景深测试",
    cast: {
      a: { model: "m_tomori", name: "灯" },
      b: { model: "m_anon", name: "爱音" },
    },
    beats: [
      { scene: "stage_cafe", music: "bgm_daily", positions: { a: "left", b: "right" } },
      { say: "a", text: "第一句。", focus: 1, dof: 0.35, dofTarget: "a", dofLayers: 2 },
      { say: "b", text: "第二句。", focus: 2 },
      { say: "b", text: "第三句。", focus: 3, dof: 0.4 },
      { scene: "stage_cafe", positions: { a: "left" } },
      { say: "b", text: "未上台发言。", focus: 2, dof: 0.3 },
    ],
  };
  const fixes = [];
  const coerced = sanitizeBeatFocusTargets(doc.beats, { fixes });
  assert.equal(coerced, 4);
  assert.equal(doc.beats[1].focus, "a", "slot-mismatched focus: 1 on left speaker -> a");
  assert.equal(doc.beats[2].focus, "b", "cast-index focus: 2 on right speaker -> b");
  assert.equal(doc.beats[3].focus, "b", "slot-mismatched focus: 3 on right speaker -> b");
  assert.equal(doc.beats[5].focus, 5, "unplaced speaker numeric focus -> 5");

  const out = validateAndFixStory(doc, { catalog: CATALOG, prompt: "排练日常", fix: true });
  assert.equal(out.doc.beats[1].dofLayers, 0, "speaker dofTarget stripped and forced to background layer 0");
  assert.equal("dofTarget" in out.doc.beats[1], false);
  assert.equal(out.doc.beats[2].dof, 0, "next spoken beat auto-resets dof=0");
  // beats[3] had dof: 0.4 before second scene, so a { dof: 0 } beat must be inserted before second scene,
  // and beats[5] (renamed to beats[6]) had dof: 0.3 at tail so tail { dof: 0 } is appended.
  const secondSceneIdx = out.doc.beats.findIndex((b, idx) => idx > 0 && "scene" in b);
  assert.equal(out.doc.beats[secondSceneIdx - 1].dof, 0, "auto-closes dof before scene transition");
  assert.ok(typeof out.doc.beats[secondSceneIdx - 1].camera === "string", "inserted dof reset uses valid camera beat");
  assert.equal(out.doc.beats[out.doc.beats.length - 1].dof, 0, "auto-closes trailing dof at script end");
  assert.ok(typeof out.doc.beats[out.doc.beats.length - 1].camera === "string");

  const parsed = parseScript(out.doc);
  assert.deepEqual(parsed.errors, [], `unexpected parseScript errors: ${JSON.stringify(parsed.errors)}`);
});
