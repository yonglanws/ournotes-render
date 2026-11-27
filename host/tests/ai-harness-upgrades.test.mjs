import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
  buildLocalizedDirectorReviewHints,
  compactSupersededAgentMessages,
  createStoryAgentToolkit,
  runAgenticStoryGeneration,
  runPhase1Exploration,
} from "../ai/agentTools.js";
import { lintDialogue } from "../ai/dialogueLinter.js";
import { LLMClient } from "../ai/llm.js";
import { parsePersona } from "../ai/personas.js";
import { repairSpokenStageDirections } from "../ai/ttsText.js";
import { CanonRetriever } from "../rag/retriever.js";
import { RAG_DOMAIN } from "../rag/vectorIndex.js";
import {
  applyDirectorReviewPatches,
  buildDialoguePolishMessages,
  buildDirectorReviewMessages,
  enforceCameraAndGazeBudgets,
  normalizeDirectorReviewResult,
} from "../ai/staged.js";
import { generateScript } from "../ai/storyWriter.js";
import { selectPromptStages } from "../ai/catalogSelection.js";
import { loadConfig } from "../config.js";
import { quietLogger, tmpDir } from "./helpers.mjs";

const CATALOG = {
  manifest: "stories/1.json",
  language: "zh-Hans",
  languages: ["zh-Hans"],
  stages: [{ id: "stage_cafe", caption: "咖啡店" }],
  music: [{ cue: "bgm_daily", caption: "温柔日常" }],
  sounds: [{ id: "se_cup", caption: "放下茶杯" }],
  models: [
    {
      id: "m_tomori",
      name: "灯",
      character: "tomori",
      group: "MyGO!!!!!",
      motions: ["mtn_idle01_L", "mtn_nod01_L", "mtn_sad01_L"],
      expressions: ["exp_idle01", "exp_sad01", "exp_smile01", "exp_serious01"],
      defaultMotion: "mtn_idle01_L",
      defaultExpression: "exp_idle01",
    },
    {
      id: "m_anon",
      name: "爱音",
      character: "anon",
      group: "MyGO!!!!!",
      motions: ["mtn_idle01_R", "mtn_nod01_R", "mtn_smile01_R"],
      expressions: ["exp_idle01", "exp_smile01", "exp_bsmile01", "exp_serious01"],
      defaultMotion: "mtn_idle01_R",
      defaultExpression: "exp_idle01",
    },
  ],
};

const BASE_CONFIG = {
  story: { maxLines: 40, targetMinutes: 1, maxOnStage: 3, font: "sans", personas: [] },
  llm: {
    enabled: true,
    model: "test-model",
    pipeline: "agent",
    agentMaxSteps: 8,
    repairRounds: 1,
    voiceDirection: false,
    directorReview: false,
    agentFallbackToStaged: true,
  },
};

test("LLMClient sends OpenAI tools/tool_choice, parses toolCalls, and flags toolCallingUnsupported", async () => {
  const bodies = [];
  const realFetch = globalThis.fetch;
  let mode = "tool";
  globalThis.fetch = async (_url, opts) => {
    bodies.push(JSON.parse(opts.body));
    if (mode === "unsupported") {
      return new Response("unknown field: tool_choice is not supported", { status: 400 });
    }
    return new Response(JSON.stringify({
      choices: [{
        finish_reason: "tool_calls",
        message: {
          content: null,
          tool_calls: [{ id: "tc_1", type: "function", function: { name: "lookup_character", arguments: '{"query":"灯"}' } }],
        },
      }],
    }), { status: 200 });
  };

  try {
    const client = new LLMClient({
      enabled: true, baseUrl: "https://api.example.com/v1", model: "test", apiKey: "k", retries: 0,
    }, { logger: quietLogger() });

    const r = await client.chat([{ role: "user", content: "hi" }], {
      tools: [{ type: "function", function: { name: "lookup_character", parameters: { type: "object" } } }],
      toolChoice: "auto",
    });
    assert.equal(r.toolCalls.length, 1);
    assert.equal(r.toolCalls[0].function.name, "lookup_character");
    assert.equal(bodies[0].tool_choice, "auto");

    mode = "unsupported";
    await assert.rejects(
      () => client.chat([{ role: "user", content: "hi" }], { tools: bodies[0].tools, toolChoice: "auto" }),
      (e) => e.toolCallingUnsupported === true && e.retryable === false,
    );
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("compactSupersededAgentMessages replaces older inspect/validate tool outputs", () => {
  const big = JSON.stringify({ data: "x".repeat(400) });
  const msgs = [
    { role: "system", content: "sys" },
    { role: "user", content: "go" },
    { role: "assistant", content: null, tool_calls: [] },
    { role: "tool", tool_call_id: "1", name: "inspect_story_draft", content: big },
    { role: "assistant", content: null, tool_calls: [] },
    { role: "tool", tool_call_id: "2", name: "inspect_story_draft", content: big },
  ];
  const compacted = compactSupersededAgentMessages(msgs);
  assert.match(compacted[3].content, /superseded/);
  assert.equal(compacted[5].content, big);
});

test("createStoryAgentToolkit supports lookup, draft save, auto-BGM, line breaks, patch, and finalize", async () => {
  const tk = createStoryAgentToolkit({
    catalog: CATALOG,
    request: { prompt: "排练后一起喝茶", language: "zh-Hans" },
    config: BASE_CONFIG,
    logger: quietLogger(),
  });

  const chars = await tk.execute("lookup_character", { query: "灯" });
  assert.equal(chars.characters[0].model, "m_tomori");

  // plan_story_outline resolves name even when cast id ("a") differs and model is omitted, and handles bad cast without throwing
  const badPlan = await tk.execute("plan_story_outline", { cast: [{ id: "x", name: "不存在角色" }] });
  assert.equal(badPlan.saved, false);
  assert.match(badPlan.error, /lookup_character/);

  const nameResolvedPlan = await tk.execute("plan_story_outline", {
    cast: [{ id: "a", name: "灯" }, { id: "b", name: "爱音" }],
  });
  assert.equal(nameResolvedPlan.saved, true);
  assert.equal(nameResolvedPlan.cast[0].model, "m_tomori");

  const saved = await tk.execute("save_story_draft", {
    title: "放学后",
    cast: { a: { model: "m_tomori", name: "灯" }, b: { model: "m_anon", name: "爱音" } },
    beats: [
      { scene: "stage_cafe", positions: { a: "left", b: "right" } },
      { say: "a", text: "今天排练室冷气开得很足，不过大家总算把节奏都对齐了。", motion: "mtn_nod01_L", expression: "exp_idle01" },
      { say: "b", text: "不辛苦，一起喝杯热红茶顺便聊聊下周演出的站位吧！", motion: "mtn_smile01_R", expression: "exp_smile01" },
      { say: "a", text: "嗯，我还想再确认一下副歌后面的换气点是不是太赶了。", motion: "mtn_nod01_L", expression: "exp_idle01" },
      { say: "b", text: "那正好一边喝茶一边拿谱子比划一下，很快就能顺完啦！", motion: "mtn_smile01_R", expression: "exp_smile01" },
    ],
  });
  assert.equal(saved.saved, true);
  assert.equal(saved.ok, true);
  assert.equal(tk.getState().draft.beats[0].music, "bgm_daily", "save_story_draft auto-attaches missing BGM");
  assert.ok(
    tk.getState().draft.beats.some((b) => b.say && String(b.text || "").includes("\n")),
    "save_story_draft balances two-line formatting",
  );

  const patched = await tk.execute("patch_story_draft", {
    patches: [{ beatIndex: 1, action: "update", fields: { expression: "exp_smile01" } }],
  });
  assert.equal(patched.applied, 1);
  assert.equal(tk.getState().draft.beats[1].expression, "exp_smile01");

  const fin = await tk.execute("finalize_story_draft", {});
  assert.equal(fin.finalized, true);
});

test("runAgenticStoryGeneration completes via native tool calling, ReAct JSON fallback, and single-step voiceDirection", async () => {
  const draftPayload = {
    title: "茶会",
    cast: { a: { model: "m_tomori", name: "灯" }, b: { model: "m_anon", name: "爱音" } },
    beats: [
      { scene: "stage_cafe", positions: { a: "left", b: "right" } },
      { say: "a", text: "那个……今天的词，我写好了。", motion: "mtn_nod01_L", expression: "exp_idle01" },
      { say: "b", text: "真的吗？快给我看看！", motion: "mtn_smile01_R", expression: "exp_smile01" },
    ],
  };

  // 1. Native tool calling path
  let nativeStep = 0;
  const nativeLlm = {
    available: true,
    async chat() {
      nativeStep++;
      if (nativeStep === 1) {
        return {
          content: "",
          toolCalls: [{ id: "1", type: "function", function: { name: "save_story_draft", arguments: JSON.stringify(draftPayload) } }],
        };
      }
      return {
        content: "",
        toolCalls: [{ id: "2", type: "function", function: { name: "finalize_story_draft", arguments: "{}" } }],
      };
    },
  };
  const nativeOut = await runAgenticStoryGeneration({
    llm: nativeLlm, catalog: CATALOG, request: { prompt: "写歌词", language: "zh-Hans" }, config: BASE_CONFIG, logger: quietLogger(),
  });
  assert.equal(nativeOut.agentMode, "native");
  assert.equal(nativeOut.doc.beats.length, 3);

  // 2. ReAct JSON fallback path when native tool calling is unsupported
  let reactStep = 0;
  const reactLlm = {
    available: true,
    async chat() {
      const err = new Error("tools unsupported");
      err.toolCallingUnsupported = true;
      throw err;
    },
    async json() {
      reactStep++;
      if (reactStep === 1) return { content: JSON.stringify({ thought: "save", tool: "save_story_draft", args: draftPayload }) };
      if (reactStep === 2) return { content: JSON.stringify({ thought: "fin", tool: "finalize_story_draft", args: {} }) };
      return { content: JSON.stringify({ thought: "done", final: true }) };
    },
  };
  const reactOut = await runAgenticStoryGeneration({
    llm: reactLlm, catalog: CATALOG, request: { prompt: "写歌词", language: "zh-Hans" }, config: BASE_CONFIG, logger: quietLogger(),
  });
  assert.equal(reactOut.agentMode, "react");
  assert.equal(reactOut.toolCalls.length, 2);

  // 3. Voice direction & single-step submit_director_review(finalize: true)
  let vdCalled = false;
  const fastLlm = {
    available: true,
    async chat(msgs) {
      assert.match(msgs[1].content, /预热候选角色与模型/);
      if (!fastLlm.step) {
        fastLlm.step = 1;
        return {
          content: "",
          toolCalls: [{ id: "1", type: "function", function: { name: "save_story_draft", arguments: JSON.stringify(draftPayload) } }],
        };
      }
      return {
        content: "",
        toolCalls: [{
          id: "2",
          type: "function",
          function: {
            name: "submit_director_review",
            arguments: JSON.stringify({ passed: true, score: 94, summary: "自然贴合", finalize: true }),
          },
        }],
      };
    },
    async json(_msgs, opts) {
      if (opts?.label === "agent-voice-direction") {
        vdCalled = true;
        return {
          content: JSON.stringify({
            lines: [
              { id: "v1", emotion: "认真", ttsCaption: "少し控えめに、言葉を確かめるように話している。", ttsSpeed: 0.96 },
              { id: "v2", emotion: "开心", ttsCaption: "目を輝かせて、明るく弾むような声で言っている。", ttsSpeed: 1.04 },
            ],
          }),
        };
      }
      return { content: "{}" };
    },
  };
  const fastOut = await runAgenticStoryGeneration({
    llm: fastLlm,
    catalog: CATALOG,
    request: { prompt: "写歌词", language: "zh-Hans" },
    config: { ...BASE_CONFIG, llm: { ...BASE_CONFIG.llm, voiceDirection: true } },
    logger: quietLogger(),
  });
  assert.equal(vdCalled, true);
  assert.equal(fastOut.agentSteps, 2);
  assert.equal(fastOut.doc.beats[1].emotion, "认真");
  assert.equal(fastOut.doc.beats[2].emotion, "开心");
});

test("generateScript agent pipeline falls back cleanly to staged when agent fails", async () => {
  const failingAgentLlm = {
    available: true,
    async chat(_msgs, opts) {
      if (opts?.tools) throw new Error("agent crashed");
      throw new Error("unexpected");
    },
    async json(_msgs, opts) {
      if (opts.label === "cast") {
        return { content: JSON.stringify({
          title: "回退", event: "聊天", tone: "日常",
          cast: [{ id: "a", model: "m_tomori", name: "灯" }, { id: "b", model: "m_anon", name: "爱音" }],
        }) };
      }
      if (opts.label === "dialogue") {
        const turns = Array.from({ length: 14 }, (_, idx) => ({
          speaker: idx % 2 === 0 ? "a" : "b",
          lines: [
            `今天排练室的空调声音有点响，大家先喝口热茶歇一会儿吧。(${idx * 2 + 1})`,
            `嗯，把刚才那段合奏的节拍再对一遍就行。(${idx * 2 + 2})`,
          ],
        }));
        return { content: JSON.stringify({ title: "回退", turns }) };
      }
      if (opts.label === "storyboard") {
        const beats = [
          { scene: "stage_cafe", positions: { a: "left", b: "right" } },
          ...Array.from({ length: 28 }, (_, idx) => ({
            line: `l${idx + 1}`,
            ...(idx === 0 ? { motion: "mtn_nod01_L", expression: "exp_idle01" } : {}),
            ...(idx === 1 ? { motion: "mtn_smile01_R", expression: "exp_smile01" } : {}),
          })),
        ];
        return { content: JSON.stringify({ beats }) };
      }
      return { content: "{}" };
    },
  };
  const out = await generateScript({
    llm: failingAgentLlm,
    catalog: CATALOG,
    request: { prompt: "聊天", pipeline: "agent", language: "zh-Hans", maxLines: 30 },
    config: BASE_CONFIG,
    logger: quietLogger(),
  });
  assert.equal(out.agentFallback, true);
  assert.ok(out.doc.beats.some((b) => "say" in b));
});

test("DirectorReview normalizer and patcher apply safe surgical edits without deleting dialogue", () => {
  const doc = {
    format: "ournotes.story-script/1",
    cast: { a: { model: "m_tomori", name: "灯" }, b: { model: "m_anon", name: "爱音" } },
    beats: [
      { scene: "stage_cafe", positions: { a: "left", b: "right" } },
      { say: "a", text: "今天真是太难过了", expression: "exp_smile01", motion: "mtn_idle01_L" },
      { say: "b", text: "没事的", expression: "exp_idle01" },
    ],
  };
  const rev = normalizeDirectorReviewResult({
    passed: false,
    score: 76,
    summary: "修复了难过台词配笑脸的表演冲突",
    patches: [
      { beatIndex: 1, action: "update", fields: { expression: "exp_sad01", motion: "mtn_sad01_L" } },
      { beatIndex: 2, action: "remove" },
    ],
  });
  const applied = applyDirectorReviewPatches({ doc, review: rev, catalog: CATALOG });
  assert.equal(applied.applied, 1);
  assert.equal(applied.doc.beats.length, 3);
  assert.equal(applied.doc.beats[1].expression, "exp_sad01");
  assert.equal(applied.doc.beats[1].motion, "mtn_sad01_L");
});

test("host config validates llm.pipeline including agent, new harness flags, and Rust video keys", () => {
  const file = path.join(tmpDir(), "config.yaml");
  fs.writeFileSync(file, [
    "llm:",
    "  pipeline: agent",
    "  agentMaxSteps: 99",
    "  polishDialogue: false",
    "  directorReview: true",
    "  condenseDialogue: false",
    "  agentFallbackToStaged: false",
    "video:",
    "  codec: HEVC",
    "  useRustExporter: false",
  ].join("\n"));
  const cfg = loadConfig({ file });
  assert.equal(cfg.llm.pipeline, "agent");
  assert.equal(cfg.llm.agentMaxSteps, 32);
  assert.equal(cfg.llm.polishDialogue, false);
  assert.equal(cfg.llm.directorReview, true);
  assert.equal(cfg.llm.condenseDialogue, false);
  assert.equal(cfg.llm.agentFallbackToStaged, false);
  assert.equal(cfg.video.codec, "hevc");
  assert.equal(cfg.video.useRustExporter, false);
});

test("structured persona sheets activate personaVoiceAnchor in polish and directorReview", () => {
  const structuredPersona = parsePersona([
    "# 四宫宁月",
    "## 核心机制",
    "- 身份：一家Dumb Rock! 的键盘手，静水沉稳的观察者。",
    "## 语言与风格",
    "- 言简意赅，逻辑清晰。",
    "- 口癖：「原来如此」",
    "## 核心禁忌",
    "- 绝不变成聒噪角色。",
    "## 知识与边界",
    "- 人际关系：",
    "  - 梅里千樱梨（称呼：千樱梨）：日常队友",
  ].join("\n"), "四宫宁月.md");
  const plan = {
    event: "练习",
    tone: "温暖日常",
    cast: [{ id: "a", model: "m_tomori", name: "四宫宁月" }],
  };
  const cfg = { story: { personas: [structuredPersona] } };
  const polishMsgs = buildDialoguePolishMessages({
    plan,
    dialogue: { lines: [{ id: "l1", say: "a", text: "原来如此。" }] },
    lintReport: { flaggedLineIds: ["l1"], issues: [{ lineId: "l1", code: "test", message: "test" }] },
    config: cfg,
  });
  assert.match(polishMsgs[1].content, /声音与关系锚点/);

  const drMsgs = buildDirectorReviewMessages({
    doc: { cast: { a: { model: "m_tomori", name: "四宫宁月" } }, beats: [{ say: "a", text: "嗯。" }] },
    plan,
    catalog: CATALOG,
    config: cfg,
  });
  assert.match(drMsgs[1].content, /声音与关系锚点/);
});

test("enforceCameraAndGazeBudgets prevents tweenCollision, injects close-up pairs, and prunes ping-pong", () => {
  const beats = [
    { scene: "stage_cafe", positions: { a: "left", b: "right" } },
    { positions: { a: "left", b: "right" }, focus: 5 },
    { se: "se_cup" },
    { positions: { a: "left", b: "right" }, camera: "middle", focus: 5, track: 0 },
    ...Array.from({ length: 12 }, (_, idx) => ({
      say: idx % 2 === 0 ? "a" : "b",
      text: `第 ${idx + 1} 句台词内容。`,
      lookAt: idx % 2 === 0 ? "b" : "a",
      ...(idx === 0 ? { camera: "middle", zoom: 1.06 } : {}),
    })),
  ];
  const stats = enforceCameraAndGazeBudgets(beats, { maxOnStage: 2, injectCloseUps: true });
  assert.equal(beats[1].focusDuration, 0, "structural positions separated from next tween by instant SE still gets focusDuration=0");
  assert.equal(beats[3].focusDuration, 0, "structural positions before zoom/camera gets focusDuration=0");
  assert.ok(beats.some((b) => b.camera === "close"), "injects close-up shot pair when 0 close-ups present");
  assert.ok(stats.gazePruned > 0, "prunes 100% lookAt ping-pong down to official gaze budget");
});

test("selectPromptStages surfaces exact specific-place matches even with compact limits", () => {
  const stages = [
    ...Array.from({ length: 6 }, (_, i) => ({ id: `live_${i}`, name: `Live House ${i}`, tags: ["舞台", "排练"] })),
    ...Array.from({ length: 6 }, (_, i) => ({ id: `school_${i}`, name: `学园教室 ${i}`, tags: ["学校", "教室"] })),
    ...Array.from({ length: 6 }, (_, i) => ({ id: `cafe_${i}`, name: `咖啡厅 ${i}`, tags: ["咖啡", "餐饮"] })),
    { id: "adv_bkg_stage_000034", name: "学生宿舍『Peace之家』 厨房", band: "家团", tags: ["白天", "室内", "居家"] },
    { id: "adv_bkg_stage_000109", name: "购物中心", tags: ["黄昏", "室外"] },
  ];
  const kitchen = selectPromptStages(stages, { query: "在学生宿舍『Peace之家』 厨房淘米煮饭", castBands: ["家团"], limit: 12 });
  assert.ok(kitchen.some((s) => s.id === "adv_bkg_stage_000034"), "厨房 stage must not be starved by earlier categories");
  const mall = selectPromptStages(stages, { query: "去购物中心逛街买演出服", limit: 12 });
  assert.ok(mall.some((s) => s.id === "adv_bkg_stage_000109"), "购物中心 stage must rank into top 12");
});

test("enforceCameraAndGazeBudgets emits focus: 5 recovery when pruning drops a speaker switch after off-center focus", () => {
  // Exceed focusChanges budget on a 12-line script while keeping beat 3 (say: a, camera: near/close, focus: a)
  // and pruning beat 4 (say: b, camera: middle, focus: 5) -> speaker b must get recovery focus: 5.
  const beats = [
    { scene: "stage_cafe", positions: { a: "left", b: "right" } },
    ...Array.from({ length: 12 }, (_, idx) => {
      const say = idx % 2 === 0 ? "a" : "b";
      return {
        say,
        text: `第 ${idx + 1} 句台词内容。`,
        camera: idx === 2 ? "close" : "middle",
        focus: idx % 2 === 0 ? "a" : "b",
      };
    }),
  ];
  const warnings = [];
  enforceCameraAndGazeBudgets(beats, { maxOnStage: 2, warnings, injectCloseUps: false });
  // Walk beats after budget pruning + recovery: whenever any speaker speaks on a 2-person stage,
  // active focus must NEVER remain locked on the *other* character.
  let activeFocus = "";
  for (const b of beats) {
    if (b.focus === 5 || b.focus === "center") activeFocus = "";
    else if (typeof b.focus === "string") activeFocus = b.focus;
    if ("say" in b && b.focus === undefined && activeFocus) {
      assert.equal(activeFocus, b.say, `speaker ${b.say} cannot inherit off-center focus on ${activeFocus}`);
    }
  }
});

test("unified three-stage hybrid/agent pipeline isolates Phase 1 tools from Phase 2 dialogue and runs persona critic", async () => {
  const retriever = new CanonRetriever({
    config: { enabled: true, fallbackLexical: true, adaptive: { minScore: 0.15 } },
    chunks: [
      {
        id: "sc_cafe:0-5", domain: RAG_DOMAIN, chunkHash: "hc_01", sourceKind: "dialogue_voice",
        storyId: "st_cafe", story: "咖啡店排练后", scenarioId: "sc_cafe", type: "episode", unit: "MyGO!!!!!",
        chars: ["高松灯", "千早爱音"], charKeys: ["tomori", "anon"], lineStart: 0, lineEnd: 5,
        text: "[咖啡店排练后 | 高松灯, 千早爱音]\n高松灯: 今天的词，我写好了。\n千早爱音: 真的吗？快给我看看！",
      },
    ],
    logger: quietLogger(),
  });

  // 1. Verify config accepts llm.pipeline: "hybrid"
  const dir = tmpDir();
  const cfgPath = path.join(dir, "config.yaml");
  fs.writeFileSync(cfgPath, "llm:\n  pipeline: hybrid\n", "utf8");
  const loadedCfg = loadConfig({ file: cfgPath, logger: quietLogger() });
  assert.equal(loadedCfg.llm.pipeline, "hybrid");

  // 1b. Verify runPhase1Exploration switches to ReAct JSON fallback when native tool calling is unsupported
  let reactExploreStep = 0;
  const reactExploreLlm = {
    available: true,
    async chat() {
      const err = new Error("tools unsupported");
      err.toolCallingUnsupported = true;
      throw err;
    },
    async json() {
      reactExploreStep++;
      if (reactExploreStep === 1) {
        return { content: JSON.stringify({ tool_call: { name: "lookup_character", arguments: { query: "灯" } } }) };
      }
      return { content: JSON.stringify({ researchBrief: "ReAct 已核实灯的角色信息。" }) };
    },
  };
  const reactExploreRes = await runPhase1Exploration({
    llm: reactExploreLlm, catalog: CATALOG, request: { prompt: "写歌词" }, config: BASE_CONFIG, retriever, logger: quietLogger(),
  });
  assert.equal(reactExploreRes.modeUsed, "react-json");
  assert.deepEqual(reactExploreRes.toolCallsUsed, ["lookup_character"]);
  assert.match(reactExploreRes.researchBrief, /ReAct 已核实灯的角色信息/);

  // 2. Verify 3-mode search_official_corpus tool (search / expand / list_stories)
  const tk = createStoryAgentToolkit({ catalog: CATALOG, request: { prompt: "写歌词" }, config: BASE_CONFIG, retriever, logger: quietLogger() });
  const listRes = await tk.execute("search_official_corpus", { mode: "list_stories", unit: "MyGO!!!!!" });
  assert.equal(listRes.mode, "list_stories");
  assert.equal(listRes.stories.length, 1);
  const expRes = await tk.execute("search_official_corpus", { mode: "expand", scenarioId: "sc_cafe", aroundLine: 2 });
  assert.equal(expRes.found, true);
  assert.match(expRes.context.text, /今天的词/);
  const badExp = await tk.execute("search_official_corpus", { mode: "expand" });
  assert.equal(badExp.found, false);

  // 3. Verify Phase 1 -> Phase 2 context isolation, persona critic, asterisk cleanup, and director-review hints
  let phase1Turn = 0;
  let sawDialogueMessages = null;
  let sawCritic = false;
  let sawDirectorReviewPrompt = "";
  const hybridLlm = {
    available: true,
    async chat(_msgs, opts) {
      if (opts?.tools) {
        phase1Turn++;
        if (phase1Turn === 1) {
          return {
            content: "",
            toolCalls: [
              { id: "t1", type: "function", function: { name: "lookup_character", arguments: '{"query":"灯"}' } },
              { id: "t2", type: "function", function: { name: "search_official_corpus", arguments: '{"mode":"list_stories","unit":"MyGO!!!!!"}' } },
            ],
          };
        }
        return {
          content: JSON.stringify({
            researchBrief: "已核实灯和爱音在咖啡店讨论新歌词，保持短句自然口语。",
            recommendedAssets: { stage: "stage_cafe", music: "bgm_daily" },
          }),
          toolCalls: [],
        };
      }
      return {
        content: JSON.stringify({ researchBrief: "已核实灯和爱音。" }),
      };
    },
    async json(msgs, opts) {
      if (opts.label === "cast") {
        assert.match(msgs[1].content, /前期只读调研简报/);
        return {
          content: JSON.stringify({
            title: "咖啡店新词", event: "讨论歌词", tone: "温暖日常",
            cast: [{ id: "a", model: "m_tomori", name: "灯" }, { id: "b", model: "m_anon", name: "爱音" }],
            setting: { stage: "stage_cafe", music: "bgm_daily" },
          }),
        };
      }
      if (opts.label === "dialogue") {
        sawDialogueMessages = msgs;
        return {
          content: JSON.stringify({
            title: "咖啡店新词",
            turns: [
              { speaker: "a", lines: ["*叹了口气*那个……今天的词，我写好了。"] },
              { speaker: "b", lines: ["真的吗？快给我看看！"] },
              { speaker: "a", lines: ["总觉得第二段还差一点点。"] },
              { speaker: "b", lines: ["没关系，我们一边喝茶一边顺一遍吧。"] },
            ],
          }),
        };
      }
      if (opts.label === "dialogue-persona-critic") {
        sawCritic = true;
        return {
          content: JSON.stringify({
            critique: "去掉星号动作，保留自然停顿。",
            replacements: [{ id: "l1", text: "那个……今天的词，我写好了。" }],
          }),
        };
      }
      if (opts.label === "storyboard") {
        return {
          content: JSON.stringify({
            beats: [
              { scene: "stage_cafe", positions: { a: "left", b: "right" } },
              { line: "l1", motion: "mtn_nod01_L", expression: "exp_idle01" },
              { line: "l2", motion: "mtn_smile01_R", expression: "exp_smile01" },
              { line: "l3", motion: "mtn_sad01_L", expression: "exp_idle01" },
              { line: "l4", motion: "mtn_nod01_R", expression: "exp_smile01" },
            ],
          }),
        };
      }
      if (opts.label === "director-review") {
        sawDirectorReviewPrompt = msgs[1].content;
        return { content: JSON.stringify({ passed: true, score: 95, summary: "自然贴合", issues: [], patches: [] }) };
      }
      return { content: "{}" };
    },
  };

  const out = await generateScript({
    llm: hybridLlm,
    catalog: CATALOG,
    retriever,
    request: { prompt: "在咖啡店讨论歌词", pipeline: "hybrid", language: "zh-Hans", maxLines: 20, targetMinutes: 0.3, directorReview: true },
    config: {
      ...BASE_CONFIG,
      story: { ...BASE_CONFIG.story, targetMinutes: 0.3 },
      llm: { ...BASE_CONFIG.llm, pipeline: "hybrid", polishDialogue: true, directorReview: true, voiceDirection: false },
    },
    logger: quietLogger(),
  });

  assert.equal(out.normalization.pipeline, "hybrid");
  assert.equal(out.agentMode, "native");
  assert.deepEqual(out.toolCalls, ["lookup_character", "search_official_corpus"]);
  assert.ok(sawDialogueMessages, "dialogue stage ran");
  assert.equal(sawDialogueMessages.some((m) => m.role === "tool" || m.tool_calls), false, "Phase 1 tool messages must NEVER leak into Phase 2 dialogue");
  assert.match(sawDialogueMessages[1].content, /前期调研核实简报/);
  assert.equal(sawCritic, true, "explore mode ran dialogue-persona-critic");
  assert.match(sawDirectorReviewPrompt, /声画遥测摘要/);
  assert.equal(out.doc.beats.some((b) => b.say && /\*叹了口气\*/.test(b.text)), false, "asterisk stage direction removed");

  // 4. Verify buildLocalizedDirectorReviewHints emits telemetry + targeted onlyIssues hints
  const hints = buildLocalizedDirectorReviewHints({
    doc: {
      cast: { a: { model: "m_tomori", name: "灯" }, b: { model: "m_anon", name: "爱音" } },
      beats: [
        { scene: "stage_cafe", positions: { a: "left", b: "right" } },
        { say: "a", text: "今天真是太难过了……", expression: "exp_smile01", motion: "mtn_nod01_L" },
      ],
    },
    catalog: CATALOG,
    request: { prompt: "难过的对话" },
    config: BASE_CONFIG,
  });
  assert.match(hints.telemetrySummary, /Talk=1/);
  assert.ok(hints.actingIssueHints.length >= 1, "flags mismatched sad line with smile expression");
  assert.ok(hints.actingIssueHints[0].recommendedExpressions.length >= 1);
});

test("dialogueLinter catches aiSlopPhrasing + asterisk stage directions and avoids variant OOC false positives", () => {
  const highSchoolSakiko = parsePersona("# 丰川祥子\n## 语言与风格\n- 端庄克制。\n", "丰川祥子.md", { group: "鸡狗" });
  const jhsSakiko = parsePersona("# 丰川祥子(初中)\n## 语言与风格\n- 明朗温和。\n", "丰川祥子(初中).md", { group: "鸡狗" });
  const personas = [highSchoolSakiko, jhsSakiko];

  // High-school Sakiko talking about Ave Mujica must NOT trigger JHS timeline OOC
  const hsReport = lintDialogue(
    { lines: [{ id: "l1", say: "a", text: "Ave Mujica 的下一场排练请务必准时。" }] },
    {
      plan: { event: "排练前通知", cast: [{ id: "a", model: "adv_live2d_sakiko_001_casual", name: "丰川祥子" }] },
      personas,
    },
  );
  assert.equal(hsReport.issues.some((i) => i.code === "personaTimelineOoc"), false, "no false positive on base high-school Sakiko");

  // JHS Sakiko talking about Ave Mujica MUST trigger personaTimelineOoc
  const jhsReport = lintDialogue(
    { lines: [{ id: "l1", say: "a", text: "Ave Mujica 的排练要开始了。" }] },
    {
      plan: { event: "初中排练", cast: [{ id: "a", model: "adv_live2d_sakiko_002_school_winter_jhs", name: "丰川祥子" }] },
      personas,
    },
  );
  assert.equal(jhsReport.issues.some((i) => i.code === "personaTimelineOoc"), true);

  // AI slop + asterisk stage direction leak detection & repair + high-severity stamping
  const slopReport = lintDialogue({
    lines: [
      { id: "l1", say: "a", text: "总的来说，我非常理解你的感受，希望这能帮到你。" },
      { id: "l2", say: "b", text: "*叹了口气*那我们走吧。" },
      { id: "l3", say: "a", text: "今天真是太难忘了，我们会一直走下去！" },
    ],
  });
  const aiSlop = slopReport.issues.find((i) => i.code === "aiSlopPhrasing");
  const stageLeak = slopReport.issues.find((i) => i.code === "stageDirectionLeak");
  const moralEnd = slopReport.issues.find((i) => i.code === "moralizingEnding");
  assert.ok(aiSlop && aiSlop.severity === "high");
  assert.ok(stageLeak && stageLeak.severity === "high", "stageDirectionLeak must carry severity='high' for critic regression guard");
  assert.ok(moralEnd && moralEnd.severity === "high", "moralizingEnding must carry severity='high' for critic regression guard");
  assert.equal(repairSpokenStageDirections("*叹了口气*那我们走吧。"), "那我们走吧。");
});

test("env overrides, save_story_draft shouldPolish gate, Phase 1 recommendedAssets/abort/llm.json, and critic high-severity rejection", async () => {
  // 1. OURNOTES_LLM_PIPELINE & OURNOTES_LLM_AGENT_MAX_STEPS env overrides
  const dir = tmpDir();
  const cfgPath = path.join(dir, "config.yaml");
  fs.writeFileSync(cfgPath, "llm:\n  pipeline: staged\n  agentMaxSteps: 10\n", "utf8");
  const prevPipe = process.env.OURNOTES_LLM_PIPELINE;
  const prevSteps = process.env.OURNOTES_LLM_AGENT_MAX_STEPS;
  process.env.OURNOTES_LLM_PIPELINE = "hybrid";
  process.env.OURNOTES_LLM_AGENT_MAX_STEPS = "6";
  try {
    const cfg = loadConfig({ file: cfgPath, logger: quietLogger() });
    assert.equal(cfg.llm.pipeline, "hybrid");
    assert.equal(cfg.llm.agentMaxSteps, 6);
  } finally {
    if (prevPipe === undefined) delete process.env.OURNOTES_LLM_PIPELINE; else process.env.OURNOTES_LLM_PIPELINE = prevPipe;
    if (prevSteps === undefined) delete process.env.OURNOTES_LLM_AGENT_MAX_STEPS; else process.env.OURNOTES_LLM_AGENT_MAX_STEPS = prevSteps;
  }

  // 2. save_story_draft must mark readyToFinalize=false when dialogueLint.shouldPolish is true
  const tk = createStoryAgentToolkit({ catalog: CATALOG, request: { prompt: "日常" }, config: BASE_CONFIG, logger: quietLogger() });
  const saved = await tk.execute("save_story_draft", {
    title: "AI腔测试",
    cast: { a: { model: "m_tomori", name: "高松灯" }, b: { model: "m_anon", name: "千早爱音" } },
    beats: [
      { scene: "stage_cafe", music: "bgm_daily", positions: { a: "left", b: "right" } },
      { say: "a", text: "总的来说，我非常理解你的感受，希望这能帮到你。", motion: "mtn_nod01_L", expression: "exp_idle01" },
      { say: "b", text: "谢谢。", motion: "mtn_smile01_R", expression: "exp_smile01" },
    ],
  });
  assert.equal(saved.readyToFinalize, false, "high-severity AI slop must block readyToFinalize");
  const critique = await tk.execute("critique_story_draft", {});
  assert.equal(critique.dialogueQuality.shouldPolish, true);

  // 3. runPhase1Exploration parses recommendedAssets into preBuiltPlan.setting, merges persona pairwiseAddress,
  //    and uses llm.json on the last turn (gracefully avoiding raw json_object failures)
  const sakikoPersona = parsePersona(
    "# 高松灯\n## 知识与边界\n- 人际关系：\n  - 千早爱音（固定称呼：小爱）：同乐队吉他手。\n",
    "高松灯.md",
    { group: "鸡狗" },
  );
  let lastTurnUsedJsonHelper = false;
  const exploreLlm = {
    available: true,
    async chat(_msgs, opts) {
      if (opts?.tools) {
        return {
          content: "",
          toolCalls: [{ id: "c1", type: "function", function: { name: "lookup_character", arguments: '{"query":"灯"}' } }],
        };
      }
      throw new Error("should use llm.json on last turn when available");
    },
    async json() {
      lastTurnUsedJsonHelper = true;
      return {
        content: JSON.stringify({
          researchBrief: "咖啡店聊新歌词。",
          recommendedAssets: { stage: "stage_cafe", music: "bgm_daily" },
          optionalPlan: {
            title: "新歌词",
            event: "讨论歌词",
            cast: [{ id: "a", model: "m_tomori", name: "高松灯" }, { id: "b", model: "m_anon", name: "千早爱音" }],
          },
        }),
      };
    },
  };
  const expRes = await runPhase1Exploration({
    llm: exploreLlm,
    catalog: CATALOG,
    request: { prompt: "讨论歌词" },
    config: { ...BASE_CONFIG, story: { ...BASE_CONFIG.story, personas: [sakikoPersona] } },
    maxToolTurns: 2,
    logger: quietLogger(),
  });
  assert.equal(lastTurnUsedJsonHelper, true, "last Phase 1 turn should prefer llm.json()");
  assert.match(expRes.researchBrief, /stage_cafe/);
  assert.equal(expRes.preBuiltPlan?.setting?.stage, "stage_cafe");
  assert.equal(expRes.preBuiltPlan?.setting?.music, "bgm_daily");
  assert.ok(expRes.preBuiltPlan?.pairwiseAddress?.some((r) => r.from === "a" && r.to === "b" && r.zh === "小爱"));

  // 4. Phase 1 search_official_corpus propagates AbortSignal into retriever
  const ac = new AbortController();
  let receivedSignal = null;
  const abortingRetriever = {
    async searchStructured(req) {
      receivedSignal = req.signal || null;
      ac.abort(new Error("aborted in corpus tool"));
      const e = new Error("aborted in corpus tool");
      e.name = "AbortError";
      throw e;
    },
  };
  const abortLlm = {
    available: true,
    async chat() {
      return {
        content: "",
        toolCalls: [{ id: "c1", type: "function", function: { name: "search_official_corpus", arguments: '{"query":"排练"}' } }],
      };
    },
  };
  await assert.rejects(
    () => runPhase1Exploration({ llm: abortLlm, catalog: CATALOG, retriever: abortingRetriever, signal: ac.signal, logger: quietLogger() }),
    /aborted in corpus tool/,
  );
  assert.equal(receivedSignal, ac.signal, "AbortSignal must reach search_official_corpus retriever call");

  // 5. dialogue-persona-critic MUST reject a rewrite that trades a low-severity issue for a high-severity stageDirectionLeak
  const criticRejectLlm = {
    available: true,
    async chat() { return { content: JSON.stringify({ researchBrief: "简报" }), toolCalls: [] }; },
    async json(_msgs, opts) {
      if (opts.label === "cast") {
        return { content: JSON.stringify({ title: "测试", event: "聊天", cast: [{ id: "a", model: "m_tomori", name: "高松灯" }, { id: "b", model: "m_anon", name: "千早爱音" }] }) };
      }
      if (opts.label === "dialogue") {
        return {
          content: JSON.stringify({
            title: "测试",
            turns: [
              { speaker: "a", lines: ["其实今天有点凉。"] },
              { speaker: "b", lines: ["其实我也觉得。"] },
              { speaker: "a", lines: ["其实练习室更暖和。"] },
              { speaker: "b", lines: ["那就进去吧。"] },
              { speaker: "a", lines: ["嗯，走吧。"] },
              { speaker: "b", lines: ["快点哦。"] },
            ],
          }),
        };
      }
      if (opts.label === "dialogue-persona-critic") {
        return {
          content: JSON.stringify({
            critique: "引入括号动作",
            replacements: [{ id: "l3", text: "*叹了口气*练习室更暖和。" }],
          }),
        };
      }
      if (opts.label === "storyboard") {
        return {
          content: JSON.stringify({
            beats: [
              { scene: "stage_cafe", positions: { a: "left", b: "right" } },
              { line: "l1" }, { line: "l2" }, { line: "l3" }, { line: "l4" }, { line: "l5" }, { line: "l6" },
            ],
          }),
        };
      }
      return { content: "{}" };
    },
  };
  const criticOut = await generateScript({
    llm: criticRejectLlm,
    catalog: CATALOG,
    request: { prompt: "聊天", pipeline: "hybrid", language: "zh-Hans", maxLines: 20, targetMinutes: 0.3 },
    config: {
      ...BASE_CONFIG,
      story: { ...BASE_CONFIG.story, targetMinutes: 0.3, personas: [sakikoPersona] },
      llm: { ...BASE_CONFIG.llm, pipeline: "hybrid", polishDialogue: true, voiceDirection: false, directorReview: false },
    },
    logger: quietLogger(),
  });
  assert.equal(criticOut.normalization.dialogueLint.criticApplied, false, "critic introducing high-severity stageDirectionLeak must be rejected");
});
