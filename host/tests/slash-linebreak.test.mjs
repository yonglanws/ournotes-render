import assert from "node:assert/strict";
import { test } from "node:test";
import {
  applyDialoguePolish,
  applyDirectorReviewPatches,
  buildDialoguePolishMessages,
  buildDirectorReviewMessages,
  buildPersonaCriticMessages,
  buildStoryboardMessages,
  buildVoiceDirectionMessages,
  normalizeCastPlan,
  normalizeDialogueLineBreaks as stagedNormalizeLineBreaks,
} from "../ai/staged.js";
import { prepareScript } from "../ai/storyWriter.js";
import { normalizeLineEscapes } from "../ai/ttsText.js";
import {
  normalizeDialogueLineBreaks,
  sanitizeDisplayText,
  validateAndFixStory,
} from "../ai/validate.js";

test("normalizeDialogueLineBreaks cleans CJK slash and return-glyph leaks while preserving valid slashes", () => {
  assert.equal(stagedNormalizeLineBreaks, normalizeDialogueLineBreaks);

  // LLM-leaked slash line breaks
  assert.equal(normalizeDialogueLineBreaks("一聊起画画， / 绘名名就停不下来"), "一聊起画画，\n绘名名就停不下来");
  assert.equal(normalizeDialogueLineBreaks("嗯。 ／ 走吧"), "嗯。\n走吧");
  assert.equal(normalizeDialogueLineBreaks("画画，／绘名名"), "画画，\n绘名名");
  assert.equal(normalizeDialogueLineBreaks("画画， /绘名名"), "画画，\n绘名名");
  assert.equal(normalizeDialogueLineBreaks("画画，/ 绘名名"), "画画，\n绘名名");
  assert.equal(normalizeDialogueLineBreaks("第一行\\n第二行\\r\\n第三行"), "第一行\n第二行\n第三行");
  assert.equal(normalizeDialogueLineBreaks("第一行 ⏎ 第二行"), "第一行\n第二行");

  // Legitimate non-spaced slashes MUST remain intact
  const preserved = [
    "Leo/need 的新歌",
    "这家店 24/7 营业",
    "只剩 1/2 的电量了",
    "先做 A/B 测试",
    "打开 https://bdon.moe/story/10610",
    "路径 cloud/bg_01.webp",
  ];
  for (const sample of preserved) {
    assert.equal(normalizeDialogueLineBreaks(sample), sample, `should preserve: ${sample}`);
  }

  // sanitizeDisplayText and normalizeLineEscapes both clean slash leaks
  assert.equal(sanitizeDisplayText("先休息一下， / 明天再练。"), "先休息一下，\n明天再练。");
  assert.equal(normalizeLineEscapes("嗯。 ／ 走吧\\"), "嗯。\n走吧");
});

test("staged prompts serialize multiline dialogue with \\n (never ' / ' or ' ⏎ ') and forbid slash line breaks", () => {
  const plan = {
    event: "放学后在 CiRCLE 排练",
    tone: "温暖日常",
    cast: [
      { id: "tomori", name: "高松灯", model: "m_tomori", group: "MyGO!!!!!" },
      { id: "anon", name: "千早爱音", model: "m_anon", group: "MyGO!!!!!" },
    ],
    setting: { stage: "stage_circle", music: "bgm_01" },
  };
  const dialogue = {
    title: "放学后的排练",
    lines: [
      { id: "l1", say: "tomori", text: "那个……\n今天的新歌词写好了。" },
      { id: "l2", say: "anon", text: "真的吗？\n快给我看看！" },
    ],
  };
  const catalog = {
    models: [
      { id: "m_tomori", name: "高松灯", motions: ["mtn_idle01", "mtn_nod01"], expressions: ["exp_idle01", "exp_smile01"] },
      { id: "m_anon", name: "千早爱音", motions: ["mtn_idle01", "mtn_smile01"], expressions: ["exp_idle01", "exp_smile01"] },
    ],
    stages: [{ id: "stage_circle", name: "CiRCLE" }],
    music: [{ id: "bgm_01", cue: "bgm_01", name: "日常" }],
    sounds: [],
    frames: [],
    postEffects: [],
    transitions: [],
  };

  const criticMsgs = buildPersonaCriticMessages({ plan, dialogue, issues: [] });
  assert.ok(criticMsgs[1].content.includes("那个……\\n今天的新歌词写好了。"));
  assert.ok(!criticMsgs[1].content.includes(" ⏎ "));
  assert.match(criticMsgs[1].content, /严禁用.*\/.*表示换行/);

  const polishMsgs = buildDialoguePolishMessages({
    plan,
    dialogue,
    lintReport: { flaggedLineIds: ["l1"], issues: [{ lineId: "l1", code: "test", message: "test" }] },
  });
  assert.ok(polishMsgs[1].content.includes("那个……\\n今天的新歌词写好了。"));
  assert.ok(!polishMsgs[1].content.includes(" ⏎ "));
  assert.match(polishMsgs[1].content, /严禁用.*\/.*表示换行/);

  const sbMsgs = buildStoryboardMessages({ plan, dialogue, catalog, config: {}, request: { prompt: "放学后在 CiRCLE 排练" } });
  assert.ok(sbMsgs[1].content.includes("那个……\\n今天的新歌词写好了。"));
  assert.ok(!sbMsgs[1].content.includes(" ⏎ "));

  const doc = {
    title: "放学后的排练",
    cast: {
      tomori: { name: "高松灯", model: "m_tomori" },
      anon: { name: "千早爱音", model: "m_anon" },
    },
    beats: [
      { scene: "stage_circle", positions: { tomori: "left", anon: "right" } },
      { say: "tomori", text: "那个……\n今天的新歌词写好了。", motion: "mtn_nod01", expression: "exp_idle01" },
      { say: "anon", text: "真的吗？\n快给我看看！", motion: "mtn_smile01", expression: "exp_smile01" },
    ],
  };

  const vdMsgs = buildVoiceDirectionMessages({ doc, plan });
  assert.ok(vdMsgs[1].content.includes("那个……\\n今天的新歌词写好了。"));
  assert.ok(!vdMsgs[1].content.includes(" ⏎ "));

  const drMsgs = buildDirectorReviewMessages({ doc, plan, catalog });
  assert.ok(drMsgs[1].content.includes("那个……\\n今天的新歌词写好了。"));
  assert.ok(!drMsgs[1].content.includes(" ⏎ "));
  assert.match(drMsgs[0].content, /严禁用 \//);
});

test("applyDialoguePolish, applyDirectorReviewPatches, and validateAndFixStory clean slash leaks and handle ttsText", () => {
  const dialogue = {
    title: "测试",
    lines: [{ id: "l1", say: "tomori", text: "原句" }],
  };
  const polished = applyDialoguePolish({
    dialogue,
    raw: { replacements: [{ id: "l1", text: "那个…… / 明天也一起练习吧。" }] },
    allowedIds: ["l1"],
  });
  assert.equal(polished.lines[0].text, "那个……\n明天也一起练习吧。");

  // Director review: cosmetic slash leak normalization with identical semantic text preserves ttsText;
  // substantive rewrite drops stale ttsText.
  const doc = {
    title: "测试",
    cast: { tomori: { name: "高松灯", model: "m_tomori" } },
    beats: [
      { scene: "stage_circle", positions: { tomori: "center" } },
      { say: "tomori", text: "那个…… / 一起走吧。", ttsText: "あの……一緒に行こう。" },
      { say: "tomori", text: "今天的风很舒服。", ttsText: "今日の風は気持ちいいね。" },
    ],
  };
  const patched = applyDirectorReviewPatches({
    doc,
    review: {
      passed: false,
      score: 85,
      patches: [
        { beatIndex: 1, action: "update", fields: { text: "那个…… / 一起走吧。" } },
        { beatIndex: 2, action: "update", fields: { text: "夕阳照在河面上， / 有点耀眼。" } },
      ],
    },
  });
  assert.equal(patched.doc.beats[1].text, "那个……\n一起走吧。");
  assert.equal(patched.doc.beats[1].ttsText, "あの……一緒に行こう。", "non-substantive slash cleanup keeps ttsText");
  assert.equal(patched.doc.beats[2].text, "夕阳照在河面上，\n有点耀眼。");
  assert.equal(patched.doc.beats[2].ttsText, undefined, "substantive text rewrite invalidates stale ttsText");

  // validateAndFixStory cleans slash leaks in both say.text and narrate
  const rawDoc = {
    title: "测试",
    cast: { tomori: { name: "高松灯", model: "m_tomori" } },
    beats: [
      { scene: "stage_circle", positions: { tomori: "center" } },
      { narrate: "傍晚的排练室， / 灯光渐渐亮起。" },
      { say: "tomori", text: "嗯。 ／ Leo/need 的吉他音色真好听。" },
    ],
  };
  const res = validateAndFixStory(rawDoc, { fix: true });
  assert.equal(res.doc.beats[1].narrate, "傍晚的排练室，\n灯光渐渐亮起。");
  assert.equal(res.doc.beats[2].text, "嗯。\nLeo/need 的吉他音色真好听。");
});

test("normalizeCastPlan assigns semantic character IDs for non-live costume variants and sub_ models", () => {
  const catalog = {
    models: [
      { id: "adv_live2d_anon_002_school_winter_hs_1st", name: "千早爱音", group: "MyGO!!!!!" },
      { id: "adv_live2d_tomori_001_casual_spring", name: "高松灯", group: "MyGO!!!!!" },
      { id: "adv_live2d_sub_mortis_001_casual", name: "Mortis", group: "Ave Mujica" },
    ],
    stages: [{ id: "adv_bkg_stage_000152", name: "RiNG" }],
    music: [],
    sounds: [],
  };
  const plan = normalizeCastPlan({
    title: "放学后",
    event: "排练前合影",
    cast: [
      { model: "adv_live2d_anon_002_school_winter_hs_1st", name: "千早爱音" },
      { model: "adv_live2d_tomori_001_casual_spring", name: "高松灯" },
      { model: "adv_live2d_sub_mortis_001_casual", name: "Mortis" },
    ],
  }, { catalog, request: { prompt: "拍照" }, config: {} });
  assert.deepEqual(plan.cast.map((c) => c.id), ["anon", "tomori", "mortis"]);
});

test("prepareScript (single/chat/caller-supplied script path) normalizes slash line-break leaks", () => {
  const catalog = {
    manifest: "stories/100.json",
    language: "zh-Hans",
    languages: ["zh-Hans"],
    models: [
      { id: "adv_live2d_tomori_001_casual", name: "高松灯", motions: ["mtn_idle01"], expressions: ["exp_idle01"], defaultMotion: "mtn_idle01", defaultExpression: "exp_idle01" },
    ],
    stages: [{ id: "adv_bkg_stage_000152", name: "RiNG" }],
    music: [{ id: "bgm_01", cue: "bgm_01", name: "日常" }],
    sounds: [],
  };
  const prepared = prepareScript({
    doc: {
      title: "单轮测试",
      cast: { tomori: { model: "adv_live2d_tomori_001_casual", name: "高松灯" } },
      beats: [
        { scene: "adv_bkg_stage_000152", positions: { tomori: "center" } },
        { narrate: "傍晚的排练室， / 灯光渐渐亮起。" },
        { say: "tomori", text: "一聊起歌词， / 我就停不下来。Leo/need 的新歌也很好听。" },
      ],
    },
    catalog,
    config: { story: { font: "sans", maxOnStage: 3 } },
  });
  assert.deepEqual(prepared.errors, []);
  assert.equal(prepared.doc.beats[1].narrate, "傍晚的排练室，\n灯光渐渐亮起。");
  assert.equal(prepared.doc.beats[2].text, "一聊起歌词，\n我就停不下来。Leo/need 的新歌也很好听。");
});
