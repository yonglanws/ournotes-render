import assert from "node:assert/strict";
import { test } from "node:test";
import {
  characterActingProfile,
  classifyExpressionCategory,
  classifyMotionCategory,
  inferDramaticContext,
  isCharacterSignatureMotionAllowed,
  isCheerfulComedyContext,
  isFacialCompatibleWithLine,
  isMotionAutoPickAllowed,
  isMotionCompatibleWithLine,
  pickListenerFallbackFacial,
  pickMoodMatchedFacial,
  recommendActingForLine,
  recommendDramaRestraint,
  updateSceneTenseAfterTalk,
} from "../ai/actingSemantics.js";
import {
  alignScriptTtsEmotionsAndCaptions,
  hasSpokenStageDirectionLeak,
  hasZeroWidthChars,
  normalizeLineEscapes,
  repairSpokenStageDirections,
  stripZeroWidthChars,
} from "../ai/ttsText.js";

test("Bandori expression and motion classification matches semantic categories", () => {
  assert.equal(classifyExpressionCategory("exp_smile01"), "happy");
  assert.equal(classifyExpressionCategory("exp_grinning01"), "wry");
  assert.equal(classifyExpressionCategory("exp_shadow01"), "sad");
  assert.equal(classifyExpressionCategory("exp_nohighlight01"), "sad");
  assert.equal(classifyExpressionCategory("exp_angry02"), "angry");
  assert.equal(classifyExpressionCategory("exp_shy01"), "shy");
  assert.equal(classifyMotionCategory("mtn_haruhikage01_C"), "exclusive_haruhikage");
  assert.equal(classifyMotionCategory("mtn_maskoff01_L"), "exclusive_maskoff");
  assert.equal(classifyMotionCategory("mtn_bye01_R"), "farewell");
  assert.equal(classifyMotionCategory("mtn_sing01_C"), "sing");
});

test("character-exclusive motions and auto-pick exclusions guard cross-character leaks", () => {
  assert.equal(isCharacterSignatureMotionAllowed("mtn_haruhikage01_C", { character: "soyo", name: "爽世" }), true);
  assert.equal(isCharacterSignatureMotionAllowed("mtn_haruhikage01_C", { character: "anon", name: "爱音" }), false);
  assert.equal(isCharacterSignatureMotionAllowed("mtn_maskoff01_C", { character: "sakiko", name: "祥子" }), true);
  assert.equal(isCharacterSignatureMotionAllowed("mtn_maskoff01_C", { character: "tomori", name: "灯" }), false);
  assert.equal(isMotionAutoPickAllowed("mtn_haruhikage01_C", { character: "soyo" }), false);
  assert.equal(isMotionAutoPickAllowed("mtn_note01_C", { character: "tomori" }), false);
  assert.equal(isMotionAutoPickAllowed("mtn_nod01_C", { character: "tomori" }), true);
});

test("facial and motion compatibility reject mismatched emotions and contexts", () => {
  assert.equal(isFacialCompatibleWithLine("exp_bsmile01", "对不起，我真的好难过……").compatible, false);
  assert.equal(isFacialCompatibleWithLine("exp_smile04", "没办法，只能苦笑一声了").compatible, true);
  assert.equal(isFacialCompatibleWithLine("exp_shadow01", "太好了，今天大家一起开心练习吧！", { isCalmEveryday: true }).compatible, false);
  assert.equal(isFacialCompatibleWithLine("exp_sdeprecate01", "自拍一张看看好不好看，哈哈！", { isCalmEveryday: true }).compatible, false);
  assert.equal(isFacialCompatibleWithLine("exp_angry01", "谢谢你一直陪着我。").compatible, false);

  assert.equal(isMotionCompatibleWithLine("mtn_bye01_C", "那我们开始排练吧！").compatible, false);
  assert.equal(isMotionCompatibleWithLine("mtn_bye01_C", "今天先到这里，明天见！").compatible, true);
  assert.equal(isMotionCompatibleWithLine("mtn_sing01_C", "先把谱子放进包里吧。").compatible, false);
  assert.equal(isMotionCompatibleWithLine("mtn_sing01_C", "稍微清唱一下副歌试试看。").compatible, true);
});

test("scene tension tracking blocks cheerful listener expressions in high tension", () => {
  let state = { tension: 0, lastTone: "neutral" };
  state = updateSceneTenseAfterTalk(state, { text: "够了！别再说这种话了！", expression: "exp_angry01", motion: "mtn_angry01_C" });
  assert.ok(state.tension >= 3);
  const exprs = ["exp_smile01", "exp_bsmile01", "exp_serious01", "exp_nervous01", "exp_idle01"];
  const fallback = pickListenerFallbackFacial(exprs, state, {});
  assert.notEqual(classifyExpressionCategory(fallback), "happy");
  assert.equal(isCheerfulComedyContext("哈哈开玩笑的啦，吓到了吗？", { isComedyEveryday: true }), true);
  assert.equal(isCheerfulComedyContext("闭嘴！", { isComedyEveryday: true }), false);
});

test("characterActingProfile and recommendActingForLine respect persona temper", () => {
  const tomori = characterActingProfile("a", { character: "tomori", name: "高松灯" }, { summary: "内向寡言，容易紧张" });
  const anon = characterActingProfile("b", { character: "anon", name: "千早爱音" }, { summary: "开朗活泼，元气外放" });
  assert.equal(tomori.temper, "restrained");
  assert.equal(anon.temper, "expressive");

  // Parsed personaParser.js structured schema + non-MyGO characters
  const shizuku = characterActingProfile("c", { character: "shizuku", name: "四宫宁月" }, {
    prompt: "话不多、克制。",
    structured: {
      corePersonality: "静水系少女",
      speechStyle: { raw: "平淡短句" },
      actingProfile: { restrained: true, temperament: "restrained", avoidExpressions: ["exp_smile06"], actingNote: "克制" },
    },
  });
  const arale = characterActingProfile("d", { character: "arale", name: "仲町阿拉蕾" }, {
    prompt: "高能量阿宅，话痨",
    structured: {
      corePersonality: "元气话痨",
      speechStyle: { raw: "高速连珠炮" },
      actingProfile: { restrained: false, temperament: "playful", avoidExpressions: [], actingNote: "丰富" },
    },
  });
  assert.equal(shizuku.temper, "restrained");
  assert.deepEqual(shizuku.avoidExpressions, ["exp_smile06"]);
  assert.equal(arale.temper, "expressive");

  const picked = pickMoodMatchedFacial(["exp_idle01", "exp_sad01", "exp_smile01"], "稍微有点担心呢……");
  assert.equal(picked, "exp_idle01");
  const rec = recommendActingForLine({
    text: "太棒了！",
    castId: "b",
    castEntry: { character: "anon", name: "爱音" },
    motions: ["mtn_idle01_C", "mtn_smile01_C", "mtn_haruhikage01_C"],
    expressions: ["exp_idle01", "exp_smile01", "exp_sad01"],
  });
  assert.equal(rec.expression, "exp_smile01");
  assert.notEqual(rec.motion, "mtn_haruhikage01_C");
});

test("dramatic restraint warns on calm scenes with excessive shake or camera cuts", () => {
  const ctx = inferDramaticContext({ prompt: "在咖啡店喝奶茶聊乐谱" });
  assert.equal(ctx.isCalmEveryday, true);
  const calmRes = recommendDramaRestraint({
    prompt: "在咖啡店喝奶茶",
    beats: [
      { say: "a", text: "今天奶茶不错。" },
      { camera: "near", focus: "a" },
      { shake: { target: "ui", power: 4 } },
      { camera: "middle", focus: 5 },
      { camera: "near", focus: "b" },
      { say: "b", text: "嗯，很甜。" },
    ],
  });
  assert.ok(calmRes.cameraRestraintWarning);
  assert.ok(calmRes.shakeRestraintWarning);
});

test("ttsText strips zero-width chars cleanly while preserving emoji ZWJ and cleans stage directions", () => {
  assert.equal(hasZeroWidthChars("你好\u200B世界"), true);
  assert.equal(stripZeroWidthChars("你好\u200B\uFEFF世界👨‍👩‍👧"), "你好世界👨‍👩‍👧");
  assert.equal(hasSpokenStageDirectionLeak("（叹气）算了，走吧。"), true);
  assert.equal(repairSpokenStageDirections("（轻笑）那还用说嘛。"), "那还用说嘛。");
  assert.equal(repairSpokenStageDirections("（虽然这么说）其实还好。"), "（虽然这么说）其实还好。");
  assert.equal(normalizeLineEscapes("第一行\\\\n第二行\\"), "第一行\n第二行");
  assert.equal(normalizeLineEscapes("第一行\\n第二行\\\n"), "第一行\n第二行\n");
});

test("alignScriptTtsEmotionsAndCaptions resolves stale carryover and conflicting captions", () => {
  const doc = {
    beats: [
      { say: "a", text: "刚才其实是开玩笑的啦，反应好可爱。", emotion: "悲伤", ttsCaption: "低声哽咽地", specialScene: true },
      { say: "b", text: "闭嘴！别开玩笑了！", emotion: "开心", ttsCaption: "轻快欢快地" },
      { say: "a", text: "好\u200B啦，不逗你了。", emotion: "温柔" },
      { say: "b", text: "啦啦～♪ 淘到这个程度应该够了吧～", emotion: "生气", ttsCaption: "鼻歌交じりに楽しそうで、柔らかい口調。" },
    ],
  };
  const res = alignScriptTtsEmotionsAndCaptions(doc);
  assert.ok(res.updated >= 3);
  assert.equal(res.strippedZwc, 1);
  assert.equal(doc.beats[0].emotion, "调侃");
  assert.equal(doc.beats[1].emotion, "生气");
  assert.notEqual(doc.beats[1].ttsCaption, "轻快欢快地");
  assert.equal(doc.beats[2].text, "好啦，不逗你了。");
  assert.equal(doc.beats[3].emotion, "开心", "humming/happy caption must never keep 生气");
});
