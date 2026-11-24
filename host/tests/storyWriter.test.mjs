import assert from "node:assert/strict";
import { test } from "node:test";
import { buildQuickCastMessages, buildStoryMessages, EXPRESSION_NOTES, expressionListFor } from "../ai/prompt.js";
import { parseScript } from "../../scripts/lib/story-author/script.js";
import { generateScript, prepareScript } from "../ai/storyWriter.js";
import { LLMError } from "../ai/llm.js";
import { directionBudgetFor } from "../ai/official-targets.js";
import {
  applyVoiceDirection, buildDialogueMessages, balanceLineBreaks, buildStoryboardMessages, buildVoiceDirectionMessages,
  enforceGroupShots, formatCanonGroundingBrief, mergeStagedScript, normalizeCastPlan, normalizeDialogue,
  normalizeVoiceDirection, onStageProblems, sanitizeOminousExpressions, spreadPositions, countDialogueChars,
} from "../ai/staged.js";
import { quietLogger } from "./helpers.mjs";

const CATALOG = {
  manifest: "stories/1.json", language: "zh-Hans", languages: ["zh-Hans", "ja"],
  stages: [{ id: "stage_a", caption: "教室" }, { id: "stage_b", caption: "走廊" }],
  music: [{ cue: "bgm_a", label: "Quiet" }],
  models: [
    { id: "m_a", name: "灯", character: "tomori", group: "tomori", motions: ["mtn_idle01_C", "mtn_smile01_C", "mtn_nod01_C"],
      expressions: ["exp_idle01", "exp_smile01"], defaultMotion: "mtn_idle01_C", defaultExpression: "exp_idle01" },
    { id: "m_b", name: "爽世", character: "soyo", group: "soyo", motions: ["mtn_idle01_L", "mtn_smile01_L"],
      expressions: ["exp_idle01", "exp_smile01"], defaultMotion: "mtn_idle01_L", defaultExpression: "exp_idle01" },
  ],
};

const CONFIG = {
  story: { maxLines: 120, font: "sans", title: "", personas: [] },
  llm: { repairRounds: 0, systemPrompt: "", pipeline: "single" },
};

const script = (extra = {}) => ({
  format: "ournotes.story-script/1", base: "stories/1.json", language: "zh-Hans", title: "测试",
  cast: { a: { model: "m_a", name: "灯" }, b: { model: "m_b", name: "爽世" } },
  beats: [
    { scene: "stage_a", location: "教室", camera: "middle", positions: { a: "left", b: "right" } },
    { say: "a", text: "今天也一起练习吧。", motion: "mtn_smile01" },
    { say: "b", text: "嗯。", expression: "exp_smile01" },
    { narrate: "窗外的雨声很轻。" },
  ],
  ...extra,
});

test("a clean supplied script passes and is normalized", () => {
  const r = prepareScript({ doc: script(), catalog: CATALOG, request: {}, config: CONFIG, logger: quietLogger() });
  assert.deepEqual(r.errors, []);
  assert.equal(r.script.cast.length, 2);
  assert.equal(r.script.beats.length, 4);
  assert.equal(r.warnings.length, 0);
});

test("maxLines below two or non-integer is rejected instead of becoming a story", async () => {
  let calls = 0;
  const llm = { available: true, async json() { calls++; return { content: JSON.stringify(script()) }; } };
  for (const maxLines of [1, 2.5]) {
    await assert.rejects(
      () => generateScript({ llm, catalog: CATALOG, request: { prompt: "放学后", maxLines },
        config: CONFIG, logger: quietLogger() }),
      /maxLines must be an integer of at least 2/);
  }
  assert.equal(calls, 0, "the LLM is not called");
});

test("near names and a model given by character name are fixed", () => {
  const doc = script();
  doc.cast.a.model = "灯";                       // the model id, but the display name was written
  doc.beats[1].motion = "mtn_smiel01";           // typo next to mtn_smile01
  doc.beats[0].positions.a = "centre";           // typo next to center
  const r = prepareScript({ doc, catalog: CATALOG, request: {}, config: CONFIG, logger: quietLogger() });
  assert.deepEqual(r.errors, []);
  assert.equal(r.script.cast[0].model, "m_a");
  assert.equal(r.script.beats[1].motion, "mtn_smile01");
  assert.equal(r.script.beats[0].positions[0].slot, 5);
});

test("an unfixable script reports errors with JSON pointers", () => {
  const doc = script();
  doc.beats = [{ say: "a", text: "没有场景。" }];
  const r = prepareScript({ doc, catalog: CATALOG, request: {}, config: CONFIG, logger: quietLogger() });
  assert.ok(r.errors.some((e) => e.code === "beforeScene" && e.path === "/beats/0"));
});

test("the prompt's few-shot example is itself a valid script on the catalog", () => {
  const [, user] = buildStoryMessages({ catalog: CATALOG, request: { prompt: "放学后" }, config: CONFIG });
  const start = user.content.indexOf("示例（");
  const from = user.content.indexOf("{", start);
  const to = user.content.indexOf("\n\n## beat 规则", from);
  assert.ok(from > 0 && to > from, "the example JSON is in the prompt");
  const doc = JSON.parse(user.content.slice(from, to));
  const r = prepareScript({ doc, catalog: CATALOG, request: {}, config: CONFIG, logger: quietLogger() });
  assert.deepEqual(r.errors, []);
  assert.ok(r.script.beats.some((b) => b.kind === "say" && b.actions?.some((a) => a.at === 0)), "a pre-line reaction");
  assert.ok(r.script.beats.some((b) => typeof b.track === "number"), "a track pan");
  const says = r.script.beats.filter((b) => b.kind === "say");
  assert.ok(says.some((b) => !b.motion && !b.actions?.length), "a line held without acting");
  assert.ok(says.some((b) => b.text.includes("\n")), "a two-row line");
  assert.ok(says.some((b) => [...b.text.replace(/\n/g, "")].length <= 6), "a short reaction");
  assert.ok(says.every((b) => b.motion || !b.expression), "no standalone expression");
});

test("the prompt lists the real model, stage and format names", () => {
  const [system, user] = buildStoryMessages({ catalog: CATALOG, request: { prompt: "放学后" }, config: CONFIG });
  assert.match(system.content, /ournotes\.story-script\/1/);
  assert.match(user.content, /m_a/);
  assert.match(user.content, /stage_a/);
  assert.match(user.content, /bgm_a/);
  assert.match(user.content, /放学后/);
});

test("the prompt teaches official-like camera, acting and transitions", () => {
  const [system, user] = buildStoryMessages({ catalog: CATALOG, request: { prompt: "放学后" }, config: CONFIG });
  assert.match(system.content, /ADV 分镜/);
  assert.match(system.content, /一句台词最多一个说话者动作/);
  assert.match(system.content, /3~4 句换一次/);
  assert.match(system.content, /近景停 1~2 句/);
  assert.match(system.content, /close 2\.8×/);
  assert.match(system.content, /不要把 near 当近景/);
  assert.match(system.content, /zoom 1\.03~1\.10/);
  assert.match(user.content, /"camera": "close"/);
  assert.match(user.content, /"zoom": 1\.06/);
  assert.match(user.content, /30 部官方样本/);
  assert.match(user.content, /整条台词常见 1~30 字/);
  assert.match(user.content, /约 38% 两行/);
  assert.match(user.content, /Focus 约 0\.40\/句/);
  assert.doesNotMatch(user.content, /8 部官方剧情实测/);
  assert.match(user.content, /Pedestal/);
  assert.match(user.content, /PanV2/);
  assert.match(user.content, /DoF/);
  assert.match(user.content, /Look/);
  assert.match(user.content, /Se/);
  assert.match(user.content, /focusDuration/);
  assert.match(user.content, /motionFadeIn/);
  assert.match(user.content, /独立 Expression/);
  assert.match(user.content, /10610/);
  for (const field of ["focus", "actions", "fade", "pause", "lookAt", "camera", "track"]) assert.match(user.content, new RegExp(field));
  const doc = script();
  doc.beats[1].focus = 2;                    // a focus point between two slots
  doc.beats[1].camera = "near";
  doc.beats[1].track = -0.4;
  doc.beats[1].lookAt = "b";
  doc.beats[1].actions = [{ at: 45, cast: "b", expression: "exp_smile01" }];   // a model writing percent
  doc.beats.splice(2, 0, { pause: 0.5 }, { fade: "out", duration: 0.6 });
  const r = prepareScript({ doc, catalog: CATALOG, request: {}, config: CONFIG, logger: quietLogger() });
  assert.deepEqual(r.errors, []);
  assert.equal(r.script.beats[1].focus, 2);
  assert.equal(r.script.beats[1].track, -0.4);
  assert.equal(r.script.beats[1].lookAt, "b");
  assert.equal(r.script.beats[1].actions.length, 1);
  assert.equal(r.script.beats[1].actions[0].at, 0.45);
  assert.equal(r.script.beats[2].kind, "pause");
  assert.equal(r.script.beats[3].kind, "fade");
});

test("a director plan is requested first when enabled", async () => {
  const calls = [];
  const llm = {
    available: true,
    async json(messages) {
      calls.push(messages.map((m) => m.content).join("\n"));
      if (calls.length === 1) return { content: JSON.stringify({ title: "雨", logline: "两人在教室", scenes: [] }) };
      return { content: JSON.stringify(script()) };
    },
  };
  const out = await generateScript({
    llm, catalog: CATALOG, request: { prompt: "写一场对话", language: "zh-Hans" },
    config: { ...CONFIG, llm: { ...CONFIG.llm, repairRounds: 0, directorPlan: true } }, logger: quietLogger(),
  });
  assert.equal(calls.length, 2);
  assert.match(calls[0], /ADV 分镜导演/);
  assert.match(calls[1], /导演计划/);
  assert.equal(out.script.beats.length, 4);
});

test("the director plan is off unless it is asked for", async () => {
  let calls = 0;
  const llm = { available: true, async json() { calls++; return { content: JSON.stringify(script()) }; } };
  await generateScript({
    llm, catalog: CATALOG, request: { prompt: "写一场对话", language: "zh-Hans" },
    config: { ...CONFIG, llm: { ...CONFIG.llm, repairRounds: 0 } }, logger: quietLogger(),
  });
  assert.equal(calls, 1);
});

test("the AI answer is extracted, validated and repaired when needed", async () => {
  let calls = 0;
  const llm = {
    available: true,
    async json() {
      calls++;
      if (calls === 1) {
        // a say before any scene: no automatic fix exists, so the writer must ask for a repair
        return { content: JSON.stringify(script({ beats: [{ say: "a", text: "第一句。" }] })) };
      }
      return { content: "```json\n" + JSON.stringify(script()) + "\n```" };
    },
  };
  const out = await generateScript({
    llm, catalog: CATALOG, request: { prompt: "写一场对话", language: "zh-Hans" },
    config: { ...CONFIG, llm: { ...CONFIG.llm, repairRounds: 1 } }, logger: quietLogger(),
  });
  assert.equal(calls, 2);
  assert.equal(out.script.beats.length, 4);
  assert.equal(out.script.cast[0].model, "m_a");
});

// --- staged pipeline: cast -> dialogue -> storyboard ------------------------------------------------

const STAGED_CONFIG = {
  ...CONFIG,
  story: {
    ...CONFIG.story,
    personas: [
      { name: "灯", prompt: "PERSONA-TOMORI：内向，说话轻，常用省略号。" },
      { name: "爽世", prompt: "PERSONA-SOYO：温柔礼貌，笑容背后有算计。" },
    ],
  },
  llm: { ...CONFIG.llm, pipeline: "staged" },
};

const CAST_DOC = {
  title: "雨",
  logline: "两人在教室躲雨",
  event: "等雨停",
  setting: { stage: "stage_a", location: "教室" },
  cast: [
    { id: "a", model: "m_a", name: "灯", role: "发起者" },
    { id: "b", model: "m_b", name: "爽世", role: "回应者" },
  ],
  outline: ["灯在教室等人", "爽世进来", "两人聊起练习", "雨停"],
};

const DIALOGUE_DOC = {
  title: "雨",
  lines: [
    { say: "a", text: "今天也一起练习吧。" },
    { say: "b", text: "嗯。" },
    { narrate: "窗外的雨声很轻。" },
  ],
};

const STORYBOARD_DOC = {
  beats: [
    { scene: "stage_a", location: "教室", camera: "middle", focus: 5, positions: { a: "left", b: "right" } },
    { line: "l1", motion: "mtn_smile01", expression: "exp_smile01" },
    { line: "l2", say: "b", text: "完全不同的台词", motion: "mtn_idle01" },
    { line: "l3", camera: "middle" },
  ],
};

const VOICE_DIRECTION_DOC = {
  lines: [
    { id: "v1", emotion: "开心", ttsCaption: "明るく穏やかに、少し弾んだ口調で話している。", ttsSpeed: 1.02, specialScene: false },
    { id: "v2", emotion: "温柔", ttsCaption: "柔らかく落ち着いた口調で短く頷くように話している。", ttsSpeed: 0.96, specialScene: false },
  ],
};

const stagedLlm = (storyboard, { cast = CAST_DOC, dialogue = DIALOGUE_DOC, voiceDirection = VOICE_DIRECTION_DOC } = {}) => {
  const calls = [];
  return {
    calls,
    available: true,
    async json(messages, opts = {}) {
      calls.push(messages.map((m) => m.content).join("\n"));
      if (opts.label === "voice-direction") return { content: JSON.stringify(voiceDirection) };
      if (calls.length === 1) return { content: JSON.stringify(cast) };
      if (calls.length === 2) return { content: JSON.stringify(dialogue) };
      return { content: JSON.stringify(storyboard) };
    },
  };
};

const stagedRun = (llm) => generateScript({
  llm, catalog: CATALOG, request: { prompt: "放学后", language: "zh-Hans" },
  config: STAGED_CONFIG, logger: quietLogger(),
});

const stagedRunAtTwoMinutes = (llm) => generateScript({
  llm, catalog: CATALOG,
  request: { prompt: "放学后", language: "zh-Hans", targetMinutes: 2, maxLines: 36 },
  config: STAGED_CONFIG, logger: quietLogger(),
});

const dialogueWith = (count, chars) => ({
  title: "雨",
  lines: Array.from({ length: count }, (_, i) => ({
    say: i % 2 ? "b" : "a", text: "台".repeat(chars),
  })),
});

// Call 1 cast, call 2 the short dialogue, then the scripted expansion answers,
// then a storyboard that references only the first three line ids.
const expansionLlm = (dialogue, expansions) => {
  const calls = [];
  return {
    calls,
    available: true,
    async json(messages) {
      calls.push(messages.map((m) => m.content).join("\n"));
      if (calls.length === 1) return { content: JSON.stringify(CAST_DOC) };
      if (calls.length === 2) return { content: JSON.stringify(dialogue) };
      const index = calls.length - 3;
      if (index < expansions.length) return { content: expansions[index] };
      return { content: JSON.stringify(STORYBOARD_DOC) };
    },
  };
};

test("the staged pipeline writes cast, dialogue, storyboard, then voiceDirection", async () => {
  const llm = stagedLlm(STORYBOARD_DOC);
  const out = await stagedRun(llm);
  assert.equal(llm.calls.length, 4);
  assert.match(llm.calls[0], /选角/);
  assert.doesNotMatch(llm.calls[0], /PERSONA-TOMORI/);
  assert.match(llm.calls[1], /PERSONA-TOMORI/);
  assert.match(llm.calls[1], /PERSONA-SOYO/);
  assert.match(llm.calls[2], /l1/);
  assert.doesNotMatch(llm.calls[2], /PERSONA-TOMORI/, "the storyboard pass does not carry the long personas");
  assert.match(llm.calls[3], /Voice Director|配音演出导演/);
  assert.match(llm.calls[3], /exp_smile01/, "voiceDirection sees storyboard Live2D expressions");
  // the finished dialogue wins over anything the storyboard repeated
  assert.equal(out.doc.beats[1].text, "今天也一起练习吧。");
  assert.equal(out.doc.beats[1].emotion, "开心");
  assert.equal(out.doc.beats[1].ttsCaption, "明るく穏やかに、少し弾んだ口調で話している。");
  assert.equal(out.doc.beats[1].ttsSpeed, 1.02);
  assert.equal(out.doc.beats[2].text, "嗯。");
  assert.equal(out.doc.beats[2].say, "b");
  assert.equal(out.doc.beats[2].motion, "mtn_idle01");
  assert.equal(out.doc.beats[2].emotion, "温柔");
  assert.ok(!JSON.stringify(out.doc).includes("完全不同的台词"));
  assert.deepEqual(out.plan.cast.map((c) => c.id), ["a", "b"]);
  assert.equal(out.dialogue.lines.length, 3);
  assert.equal(out.usage, null, "the fake returns no usage");
});

test("a truncated staged answer records the failed attempt usage before retrying", async () => {
  let calls = 0;
  const llm = { available: true,
    async json() {
      calls++;
      if (calls === 1) return { content: JSON.stringify(CAST_DOC) };
      if (calls === 2) return { content: JSON.stringify(DIALOGUE_DOC) };
      if (calls === 3) throw new LLMError("truncated", {
        usage: { completion_tokens: 7 }, content: '{"beats": [',
      });
      return { content: JSON.stringify(STORYBOARD_DOC) };
    } };
  const out = await stagedRun(llm);
  assert.equal(calls, 5);
  const failed = out.stages.find((stage) => stage.stage === "storyboard" && stage.ok === false);
  assert.equal(failed.usage.completion_tokens, 7);
  assert.equal(failed.attempts, 1);
  assert.ok(out.stages.some((stage) => stage.stage === "storyboard-retry" && stage.ok));
  assert.equal(out.usage.calls[0].completion_tokens, 7);
});

test("a generation failure preserves stages, usage and the partial answer", async () => {
  let calls = 0;
  const llm = { available: true,
    async json() {
      calls++;
      if (calls === 1) return { content: JSON.stringify(CAST_DOC) };
      if (calls === 2) return { content: JSON.stringify(DIALOGUE_DOC) };
      throw new LLMError("HTTP 500: upstream failed", {
        usage: { completion_tokens: 5 }, content: "partial answer",
      });
    } };
  await assert.rejects(stagedRun(llm), (error) => {
    assert.ok(error.partial, "the failure must carry partial diagnostics");
    assert.equal(error.partial.usage.calls[0].completion_tokens, 5);
    assert.equal(error.partial.raw, "partial answer");
    assert.ok(error.partial.stages.some((stage) => stage.ok === false));
    assert.ok(Array.isArray(error.partial.warnings));
    return true;
  });
});

test("a truncated staged answer is retried once before failing", async () => {
  let calls = 0;
  const llm = { available: true,
    async json() {
      calls++;
      if (calls === 1) return { content: JSON.stringify(CAST_DOC) };
      if (calls === 2) return { content: JSON.stringify(DIALOGUE_DOC) };
      if (calls === 3) throw new Error("LLM answer was truncated (finish_reason=length); raise llm.maxTokens");
      return { content: JSON.stringify(STORYBOARD_DOC) };
    } };
  const out = await stagedRun(llm);
  assert.equal(calls, 5);
  assert.ok(out.stages.some((stage) => stage.stage === "storyboard-retry"));
  assert.ok(out.warnings.includes("storyboard 回答被截断，已重试一次"));
});

test("an expansion with more characters but not enough lines is rejected and retried", async () => {
  const llm = expansionLlm(dialogueWith(27, 11), [
    JSON.stringify(dialogueWith(27, 20)),
    JSON.stringify(dialogueWith(32, 16)),
  ]);
  const out = await stagedRunAtTwoMinutes(llm);
  assert.equal(llm.calls.length, 6, "the rejected expansion triggers the second expansion before storyboard + voiceDirection");
  assert.equal(out.dialogue.lines.length, 32);
  assert.ok(out.warnings.some((warning) => /仍不足/.test(warning)), "the rejected expansion is recorded");
});

test("an unparseable first expansion still triggers the second attempt", async () => {
  const llm = expansionLlm(dialogueWith(27, 11), [
    "not a JSON dialogue",
    JSON.stringify(dialogueWith(32, 16)),
  ]);
  const out = await stagedRunAtTwoMinutes(llm);
  assert.equal(llm.calls.length, 6);
  assert.equal(out.dialogue.lines.length, 32);
  assert.ok(out.warnings.some((warning) => /仍不足|无法解析/.test(warning)));
});

test("two failed expansions fail the scene instead of returning a below-floor script", async () => {
  const llm = expansionLlm(dialogueWith(27, 11), [
    JSON.stringify(dialogueWith(27, 20)),
    JSON.stringify(dialogueWith(27, 20)),
  ]);
  await assert.rejects(stagedRunAtTwoMinutes(llm), (error) => {
    assert.match(error.message, /台词补写后仍不足/);
    assert.match(error.message, /27 句/);
    assert.ok(error.partial, "the short-dialogue failure carries diagnostics");
    assert.ok(error.partial.stages.length, "the expansion stages are retained");
    assert.ok(Array.isArray(error.partial.warnings));
    assert.equal(error.partial.usage, null);
    return true;
  });
  assert.equal(llm.calls.length, 4, "the storyboard is never requested for a below-floor dialogue");
});

test("a successful expansion meeting both floors is used", async () => {
  const llm = expansionLlm(dialogueWith(27, 11), [
    JSON.stringify(dialogueWith(32, 16)),
  ]);
  const out = await stagedRunAtTwoMinutes(llm);
  assert.equal(llm.calls.length, 5, "one expansion is enough before storyboard + voiceDirection");
  assert.equal(out.dialogue.lines.length, 32);
  assert.equal(countDialogueChars(out.dialogue), 32 * 16);
});

test("two failed expansions accept a 328-character scene above the fixed floor with a warning", async () => {
  const short = dialogueWith(36, 9);
  short.lines[0].text = "台".repeat(13); // 36 * 9 + 4 = 328 official-pair-scene-sized chars
  const llm = expansionLlm(short, [JSON.stringify(short), JSON.stringify(short)]);
  const out = await stagedRunAtTwoMinutes(llm);
  assert.equal(llm.calls.length, 6, "both expansions run before the fixed-floor acceptance + voiceDirection");
  assert.equal(out.dialogue.lines.length, 36);
  assert.equal(countDialogueChars(out.dialogue), 328);
  assert.ok(out.warnings.some((warning) => warning?.code === "dialogueShort"),
    "the accepted short scene is reported, not silently passed");
});

test("two failed expansions reject a 299-character scene below the fixed floor", async () => {
  const short = dialogueWith(36, 8);
  short.lines[0].text = "台".repeat(19); // 36 * 8 + 11 = 299
  const llm = expansionLlm(short, [JSON.stringify(short), JSON.stringify(short)]);
  await assert.rejects(stagedRunAtTwoMinutes(llm), (error) => {
    assert.match(error.message, /299 字/);
    assert.match(error.message, /至少需要 28 句 \/ 300 字/);
    return true;
  });
  assert.equal(llm.calls.length, 4, "no storyboard for a scene below the fixed floor");
});

test("normalizeDialogue keeps the fixed 32-line floor under the 36-line cap", () => {
  const dialogue = normalizeDialogue({
    raw: dialogueWith(32, 16), plan: PLAN2,
    request: { maxLines: 36 }, config: STAGED_CONFIG,
  });
  assert.equal(dialogue.lines.length, 32);
});

test("a dialogue answer with no usable lines is retried once", async () => {
  const calls = [];
  const llm = {
    available: true,
    async json(messages) {
      calls.push(messages.map((m) => m.content).join("\n"));
      if (calls.length === 1) return { content: JSON.stringify(CAST_DOC) };
      if (calls.length === 2) return { content: JSON.stringify({ lines: [] }) };
      if (calls.length === 3) return { content: JSON.stringify(DIALOGUE_DOC) };
      return { content: JSON.stringify(STORYBOARD_DOC) };
    },
  };
  const out = await stagedRun(llm);
  assert.equal(calls.length, 5);
  assert.match(calls[2], /上一轮的问题/);
  assert.equal(out.dialogue.lines.length, 3);
});

test("a cast label copied with its group suffix is cleaned for the talk window", async () => {
  const cast = { ...CAST_DOC, cast: [
    { ...CAST_DOC.cast[0], name: "灯（tomori）" },
    { ...CAST_DOC.cast[1], name: "爽世(soyo)" },
  ] };
  const out = await stagedRun(stagedLlm(STORYBOARD_DOC, { cast }));
  assert.equal(out.doc.cast.a.name, "灯");
  assert.equal(out.doc.cast.b.name, "爽世");
});

test("two people are spread to left and right, and a solo focus follows", () => {
  const beats = [
    { scene: "stage_a", focus: 5, positions: { a: "center" } },
    { say: "a", text: "一。" },
    { positions: { a: "center", b: "right" }, focus: 6 },
    { say: "b", text: "二。" },
  ];
  spreadPositions(beats, 2);
  assert.deepEqual(beats[0].positions, { a: "left" });
  assert.equal(beats[0].focus, "left");
  assert.deepEqual(beats[2].positions, { a: "left", b: "right" });
  assert.equal(beats[2].focus, 5, "a two-shot uses the centre focus, not a composition point");
});

test("near on a single focused line becomes the official close-up, and a group close-up aims at the speaker", () => {
  const beats = [
    { scene: "stage_a", camera: "middle", focus: 5, positions: { a: "left", b: "right" } },
    { say: "a", text: "一。", camera: "near", focus: "a" },
    { say: "b", text: "二。", camera: "close", focus: 5 },
    { say: "a", text: "三。", camera: "near", focus: 5 },
  ];
  const warnings = [];
  spreadPositions(beats, 3, warnings);
  assert.equal(beats[1].camera, "close", "near with a single character was meant as the close-up");
  assert.equal(beats[2].focus, "b", "a close-up without a focus aims at the speaker");
  assert.equal(beats[3].camera, "near", "a near group shot stays a wide shot");
  assert.deepEqual(warnings.map((w) => w.code), ["nearCloseUp", "closeUpFocus"]);
});

test("a third person on stage uses the group layout with a near, centred camera", () => {
  const beats = [{ scene: "stage_a", camera: "middle", focus: 6, track: -0.5,
                   positions: { a: "left", b: "center", c: "right" } }];
  spreadPositions(beats, 3);
  assert.deepEqual(beats[0].positions, { a: "far-left", b: "center", c: "far-right" });
  assert.equal(beats[0].focus, 5);
  assert.equal(beats[0].camera, "near");
  assert.equal(beats[0].track, 0);
});

test("three people keep the near group shot, while a single-person close-up keeps its zoom", () => {
  const beats = [
    { scene: "stage_a", camera: "middle", focus: "a", positions: { a: "left", b: "right" } },
    { positions: { a: "far-left", b: "center", c: "far-right" }, camera: "middle", focus: "b", track: 1 },
    { say: "b", text: "二。", camera: "close", focus: "b", zoom: 1.06, zoomDuration: 4 },
    { say: "a", text: "三。", camera: { distance: "middle", focus: "a" }, zoom: 1.08 },
    { say: "c", text: "四。", zoom: 1.04 },
    { say: "a", text: "五。", camera: "close", focus: 5 },
    { camera: "close", focus: 5 },
    { positions: { a: "left", b: "right" } },
    { say: "a", text: "六。", camera: "close", focus: "a" },
  ];
  const warnings = [];
  spreadPositions(beats, 3, warnings);
  assert.equal(beats[1].camera, "near");
  assert.equal(beats[1].track, 0);
  assert.equal(beats[2].camera, "close", "a close-up that names one person is the allowed solo close-up");
  assert.equal(beats[2].focus, "b");
  assert.equal(beats[2].zoom, 1.06, "its zoom push-in stays");
  assert.equal(beats[3].camera.distance, "near");
  assert.equal(beats[3].focus, 5);
  assert.equal("zoom" in beats[3], false, "a middle group shot loses its push-in");
  assert.equal("zoom" in beats[4], false, "a group push-in on the group shot is removed");
  assert.equal(beats[5].camera, "close", "a close-up without a focus aims at the speaker");
  assert.equal(beats[5].focus, "a");
  assert.equal(beats[6].camera, "near", "a camera-only close-up with no person to frame falls back to the group shot");
  assert.equal(beats[6].focus, 5);
  assert.equal(beats[8].camera, "close", "once the third person leaves, close-ups are allowed again");
  assert.ok(warnings.some((w) => w.code === "groupCamera"));
  assert.ok(warnings.some((w) => w.code === "groupZoom"));
});

test("a supplied script gets the same three-person framing correction as the AI paths", () => {
  const catalog = {
    ...CATALOG,
    models: [...CATALOG.models, { id: "m_c", name: "立希", character: "taki", group: "taki",
      motions: ["mtn_idle01_C"], expressions: ["exp_idle01"], defaultMotion: "mtn_idle01_C",
      defaultExpression: "exp_idle01" }],
  };
  const doc = {
    format: "ournotes.story-script/1", base: "stories/1.json", language: "zh-Hans", title: "测试",
    cast: { a: { model: "m_a", name: "灯" }, b: { model: "m_b", name: "爽世" }, c: { model: "m_c", name: "立希" } },
    beats: [
      { scene: "stage_a", camera: "middle", positions: { a: "left", b: "right" } },
      { positions: { a: "far-left", b: "center", c: "far-right" }, camera: "middle" },
      { say: "a", text: "一。", camera: "middle", focus: "a", zoom: 1.06, zoomDuration: 3 },
      { say: "b", text: "二。", camera: "close", focus: "b", zoom: 1.06, zoomDuration: 3 },
    ],
  };
  const r = prepareScript({ doc, catalog, request: {}, config: CONFIG, logger: quietLogger() });
  assert.deepEqual(r.errors, []);
  assert.equal(r.doc.beats[1].camera, "near");
  assert.equal(r.doc.beats[2].camera, "near");
  assert.equal("zoom" in r.doc.beats[2], false);
  assert.equal(r.doc.beats[3].camera, "close", "the solo close-up in a supplied script is kept");
  assert.equal(r.doc.beats[3].focus, "b");
  assert.equal(r.doc.beats[3].zoom, 1.06);
  assert.ok(r.warnings.some((w) => w.code === "groupCamera"));
  assert.ok(r.warnings.some((w) => w.code === "groupZoom"));
});

test("a third person on stage is a problem only when the limit is two", () => {
  const beats = [{ positions: { a: "far-left", b: "center", c: "far-right" } }];
  assert.equal(onStageProblems(beats, 2).length, 1);
  assert.equal(onStageProblems(beats, 2)[0].code, "tooManyOnStage");
  assert.equal(onStageProblems(beats, 3).length, 0);
});

test("the staged pipeline spreads its two-person opening", async () => {
  const out = await stagedRun(stagedLlm(STORYBOARD_DOC));
  assert.deepEqual(out.doc.beats[0].positions, { a: "left", b: "right" });
  assert.equal(out.doc.beats[0].focus, 5);
});

test("a storyboard that drops or repeats a line is merged by line id", async () => {
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { a: "left", b: "right" } },
    { line: "l1", motion: "mtn_smile01" },
    { line: "l1", motion: "mtn_nod01" },
    { line: "l3" },
  ] };
  const out = await stagedRun(stagedLlm(storyboard));
  const spoken = out.doc.beats.filter((b) => "say" in b || "narrate" in b);
  assert.equal(spoken.length, 3);
  assert.equal(out.doc.beats.find((b) => b.text === "嗯。").motion, undefined, "a missing line is restored bare");
  assert.ok(out.warnings.some((w) => w.code === "missingDirection"));
  assert.ok(out.warnings.some((w) => w.code === "duplicateLine"));
});

test("over-directed lines keep one listener reaction and one standalone expression", async () => {
  const dialogue = { lines: [
    { say: "a", text: "第一句。" },
    { say: "b", text: "第二句。" },
    { say: "a", text: "第三句。" },
  ] };
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { a: "left", b: "right" } },
    { line: "l1", motion: "mtn_smile01", expression: "exp_smile01" },
    { line: "l2", expression: "exp_smile01", actions: [
      { at: 0, cast: "a", expression: "exp_smile01" },
      { at: 0, cast: "a", expression: "exp_idle01" },
    ] },
    { line: "l3", expression: "exp_idle01" },
  ] };
  const out = await stagedRun(stagedLlm(storyboard, { dialogue }));
  const spoken = out.doc.beats.filter((b) => b.say);
  assert.equal(spoken[1].actions.length, 1);
  assert.equal(spoken[1].expression, "exp_smile01", "the first standalone expression stays");
  assert.equal(spoken[2].expression, undefined, "a second standalone expression is dropped");
  assert.ok(out.warnings.some((w) => w.code === "tooManyActions"));
  assert.ok(out.warnings.some((w) => w.code === "standaloneExpression"));
});

test("extended camera and sound fields survive the staged merge", () => {
  const dialogue = { title: "雨", lines: [
    { id: "l1", say: "a", text: "第一句。" },
    { id: "l2", say: "b", text: "第二句。" },
  ] };
  const extra1 = {
    focus: 5, track: 0.5, focusDuration: 1.5, trackDuration: 1.5,
    dof: 0.4, dofDuration: 1.5, dofLayers: 2,
    look: -0.4, lookY: 0.1, lookDuration: 0.5, se: "se_cue", seDuration: 2, seDelay: 0.2,
    seStop: false, motionFadeIn: -1, motionWait: false,
  };
  const extra2 = {
    pedestal: -0.2, pedestalDuration: 1.5,
    pan: 12, panDuration: 2.5, panFocusSlide: 0.5,
  };
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { a: "far-left", b: "far-right" } },
    { line: "l1", motion: "mtn_smile01", ...extra1 },
    { line: "l2", ...extra2 },
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG, request: {}, config: STAGED_CONFIG });
  const first = merged.doc.beats.find((b) => b.text === "第一句。");
  const second = merged.doc.beats.find((b) => b.text === "第二句。");
  for (const [key, value] of Object.entries(extra1)) assert.equal(first[key], value, key);
  for (const [key, value] of Object.entries(extra2)) assert.equal(second[key], value, key);
});

test("orphan official modifiers are dropped with a warning instead of failing the storyboard", () => {
  const dialogue = { lines: [
    { id: "l1", say: "a", text: "第一句。" },
    { id: "l2", say: "b", text: "第二句。" },
  ] };
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { a: "far-left", b: "far-right" } },
    { line: "l1", lookY: 0.2, lookDuration: 0.5, panDuration: 1, seDuration: 1,
      trackDuration: 1, focusDuration: 1, dofLayers: 2, pedestalDuration: 1 },
    { line: "l2" },
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG, request: {}, config: STAGED_CONFIG });
  const first = merged.doc.beats.find((b) => b.text === "第一句。");
  for (const key of ["lookY", "lookDuration", "panDuration", "seDuration", "trackDuration",
                     "focusDuration", "dofLayers", "pedestalDuration"]) {
    assert.equal(key in first, false, key);
  }
  assert.ok(merged.warnings.some((w) => w.code === "orphanField"));
  assert.deepEqual(parseScript(merged.doc).errors, []);
});

test("one invented action name is repaired or dropped instead of failing the storyboard", () => {
  const dialogue = { lines: [
    { id: "l1", say: "a", text: "第一句。" },
    { id: "l2", say: "b", text: "第二句。" },
  ] };
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { a: "far-left", b: "far-right" } },
    { line: "l1", motion: "mtn_smile99", expression: "exp_nope",
      actions: [{ at: 0, cast: "b", expression: "exp_smile99" }] },
    { line: "l2" },
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG, request: {}, config: STAGED_CONFIG });
  const first = merged.doc.beats.find((b) => b.text === "第一句。");
  assert.equal(first.motion, "mtn_smile01", "the close motion name is repaired");
  assert.equal(first.expression, "exp_idle01", "the dropped expression is refilled from the model default");
  assert.equal(first.actions[0].expression, "exp_smile01", "the close listener expression is repaired");
  assert.ok(merged.warnings.some((w) => w.code === "unknownMotion"));
  assert.ok(merged.warnings.some((w) => w.code === "unknownExpression"));
  assert.deepEqual(parseScript(merged.doc).errors, []);
});

test("a motion without an expression inherits the character's previous expression or the model default", () => {
  const dialogue = { lines: [
    { id: "l1", say: "a", text: "第一句。" },
    { id: "l2", say: "a", text: "第二句。" },
    { id: "l3", say: "b", text: "第三句。" },
    { id: "l4", say: "b", text: "第四句。" },
    { id: "l5", say: "a", text: "第五句。" },
  ] };
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle",
      positions: { a: { at: "left", expression: "exp_smile01" }, b: "right" } },
    { line: "l1", motion: "mtn_nod01" },
    { line: "l2", motion: "mtn_smile01" },
    { line: "l3", motion: "mtn_smile01",
      actions: [{ at: 0, cast: "a", motion: "mtn_nod01" }] },
    { line: "l4", motion: "mtn_idle01" },
    { line: "l5", expression: "exp_smile01" },
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG, request: {},
                                     config: STAGED_CONFIG });
  const says = merged.doc.beats.filter((b) => "say" in b);
  assert.equal(says[0].expression, "exp_smile01", "the entry position expression is inherited");
  assert.equal(says[1].expression, "exp_smile01", "the same character's previous expression is inherited");
  assert.equal(says[2].expression, "exp_idle01", "a character with no earlier expression uses the model default");
  assert.equal(says[2].actions[0].expression, "exp_smile01",
    "a listener action inherits its own cast's previous expression");
  assert.equal(says[3].expression, "exp_idle01", "the filled default becomes the next previous expression");
  assert.equal(says[4].motion, undefined, "an expression-only line is not given a motion");
  assert.equal(says[4].expression, "exp_smile01", "the standalone expression is kept");
  assert.deepEqual(parseScript(merged.doc).errors, []);
});

test("both prompt paths list the site's SE cues and never a placeholder", () => {
  const catalog = { ...CATALOG, sounds: [{ cue: "sound_se_adv_door_knock", label: "Door Knock" }] };
  const [, single] = buildStoryMessages({ catalog, request: { prompt: "放学后" }, config: CONFIG });
  assert.match(single.content, /sound_se_adv_door_knock/);
  assert.doesNotMatch(single.content, /se_cue/);
  const dialogue = { lines: [{ id: "l1", say: "a", text: "第一句。" }, { id: "l2", say: "b", text: "第二句。" }] };
  const [, storyboard] = buildStoryboardMessages({ plan: PLAN2, dialogue, catalog, request: {}, config: STAGED_CONFIG });
  assert.match(storyboard.content, /sound_se_adv_door_knock/);
  assert.doesNotMatch(storyboard.content, /se_cue/);
});

test("a narrate line drops speaker-only direction before parsing", () => {
  const dialogue = { lines: [
    { id: "l1", say: "a", text: "第一句。" },
    { id: "l2", narrate: "雨声。" },
  ] };
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { a: "far-left" } },
    { line: "l1" },
    { line: "l2", focus: 5, se: "sound_se_adv_door_knock", look: 0.2, lookY: 0.1,
      motionFadeIn: 0.5, motionWait: true, motion: "mtn_smile01", lookAt: "a" },
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG, request: {},
                                     config: STAGED_CONFIG });
  const narrate = merged.doc.beats.find((b) => b.narrate);
  assert.equal(narrate.focus, 5);
  for (const key of ["se", "look", "lookY", "motionFadeIn", "motionWait", "motion", "expression", "lookAt"]) {
    assert.equal(key in narrate, false, key);
  }
  assert.ok(merged.warnings.some((w) => w.code === "narrateField"));
  assert.deepEqual(parseScript(merged.doc).errors, []);
});

test("non-line storyboard beats keep only their beat kind's fields", () => {
  const dialogue = { lines: [{ id: "l1", say: "a", text: "第一句。" }] };
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { a: "far-left" } },
    { line: "l1" },
    { camera: "middle", focus: 5, dof: 0.4, look: 0.2, motionFadeIn: 0.5 },
    { positions: { a: "far-left" }, motionWait: true, zoom: 1.1 },
    { pause: 0.2, se: "sound_se_adv_door_knock" },
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG, request: {},
                                     config: STAGED_CONFIG });
  const camera = merged.doc.beats.find((b) => b.camera === "middle" && !("scene" in b));
  assert.equal(camera.dof, 0.4);
  assert.equal("look" in camera, false);
  assert.equal("motionFadeIn" in camera, false);
  const positions = merged.doc.beats.find((b) => b.positions && !("scene" in b));
  assert.equal(positions.motionWait, true);
  assert.equal("zoom" in positions, false);
  const pause = merged.doc.beats.find((b) => "pause" in b);
  assert.equal("se" in pause, false);
  assert.equal(merged.warnings.filter((w) => w.code === "storyboardField").length, 3);
  assert.ok(merged.warnings.some((w) => /look.*motionFadeIn/.test(w.message)));
  assert.deepEqual(parseScript(merged.doc).errors, []);
});

test("a speaker the storyboard left off stage is sent back for a repair", async () => {
  const calls = [];
  const llm = {
    available: true,
    async json(messages) {
      calls.push(messages.map((m) => m.content).join("\n"));
      if (calls.length === 1) return { content: JSON.stringify(CAST_DOC) };
      if (calls.length === 2) return { content: JSON.stringify(DIALOGUE_DOC) };
      if (calls.length === 3) {
        return { content: JSON.stringify({ beats: [
          { scene: "stage_a", camera: "middle", positions: { a: "left" } },
          { line: "l1", motion: "mtn_smile01" },
          { line: "l2" },
          { line: "l3" },
        ] }) };
      }
      return { content: JSON.stringify(STORYBOARD_DOC) };
    },
  };
  const out = await generateScript({
    llm, catalog: CATALOG, request: { prompt: "放学后", language: "zh-Hans" },
    config: { ...STAGED_CONFIG, llm: { ...STAGED_CONFIG.llm, repairRounds: 1 } }, logger: quietLogger(),
  });
  assert.equal(calls.length, 5);
  assert.match(calls[3], /speakerOffStage/);
  assert.equal(out.doc.beats.filter((b) => b.say).length, 2);
});

test("an unusable cast plan falls back to the site's own models", async () => {
  const cast = { cast: [{ model: "no_such_model" }] };
  const dialogue = { lines: [{ say: "tomori", text: "……嗯。" }, { say: "soyo", text: "那就开始吧。" }] };
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { tomori: "left", soyo: "right" } },
    { line: "l1", motion: "mtn_smile01" },
    { line: "l2", motion: "mtn_smile01" },
  ] };
  const llm = stagedLlm(storyboard, { cast, dialogue });
  const out = await stagedRun(llm);
  assert.equal(llm.calls.length, 4);
  assert.deepEqual(out.plan.cast.map((c) => c.id), ["tomori", "soyo"]);
  assert.equal(out.doc.beats.filter((b) => b.say).length, 2);
});

// --- single pipeline: fast cast -------------------------------------------------------------------------------------

const CATALOG4 = { ...CATALOG, models: [
  ...CATALOG.models,
  { id: "m_c", name: "乐奈", character: "rana", group: "rana", motions: ["mtn_idle01_C"],
    expressions: ["exp_idle01"], defaultMotion: "mtn_idle01_C", defaultExpression: "exp_idle01" },
  { id: "m_d", name: "立希", character: "taki", group: "taki", motions: ["mtn_idle01_C"],
    expressions: ["exp_idle01"], defaultMotion: "mtn_idle01_C", defaultExpression: "exp_idle01" },
] };

const duoScript = () => ({
  format: "ournotes.story-script/1", base: "stories/1.json", language: "zh-Hans", title: "测试",
  cast: { a: { model: "m_b", name: "爽世" }, b: { model: "m_d", name: "立希" } },
  beats: [
    { scene: "stage_a", location: "教室", camera: "middle", positions: { a: "left", b: "right" } },
    { say: "a", text: "今天也一起练习吧。", motion: "mtn_smile01" },
    { say: "b", text: "嗯。", expression: "exp_idle01" },
  ],
});

test("the single pipeline narrows a large pool to the characters the scene names", async () => {
  const calls = [];
  const llm = { available: true,
    async json(messages) { calls.push(messages.map((m) => m.content).join("\n")); return { content: JSON.stringify(duoScript()) }; } };
  const out = await generateScript({
    llm, catalog: CATALOG4, request: { prompt: "爽世和立希在练习室", language: "zh-Hans" },
    config: CONFIG, logger: quietLogger(),
  });
  assert.equal(calls.length, 1, "a named cast skips the quick-cast call");
  assert.match(calls[0], /model: m_b/);
  assert.match(calls[0], /model: m_d/);
  assert.doesNotMatch(calls[0], /model: m_[ac]/, "unnamed models stay out of the story prompt");
  assert.equal(out.script.cast.length, 2);
});

test("a single-pipeline generation failure preserves raw, stages and usage", async () => {
  const llm = { available: true,
    async json() {
      throw new LLMError("HTTP 500: upstream failed", {
        usage: { completion_tokens: 9 }, content: '{"format":"ournotes.story-script/1","beats":[',
      });
    } };
  await assert.rejects(generateScript({
    llm, catalog: CATALOG, request: { prompt: "放学后", language: "zh-Hans" },
    config: CONFIG, logger: quietLogger(),
  }), (error) => {
    assert.ok(error.partial, "the single failure must carry partial diagnostics");
    assert.equal(error.partial.raw, '{"format":"ournotes.story-script/1","beats":[');
    assert.equal(error.partial.usage.calls[0].completion_tokens, 9);
    assert.ok(error.partial.stages.some((stage) => stage.stage === "story" && stage.ok === false));
    assert.ok(error.partial.latencyMs >= 0);
    assert.ok(Array.isArray(error.partial.warnings));
    return true;
  });
});

test("a large unnamed pool gets one short quick-cast call before the story prompt", async () => {
  const calls = [];
  const llm = { available: true,
    async json(messages) {
      calls.push(messages.map((m) => m.content).join("\n"));
      if (calls.length === 1) return { content: JSON.stringify({ cast: ["m_b", "m_d"] }) };
      return { content: JSON.stringify(duoScript()) };
    } };
  const out = await generateScript({
    llm, catalog: CATALOG4, request: { prompt: "写一场放学后的对话", language: "zh-Hans" },
    config: CONFIG, logger: quietLogger(),
  });
  assert.equal(calls.length, 2);
  assert.match(calls[0], /角色选择器/);
  assert.match(calls[0], /m_c/, "the quick-cast roster lists the whole pool");
  assert.match(calls[1], /model: m_b/);
  assert.doesNotMatch(calls[1], /model: m_[ac]/, "the story prompt only carries the chosen cast");
  assert.equal(out.script.cast.length, 2);
});

test("the quick-cast prompt asks for model ids and keeps the roster compact", () => {
  const [system, user] = buildQuickCastMessages({ catalog: CATALOG4, request: { prompt: "放学后" },
    config: CONFIG, history: [{ role: "用户", content: "上次聊到练习" }] });
  assert.match(system.content, /"cast"/);
  assert.match(user.content, /m_a/);
  assert.match(user.content, /上次聊到练习/);
  assert.doesNotMatch(user.content, /PERSONA/, "the roster carries summaries, not persona prompts");
});

test("history reaches the cast and story prompts, and chat mode forces the single pass", async () => {
  const calls = [];
  const llm = { available: true,
    async json(messages) {
      calls.push(messages.map((m) => m.content).join("\n"));
      if (calls.length === 1) return { content: JSON.stringify({ cast: ["m_b", "m_d"] }) };
      return { content: JSON.stringify(duoScript()) };
    } };
  const out = await generateScript({
    llm, catalog: CATALOG4,
    request: { prompt: "最近怎么样？", language: "zh-Hans", mode: "chat", pipeline: "staged",
      history: [{ role: "用户", content: "上次聊到练习" }] },
    config: { ...CONFIG, llm: { ...CONFIG.llm, pipeline: "staged" } }, logger: quietLogger(),
  });
  assert.equal(calls.length, 2, "chat skips the staged passes even when the configuration asks for staged");
  assert.match(calls[0], /上次聊到练习/, "the quick cast sees the conversation");
  assert.match(calls[1], /最近对话/);
  assert.match(calls[1], /即时对话回复/);
  assert.ok(out.script);
});

test("a request pipeline override picks the single pass instead of the configured staged one", async () => {
  const calls = [];
  const llm = { available: true,
    async json(messages) {
      calls.push(messages.map((m) => m.content).join("\n"));
      if (calls.length === 1) return { content: JSON.stringify({ cast: ["m_b", "m_d"] }) };
      return { content: JSON.stringify(duoScript()) };
    } };
  await generateScript({
    llm, catalog: CATALOG4,
    request: { prompt: "写一场放学后的对话", language: "zh-Hans", pipeline: "single" },
    config: { ...CONFIG, llm: { ...CONFIG.llm, pipeline: "staged" } }, logger: quietLogger(),
  });
  assert.equal(calls.length, 2, "the override writes the script in one story call");
  assert.match(calls[1], /model: m_b/);
});

// --- staged pipeline: turns dialogue --------------------------------------------------------------------------------

const PLAN2 = { title: "雨", logline: "", event: "等雨停", setting: { stage: "", location: "", music: "" },
  cast: [{ id: "a", model: "m_a", name: "灯", group: "", role: "" },
         { id: "b", model: "m_b", name: "爽世", group: "", role: "" }], outline: [] };

test("normalizeDialogue rejects a non-integer maxLines", () => {
  assert.throws(() => normalizeDialogue({
    raw: { lines: [{ say: "a", text: "一。" }, { say: "b", text: "二。" }] },
    plan: PLAN2, request: { maxLines: 2.5 }, config: STAGED_CONFIG,
  }), /maxLines must be an integer of at least 2/);
});

test("the dialogue pass accepts turns and flattens them into line ids", () => {
  const dialogue = normalizeDialogue({
    raw: { title: "雨", turns: [
      { speaker: "a", lines: ["今天也一起练习吧。", "……嗯。"] },
      { narrate: "（雨声轻了下来。）" },
      { speaker: "爽世", lines: ["嗯，先从音程开始吧。"] },
    ] },
    plan: PLAN2, request: {}, config: STAGED_CONFIG,
  });
  assert.deepEqual(dialogue.lines.map((l) => l.say ?? null), ["a", "a", null, "b"]);
  assert.equal(dialogue.lines[2].narrate, "（雨声轻了下来。）");
  assert.deepEqual(dialogue.lines.map((l) => l.id), ["l1", "l2", "l3", "l4"]);
});

test("excess two-line dialogue is joined to the official two-line share", () => {
  const dialogue = { lines: Array.from({ length: 10 }, (_, i) =>
    ({ id: `l${i + 1}`, say: i % 2 ? "b" : "a", text: `前半句${i}，\n后半句。` })) };
  const { removed } = balanceLineBreaks(dialogue);
  const twoLine = dialogue.lines.filter((line) => line.text.includes("\n")).length;
  assert.ok(removed > 0);
  assert.equal(twoLine + removed, 10);
  assert.ok(twoLine <= Math.round(10 * 0.3826), "two-line share is back near the official 38%");
  assert.ok(dialogue.lines.every((line) => [...line.text.replace(/\s/g, "")].length <= 22));
});

test("all-single dialogue gets two-line breaks up to the official share", () => {
  const dialogue = { lines: Array.from({ length: 10 }, (_, i) =>
    ({ id: `l${i + 1}`, say: i % 2 ? "b" : "a", text: `前半句第一段${i}，后半句第二段。` })) };
  const { added } = balanceLineBreaks(dialogue);
  const twoLine = dialogue.lines.filter((line) => line.text.includes("\n")).length;
  assert.ok(added > 0);
  assert.equal(twoLine, 4);
  assert.ok(twoLine <= Math.round(10 * 0.3826), "no more than the official share is split");
  for (const line of dialogue.lines) {
    for (const segment of line.text.split("\n")) assert.ok([...segment.replace(/\s/g, "")].length <= 22);
  }
});

test("the dialogue pass teaches turns and carries only the core persona sections", () => {
  const long = [
    "## 核心机制",
    "你不是AI——你就是高松灯。" + "说话很轻，常带着省略号，想清楚才开口。".repeat(40),
    "",
    "## 交互协议",
    "回复要保持简短。".repeat(700),
    "",
    "## 角色档案",
    "- 姓名：高松灯（MyGO!!!!!主唱）",
  ].join("\n");
  const config = { ...STAGED_CONFIG, story: { ...STAGED_CONFIG.story, personas: [{ name: "灯", prompt: long }] } };
  const [, user] = buildDialogueMessages({ plan: PLAN2, catalog: CATALOG, request: { prompt: "放学后" }, config });
  assert.match(user.content, /turns/);
  assert.match(user.content, /核心机制/);
  assert.match(user.content, /角色档案/);
  assert.doesNotMatch(user.content, /交互协议/, "chatbot-only sections are trimmed away");
  assert.doesNotMatch(user.content, /回复要保持简短/);
});

test("a dialogue that is too short for the configured minutes is expanded", async () => {
  const longTurns = {
    title: "雨",
    turns: [
      { speaker: "a", lines: Array.from({ length: 24 }, (_, i) => `第${i + 1}句：今天也一起练习吧，雨停之前先练完这一段。`) },
      { speaker: "b", lines: Array.from({ length: 24 }, (_, i) => `第${i + 25}句：好，那我先把谱子翻到那一页。`) },
    ],
  };
  const calls = [];
  const llm = { available: true,
    async json(messages) {
      calls.push(messages.map((m) => m.content).join("\n"));
      if (calls.length === 1) return { content: JSON.stringify(CAST_DOC) };
      if (calls.length === 2) return { content: JSON.stringify(DIALOGUE_DOC) };
      if (calls.length === 3) return { content: JSON.stringify(longTurns) };
      return { content: JSON.stringify(STORYBOARD_DOC) };
    } };
  const out = await generateScript({
    llm, catalog: CATALOG, request: { prompt: "放学后", language: "zh-Hans" },
    config: { ...STAGED_CONFIG, story: { ...STAGED_CONFIG.story, targetMinutes: 3 } }, logger: quietLogger(),
  });
  assert.equal(calls.length, 5, "one expansion call between dialogue and storyboard, then voiceDirection");
  assert.match(calls[2], /少于要求的 54 句/);
  assert.match(calls[2], /720 字/);
  assert.equal(out.dialogue.lines.length, 48);
  assert.match(calls[3], /l48/, "the storyboard is written for the expanded dialogue");
});

test("over-directed lines are pruned to the compiled motion budget and report performanceBudget", () => {
  const dialogue = { title: "雨", lines: Array.from({ length: 10 }, (_, i) =>
    ({ id: `l${i + 1}`, say: i % 2 ? "b" : "a", text: `第${i + 1}句台词的内容。` })) };
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { a: "far-left", b: "far-right" } },
    ...dialogue.lines.map((l) => ({ line: l.id, motion: "mtn_smile01", expression: "exp_smile01",
      actions: [{ at: 0, cast: l.say === "a" ? "b" : "a", motion: "mtn_nod01", expression: "exp_idle01" }] })),
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG, request: {}, config: STAGED_CONFIG });
  const says = merged.doc.beats.filter((b) => "say" in b);
  // One compiled performance row per speaker (motion or expression) and one
  // per listener action (motion or expression); fields are not double-counted.
  const PERFORMANCE = (b) => ((b.motion || b.expression) ? 1 : 0) +
    (b.actions || []).filter((a) => a.motion || a.expression).length;
  const total = says.reduce((n, b) => n + PERFORMANCE(b), 0);
  assert.ok(total <= directionBudgetFor(10).motionMax,
    `pruned total ${total} <= ${directionBudgetFor(10).motionMax}`);
  assert.ok(says.filter((b) => PERFORMANCE(b) === 0).length >= 1, "at least one line is fully static");
  assert.ok(merged.warnings.some((w) => w.code === "performanceBudget"));
  assert.ok(!merged.warnings.some((w) => w.code === "staticLineBudget"));
});

test("prompt-compliant acting is not over-pruned", () => {
  const dialogue = { title: "雨", lines: Array.from({ length: 10 }, (_, i) =>
    ({ id: `l${i + 1}`, say: i % 2 ? "b" : "a", text: `第${i + 1}句台词的内容。` })) };
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { a: "far-left", b: "far-right" } },
    ...dialogue.lines.map((l, i) => ({ line: l.id, ...(i < 9 ? { motion: "mtn_smile01" } : {}),
      ...(i < 2 ? { actions: [{ at: 0, cast: l.say === "a" ? "b" : "a", motion: "mtn_nod01" }] } : {}) })),
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG, request: {}, config: STAGED_CONFIG });
  const says = merged.doc.beats.filter((b) => "say" in b);
  assert.equal(says.filter((b) => b.motion).length, 9, "all nine speaker motions stay");
  assert.equal(says.reduce((n, b) => n + (b.actions || []).length, 0), 2, "both listener actions stay");
  assert.ok(!merged.warnings.some((w) => w.code === "performanceBudget"), "no prune warning");
});

test("over-directed camera cuts are pruned to the measured focus budget", () => {
  const dialogue = { title: "雨", lines: Array.from({ length: 20 }, (_, i) =>
    ({ id: `l${i + 1}`, say: i % 2 ? "b" : "a", text: `第${i + 1}句台词的内容。` })) };
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { a: "far-left", b: "far-right" } },
    ...dialogue.lines.map((l, i) => ({ line: l.id, focus: i % 2 ? "b" : "a", camera: i % 3 ? "middle" : "close" })),
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG, request: {}, config: STAGED_CONFIG });
  const says = merged.doc.beats.filter((b) => "say" in b);
  const directed = says.filter((b) => b.focus !== undefined || b.camera !== undefined || b.track !== undefined);
  const structural = merged.doc.beats.filter((b) => b.scene !== undefined || b.positions !== undefined).length;
  assert.equal(directed.length, directionBudgetFor(20).focusChanges - structural);
  assert.ok(directed.length < says.length, "most lines inherit the previous shot");
  assert.ok(merged.warnings.some((w) => w.code === "focusBudget"));
  assert.ok(says.every((b) => b.track === undefined || b.focus !== undefined || b.camera !== undefined));
});

test("over-directed gaze is pruned to the measured look budget and keeps one Look offset", () => {
  const dialogue = { title: "雨", lines: Array.from({ length: 20 }, (_, i) =>
    ({ id: `l${i + 1}`, say: i % 2 ? "b" : "a", text: `第${i + 1}句台词的内容。` })) };
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { a: "far-left", b: "far-right" } },
    ...dialogue.lines.map((l, i) => ({ line: l.id,
      ...(i === 4 ? { look: -0.4, lookY: 0.1 } : { lookAt: l.say === "a" ? "b" : "a" }) })),
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG, request: {}, config: STAGED_CONFIG });
  const says = merged.doc.beats.filter((b) => "say" in b);
  const gaze = says.reduce((n, b) => n + (b.lookAt !== undefined ? 1 : 0) + (b.look !== undefined ? 1 : 0), 0);
  assert.ok(gaze <= directionBudgetFor(20).lookAt, `gaze ${gaze} <= ${directionBudgetFor(20).lookAt}`);
  assert.ok(says.some((b) => b.look !== undefined), "the independent Look offset survives");
  assert.ok(merged.warnings.some((w) => w.code === "gazeBudget"));
});

test("lookAt and look on one beat keep lookAt and warn instead of failing the parser", () => {
  const dialogue = { lines: [{ id: "l1", say: "a", text: "第一句。" }] };
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { a: "far-left" } },
    { line: "l1", lookAt: "a", look: 0.4, lookY: 0.1 },
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG, request: {}, config: STAGED_CONFIG });
  const line = merged.doc.beats.find((b) => b.text === "第一句。");
  assert.equal(line.lookAt, "a");
  for (const key of ["look", "lookY", "lookDuration"]) assert.equal(key in line, false, key);
  assert.ok(merged.warnings.some((w) => w.code === "lookChannel"));
  assert.deepEqual(parseScript(merged.doc).errors, []);
});

test("a storyboard that can never pass falls back to bare lines instead of failing the job", async () => {
  const calls = [];
  const llm = { available: true,
    async json(messages) {
      calls.push(messages.map((m) => m.content).join("\n"));
      if (calls.length === 1) return { content: JSON.stringify(CAST_DOC) };
      if (calls.length === 2) return { content: JSON.stringify(DIALOGUE_DOC) };
      return { content: JSON.stringify({ beats: [
        { scene: "stage_a", camera: "middle", positions: { a: "far-left", b: "far-right" } },
        { line: "l1", dof: 9 },
      ] }) };
    } };
  const out = await generateScript({
    llm, catalog: CATALOG, request: { prompt: "放学后", language: "zh-Hans" },
    config: STAGED_CONFIG, logger: quietLogger(),
  });
  assert.equal(calls.length, 4, "repairRounds is 0 so no repair call is made (only voiceDirection runs after fallback)");
  const spoken = out.doc.beats.filter((b) => "say" in b || "narrate" in b);
  assert.equal(spoken.length, 3, "the dialogue is restored verbatim");
  assert.equal(spoken[0].text, "今天也一起练习吧。");
  assert.ok(!("motion" in spoken[0]), "the bare fallback carries no acting");
  assert.ok(out.warnings.some((w) => String(w.message ?? w).includes("无动作演出")));
  assert.ok(out.stages.every((s) => s.stage !== "storyboard-repair"), "no repair stage was recorded");
  assert.equal(out.stages.find((s) => s.stage === "storyboard").ok, false);
});

test("line beats with no direction fields count as missing direction", () => {
  const dialogue = { title: "雨", lines: [
    { id: "l1", say: "a", text: "第一句。" },
    { id: "l2", say: "b", text: "第二句。" },
  ] };
  for (const storyboard of [
    { beats: [] },
    { beats: [{ line: "l1" }, { line: "l2" }] },
    { beats: [{ scene: "stage_a", camera: "middle", positions: { a: "far-left", b: "far-right" } },
              { line: "l1" }, { line: "l2" }] },
  ]) {
    const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG,
                                      request: {}, config: STAGED_CONFIG });
    const missing = merged.warnings.filter((warning) => warning.code === "missingDirection");
    assert.equal(missing.length, 2, JSON.stringify(storyboard));
    for (const line of merged.doc.beats.filter((beat) => "say" in beat)) {
      assert.equal(Object.keys(line).filter((key) => key !== "say" && key !== "text").length, 0);
    }
  }
});

test("pruneStoryboard keeps close-middle shot pairs atomic and cascade-cleans camera FX", () => {
  const dialogue = { lines: Array.from({ length: 12 }, (_, i) =>
    ({ id: `l${i + 1}`, say: i % 2 ? "b" : "a", text: `第${i + 1}句比较长的普通对白。` })) };
  // directionBudgetFor(12).focusChanges = round(12 * 0.446) = 5.
  // Scene positions takes 1 structural focus -> allowedLineFocus = 4.
  // We supply 3 close+middle pairs (6 line focuses), so one pair must drop as an atomic unit, never stranding a close without recovery.
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", focus: 5, positions: { a: "left", b: "right" } },
    { line: "l1", camera: "close", focus: "a", zoom: 1.08, zoomDuration: 3, dof: 0.5, dofLayers: 0, pan: 5, panDuration: 3, pedestal: -0.1 },
    { line: "l2", camera: "middle", focus: 5 },
    { line: "l3" },
    { line: "l4", camera: "close", focus: "b", zoom: 1.06, dof: 0.4 },
    { line: "l5", camera: "middle", focus: 5 },
    { line: "l6" },
    { line: "l7", camera: "close", focus: "a", zoom: 1.07, pan: -4 },
    { line: "l8", camera: "middle", focus: 5 },
    { line: "l9" },
    { line: "l10" },
    { line: "l11" },
    { line: "l12" },
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG, request: {}, config: STAGED_CONFIG });
  const says = merged.doc.beats.filter((b) => "say" in b);
  let inClose = false;
  for (const b of says) {
    if (b.camera === "close") inClose = true;
    else if (b.camera === "middle" || b.camera === "far") inClose = false;
    // Also any beat whose camera/focus was pruned must not retain orphaned zoom/dof/pan/pedestal.
    if (b.camera === undefined && b.focus === undefined) {
      assert.equal(b.zoom, undefined, "zoom cascade-cleaned when shot trimmed");
      assert.equal(b.dof, undefined, "dof cascade-cleaned when shot trimmed");
      assert.equal(b.pan, undefined, "pan cascade-cleaned when shot trimmed");
      assert.equal(b.pedestal, undefined, "pedestal cascade-cleaned when shot trimmed");
    }
  }
  assert.equal(inClose, false, "no close shot was orphaned without its recovery shot");
});

test("motion pruning preserves short reaction beats (?, !, ……, <6 chars) over long repetitive runs", () => {
  const lines = [
    { id: "l1", say: "a", text: "今天排练结束之后我们一起去练习室把新曲副歌再梳理一遍吧。" },
    { id: "l2", say: "a", text: "如果先把贝斯和吉他的进拍对齐，后面的过渡段也会顺畅很多吧。" },
    { id: "l3", say: "a", text: "虽然昨天还有几个小节有点卡顿，但多配合两次肯定没问题吧。" },
    { id: "l4", say: "b", text: "嗯！" },
    { id: "l5", say: "a", text: "……真的？" },
    { id: "l6", say: "b", text: "既然大家难得都在，不如把刚才录音里的细节也一起记下来。" },
    { id: "l7", say: "a", text: "我先把乐谱抄好，顺便把节拍器的速度标记重新确认一遍就行。" },
    { id: "l8", say: "b", text: "行！" },
  ];
  // 8 lines, each with 1 motion + 1 expression = 16 actions; motionMax for 8 lines is round(8 * 1.40) = 11.
  // Pruning must protect short reaction beats (l4 "嗯！", l5 "……真的？", l8 "行！") ahead of consecutive same-motion long runs.
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", focus: 5, positions: { a: "left", b: "right" } },
    ...lines.map((l) => ({
      line: l.id,
      motion: "mtn_smile01",
      expression: "exp_smile01",
      actions: [{ at: 0, cast: l.say === "a" ? "b" : "a", expression: "exp_idle01" }],
    })),
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue: { lines }, storyboard, catalog: CATALOG, request: {}, config: STAGED_CONFIG });
  const says = merged.doc.beats.filter((b) => "say" in b);
  assert.equal(says[3].motion, "mtn_smile01", "short '嗯！' keeps its motion");
  assert.equal(says[4].motion, "mtn_smile01", "short '……真的？' keeps its motion");
  assert.equal(says[7].motion, "mtn_smile01", "short '行！' keeps its motion");
  assert.ok(says.slice(0, 3).some((b) => b.motion === undefined), "long consecutive run trims a redundant gesture");
});

test("spreadPositions scopes width per blocking segment and preserves dz objects", () => {
  const beats = [
    { scene: "stage_a", camera: "middle", focus: 5, positions: { a: "far-left", b: { at: "far-right", dz: 0.4 } } },
    { say: "a", text: "先是两个人。" },
    { positions: { a: "left", b: { at: "center", dz: 0.8 }, c: "right" } },
    { say: "c", text: "我也来了！" },
    { positions: { a: "far-left", b: "far-right" } },
    { say: "b", text: "又只剩我们两个了。" },
  ];
  const out = spreadPositions(beats, 3, []);
  assert.equal(out[0].positions.a, "left", "2-person opening stays left");
  assert.deepEqual(out[0].positions.b, { at: "right", dz: 0.4 }, "2-person opening stays right & preserves dz");
  assert.equal(out[2].positions.a, "far-left", "3-person segment widens to far-left");
  assert.deepEqual(out[2].positions.b, { at: "center", dz: 0.8 }, "3-person middle keeps dz");
  assert.equal(out[2].positions.c, "far-right", "3-person segment widens to far-right");
  assert.equal(out[2].camera, "near", "enforceGroupShots applies near camera on 3-person segment");
  assert.equal(out[4].positions.a, "left", "returning to 2 people narrows back to left");
  assert.equal(out[4].positions.b, "right", "returning to 2 people narrows back to right");
});

test("Wave 1/2 DSL fields pass through mergeStagedScript and prepareScript cleanly", () => {
  const catalog = {
    ...CATALOG,
    frames: ["adv_frame_letterbox/adv_frame_letterbox_black"],
    postEffects: ["adv_effect_posteffect_reminiscence1"],
    sounds: [{ cue: "sound_se_adv_door_knock", label: "Door Knock" }],
  };
  const dialogue = { lines: [
    { id: "l1", say: "a", text: "……嗯。" },
    { id: "l2", say: "b", text: "怎么了？" },
    { id: "l3", say: "a", text: "没什么，走吧。" },
  ] };
  const storyboard = { beats: [
    { scene: "stage_a", transition: "dissolve", transitionDuration: 1.0, stageEnv: { type: "Light", value: 1 }, talkWindow: "center",
      camera: "middle", focus: 5, positions: { a: "left", b: { at: "right", dz: 0.6 } } },
    { line: "l1", motion: "mtn_idle01", thought: true, ignoreLipSync: true, ease: "OutSine",
      camera: "close", focus: "a", focusSharp: true, focusTargetHead: true, cameraDelay: 0.1,
      dof: 0.5, dofLayers: 0, look: 0.4, lookY: -0.6, lookDuration: 0.4,
      role: 10, roleDuration: 0.5, tilt: 5, tiltDuration: 0.5,
      frame: "adv_frame_letterbox_black", frameAction: "Show_anime", frameDuration: 0.5,
      postEffect: "adv_effect_posteffect_reminiscence1", postEffectDuration: 0.5,
      brightness: { target: "bg", value: 0.6, duration: 0.5 },
      zoom: "1.06", zoomDuration: "3.5",
      bgm: "bgm_a", bgmFade: 1.0, bgmVolume: 0.8, bgmStart: 1.5 },
    { hideTalk: true },
    { pause: 0.6 },
    { line: "l2", camera: "middle", focus: 5, look: "stop", role: 0, tilt: 0,
      move: { cast: "a", dir: "down", distance: 0.2, duration: 0.4 },
      angle: { cast: "b", z: -8, duration: 0.4 },
      shake: { target: "ui", power: 4, duration: 0.4 },
      cameraShake: "start", cameraShakeFade: 0.2, cameraShakeStrength: 0.5,
      frameStop: true, postEffectStop: true, bgm: "stop", bgmFade: 0.8 },
    { line: "l3", lookAt: "stop", cameraShake: "stop", hideTalk: false,
      brightness: { target: "bg", value: 1, duration: 0.4 } },
    { subtitles: { text: "傍晚", duration: 1.0 } },
    { still: { stop: true }, duration: 0.5 },
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog, request: {}, config: STAGED_CONFIG });
  assert.equal(merged.warnings.filter((w) => w.code === "orphanField").length, 0,
               `unexpected orphanField: ${JSON.stringify(merged.warnings)}`);
  const l1 = merged.doc.beats.find((b) => b.say === "a" && b.text === "……嗯。");
  assert.equal(l1.thought, true);
  assert.equal(l1.ignoreLipSync, true);
  assert.equal(l1.ease, "OutSine");
  assert.equal(l1.focusSharp, true);
  assert.equal(l1.focusTargetHead, true);
  assert.equal(l1.frame, "adv_frame_letterbox/adv_frame_letterbox_black");
  assert.equal(l1.postEffect, "adv_effect_posteffect_reminiscence1");
  const l2 = merged.doc.beats.find((b) => b.say === "b");
  assert.equal(l2.look, "stop");
  assert.equal(l2.frameStop, true);
  assert.equal(l2.postEffectStop, true);
  assert.equal(l2.cameraShake, "start");
  assert.deepEqual(l2.shake, { target: "ui", power: 4, duration: 0.4 });
  const prepped = prepareScript({ doc: merged.doc, catalog, request: {}, config: STAGED_CONFIG, logger: quietLogger() });
  assert.deepEqual(prepped.errors, [], `prepareScript errors: ${JSON.stringify(prepped.errors)}`);
  const preppedL1 = prepped.doc.beats.find((b) => b.say === "a" && b.text === "……嗯。");
  assert.equal(preppedL1.zoom, 1.06);
  assert.equal(preppedL1.zoomDuration, 3.5);
});

test("enforceGroupShots drops orphan ease when stripping group zoom and preserves zoom on carried single-person close-up", () => {
  const beats = [
    { scene: "stage_a", music: "bgm_a", camera: "far", focus: 5, positions: { a: "far-left", b: "center", c: "far-right" } },
    { say: "a", text: "大家先听我说。", zoom: 1.06, zoomDuration: 3, ease: "OutSine", cameraDelay: 0.2 },
    { say: "b", text: "……为什么偏偏这样。", focus: "b", camera: "close", focusTargetHead: true },
    { say: "b", text: "总觉得一说出来就会散掉。", zoom: 1.06, zoomDuration: 3, ease: "OutSine", bgm: "stop" },
    { say: "c", text: "退回全景。", focus: 5, camera: "far" },
  ];
  const warnings = [];
  enforceGroupShots(beats, 3, warnings);
  assert.equal(beats[1].zoom, undefined, "group zoom push-in stripped");
  assert.equal(beats[1].ease, undefined, "orphan ease cleaned when zoom stripped");
  assert.equal(beats[1].cameraDelay, undefined, "orphan cameraDelay cleaned when zoom stripped");
  assert.equal(beats[3].zoom, 1.06, "follow-up beat inside single close-up keeps push-in zoom");
  assert.equal(beats[3].ease, "OutSine", "follow-up beat keeps ease alongside zoom");
  const parsed = parseScript({
    format: "ournotes.story-script/1", base: "stories/1.json", language: "zh-Hans", title: "群像测试",
    cast: { a: { model: "m_a", name: "灯" }, b: { model: "m_b", name: "爽世" }, c: { model: "m_a", name: "爱音" } },
    beats,
  });
  assert.deepEqual(parsed.errors, [], `unexpected parse errors: ${JSON.stringify(parsed.errors)}`);
});

test("spreadPositions places 4/5-person casts without clipping, recovers out of close/far on speaker switches, and strips colliding durations", () => {
  const beats = [
    { scene: "stage_a", camera: "near", focus: 5, positions: { a: "left", b: "center-left", c: "center", d: "right" } },
    { say: "a", text: "一。", camera: "close", focus: "a" },
    { say: "d", text: "二。" },
    { positions: { a: "far-left", b: "left", c: "center", d: "right", e: "far-right" } },
    { say: "e", text: "三。", focus: 5, focusDuration: 1.5, track: 0.4, trackDuration: 1.5, pan: 10, panDuration: 2, pedestal: -0.1, pedestalDuration: 1.5 },
  ];
  const warnings = [];
  spreadPositions(beats, 5, warnings);
  assert.deepEqual(beats[0].positions, { a: "far-left", b: "left", c: "right", d: "far-right" });
  assert.equal(beats[2].camera, "near", "switching speakers after close auto-recovers to near");
  assert.equal(beats[2].focus, 5);
  assert.deepEqual(beats[3].positions, { a: "far-left", b: "left", c: "center", d: "right", e: "far-right" });
  assert.equal(beats[3].camera, "near");
  assert.equal(beats[4].focusDuration, undefined, "colliding focusDuration stripped alongside pan/pedestal");
  assert.equal(beats[4].trackDuration, undefined, "colliding trackDuration stripped alongside pan");
  assert.ok(warnings.some((w) => w.code === "closeRecover"));
});

test("focusBudget preserves distinct paired dramatic close-ups at budget + 1 while still trimming redundant cuts", () => {
  const budget = directionBudgetFor(20);
  const targetLineCuts = budget.focusChanges - 1; // 1 structural scene beat
  const dialogue = { title: "雨", lines: Array.from({ length: 20 }, (_, i) =>
    ({ id: `l${i + 1}`, say: i % 2 ? "b" : "a", text: `第${i + 1}句台词的内容。` })) };
  // Build targetLineCuts + 1 distinct non-redundant line focus changes containing a paired dramatic close-up.
  const lineDirects = new Map([
    [1, { focus: "a", camera: "near" }],
    [3, { focus: "b", camera: "near" }],
    [5, { focus: "a", camera: "close" }],
    [6, { focus: 5, camera: "middle" }],
  ]);
  let idx = 8;
  while (lineDirects.size < targetLineCuts + 1 && idx < 20) {
    lineDirects.set(idx, { focus: idx % 2 ? "b" : "a", camera: "near" });
    idx += 1;
  }
  const storyboard = { beats: [
    { scene: "stage_a", camera: "middle", positions: { a: "far-left", b: "far-right" } },
    ...dialogue.lines.map((l, i) => ({ line: l.id, ...(lineDirects.get(i) || {}) })),
  ] };
  const merged = mergeStagedScript({ plan: PLAN2, dialogue, storyboard, catalog: CATALOG, request: {}, config: STAGED_CONFIG });
  const closeBeat = merged.doc.beats.find((b) => b.camera === "close");
  assert.ok(closeBeat, "paired dramatic close-up is not dropped when total is merely budget + 1");
  assert.ok(!merged.warnings.some((w) => w.code === "focusBudget"));
});

test("EXPRESSION_NOTES accurately flags exp_grinning01 and shadow expressions, and expressionListFor surfaces core benign expressions first", () => {
  const tomoriExpressions = [
    "exp_grinning01", "exp_shadow01", "exp_smile04", "exp_sad01", "exp_surprised03", "exp_angry01",
    "exp_cry02", "exp_sad03", "exp_idle04", "exp_salk01", "exp_idle02", "exp_cry03",
    "exp_idle03", "exp_surprised02", "exp_bsmile01", "exp_smile03", "exp_smile01", "exp_idle01",
  ];
  const formatted = expressionListFor(tomoriExpressions);
  assert.match(formatted, /exp_idle01（平静）/, "core exp_idle01 must not be truncated past MAX_EXPRESSIONS");
  assert.match(formatted, /exp_smile01（微笑）/, "core exp_smile01 must not be truncated past MAX_EXPRESSIONS");
  assert.match(formatted, /exp_grinning01（[^）]*阴影[^）]*严禁用于温暖/, "exp_grinning01 note warns of dark shadow");
  assert.doesNotMatch(formatted, /exp_grinning01（咧嘴笑）/);
  const grinningEntry = EXPRESSION_NOTES.find(([re]) => re.test("exp_grinning01"));
  assert.ok(grinningEntry && /阴影|黑化/.test(grinningEntry[1]));
  const shadowEntry = EXPRESSION_NOTES.find(([re]) => re.test("exp_shadow01"));
  assert.ok(shadowEntry && /阴影|阴郁/.test(shadowEntry[1]));
});

test("mergeStagedScript and single-pass sanitizeOminousExpressions replace exp_grinning01 and shadow expressions on warm farewells unless dark intent is present", async () => {
  const catalogWithGrinning = {
    ...CATALOG,
    models: [
      {
        ...CATALOG.models[0],
        expressions: ["exp_grinning01", "exp_shadow01", "exp_sad01", "exp_smile01", "exp_idle01"],
      },
      {
        ...CATALOG.models[1],
        expressions: ["exp_shadow01", "exp_smile01", "exp_idle01"],
      },
    ],
  };
  const dialogue = {
    title: "放学后",
    lines: [
      { id: "l1", say: "a", text: "副歌后面……一直写不下去。" },
      { id: "l2", say: "a", text: "……嗯，明天见。" },
      { id: "l3", say: "b", text: "谢谢你，明天见！" },
    ],
  };
  const storyboard = {
    beats: [
      { scene: "stage_a", camera: "middle", focus: 5, positions: { a: "left", b: "right" } },
      { line: "l1", motion: "mtn_idle01", expression: "exp_shadow01" },
      {
        line: "l2",
        motion: "mtn_nod01",
        expression: "exp_grinning01",
        actions: [{ at: 0, cast: "b", expression: "exp_shadow01" }],
      },
      { line: "l3", motion: "mtn_smile01", expression: "exp_shadow01" },
    ],
  };
  const merged = mergeStagedScript({
    plan: { ...PLAN2, tone: "认真谈心", event: "鼓励彼此继续练习" },
    dialogue,
    storyboard,
    catalog: catalogWithGrinning,
    request: { prompt: "写一段练习后的温暖对话" },
    config: STAGED_CONFIG,
  });
  const says = merged.doc.beats.filter((b) => "say" in b);
  assert.equal(says[0].expression, "exp_shadow01", "gloomy line keeps exp_shadow01");
  assert.equal(says[1].expression, "exp_smile01", "warm farewell replaces exp_grinning01 with exp_smile01");
  assert.equal(says[1].actions[0].expression, "exp_smile01", "listener shadow on warm farewell replaced with exp_smile01");
  assert.equal(says[2].expression, "exp_smile01", "warm gratitude farewell replaces exp_shadow01 with exp_smile01");
  assert.ok(merged.warnings.some((w) => w.code === "ominousExpression"));

  // Dark / sinister intent preserves exp_grinning01
  const darkBeats = [
    { scene: "stage_a", positions: { a: "left" } },
    { say: "a", text: "呵呵……别怪我，明天见的时候就知道了。", motion: "mtn_nod01", expression: "exp_grinning01" },
  ];
  const darkReplaced = sanitizeOminousExpressions(darkBeats, {
    cast: PLAN2.cast,
    catalog: catalogWithGrinning,
    request: { prompt: "万圣节鬼屋吓唬大家" },
  });
  assert.equal(darkReplaced, 0);
  assert.equal(darkBeats[1].expression, "exp_grinning01");

  // Single-pipeline generation also sanitizes exp_grinning01 on warm farewells
  const singleDoc = {
    format: "ournotes.story-script/1",
    base: "stories/1.json",
    language: "zh-Hans",
    title: "测试",
    cast: { a: { model: "m_a", name: "灯" }, b: { model: "m_b", name: "爽世" } },
    beats: [
      { scene: "stage_a", location: "教室", camera: "middle", positions: { a: "left", b: "right" } },
      { say: "b", text: "那今天先练到这里吧。", motion: "mtn_smile01", expression: "exp_smile01" },
      { say: "a", text: "……嗯，明天见。", motion: "mtn_nod01", expression: "exp_grinning01" },
    ],
  };
  const llm = { available: true, async json() { return { content: JSON.stringify(singleDoc) }; } };
  const singleOut = await generateScript({
    llm,
    catalog: catalogWithGrinning,
    request: { prompt: "练习结束道别", language: "zh-Hans" },
    config: CONFIG,
    logger: quietLogger(),
  });
  assert.equal(singleOut.doc.beats[2].expression, "exp_smile01");
  assert.ok(singleOut.warnings.some((w) => w.code === "ominousExpression"));

  // Positive/healing prompts mentioning "阴影" or casual slang ("累死了") must not block sanitization,
  // and negated reassurance ("不用担心，明天见") replaces shadow/pale02/mad01 expressions cleanly.
  const healingBeats = [
    { scene: "stage_a", positions: { a: "left", b: "right" } },
    { say: "a", text: "累死了，不过今天真开心，明天见！", motion: "mtn_nod01", expression: "exp_grinning01" },
    { say: "b", text: "不用担心，明天见。", motion: "mtn_smile01", expression: "exp_pale02" },
    { say: "a", text: "别难过了，谢谢你。", motion: "mtn_smile01", expression: "exp_shadow01" },
    { say: "b", text: "……太好了，大家明天见！", motion: "mtn_nod01", expression: "exp_mad01" },
  ];
  const healingCatalog = {
    ...CATALOG,
    models: [
      { ...CATALOG.models[0], expressions: ["exp_grinning01", "exp_shadow01", "exp_mad01", "exp_smile01", "exp_idle01"] },
      { ...CATALOG.models[1], expressions: ["exp_pale02", "exp_mad01", "exp_smile01", "exp_idle01"] },
    ],
  };
  const healingReplaced = sanitizeOminousExpressions(healingBeats, {
    cast: PLAN2.cast,
    catalog: healingCatalog,
    request: { prompt: "走出心理阴影，温暖约定明天见" },
  });
  assert.equal(healingReplaced, 4);
  assert.equal(healingBeats[1].expression, "exp_smile01");
  assert.equal(healingBeats[2].expression, "exp_smile01");
  assert.equal(healingBeats[3].expression, "exp_smile01");
  assert.equal(healingBeats[4].expression, "exp_smile01");

  // Even under a dark prompt, a warm relief farewell without sinister wording in the line itself is sanitized,
  // whereas an ominous non-warm line in the same dark scene preserves exp_grinning01.
  const mixedDarkBeats = [
    { scene: "stage_a", positions: { a: "left" } },
    { say: "a", text: "……我就在你后面看着你。", motion: "mtn_idle01", expression: "exp_grinning01" },
    { say: "a", text: "终于走出来了，大家明天见！", motion: "mtn_nod01", expression: "exp_grinning01" },
  ];
  const mixedReplaced = sanitizeOminousExpressions(mixedDarkBeats, {
    cast: PLAN2.cast,
    catalog: healingCatalog,
    request: { prompt: "万圣节鬼屋吓唬大家" },
  });
  assert.equal(mixedReplaced, 1);
  assert.equal(mixedDarkBeats[1].expression, "exp_grinning01");
  assert.equal(mixedDarkBeats[2].expression, "exp_smile01");
});

test("prepareScript normalizes TTS acting fields, strips identity words, clamps speed, and caps specialScene", () => {
  const beats = [
    { scene: "stage_a", location: "教室", camera: "middle", positions: { a: "left", b: "right" } },
    ...Array.from({ length: 10 }, (_, i) => ({
      say: i % 2 ? "b" : "a",
      text: i === 9 ? "どうしてもダメなんだ……！！" : `第${i + 1}句台词。`,
      emotion: i === 9 ? "伤心" : "温柔",
      ttsCaption: i === 0
        ? "若い女性の低い声で、少し照れながら優しく話している。"
        : "今にも泣き出しそうな様子で震えながら話している。",
      ttsSpeed: i === 9 ? 1.5 : 1.3,
      specialScene: i >= 5, // 5/10 = 50%, must be capped to <= 15% (1 line)
      ...(i === 0 ? { ttsText: "ちょっと照れるね。" } : {}),
    })),
  ];
  const r = prepareScript({
    doc: script({ beats }),
    catalog: CATALOG, request: {}, config: CONFIG, logger: quietLogger(),
  });
  assert.deepEqual(r.errors, []);
  const says = r.script.beats.filter((b) => b.kind === "say");
  assert.equal(says.length, 10);
  assert.equal(says[0].ttsText, "ちょっと照れるね。");
  assert.doesNotMatch(says[0].ttsCaption, /若い女性|低い声/, "identity words are stripped from ttsCaption");
  assert.match(says[0].ttsCaption, /照れながら|優しく/);
  assert.equal(says[0].ttsSpeed, 1.08, "normal line speed is clamped to [0.92, 1.08]");
  const specials = says.filter((b) => b.specialScene === true);
  assert.equal(specials.length, 1, "specialScene is deterministically capped at <= 15% (1 of 10 lines)");
  assert.equal(says[9].specialScene, true, "the climax exclamation line wins the specialScene budget");
  assert.equal(says[9].ttsSpeed, 1.18, "specialScene speed is clamped to [0.85, 1.18]");
  assert.equal(says[5].specialScene, false, "demoted specialScene line becomes normal");
  assert.equal(says[5].ttsSpeed, 1.08, "demoted line speed is re-clamped to normal bounds");
});

test("voiceDirection prompt aligns with Live2D expressions, normalizer caps specialScene, and partial output falls back cleanly", () => {
  const doc = script({
    beats: [
      { scene: "stage_a", location: "教室", camera: "middle", positions: { a: "left", b: "right" } },
      ...Array.from({ length: 10 }, (_, i) => ({
        say: i % 2 ? "b" : "a",
        text: i === 8 ? "……もう無理！！" : `台词${i + 1}`,
        motion: "mtn_idle01",
        expression: i === 8 ? "exp_sad01" : "exp_smile01",
      })),
    ],
  });
  const [sys, usr] = buildVoiceDirectionMessages({
    plan: { ...CAST_DOC, tone: "切なく張り詰めた雰囲気" },
    doc,
    request: { prompt: "放学后" },
    config: STAGED_CONFIG,
  });
  assert.match(sys.content, /Live2D expression/);
  assert.match(sys.content, /若い女性/);
  assert.match(usr.content, /切なく張り詰めた雰囲気/);
  assert.match(usr.content, /exp_sad01/);
  assert.match(usr.content, /scene=教室/);

  const warnings = [];
  const applied = applyVoiceDirection({
    doc,
    direction: {
      lines: [
        { id: "v1", emotion: "开心", ttsCaption: "少女の声で、明るく弾むように話している。", ttsSpeed: 1.25, specialScene: false },
        { id: "v2", emotion: "温柔", ttsCaption: "穏やかに寄り添うように話す。", ttsSpeed: 0.80, specialScene: false },
        { id: "v5", emotion: "担忧", ttsCaption: "不安げに息を詰めて話す。", ttsSpeed: 0.90, specialScene: true },
        { id: "v9", emotion: "伤心", ttsCaption: "泣き叫ぶように震えながら訴える。", ttsSpeed: 1.30, specialScene: true, ttsText: "……っ" },
      ],
    },
    warnings,
  });
  assert.equal(applied.applied, 4, "partial LLM output applies matched lines and leaves others untouched");
  assert.equal(applied.specialScenes, 1, "10-line script caps specialScene to 1");
  assert.equal(applied.demotedSpecialScenes, 1);
  assert.ok(warnings.some((w) => w.code === "specialSceneBudget"));
  assert.doesNotMatch(doc.beats[1].ttsCaption, /少女の声/);
  assert.equal(doc.beats[1].ttsSpeed, 1.08);
  assert.equal(doc.beats[2].ttsSpeed, 0.92);
  assert.notEqual(doc.beats[5].specialScene, true);
  assert.equal(doc.beats[5].ttsSpeed, 0.92, "demoted specialScene speed re-clamped to normal min 0.92");
  assert.equal(doc.beats[9].specialScene, true);
  assert.equal(doc.beats[9].ttsSpeed, 1.18);
  assert.match(doc.beats[9].ttsText, /😭/, "non-verbal ……っ with crying caption maps to 😭 vocal cue");

  // Graceful fallback on completely empty/invalid direction
  const empty = normalizeVoiceDirection({ raw: null, doc });
  assert.equal(empty.applied, 0);
});

test("staged pipeline runs Pass A/B adaptive RAG, grounds stages, attaches meta.rag, and runs surgical dialogue polish", async () => {
  const ragCalls = [];
  const fakeRetriever = {
    async retrieve(req) {
      ragCalls.push(req);
      if (req.stage === "cast") {
        return {
          mode: "hybrid", model: "bge-m3", queries: [req.prompt],
          candidateCount: 4, selectedCount: 1, totalChars: 48, charBudget: 1500, topScore: 0.72, latencyMs: 5,
          sections: { canonPlot: [{ text: "[官方设定] 放学后的教室经常下雨。" }], dialogueVoice: [], worldviewLore: [] },
          promptBlock: "## 官方剧情与设定参考（仅作事实、关系与口吻参考，严禁照抄原句或复述原剧情）\n### 相关官方剧情与事件参考\n[官方设定] 放学后的教室经常下雨。",
        };
      }
      return {
        mode: "hybrid", model: "bge-m3", queries: [req.prompt],
        candidateCount: 6, selectedCount: 2, totalChars: 96, charBudget: 1800, topScore: 0.78, latencyMs: 8,
        sections: {
          canonPlot: [],
          dialogueVoice: [{ text: "[雨天样本 | 灯, 爽世]\n灯: ……伞忘带了。\n爽世: 一起撑吧。" }],
          worldviewLore: [{ text: "[教室设定] 窗边放着吉他盒。" }],
        },
        promptBlock: "## 官方剧情与设定参考（仅作事实、关系与口吻参考，严禁照抄原句或复述原剧情）\n### 角色口吻与互动对白样本\n[雨天样本 | 灯, 爽世]\n灯: ……伞忘带了。\n爽世: 一起撑吧。",
      };
    },
  };

  const castWithUnderstanding = {
    ...CAST_DOC,
    understanding: {
      explicitRequests: ["放学后教室躲雨"],
      implicitSubtext: "两人都想多留一会儿",
      relationshipDynamic: "轻微拘谨但互相关心",
      emotionalArc: "沉默试探 -> 轻微放松 -> 自然同行",
      canonHooks: ["RiNG 排练后的雨天"],
      avoidList: ["避免说教总结"],
    },
    pairwiseAddress: [{ from: "b", to: "a", zh: "小灯", ja: "燈ちゃん" }],
    retrievalQueries: { plot: "放学后下雨教室", voice: "灯 爽世 日常对话", worldview: "教室吉他盒" },
  };
  const clicheDialogue = {
    title: "雨",
    lines: [
      { say: "a", text: "（低头轻笑）其实我一直想说，谢谢你总是这么温柔。" },
      { say: "b", text: "嗯。" },
      { narrate: "窗外的雨声很轻。" },
    ],
  };

  const calls = [];
  const llm = {
    available: true,
    async json(messages, opts = {}) {
      calls.push({ label: opts.label, temperature: opts.temperature, text: messages.map((m) => m.content).join("\n") });
      if (opts.label === "cast") return { content: JSON.stringify(castWithUnderstanding) };
      if (opts.label === "dialogue") return { content: JSON.stringify(clicheDialogue) };
      if (opts.label === "dialogue-polish") {
        return { content: JSON.stringify({ replacements: [{ id: "l1", text: "……雨还没停，谢谢你陪我等。" }] }) };
      }
      if (opts.label === "storyboard") return { content: JSON.stringify(STORYBOARD_DOC) };
      return { content: JSON.stringify(VOICE_DIRECTION_DOC) };
    },
  };

  const out = await generateScript({
    llm, catalog: CATALOG, request: { prompt: "放学后在教室躲雨", language: "zh-Hans" },
    config: STAGED_CONFIG, retriever: fakeRetriever, logger: quietLogger(),
  });

  assert.equal(ragCalls.length, 2, "Pass A (cast) and Pass B (dialogue) both ran");
  assert.equal(ragCalls[0].stage, "cast");
  assert.equal(ragCalls[1].stage, "dialogue");
  assert.deepEqual(ragCalls[1].retrievalQueries, castWithUnderstanding.retrievalQueries);

  const castCall = calls.find((c) => c.label === "cast");
  const dialogueCall = calls.find((c) => c.label === "dialogue");
  const polishCall = calls.find((c) => c.label === "dialogue-polish");
  const storyboardCall = calls.find((c) => c.label === "storyboard");
  const vdCall = calls.find((c) => c.label === "voice-direction");

  assert.match(castCall.text, /放学后的教室经常下雨/, "Pass A RAG grounded cast stage");
  assert.match(dialogueCall.text, /一起撑吧/, "Pass B RAG grounded dialogue stage");
  assert.match(dialogueCall.text, /小灯/, "pairwiseAddress injected into dialogue stage");
  assert.ok(polishCall, "surgical dialogue-polish triggered on cliche line");
  assert.equal(polishCall.temperature, 0.35);
  assert.match(storyboardCall.text, /窗边放着吉他盒/, "storyboard receives worldviewLore cues");
  assert.doesNotMatch(storyboardCall.text, /一起撑吧/, "storyboard stays lean without raw dialogue exemplars");
  assert.match(vdCall.text, /沉默试探 -> 轻微放松/, "voiceDirection receives emotionalArc");

  assert.equal(out.doc.beats[1].text.replace(/\n/g, ""), "……雨还没停，谢谢你陪我等。", "polished line replaced cliche draft");
  // The linter also reports prompt-coverage gaps (the ask 放学后教室躲雨 / the canon hook are only partly echoed),
  // which a single-line surgical rewrite is not expected to clear; polish must still reduce the total.
  assert.ok(out.normalization.dialogueLint.before >= 2);
  assert.match(polishCall.text, /therapyCliche/, "the cliche line was the one queued for polish");
  assert.ok(out.normalization.dialogueLint.after < out.normalization.dialogueLint.before);
  assert.equal(out.normalization.dialogueLint.polished, true);
  assert.equal(out.meta.rag.mode, "hybrid");
  assert.equal(out.meta.rag.selectedCount, 2);
});

const UNDERSTANDING_DOC = {
  explicitRequests: ["爱音把伞借给灯"],
  implicitSubtext: "灯不想欠人情，嘴上推辞",
  relationshipDynamic: "互相打趣又暗暗照顾",
  emotionalArc: "轻快拌嘴到安静收尾",
  turningPoint: "看见灯的谱子被雨打湿，爱音收起玩笑语气",
  openingMotif: "便利店门口的塑料伞架",
  closingCallback: "灯把伞收好，说明天在天台还",
  characterGoals: [{ cast: "a", wants: "把伞塞给对方", hides: "担心被说多管闲事" }],
  canonHooks: ["水濑女子学园天台"],
  avoidList: ["避免说教总结"],
};

test("normalizeCastPlan parses turningPoint/motif/callback/characterGoals and stays backward compatible", () => {
  const plan = normalizeCastPlan(
    { ...CAST_DOC, understanding: UNDERSTANDING_DOC },
    { catalog: CATALOG, request: { prompt: "雨天放学后便利店门口" }, config: STAGED_CONFIG },
  );
  assert.ok(plan?.understanding);
  assert.equal(plan.understanding.turningPoint, UNDERSTANDING_DOC.turningPoint);
  assert.equal(plan.understanding.openingMotif, UNDERSTANDING_DOC.openingMotif);
  assert.equal(plan.understanding.closingCallback, UNDERSTANDING_DOC.closingCallback);
  assert.deepEqual(plan.understanding.characterGoals, [
    { cast: "a", wants: "把伞塞给对方", hides: "担心被说多管闲事" },
  ]);

  const legacy = normalizeCastPlan(CAST_DOC, { catalog: CATALOG, request: {}, config: STAGED_CONFIG });
  assert.ok(legacy);
  assert.equal(legacy.understanding, null, "plans without understanding still parse");
});

test("formatCanonGroundingBrief keeps user prompt, drama anchors, canon facts and voice samples in clean sections", () => {
  const plan = normalizeCastPlan(
    { ...CAST_DOC, understanding: UNDERSTANDING_DOC },
    { catalog: CATALOG, request: {}, config: STAGED_CONFIG },
  );
  const firstLine = "这是第一行完整摘录，用来确认长摘录只按整行保留，绝不在句子中间被切断。";
  const secondLine = "这是第二行完整摘录，预算不足时整行丢弃，而不是留下半句话。";
  const ragContext = {
    promptBlock: "legacy-prompt-block",
    sections: {
      canonPlot: [{ text: `${firstLine}\n${secondLine}` }],
      worldviewLore: [],
      dialogueVoice: [{ text: "灯：……伞忘带了。\n爽世：一起撑吧。" }],
    },
  };
  const scene = "雨天放学后，爱音在便利店门口把伞塞给灯。";
  const brief = formatCanonGroundingBrief({ request: { prompt: scene }, plan, ragContext, stage: "dialogue", maxChars: 40 });
  assert.match(brief, /## 用户原始需求/);
  assert.ok(brief.includes(scene));
  assert.match(brief, /中段转折点/);
  assert.match(brief, /便利店门口的塑料伞架/);
  assert.match(brief, /### 相关官方剧情与事件参考/);
  assert.ok(brief.includes(firstLine));
  assert.ok(!brief.includes(secondLine), "over-budget excerpt is dropped whole, never split");
  assert.ok(!brief.includes("legacy-prompt-block"), "sections take precedence over the legacy promptBlock");
  for (const line of brief.split("\n")) {
    if (!line.startsWith("这是第")) continue;
    assert.ok([firstLine, secondLine].includes(line), `partial line leaked: ${line}`);
  }

  const full = formatCanonGroundingBrief({ request: { prompt: scene }, plan, ragContext, stage: "dialogue", maxChars: 4000 });
  assert.match(full, /### 官方对白口吻样本/);
  assert.match(full, /一起撑吧/);
  assert.match(full, /严禁照抄原句/);
});

test("staged and single prompts carry the original request, motif anchors, Our Notes DNA and the anti-cliche guardrails", () => {
  const plan = normalizeCastPlan(
    { ...CAST_DOC, understanding: UNDERSTANDING_DOC },
    { catalog: CATALOG, request: {}, config: STAGED_CONFIG },
  );
  const prompt = "雨天放学后，爱音在便利店门口把伞塞给灯";
  const request = { prompt, language: "zh-Hans", targetMinutes: 2 };
  const dialogue = { title: "雨", lines: [
    { id: "l1", say: "a", text: "今天也……一起练习吧。" },
    { id: "l2", say: "b", text: "嗯。" },
  ] };

  const dialogueMessages = buildDialogueMessages({ plan, catalog: CATALOG, request, config: STAGED_CONFIG });
  const dialogueText = dialogueMessages[1].content;
  assert.ok(dialogueText.includes(prompt), "user prompt must survive Stage 1 paraphrasing");
  assert.match(dialogueText, /中段转折点/);
  assert.match(dialogueText, /便利店门口的塑料伞架/);
  assert.match(dialogueText, /角色化学反应/);
  assert.match(dialogueText, /欲言又止/);
  assert.doesNotMatch(dialogueText, /6 条以上/);
  assert.match(dialogueText, /单行最多 22 个全角字符/);

  const storyboardMessages = buildStoryboardMessages({ plan, dialogue, catalog: CATALOG, request, config: STAGED_CONFIG });
  assert.match(storyboardMessages[1].content, /导演锚点/);
  assert.match(storyboardMessages[1].content, /爱音把伞借给灯/);
  assert.match(storyboardMessages[1].content, /对齐中段转折点/);

  const doc = { beats: [{ scene: "stage_a", positions: { a: "left", b: "right" } }, { say: "a", text: "今天也……一起练习吧。" }, { say: "b", text: "嗯。" }] };
  const voiceMessages = buildVoiceDirectionMessages({ plan, doc, request, config: STAGED_CONFIG });
  assert.match(voiceMessages[1].content, /导演锚点/);
  assert.match(voiceMessages[1].content, /声演规则/);
  assert.match(voiceMessages[1].content, /爱音把伞借给灯/);

  const singleMessages = buildStoryMessages({
    catalog: CATALOG,
    request,
    config: CONFIG,
    plan,
    ragContext: { promptBlock: "### 角色口吻与互动对白样本\n灯: ……伞忘带了。" },
  });
  const singleText = singleMessages[1].content;
  assert.match(singleText, /官方质感与反 AI 套话/);
  assert.match(singleText, /导演锚点/);
  assert.match(singleText, /便利店门口的塑料伞架/);
  assert.match(singleText, /## 官方剧情与设定参考/);
  assert.match(singleText, /严禁照抄原句或复述原事件/);
  assert.ok(singleText.includes(prompt));
});
