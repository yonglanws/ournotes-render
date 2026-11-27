// Agentic story generation harness for `ournotes.story-script/1`.
// Combines structured Bandori directing workflows (persona lock, official targets, semantic acting audit,
// compiler validation) with iterative tool-calling & surgical patching (native OpenAI tools + ReAct JSON fallback).

import { checkScript, parseScript, SCRIPT_FORMAT } from "../../scripts/lib/story-author/script.js";
import { frameChoices, postEffectChoices, soundChoices, transitionChoices } from "../story/resourceGuide.js";
import {
  characterActingProfile, classifyExpressionCategory, classifyMotionCategory,
  isCharacterSignatureMotionAllowed, recommendActingForLine, recommendDramaRestraint,
} from "./actingSemantics.js";
import {
  formatCategorizedMusic, formatCategorizedSounds, formatCategorizedStages,
  selectPromptCharacterGroups, selectPromptMusic, selectPromptSounds, selectPromptStages,
} from "./catalogSelection.js";
import { lintDialogue } from "./dialogueLinter.js";
import { extractJson } from "./json.js";
import { dialogueBudgetFor, directionBudgetFor } from "./official-targets.js";
import { auditStoryActingAndFidelity } from "./officialLinter.js";
import { castPersonaBrief, dialoguePersonaPrompt, personaPairwiseAddresses, personaVoiceAnchor } from "./personas.js";
import { buildCanonDialogueReferenceBlock, getOfficialDirectingGuidelines } from "./corpusExamples.js";
import { expressionListFor, motionListFor, personaEntryFor } from "./prompt.js";
import {
  applyDialoguePolish, applyDirectorReviewPatches, applyVoiceDirection, balanceLineBreaks,
  buildDialoguePolishMessages, buildVoiceDirectionMessages, enforceCameraAndGazeBudgets,
  enforceGroupShots, normalizeCastPlan, normalizeDirectorReviewResult, onStageProblems,
  sanitizeOminousExpressions, spreadPositions,
} from "./staged.js";
import { alignScriptTtsEmotionsAndCaptions, normalizeLineEscapes } from "./ttsText.js";
import { validateAndFixStory, sanitizeBeatFocusTargets } from "./validate.js";

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const s = (v) => String(v ?? "").trim();

const siteFor = (catalog) => ({
  base: {
    language: catalog?.language,
    languages: catalog?.languages || (catalog?.language ? [catalog.language] : ["zh-Hans"]),
    stages: catalog?.stages || [],
    music: catalog?.music || [],
    sounds: catalog?.sounds || [],
  },
  models: (catalog?.models || []).map((m) => m.id),
  actions: Object.fromEntries(
    (catalog?.models || [])
      .filter((m) => m.actionsKnown !== false)
      .map((m) => [m.id, {
        motions: m.motions,
        expressions: m.expressions,
        defaultMotion: m.defaultMotion,
        defaultExpression: m.defaultExpression,
      }]),
  ),
  sounds: catalog?.sounds || [],
  ...(catalog?.frames !== undefined ? { frames: catalog.frames } : {}),
  ...(catalog?.postEffects !== undefined ? { postEffects: catalog.postEffects } : {}),
  ...(catalog?.stills !== undefined ? { stills: catalog.stills } : {}),
});

const safeParseArgs = (raw) => {
  if (isObj(raw)) return raw;
  if (typeof raw !== "string") return {};
  try {
    const parsed = JSON.parse(raw);
    return isObj(parsed) ? parsed : {};
  } catch {
    return extractJson(raw) || {};
  }
};

// Replaces stale superseded inspect/validate/patch/corpus tool outputs so multi-turn agent loops stay compact.
export const compactSupersededAgentMessages = (messages) => {
  if (!Array.isArray(messages) || messages.length < 6) return messages;
  const latestByTool = new Map();
  const replaceable = new Set(["inspect_story_draft", "validate_story_draft", "critique_story_draft", "search_official_corpus"]);

  for (let i = 0; i < messages.length; i++) {
    const m = messages[i];
    if (m?.role === "tool" && replaceable.has(m.name)) {
      latestByTool.set(m.name, i);
    }
  }

  return messages.map((m, idx) => {
    if (m?.role !== "tool" || !replaceable.has(m.name)) return m;
    if (latestByTool.get(m.name) === idx) return m;
    const len = typeof m.content === "string" ? m.content.length : 0;
    if (len < 300) return m;
    return {
      ...m,
      content: JSON.stringify({ superseded: true, tool: m.name, note: `Earlier ${m.name} result superseded by newer turn.` }),
    };
  });
};

const TOOL_SPECS = [
  {
    name: "lookup_character",
    description: "Search Bandori models/characters in the catalog and inspect their persona prompt, acting temper, and valid motions/expressions.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Character name, ID, or band keyword (leave empty to list main models)." },
        limit: { type: "integer", description: "Max results (default 6)." },
      },
    },
  },
  {
    name: "inspect_character_expressions",
    description: "Inspect grouped expressions & motions for a specific modelId or castId, with semantic categories and character-exclusive notes.",
    parameters: {
      type: "object",
      properties: {
        modelId: { type: "string" },
        castId: { type: "string" },
        keyword: { type: "string" },
      },
    },
  },
  {
    name: "recommend_acting_for_lines",
    description: "Recommend compatible expression, motion, and acting notes for one or more lines using character assets and persona temper.",
    parameters: {
      type: "object",
      properties: {
        items: {
          type: "array",
          items: {
            type: "object",
            properties: {
              castId: { type: "string" },
              text: { type: "string" },
              isSpeaker: { type: "boolean" },
            },
            required: ["castId", "text"],
          },
        },
      },
      required: ["items"],
    },
  },
  {
    name: "search_assets",
    description: "Search available stages, music (BGM), sounds (SE), frames, postEffects, or transitions in the catalog.",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["stages", "music", "sounds", "frames", "postEffects", "transitions"] },
        query: { type: "string" },
        limit: { type: "integer" },
      },
      required: ["kind"],
    },
  },
  {
    name: "search_official_corpus",
    description: "Query the BanG Dream! Our Notes RAG canon corpus (mode='search' for structured retrieval + expanded contexts, mode='expand' to drill into a scenarioId around a line, mode='list_stories' to browse indexed stories by keyword/band).",
    parameters: {
      type: "object",
      properties: {
        mode: { type: "string", enum: ["search", "expand", "list_stories"] },
        query: { type: "string" },
        cast: { type: "array", items: { type: "string" } },
        stage: { type: "string", enum: ["cast", "dialogue", "storyboard"] },
        scenarioId: { type: "string" },
        aroundLine: { type: "integer" },
        radiusChunks: { type: "integer" },
        unit: { type: "string", description: "Optional band filter (MyGO!!!!! / Ave Mujica / 梦限大 / 茉团 / 家团)." },
        limit: { type: "integer" },
      },
    },
  },
  {
    name: "plan_story_outline",
    description: "Register and normalize the cast plan, pairwise nicknames, dramatic motifs, and scene outline.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        event: { type: "string" },
        tone: { type: "string" },
        cast: { type: "array", items: { type: "object" } },
        pairwiseAddress: { type: "array", items: { type: "object" } },
        understanding: { type: "object" },
        outline: { type: "array", items: { type: "string" } },
      },
      required: ["cast"],
    },
  },
  {
    name: "validate_dialogue_draft",
    description: "Run deterministic dialogue linter (AI cliches, address consistency, prompt coverage, cadence, stage-direction leaks) on draft turns/lines.",
    parameters: {
      type: "object",
      properties: {
        lines: {
          type: "array",
          items: { type: "object" },
          description: "Array of { id?, say?, narrate?, text? } items.",
        },
      },
      required: ["lines"],
    },
  },
  {
    name: "save_story_draft",
    description: "Save a complete `ournotes.story-script/1` draft ({ title, cast, beats }) into working state and get an immediate structural & acting audit.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        cast: { type: "object" },
        beats: { type: "array", items: { type: "object" } },
      },
      required: ["cast", "beats"],
    },
  },
  {
    name: "inspect_story_draft",
    description: "Read the current saved story draft beats with indices and cast metadata.",
    parameters: {
      type: "object",
      properties: {
        startIndex: { type: "integer" },
        endIndex: { type: "integer" },
      },
    },
  },
  {
    name: "patch_story_draft",
    description: "Apply targeted surgical patches to specific beat indices without rewriting the entire script.",
    parameters: {
      type: "object",
      properties: {
        patches: {
          type: "array",
          items: {
            type: "object",
            properties: {
              beatIndex: { type: "integer" },
              action: { type: "string", enum: ["update", "remove", "insert_after"] },
              fields: { type: "object" },
            },
            required: ["beatIndex", "action"],
          },
        },
      },
      required: ["patches"],
    },
  },
  {
    name: "validate_story_draft",
    description: "Validate (and optionally auto-fix) the saved script draft against compiler grammar, catalog assets, on-stage limits, and semantic acting rules.",
    parameters: {
      type: "object",
      properties: {
        fix: { type: "boolean", description: "Whether to auto-apply deterministic repairs (default true)." },
      },
    },
  },
  {
    name: "critique_story_draft",
    description: "Run full director/acting/dialogue/restraint critique on the current draft and return concrete improvement points.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "submit_director_review",
    description: "Submit structured Director Review assessment, optional final surgical patches, and optionally finalize immediately (`finalize: true`).",
    parameters: {
      type: "object",
      properties: {
        passed: { type: "boolean" },
        score: { type: "integer" },
        summary: { type: "string" },
        issues: { type: "array", items: { type: "object" } },
        patches: { type: "array", items: { type: "object" } },
        finalize: { type: "boolean", description: "If true, validates and finalizes the draft immediately in the same step." },
      },
      required: ["passed", "summary"],
    },
  },
  {
    name: "finalize_story_draft",
    description: "Verify the saved script passes compiler + acting validation and mark it finalized to finish generation.",
    parameters: {
      type: "object",
      properties: {},
    },
  },
];

export const createStoryAgentToolkit = ({
  catalog,
  request = {},
  config = {},
  retriever = null,
  logger = console,
} = {}) => {
  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  const modelsById = new Map(models.map((m) => [m.id, m]));
  const site = siteFor(catalog);
  const maxOnStage = Math.max(2, Math.min(3, Math.round(Number(config?.story?.maxOnStage ?? 3) || 3)));

  const state = {
    plan: null,
    draft: null,
    validationReport: null,
    actingAudit: null,
    directorReview: null,
    finalized: false,
    toolLog: [],
  };

  const buildPersonaMap = (doc) => {
    const map = new Map();
    for (const [cid, entry] of Object.entries(doc?.cast || {})) {
      const m = entry?.model ? modelsById.get(entry.model) : null;
      const p = personaEntryFor(config?.story?.personas, {
        id: entry?.model || m?.id,
        name: entry?.name || m?.name,
        character: m?.character || entry?.name,
      });
      if (p) map.set(cid, p);
    }
    return map;
  };

  const normalizeDraftDoc = (raw) => {
    const doc = {
      format: SCRIPT_FORMAT,
      base: request?.base || catalog?.manifest || "",
      language: request?.language || catalog?.language || "zh-Hans",
      title: s(raw?.title || state.plan?.title || request?.title) || "日常片段",
      font: config?.story?.font || "sans",
      cast: isObj(raw?.cast) ? structuredClone(raw.cast) : {},
      beats: Array.isArray(raw?.beats) ? structuredClone(raw.beats) : [],
    };
    const warnings = [];

    // Unescape double-escaped `\\n` and strip trailing backslashes BEFORE balanceLineBreaks.
    for (const b of doc.beats) {
      if (!isObj(b)) continue;
      if ("say" in b && typeof b.text === "string") b.text = normalizeLineEscapes(b.text);
      if ("narrate" in b && typeof b.narrate === "string") b.narrate = normalizeLineEscapes(b.narrate);
    }

    // Ensure opening scene carries a tone/query-matched BGM when none was provided.
    const hasAnyBgm = doc.beats.some((b) => isObj(b) && (b.bgm || b.music));
    if (!hasAnyBgm && Array.isArray(catalog?.music) && catalog.music.length > 0) {
      const picked = selectPromptMusic(catalog.music, {
        query: [request?.prompt, state.plan?.event, state.plan?.logline].filter(Boolean).join(" "),
        tone: state.plan?.tone || "",
        limit: 1,
      })[0];
      const sceneBeat = doc.beats.find((b) => isObj(b) && "scene" in b);
      const pickedCue = picked?.cue || picked?.id;
      if (pickedCue && sceneBeat) {
        sceneBeat.music = pickedCue;
        warnings.push(`bgm: auto-selected ${pickedCue} for opening scene`);
      }
    }

    // Apply BanG Dream! two-line balance (~41% two-line share, <= 20 full-width chars per line).
    const lineBeatIndices = [];
    const dialogueLines = [];
    doc.beats.forEach((b, idx) => {
      if (!isObj(b)) return;
      if ("say" in b && typeof b.text === "string") {
        lineBeatIndices.push(idx);
        dialogueLines.push({ id: `b${idx}`, say: b.say, text: b.text });
      } else if ("narrate" in b && typeof b.narrate === "string") {
        lineBeatIndices.push(idx);
        dialogueLines.push({ id: `b${idx}`, narrate: b.narrate });
      }
    });
    if (dialogueLines.length >= 4) {
      const balanced = balanceLineBreaks({ lines: dialogueLines }, { maxLineChars: 20 });
      balanced.dialogue.lines.forEach((entry, k) => {
        const beat = doc.beats[lineBeatIndices[k]];
        if (!beat) return;
        if ("say" in beat && typeof entry.text === "string") beat.text = entry.text;
        else if ("narrate" in beat && typeof entry.narrate === "string") beat.narrate = entry.narrate;
      });
    }

    sanitizeBeatFocusTargets(doc.beats, { fixes: warnings });
    enforceGroupShots(doc.beats, maxOnStage, warnings);
    spreadPositions(doc.beats, maxOnStage, warnings);
    enforceCameraAndGazeBudgets(doc.beats, { maxOnStage, warnings, injectCloseUps: true });
    sanitizeOminousExpressions(doc.beats, {
      cast: doc.cast, catalog, plan: state.plan, request, warnings,
    });
    return { doc, warnings };
  };

  const evaluateDraft = (doc, { fix = false } = {}) => {
    const personaMap = buildPersonaMap(doc);
    const valRes = validateAndFixStory(doc, {
      catalog, prompt: request?.prompt || "", personaMap, fix,
    });
    const parsed = parseScript(valRes.doc);
    let compilerErrors = [...parsed.errors];
    let compilerWarnings = [];
    if (!parsed.errors.length) {
      const checked = checkScript(parsed.script, site);
      compilerErrors.push(...checked.errors);
      compilerWarnings.push(...checked.warnings);
    }
    const stageErrs = onStageProblems(valRes.doc.beats, maxOnStage);
    compilerErrors.push(...stageErrs);
    return {
      doc: valRes.doc,
      fixes: valRes.fixes,
      lint: valRes.lint,
      audit: valRes.audit,
      compilerErrors,
      compilerWarnings,
      ok: compilerErrors.length === 0 && valRes.lint.errors.length === 0,
    };
  };

  const resolveModelForCastOrId = ({ modelId = "", castId = "" } = {}) => {
    if (modelId && modelsById.has(modelId)) return modelsById.get(modelId);
    const cid = s(castId);
    const castModel = state.draft?.cast?.[cid]?.model || state.plan?.cast?.find((c) => c.id === cid)?.model;
    if (castModel && modelsById.has(castModel)) return modelsById.get(castModel);
    return null;
  };

  const handlers = {
    async lookup_character(args) {
      const q = s(args.query).toLowerCase();
      const limit = Math.max(1, Math.min(15, Number(args.limit) || 6));
      const matched = q
        ? models.filter((m) =>
            `${m.id} ${m.name} ${m.character} ${m.group} ${m.band || ""}`.toLowerCase().includes(q))
        : models;
      const picked = matched.slice(0, limit).map((m) => {
        const persona = personaEntryFor(config?.story?.personas, m);
        const acting = characterActingProfile(m.id, m, persona);
        return {
          model: m.id,
          name: m.name,
          character: m.character,
          group: m.group || m.band || "",
          actingTemper: acting.temper,
          personaPrompt: dialoguePersonaPrompt(persona, 6000) || "(未单独配置)",
          voiceAnchor: personaVoiceAnchor(persona, { maxChars: 900 }) || "",
          defaultMotion: m.defaultMotion || "",
          defaultExpression: m.defaultExpression || "",
          motionSample: motionListFor(m.motions, 24),
          expressionSample: expressionListFor(m.expressions, 24),
        };
      });
      return { count: matched.length, characters: picked };
    },

    async inspect_character_expressions(args) {
      const m = resolveModelForCastOrId(args);
      if (!m) return { error: "Model not found; call lookup_character first." };
      const kw = s(args.keyword).toLowerCase();
      const filterByKw = (list) => (kw ? list.filter((x) => x.toLowerCase().includes(kw)) : list);
      const exprs = filterByKw(m.expressions || []).map((e) => ({
        id: e,
        category: classifyExpressionCategory(e),
      }));
      const motions = filterByKw(m.motions || []).slice(0, 60).map((mtn) => ({
        id: mtn,
        category: classifyMotionCategory(mtn),
        exclusiveAllowed: isCharacterSignatureMotionAllowed(mtn, m),
      }));
      return { model: m.id, name: m.name, expressions: exprs, motions };
    },

    async recommend_acting_for_lines(args) {
      const items = Array.isArray(args.items) ? args.items : [];
      const results = items.slice(0, 30).map((item) => {
        const m = resolveModelForCastOrId({ castId: item.castId, modelId: item.modelId });
        const persona = m ? personaEntryFor(config?.story?.personas, m) : null;
        const rec = recommendActingForLine({
          text: item.text || "",
          castId: item.castId || "",
          castEntry: m || { name: item.castId },
          persona,
          motions: m?.motions || [],
          expressions: m?.expressions || [],
          isSpeaker: item.isSpeaker !== false,
        });
        return { castId: item.castId, ...rec };
      });
      return { recommendations: results };
    },

    async search_assets(args) {
      const q = s(args.query);
      const limit = Math.max(1, Math.min(30, Number(args.limit) || 15));
      const kind = s(args.kind);
      if (kind === "stages") {
        const items = selectPromptStages(catalog?.stages || [], { query: q, limit });
        return {
          kind,
          items: items.map((x) => ({
            id: x.id,
            name: x.name || "",
            band: x.band || "",
            tags: x.tags || [],
            caption: x.caption || "",
          })),
        };
      }
      if (kind === "music") {
        const items = selectPromptMusic(catalog?.music || [], { query: q, limit });
        return {
          kind,
          items: items.map((x) => ({
            cue: x.cue || x.id,
            name: x.name || "",
            mood: x.mood || "",
            use: x.use || "",
            caption: x.caption || "",
          })),
        };
      }
      if (kind === "sounds") {
        const items = selectPromptSounds(soundChoices(catalog?.soundChoices || catalog?.sounds || []), { query: q, limit });
        return { kind, items };
      }
      if (kind === "frames") {
        const list = frameChoices(catalog?.frameChoices || catalog?.frames || []);
        return { kind, items: list.filter((x) => !q || JSON.stringify(x).toLowerCase().includes(q.toLowerCase())).slice(0, limit) };
      }
      if (kind === "postEffects") {
        const list = postEffectChoices(catalog?.postEffectChoices || catalog?.postEffects || []);
        return { kind, items: list.filter((x) => !q || JSON.stringify(x).toLowerCase().includes(q.toLowerCase())).slice(0, limit) };
      }
      if (kind === "transitions") {
        const list = transitionChoices(catalog?.transitionChoices || catalog?.transitions || []);
        return { kind, items: list.slice(0, limit) };
      }
      return { error: `Unknown asset kind "${kind}"` };
    },

    async search_official_corpus(args, ctx = {}) {
      const modeRaw = s(args.mode || "search");
      const mode = modeRaw === "expand" || modeRaw === "list_stories" ? modeRaw : "search";
      const stage = args.stage || "dialogue";
      const query = s(args.query);
      const signal = ctx?.signal || null;
      const directingGuidelines = getOfficialDirectingGuidelines({
        castCount: (args.cast || state.plan?.cast || []).length || 2,
      });

      if (mode === "list_stories") {
        const limit = Math.max(1, Math.min(50, Math.round(Number(args.limit) || 20)));
        const stories = typeof retriever?.listAvailableStories === "function"
          ? retriever.listAvailableStories({
              ...(query ? { query } : {}),
              ...(s(args.unit || args.band) ? { unit: s(args.unit || args.band) } : {}),
              limit,
            })
          : [];
        return { mode: "list_stories", stories, directingGuidelines };
      }

      if (mode === "expand") {
        const scenarioId = s(args.scenarioId);
        if (!scenarioId) {
          return {
            mode: "expand",
            found: false,
            error: "mode='expand' requires scenarioId (obtain one from search or list_stories).",
          };
        }
        const aroundLine = Number.isFinite(Number(args.aroundLine)) ? Number(args.aroundLine) : undefined;
        const radiusChunks = Number.isFinite(Number(args.radiusChunks))
          ? Math.max(0, Math.min(6, Math.round(Number(args.radiusChunks))))
          : 2;
        const context = typeof retriever?.expandScenarioContext === "function"
          ? retriever.expandScenarioContext(scenarioId, aroundLine, radiusChunks)
          : null;
        return {
          mode: "expand",
          found: Boolean(context),
          context: context
            ? {
                scenarioId: context.scenarioId,
                storyId: context.storyId,
                story: context.story,
                ep: context.ep,
                epTitle: context.epTitle,
                unit: context.unit,
                lang: context.lang,
                lineStart: context.lineStart,
                lineEnd: context.lineEnd,
                totalChunks: context.totalChunks,
                text: context.text,
              }
            : null,
          directingGuidelines,
        };
      }

      if (!retriever?.retrieve && !retriever?.searchStructured) {
        return {
          mode: "unavailable",
          note: "Canon RAG retriever is not enabled in this environment.",
          directingGuidelines: stage === "storyboard" ? directingGuidelines : "",
          excerpts: [],
        };
      }

      const reqPayload = {
        prompt: query,
        stage,
        cast: Array.isArray(args.cast) ? args.cast : [],
        includeDirecting: stage === "storyboard",
        ...(query ? { retrievalQueries: [query] } : {}),
        ...(signal ? { signal } : {}),
      };

      if (typeof retriever.searchStructured === "function") {
        const structured = await retriever.searchStructured(reqPayload, {
          expandContextRadius: 1,
          includeAvailableStories: true,
          storyCatalogLimit: 12,
        });
        return {
          mode: "search",
          ragMode: structured.mode,
          selectedCount: structured.selectedCount,
          note: "仅学习称呼、断句、潜台词与留白节奏，严禁照抄原句；可传 mode='expand' + scenarioId 展开完整上下文",
          promptBlock: structured.promptBlock || "",
          expandedContexts: (structured.expandedContexts || []).map((c) => ({
            scenarioId: c.scenarioId,
            storyId: c.storyId,
            story: c.story,
            unit: c.unit,
            lang: c.lang,
            lineStart: c.lineStart,
            lineEnd: c.lineEnd,
            text: c.text,
          })),
          availableStories: (structured.availableStories || []).slice(0, 10).map((st) => ({
            storyId: st.storyId,
            story: st.story,
            unit: st.unit,
            lang: st.lang,
            scenarios: (st.scenarios || []).slice(0, 4),
          })),
          directingGuidelines: stage === "storyboard" ? directingGuidelines : "",
        };
      }

      const res = await retriever.retrieve(reqPayload);
      return {
        mode: res.mode,
        selectedCount: res.selectedCount,
        promptBlock: res.promptBlock || "",
        directingGuidelines: stage === "storyboard" ? directingGuidelines : "",
      };
    },

    async plan_story_outline(args) {
      const normalized = normalizeCastPlan(args, { catalog, request, config });
      if (!normalized || !Array.isArray(normalized.cast) || !normalized.cast.length) {
        return {
          saved: false,
          error: "Could not resolve any valid catalog model from cast entries; call lookup_character to retrieve exact model IDs and pass cast: [{ id, model, name }].",
          availableSample: models.slice(0, 12).map((m) => ({ model: m.id, name: m.name, character: m.character })),
        };
      }
      const castWithPersonas = normalized.cast.map((c) => {
        const m = modelsById.get(c.model) || { id: c.model, name: c.name, character: c.name };
        return { id: c.id, name: c.name, persona: personaEntryFor(config?.story?.personas, m) };
      });
      const personaAddrs = personaPairwiseAddresses(castWithPersonas);
      const mergedAddrs = [...(normalized.pairwiseAddress || [])];
      for (const r of personaAddrs) {
        if (!mergedAddrs.some((x) => x.from === r.from && x.to === r.to)) mergedAddrs.push(r);
      }
      normalized.pairwiseAddress = mergedAddrs;
      state.plan = normalized;
      return {
        saved: true,
        castCount: normalized.cast.length,
        cast: normalized.cast,
        pairwiseAddress: normalized.pairwiseAddress || [],
        understanding: normalized.understanding || null,
        outline: normalized.outline || [],
      };
    },

    async validate_dialogue_draft(args) {
      const rawLines = Array.isArray(args.lines) ? args.lines : [];
      const lines = rawLines.map((l, idx) => ({
        id: s(l.id) || `l${idx + 1}`,
        ...(l.narrate != null ? { narrate: s(l.narrate) } : { say: s(l.say), text: String(l.text || "") }),
      }));
      const report = lintDialogue({ lines }, { plan: state.plan, personas: config?.story?.personas });
      return report;
    },

    async save_story_draft(args) {
      const { doc, warnings } = normalizeDraftDoc(args);
      const evalRes = evaluateDraft(doc, { fix: true });
      state.draft = evalRes.doc;
      state.validationReport = evalRes;
      state.actingAudit = evalRes.audit;
      const dLines = state.draft.beats
        .map((b, idx) => (b && "say" in b ? { id: `b${idx}`, say: b.say, text: b.text } : null))
        .filter(Boolean);
      const dialogueLint = lintDialogue({ lines: dLines }, { plan: state.plan, personas: config?.story?.personas });
      return {
        saved: true,
        beatCount: state.draft.beats.length,
        sayCount: dLines.length,
        normalizationWarnings: warnings,
        fixesApplied: evalRes.fixes.slice(0, 15),
        ok: evalRes.ok,
        score: evalRes.audit.score,
        readyToFinalize: evalRes.ok && evalRes.audit.score >= 85 && !dialogueLint.shouldPolish,
        compilerErrors: evalRes.compilerErrors.slice(0, 12),
        lintErrors: evalRes.lint.errors.slice(0, 12),
        lintWarnings: evalRes.lint.warnings.slice(0, 12),
        dialogueIssues: dialogueLint.issues.slice(0, 10),
      };
    },

    async inspect_story_draft(args) {
      if (!state.draft) return { error: "No story draft saved yet." };
      const start = Math.max(0, Number(args.startIndex) || 0);
      const end = args.endIndex != null ? Math.min(state.draft.beats.length, Number(args.endIndex) + 1) : state.draft.beats.length;
      const slice = state.draft.beats.slice(start, end).map((b, offset) => ({
        beatIndex: start + offset,
        ...b,
      }));
      return { title: state.draft.title, cast: state.draft.cast, totalBeats: state.draft.beats.length, beats: slice };
    },

    async patch_story_draft(args) {
      if (!state.draft) return { error: "No story draft saved yet. Call save_story_draft first." };
      const patches = Array.isArray(args.patches) ? args.patches : [];
      const warnings = [];
      const res = applyDirectorReviewPatches({
        doc: state.draft,
        review: { patches },
        catalog,
        warnings,
      });
      state.draft = res.doc;
      state.finalized = false;
      const evalRes = evaluateDraft(state.draft, { fix: false });
      state.validationReport = evalRes;
      state.actingAudit = evalRes.audit;
      return {
        applied: res.applied,
        warnings,
        ok: evalRes.ok,
        score: evalRes.audit.score,
        compilerErrors: evalRes.compilerErrors.slice(0, 10),
        lintErrors: evalRes.lint.errors.slice(0, 10),
        lintWarnings: evalRes.lint.warnings.slice(0, 10),
      };
    },

    async validate_story_draft(args) {
      if (!state.draft) return { error: "No story draft saved yet." };
      const fix = args.fix !== false;
      const evalRes = evaluateDraft(state.draft, { fix });
      state.draft = evalRes.doc;
      state.validationReport = evalRes;
      state.actingAudit = evalRes.audit;
      return {
        ok: evalRes.ok,
        score: evalRes.audit.score,
        fixesApplied: evalRes.fixes.slice(0, 20),
        compilerErrors: evalRes.compilerErrors.slice(0, 15),
        compilerWarnings: evalRes.compilerWarnings.slice(0, 10),
        lintErrors: evalRes.lint.errors.slice(0, 15),
        lintWarnings: evalRes.lint.warnings.slice(0, 15),
      };
    },

    async critique_story_draft() {
      if (!state.draft) return { error: "No story draft saved yet." };
      const audit = auditStoryActingAndFidelity(state.draft, { catalog, prompt: request?.prompt || "" });
      const restraint = recommendDramaRestraint({ beats: state.draft.beats, prompt: request?.prompt || "" });
      const dialogueLines = state.draft.beats
        .map((b, idx) => (b && "say" in b ? { id: `b${idx}`, say: b.say, text: b.text } : null))
        .filter(Boolean);
      const dialogueLint = lintDialogue({ lines: dialogueLines }, { plan: state.plan, personas: config?.story?.personas });
      state.actingAudit = audit;
      return {
        actingScore: audit.score,
        actingErrors: audit.lint.errors.slice(0, 10),
        actingWarnings: audit.lint.warnings.slice(0, 15),
        restraint,
        dialogueQuality: {
          shouldPolish: dialogueLint.shouldPolish,
          needsPolish: dialogueLint.shouldPolish,
          issues: dialogueLint.issues.slice(0, 12),
        },
      };
    },

    async submit_director_review(args) {
      if (!state.draft) return { error: "No story draft saved yet." };
      const normalized = normalizeDirectorReviewResult(args);
      const warnings = [];
      let doc = state.draft;
      let applied = 0;
      if (normalized.patches.length) {
        const res = applyDirectorReviewPatches({ doc, review: normalized, catalog, warnings });
        doc = res.doc;
        applied = res.applied;
        state.draft = doc;
      }
      state.directorReview = normalized;
      const evalRes = evaluateDraft(state.draft, { fix: true });
      state.draft = evalRes.doc;
      state.validationReport = evalRes;
      state.actingAudit = evalRes.audit;
      const finalizedNow = Boolean(args.finalize) && evalRes.compilerErrors.length === 0;
      if (finalizedNow) state.finalized = true;
      return {
        recorded: true,
        finalized: finalizedNow,
        appliedPatches: applied,
        warnings,
        ok: evalRes.ok,
        score: evalRes.audit.score,
        compilerErrors: evalRes.compilerErrors.slice(0, 10),
      };
    },

    async finalize_story_draft() {
      if (!state.draft) return { finalized: false, error: "No story draft saved yet." };
      const evalRes = evaluateDraft(state.draft, { fix: true });
      state.draft = evalRes.doc;
      state.validationReport = evalRes;
      state.actingAudit = evalRes.audit;
      if (evalRes.compilerErrors.length > 0) {
        return {
          finalized: false,
          error: "Draft still has compiler/on-stage errors; patch them before finalizing.",
          compilerErrors: evalRes.compilerErrors.slice(0, 12),
        };
      }
      state.finalized = true;
      return {
        finalized: true,
        score: evalRes.audit.score,
        warnings: evalRes.compilerWarnings.length + evalRes.lint.warnings.length,
        beatCount: state.draft.beats.length,
      };
    },
  };

  return {
    tools: TOOL_SPECS.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.parameters },
    })),
    toolNames: TOOL_SPECS.map((t) => t.name),
    async execute(name, rawArgs, ctx = {}) {
      const fn = handlers[name];
      const args = safeParseArgs(rawArgs);
      const startedAt = Date.now();
      if (!fn) {
        const errRes = { error: `Unknown tool "${name}"` };
        state.toolLog.push({ tool: name, ok: false, durationMs: 0 });
        return errRes;
      }
      try {
        const result = await fn(args, ctx);
        state.toolLog.push({ tool: name, ok: !result?.error, durationMs: Date.now() - startedAt });
        return result;
      } catch (e) {
        if (ctx?.signal?.aborted || (e instanceof Error && e.name === "AbortError")) throw e;
        logger?.warn?.(`agent tool ${name} failed: ${e.message}`);
        state.toolLog.push({ tool: name, ok: false, durationMs: Date.now() - startedAt, error: e.message });
        return { error: e.message };
      }
    },
    getState: () => state,
  };
};

const buildAgentMessages = ({ catalog, request, config, prewarm = null }) => {
  const budget = dialogueBudgetFor(Number(request?.targetMinutes ?? config?.story?.targetMinutes ?? 2.5));
  const dirBudget = directionBudgetFor(budget.lines);
  const language = request?.language || catalog?.language || "zh-Hans";
  const maxOnStage = Math.max(2, Math.min(3, Math.round(Number(config?.story?.maxOnStage ?? 3) || 3)));

  return [
    {
      role: "system",
      content: [
        "你是《BanG Dream! Our Notes》的 AI 故事导演 Agent，负责结合预热资料与工具调用规划、撰写并审核可编译的 `ournotes.story-script/1` 剧本。",
        "高效工作流（尽量控制在 3~4 轮内完成，可在同一轮并行调用多个工具）：",
        "1. 若上方预热名单已列出候选角色与舞台/BGM，直接并行调用 `lookup_character`（读取入选角色的完整 6000 字人设提示词与动作/表情清单）和 `plan_story_outline`；仅当需要更多备选时再查 `search_assets` / `search_official_corpus`。",
        "2. 用 `save_story_draft` 一次提交完整剧本（`scene` 必须挑与地点文字精准匹配的 stage id 并带 `music`；台词均长控制在 **13~19 字**、约 18% 为 2~6 字短反应，用单个真实换行符 `\\n` 让 ~40% 句子自然断两行且每行 <=20 字，严禁输出 `\\\\n`、多余反斜杠与 25 字以上的书面独白；同乐队尽量统一日常/校服/舞台服装；若长度 >=45 句或剧情涉及换场可自然切换第 2 张匹配舞台；`lookAt` 写对方 cast id 或 \"stop\"（~30%-40% 关键句使用）；`focus` 只能写角色 cast id 或 5（全体居中），严禁写 1/2/3 当作角色编号；包含 1~2 组 `camera: \"close\"` 单人特写并在下一句用 `middle`/`near` + `focus: 5` 拉回，搭配 `zoom`/`track`/`pedestal`/`pan`/`dof` 轻运镜，若某句加了 `dof` 虚化背景则下一句必须加 `dof: 0` 复位；严禁对日常/逗趣台词使用 `exp_sdeprecate01`/`exp_grinning01`/`exp_shadow*`）。",
        "3. `save_story_draft` 会自动校验并返回 `readyToFinalize`：若已合格，直接调用 `submit_director_review` 并设 `finalize: true` 一步完成；若有问题，先 `patch_story_draft` 修补再调用 `submit_director_review({ ..., finalize: true })`。",
        `硬性约束：格式 ${SCRIPT_FORMAT}；台词约 ${budget.minLines}~${budget.maxLines} 句；同台最多 ${maxOnStage} 人（2人用 left/right，3人用 far-left/center/far-right + camera near）；focus 变化约 ${dirBudget.focusChanges} 次；lookAt 只能写对方 cast id 或 "stop"（禁止双人场景写 5 或 "center"）；适度加入官方常见的轻运镜（zoom 1.03~1.08、track、pedestal、pan、dof）以贴合原作演出节奏；禁止角色专属动作跨角色误用，禁止高张力场次听者傻笑，日常场次克制 shake。`,
        config?.llm?.systemPrompt || "",
      ].filter(Boolean).join("\n"),
    },
    {
      role: "user",
      content: [
        `请根据以下需求创作并审核一部 ${language} 剧本：`,
        `用户需求：${String(request?.prompt || "").trim()}`,
        request?.title ? `指定标题：${request.title}` : "",
        request?.base ? `基准资源：${request.base}` : "",
        `目标句数：约 ${budget.lines} 句（不少于 ${budget.minLines} 句，不超过 ${Math.min(budget.maxLines, Number(request?.maxLines || 120))} 句）。`,
        prewarm?.block || "",
        "请开始调用工具完成创作并在校验通过后通过 `submit_director_review(..., finalize: true)` 或 `finalize_story_draft` 结束。",
      ].filter(Boolean).join("\n"),
    },
  ];
};

const prewarmAgentContext = async ({ catalog, request, config, retriever, signal = null }) => {
  const query = String(request?.prompt || "").trim();
  const models = Array.isArray(catalog?.models) ? catalog.models : [];
  const charGroups = selectPromptCharacterGroups(models, { query, maxCap: 8 });
  const pickedModels = [...charGroups.values()].map((list) => list[0]).filter(Boolean);
  const castBands = pickedModels.map((m) => m.band || m.group).filter(Boolean);

  const charLines = pickedModels.map((m) => {
    const p = personaEntryFor(config?.story?.personas, m);
    const brief = p ? castPersonaBrief(p, { maxChars: 240 }) : "";
    const acting = characterActingProfile(m.id, m, p);
    return `- ${m.name}（${m.band || m.group || ""}）model=${m.id} [acting:${acting.temper}]${brief ? `：${brief}` : ""}`;
  }).join("\n");

  const stageBlock = formatCategorizedStages(catalog?.stages || [], { query, castBands, limit: 24 });
  const musicBlock = formatCategorizedMusic(catalog?.music || [], { query, limit: 20 });
  const soundBlock = formatCategorizedSounds(catalog?.sounds || catalog?.soundChoices || [], { query, limit: 12 });

  let ragSnippet = "";
  let ragContext = null;
  if (retriever?.retrieve && query) {
    try {
      ragContext = await retriever.retrieve({
        prompt: query, stage: "dialogue", cast: pickedModels, retrievalQueries: [query],
        ...(signal ? { signal } : {}),
      });
      ragSnippet = buildCanonDialogueReferenceBlock(pickedModels, query, ragContext) || "";
    } catch (e) {
      if (signal?.aborted || (e instanceof Error && e.name === "AbortError")) throw e;
      /* best-effort prewarm */
    }
  } else {
    ragSnippet = buildCanonDialogueReferenceBlock(pickedModels, query, null) || "";
  }

  const block = [
    charLines ? `## 预热候选角色与模型（选角后请用 lookup_character 获取完整人设与动作列表）\n${charLines}` : "",
    stageBlock ? `## 预热可用舞台（scene）\n${stageBlock}` : "",
    musicBlock ? `## 预热可用音乐（opening scene.music 必选其一）\n${musicBlock}` : "",
    soundBlock ? `## 预热可用音效（se，可选）\n${soundBlock}` : "",
    ragSnippet ? `## 官方原作与对白口吻参考\n${ragSnippet.slice(0, 1400)}` : "",
  ].filter(Boolean).join("\n\n");

  return { block, ragContext };
};

const parseReactDirective = (content) => {
  const obj = extractJson(content);
  if (!isObj(obj)) return null;
  if (typeof obj.tool === "string" && obj.tool.trim()) {
    return { kind: "tool", tool: obj.tool.trim(), args: obj.args || {} };
  }
  if (obj.final === true || obj.done === true) return { kind: "final" };
  return null;
};

export const runAgenticStoryGeneration = async ({
  llm,
  catalog,
  request = {},
  config = {},
  retriever = null,
  logger = console,
  signal = null,
  onProgress = () => {},
} = {}) => {
  const maxSteps = Math.max(4, Math.min(32, Math.round(Number(config?.llm?.agentMaxSteps ?? 10) || 10)));
  const toolkit = createStoryAgentToolkit({ catalog, request, config, retriever, logger });
  onProgress("agent", 0.05, "AI 导演 Agent 预热角色与官方语料");
  const prewarm = await prewarmAgentContext({ catalog, request, config, retriever, signal });
  let messages = buildAgentMessages({ catalog, request, config, prewarm });
  let agentMode = "native";
  let steps = 0;
  const usages = [];
  const stages = [];

  for (let step = 0; step < maxSteps; step++) {
    if (signal?.aborted) throw signal.reason || new Error("aborted");
    steps = step + 1;
    onProgress("agent", Math.min(0.84, 0.1 + (step / maxSteps) * 0.72), `AI 导演 Agent 执行中 (${steps}/${maxSteps})`);

    messages = compactSupersededAgentMessages(messages);
    const callStarted = Date.now();
    let answer;

    if (agentMode === "native") {
      try {
        answer = await llm.chat(messages, {
          tools: toolkit.tools,
          toolChoice: "auto",
          signal,
          label: `agent-step-${steps}`,
        });
      } catch (e) {
        if (e?.toolCallingUnsupported) {
          logger?.warn?.("LLM gateway rejected native tools; switching agentic loop to ReAct JSON fallback");
          agentMode = "react";
          messages.push({
            role: "system",
            content: [
              "当前模型接口不支持原生 function calling，请改用严格 JSON 格式单步调用工具：",
              `每次只输出一个 JSON 对象：{"thought":"...", "tool":"工具名", "args":{...}}`,
              `可用工具：${toolkit.toolNames.join(", ")}。`,
              `当 finalize_story_draft 返回 finalized:true 后，输出 {"thought":"完成", "final":true}。`,
            ].join("\n"),
          });
          answer = await llm.json(messages, { signal, label: `agent-react-${steps}` });
        } else {
          throw e;
        }
      }
    } else {
      answer = await llm.json(messages, { signal, label: `agent-react-${steps}` });
    }

    if (answer?.usage) usages.push({ stage: `agent-${steps}`, ...answer.usage });
    stages.push({
      stage: `agent-${steps}`,
      model: answer?.model ?? null,
      latencyMs: Date.now() - callStarted,
      usage: answer?.usage ?? null,
      ok: true,
    });

    if (agentMode === "native" && Array.isArray(answer?.toolCalls) && answer.toolCalls.length > 0) {
      messages.push({
        role: "assistant",
        content: answer.content || null,
        tool_calls: answer.toolCalls,
      });

      for (const tc of answer.toolCalls) {
        onProgress("agent", Math.min(0.84, 0.12 + (step / maxSteps) * 0.72), `Agent 工具: ${tc.function.name}`);
        const result = await toolkit.execute(tc.function.name, tc.function.arguments, { signal });
        messages.push({
          role: "tool",
          tool_call_id: tc.id,
          name: tc.function.name,
          content: JSON.stringify(result),
        });
      }
    } else if (agentMode === "react") {
      const directive = parseReactDirective(answer?.content || "");
      messages.push({ role: "assistant", content: answer?.content || "" });
      if (directive?.kind === "tool") {
        const result = await toolkit.execute(directive.tool, directive.args, { signal });
        messages.push({
          role: "user",
          content: `Tool ${directive.tool} result:\n${JSON.stringify(result)}\n请继续下一步（完成校验后请调用 finalize_story_draft）。`,
        });
      } else if (directive?.kind === "final") {
        break;
      } else {
        messages.push({
          role: "user",
          content: `请严格输出 JSON：{"thought":"...", "tool":"...", "args":{...}} 或在完成后输出 {"final":true}。`,
        });
      }
    } else {
      messages.push({ role: "assistant", content: answer?.content || "" });
      const st = toolkit.getState();
      if (st.finalized) break;
      messages.push({
        role: "user",
        content: st.draft
          ? "如果你已经完成所有修改，请立即调用 `finalize_story_draft` 校验并结束。"
          : "请先使用 `lookup_character` 和 `save_story_draft` 生成并保存剧本草稿。",
      });
    }

    const st = toolkit.getState();
    if (st.finalized) break;
    if (step === maxSteps - 2 && st.draft && !st.finalized) {
      messages.push({
        role: "user",
        content: "步数即将用尽：请立刻调用 `validate_story_draft`（fix=true）、`submit_director_review` 并执行 `finalize_story_draft`。",
      });
    }
  }

  const st = toolkit.getState();
  if (!st.draft) {
    throw new Error("Agentic story harness finished without producing a draft");
  }

  // Ensure deterministic post-pass hygiene + validation runs before voice direction.
  const site = siteFor(catalog);
  const preVdEval = validateAndFixStory(st.draft, {
    catalog, prompt: request?.prompt || "", fix: true,
  });
  let doc = preVdEval.doc;
  const personaMap = new Map();
  for (const [cid, entry] of Object.entries(doc.cast || {})) {
    const m = entry?.model ? (catalog?.models || []).find((x) => x.id === entry.model) : null;
    const p = personaEntryFor(config?.story?.personas, {
      id: entry?.model || m?.id,
      name: entry?.name || m?.name,
      character: m?.character || entry?.name,
    });
    if (p) personaMap.set(cid, p);
  }
  const extraFixes = [...preVdEval.fixes];

  // Surgical dialogue condense pass when agent lines are overly verbose (avg > 21.5 chars vs official 13~19).
  const initialSays = doc.beats
    .map((b, idx) => (isObj(b) && "say" in b && typeof b.text === "string" ? { beat: b, id: `l${idx + 1}`, say: b.say, text: b.text } : null))
    .filter(Boolean);
  const visLen = (t) => [...String(t || "").replace(/\s/g, "")].length;
  const avgLineChars = initialSays.length
    ? initialSays.reduce((acc, x) => acc + visLen(x.text), 0) / initialSays.length
    : 0;
  if (config?.llm?.condenseDialogue !== false && initialSays.length >= 8 && avgLineChars > 21.5 && typeof llm?.json === "function") {
    const verboseIds = initialSays.filter((x) => visLen(x.text) >= 22).map((x) => x.id);
    if (verboseIds.length >= 3) {
      onProgress("agent", 0.85, `台词精简（当前均长 ${avgLineChars.toFixed(1)} 字）`);
      try {
        const condensePlan = st.plan || {
          event: request?.prompt || "",
          tone: "温暖日常",
          cast: Object.entries(doc.cast || {}).map(([id, entry]) => ({ id, ...entry })),
        };
        const condenseReport = {
          flaggedLineIds: verboseIds.slice(0, 24),
          issues: verboseIds.slice(0, 24).map((id) => ({
            lineId: id,
            code: "verboseCadence",
            message: "台词偏长，请压缩到 11~18 字自然口语（保持原意、语气和关键名词不变，可删去多余书面修饰）",
          })),
        };
        const cStart = Date.now();
        const cAns = await llm.json(
          buildDialoguePolishMessages({
            plan: condensePlan,
            dialogue: { lines: initialSays.map((x) => ({ id: x.id, say: x.say, text: x.text })) },
            lintReport: condenseReport,
            config,
            request,
            ragContext: prewarm?.ragContext || null,
          }),
          { signal, temperature: 0.3, label: "agent-condense" },
        );
        if (cAns?.usage) usages.push({ stage: "agent-condense", ...cAns.usage });
        stages.push({
          stage: "agent-condense",
          model: cAns?.model ?? null,
          latencyMs: Date.now() - cStart,
          usage: cAns?.usage ?? null,
          ok: true,
        });
        const condensed = applyDialoguePolish({
          dialogue: { lines: initialSays.map((x) => ({ id: x.id, say: x.say, text: x.text })) },
          raw: extractJson(cAns?.content || ""),
          allowedIds: condenseReport.flaggedLineIds,
        });
        if (condensed?.lines?.length === initialSays.length) {
          const balanced = balanceLineBreaks(condensed, { maxLineChars: 20 });
          balanced.dialogue.lines.forEach((entry, k) => {
            if (typeof entry.text === "string" && entry.text.trim()) {
              initialSays[k].beat.text = normalizeLineEscapes(entry.text);
            }
          });
          extraFixes.push(`condense: tightened verbose dialogue (avg ${avgLineChars.toFixed(1)} chars)`);
        }
      } catch (e) {
        if (signal?.aborted) throw signal.reason || e;
        logger?.warn?.(`agent condense failed (${e.message}); keeping draft lines`);
      }
    }
  }

  // Run single-shot Irodori Voice Direction when enabled and any spoken beat lacks emotion/ttsCaption.
  const sayBeats = doc.beats.filter((b) => isObj(b) && "say" in b);
  const needsVoiceDirection = config?.llm?.voiceDirection !== false &&
    sayBeats.some((b) => !b.emotion || !b.ttsCaption);
  if (needsVoiceDirection && typeof llm?.json === "function") {
    onProgress("voice-direction", 0.88, "AI 设计配音演出");
    try {
      const vdPlan = st.plan || {
        title: doc.title,
        event: request?.prompt || "",
        tone: "温暖日常",
        cast: Object.entries(doc.cast || {}).map(([id, entry]) => ({ id, ...entry })),
      };
      const vdStart = Date.now();
      const vdAnswer = await llm.json(
        buildVoiceDirectionMessages({ plan: vdPlan, doc, request, config }),
        { signal, label: "agent-voice-direction" },
      );
      if (vdAnswer?.usage) usages.push({ stage: "voice-direction", ...vdAnswer.usage });
      stages.push({
        stage: "voice-direction",
        model: vdAnswer?.model ?? null,
        latencyMs: Date.now() - vdStart,
        usage: vdAnswer?.usage ?? null,
        ok: true,
      });
      const vdRaw = extractJson(vdAnswer?.content || "");
      const vdWarnings = [];
      const vdStats = applyVoiceDirection({ doc, direction: vdRaw, warnings: vdWarnings });
      if (vdStats.applied > 0) extraFixes.push(`voice-direction: directed ${vdStats.applied} line(s)`);
      extraFixes.push(...vdWarnings.map((w) => (typeof w === "string" ? w : w.message)).filter(Boolean));
    } catch (e) {
      if (signal?.aborted) throw signal.reason || e;
      logger?.warn?.(`agent voice-direction failed (${e.message}); running deterministic TTS alignment`);
    }
  }
  alignScriptTtsEmotionsAndCaptions(doc, { prompt: request?.prompt || "" });

  enforceCameraAndGazeBudgets(doc.beats, {
    maxOnStage: Math.max(2, Math.min(3, Number(config?.story?.maxOnStage ?? 3) || 3)),
    injectCloseUps: true,
  });

  const finalEval = validateAndFixStory(doc, {
    catalog, prompt: request?.prompt || "", personaMap, fix: true,
  });
  doc = finalEval.doc;
  const parsed = parseScript(doc);
  if (parsed.errors.length) {
    throw new Error(`Agentic script failed parseScript: ${parsed.errors[0].message}`);
  }
  const checked = checkScript(parsed.script, site);
  const stageProblems = onStageProblems(doc.beats, Math.max(2, Math.min(3, Number(config?.story?.maxOnStage ?? 3) || 3)));
  if (checked.errors.length || stageProblems.length) {
    const first = [...checked.errors, ...stageProblems][0];
    throw new Error(`Agentic script failed checkScript: ${first.message}`);
  }

  const sayLines = doc.beats
    .map((b, idx) => (b && "say" in b ? { id: `l${idx + 1}`, say: b.say, text: b.text }
      : (b && "narrate" in b ? { id: `l${idx + 1}`, narrate: b.narrate } : null)))
    .filter(Boolean);

  const ragPrimary = prewarm?.ragContext || null;
  const ragMeta = ragPrimary ? {
    domain: ragPrimary.domain || "ournotes",
    mode: ragPrimary.mode,
    model: ragPrimary.model,
    rerankMode: ragPrimary.rerankMode || "disabled",
    rerankModel: ragPrimary.rerankModel || "",
    rerankLatencyMs: ragPrimary.rerankLatencyMs || 0,
    expandedCount: ragPrimary.expandedCount || 0,
    selectedCount: ragPrimary.selectedCount,
    totalChars: ragPrimary.totalChars,
    charBudget: ragPrimary.charBudget,
    topScore: ragPrimary.topScore,
    latencyMs: ragPrimary.latencyMs || 0,
  } : null;

  return {
    script: parsed.script,
    doc,
    plan: st.plan,
    dialogue: { title: doc.title, lines: sayLines },
    directorReview: st.directorReview,
    actingReport: finalEval.audit,
    ...(ragMeta ? { meta: { rag: ragMeta }, ragContext: ragPrimary } : {}),
    warnings: [...(checked.warnings || []), ...extraFixes, ...finalEval.fixes],
    usage: usages.length ? usages.reduce((acc, u) => {
      for (const [k, v] of Object.entries(u)) if (typeof v === "number") acc[k] = (acc[k] || 0) + v;
      return acc;
    }, { calls: usages }) : null,
    stages,
    toolCalls: st.toolLog,
    agentMode,
    agentSteps: steps,
  };
};

// ---------------------------------------------------------------------------
// Localized Director Review Hints (onlyIssues telemetry + targeted acting candidates)
// ---------------------------------------------------------------------------

export const buildLocalizedDirectorReviewHints = ({
  doc,
  catalog = null,
  request = {},
  config = {},
  actingAudit = null,
} = {}) => {
  const beats = Array.isArray(doc?.beats) ? doc.beats : [];
  const modelsById = new Map((catalog?.models || []).map((m) => [m.id, m]));
  const castObj = doc?.cast || {};

  let talkCount = 0;
  let bgmCount = 0;
  let seCount = 0;
  let cameraChangeCount = 0;
  const distinctMotions = new Set();
  const distinctExpressions = new Set();

  for (const b of beats) {
    if (!isObj(b)) continue;
    if ("say" in b) talkCount += 1;
    if (b.bgm || b.music) bgmCount += 1;
    if (b.se) seCount += 1;
    if (b.camera || b.focus != null || b.zoom != null || b.shake || b.cameraShake) cameraChangeCount += 1;
    if (typeof b.motion === "string" && b.motion.trim()) distinctMotions.add(b.motion.trim());
    if (typeof b.expression === "string" && b.expression.trim()) distinctExpressions.add(b.expression.trim());
  }

  const audit = actingAudit || auditStoryActingAndFidelity(doc, { catalog, prompt: request?.prompt || "" });
  const issuesByBeat = new Map();
  for (const err of [...(audit?.lint?.errors || []), ...(audit?.lint?.warnings || [])]) {
    const idx = Number.isInteger(err?.beatIndex) ? err.beatIndex : -1;
    if (idx < 0 || idx >= beats.length) continue;
    const list = issuesByBeat.get(idx) || [];
    list.push(`${err.code || "issue"}: ${err.message || ""}`);
    issuesByBeat.set(idx, list);
  }

  const actingIssueHints = [];
  for (const [beatIndex, issues] of issuesByBeat.entries()) {
    if (actingIssueHints.length >= 10) break;
    const b = beats[beatIndex];
    if (!isObj(b) || !("say" in b)) continue;
    const cid = b.say;
    const castEntry = castObj[cid] || {};
    const m = castEntry.model ? modelsById.get(castEntry.model) : null;
    if (!m) continue;
    const persona = personaEntryFor(config?.story?.personas, {
      id: m.id,
      name: castEntry.name || m.name,
      character: m.character || castEntry.name,
    });
    const rec = recommendActingForLine({
      text: String(b.text || ""),
      castId: cid,
      castEntry: { ...castEntry, character: m.character || castEntry.name },
      persona,
      motions: m.motions || [],
      expressions: m.expressions || [],
      isSpeaker: true,
    });
    const exprCandidates = [rec.expression, ...(m.expressions || []).filter((e) => e !== rec.expression)].filter(Boolean).slice(0, 3);
    const motionCandidates = [rec.motion, ...(m.motions || []).filter((x) => x !== rec.motion)].filter(Boolean).slice(0, 3);
    actingIssueHints.push({
      beatIndex,
      speaker: castEntry.name || cid,
      issues: issues.slice(0, 3),
      recommendedExpressions: exprCandidates,
      recommendedMotions: motionCandidates,
    });
  }

  const reviewFocusPoints = [];
  if (bgmCount === 0) reviewFocusPoints.push("开场缺少背景音乐（music/bgm），建议核查氛围配乐。");
  if (talkCount >= 12 && seCount === 0) reviewFocusPoints.push("整场缺少细微环境音效（se），可在关键动作/转折处补 1~2 个。");
  if (talkCount >= 10 && distinctMotions.size <= 2) reviewFocusPoints.push("全场动作种类偏少，注意按情绪转折错开动作。");
  if (talkCount >= 10 && distinctExpressions.size <= 2) reviewFocusPoints.push("全场表情种类偏少，核查情绪变化点。");
  if (actingIssueHints.length > 0) reviewFocusPoints.push(`有 ${actingIssueHints.length} 句存在演技/表情冲突，优先按下方局部候选定向修补。`);

  const estMin = ((talkCount * 6.5) / 60).toFixed(1);
  return {
    telemetrySummary: `声画遥测：Talk=${talkCount}（约 ${estMin} 分钟），BGM=${bgmCount}，SE=${seCount}，镜头调度=${cameraChangeCount}，不同动作=${distinctMotions.size}，不同表情=${distinctExpressions.size}`,
    reviewFocusPoints: reviewFocusPoints.slice(0, 6),
    actingIssueHints,
  };
};

// ---------------------------------------------------------------------------
// Unified Three-Stage Pipeline — Phase 1: Context-Isolated Read-Only Exploration
// ---------------------------------------------------------------------------

export const PHASE1_EXPLORE_TOOLS = new Set([
  "lookup_character",
  "search_official_corpus",
  "search_assets",
]);

/**
 * Phase 1 of the unified three-stage context-isolated tool-driven pipeline (`hybrid` / `agent`):
 * Runs 1~3 turns of read-only exploration (`lookup_character`, `search_official_corpus`, `search_assets`)
 * with native OpenAI tool calling -> automatic ReAct JSON envelope fallback -> graceful `staged-fallback`.
 * All tool conversation messages remain strictly isolated inside this function and are NEVER leaked into Phase 2 dialogue.
 */
export const runPhase1Exploration = async ({
  llm,
  catalog,
  request = {},
  config = {},
  retriever = null,
  logger = console,
  maxToolTurns = 4,
  signal = null,
} = {}) => {
  const toolkit = createStoryAgentToolkit({ catalog, request, config, retriever, logger });
  const definitions = toolkit.tools.filter((d) => PHASE1_EXPLORE_TOOLS.has(d.function.name));
  const toolCallsUsed = [];
  const stages = [];
  const usages = [];
  let latencyMs = 0;
  let agentSteps = 0;
  const findings = [];
  let synthesizedBrief = "";
  let preBuiltPlan = null;
  let errorMessage = "";

  if (!llm?.available) {
    return {
      researchBrief: "",
      preBuiltPlan: null,
      toolCallsUsed,
      modeUsed: "staged-fallback",
      agentSteps: 0,
      stages,
      usage: null,
      latencyMs: 0,
      error: "LLM unavailable",
    };
  }
  if (signal?.aborted) throw signal.reason || new Error("aborted");

  const castSummary = (catalog?.models || [])
    .reduce((acc, m) => {
      const k = m.character || m.name || m.id;
      if (!acc.some((x) => (x.character || x.name || x.id) === k)) acc.push(m);
      return acc;
    }, [])
    .slice(0, 28)
    .map((m) => `${m.name}(model=${m.id}${m.band ? `,${m.band}` : ""})`)
    .join("、");
  const maxTurns = Math.min(4, Math.max(2, Math.round(Number(maxToolTurns) || 4)));

  const baseSystemPrompt = [
    "你是《BanG Dream! Our Notes》剧情前期只读调研 Agent（Phase 1 探索阶段：不写台词正文，不写分镜 beats）。",
    "请在 1~3 轮内按需调用 lookup_character、search_official_corpus（支持 mode:'search'/'expand'/'list_stories'）与 search_assets（核实 stages/music/sounds），最后输出简洁研究简报 JSON：",
    "{\"researchBrief\":\"角色记忆、固定称呼、人设红线、官方事件与推荐舞台/音乐结论\",\"recommendedAssets\":{\"stage\":\"...\",\"music\":\"...\"},\"optionalPlan\":{可选 cast/setting/understanding/outline}}",
  ].join("\n");
  const userContent = `场景要求：${String(request?.prompt || "写一段安静的日常对话。").trim()}\n可选角色摘要：${castSummary}\n请核实出场角色记忆与人设边界、官方参考剧情与精确舞台/音乐 ID，输出研究简报 JSON。`;

  const modelsById = new Map((catalog?.models || []).map((m) => [m.id, m]));
  const tryParseExploreBrief = (rawContent) => {
    try {
      const parsed = extractJson(rawContent);
      if (!isObj(parsed)) return;
      if (typeof parsed.researchBrief === "string" && parsed.researchBrief.trim()) {
        synthesizedBrief = parsed.researchBrief.trim();
      } else if (typeof parsed.summary === "string" && parsed.summary.trim()) {
        synthesizedBrief = parsed.summary.trim();
      }
      const recAssets = isObj(parsed.recommendedAssets) ? parsed.recommendedAssets : null;
      if (recAssets) {
        const assetBits = [];
        const recStage = s(recAssets.stage);
        const recMusic = s(recAssets.music || recAssets.bgm);
        if (recStage) assetBits.push(`舞台=${recStage}`);
        if (recMusic) assetBits.push(`音乐=${recMusic}`);
        if (assetBits.length) findings.push(`推荐素材：${assetBits.join("，")}`);
      }
      const planCandidate = parsed.optionalPlan || parsed.plan || (Array.isArray(parsed.cast) ? parsed : null);
      if (isObj(planCandidate)) {
        const normalized = normalizeCastPlan(planCandidate, { catalog, request, config });
        if (normalized && Array.isArray(normalized.cast) && normalized.cast.length > 0) {
          if (recAssets) {
            normalized.setting = normalized.setting || {};
            if (!normalized.setting.stage && s(recAssets.stage)) {
              const validStage = (catalog?.stages || []).find((st) => st.id === s(recAssets.stage));
              if (validStage) normalized.setting.stage = validStage.id;
            }
            if (!normalized.setting.music && s(recAssets.music || recAssets.bgm)) {
              const wantMusic = s(recAssets.music || recAssets.bgm);
              const validMusic = (catalog?.music || []).find((m) => (m.cue || m.id) === wantMusic);
              if (validMusic) normalized.setting.music = validMusic.cue || validMusic.id;
            }
          }
          const castWithPersonas = normalized.cast.map((c) => {
            const m = modelsById.get(c.model) || { id: c.model, name: c.name, character: c.name };
            return { id: c.id, name: c.name, persona: personaEntryFor(config?.story?.personas, m) };
          });
          const personaAddrs = personaPairwiseAddresses(castWithPersonas);
          const mergedAddrs = [...(normalized.pairwiseAddress || [])];
          for (const r of personaAddrs) {
            if (!mergedAddrs.some((x) => x.from === r.from && x.to === r.to)) mergedAddrs.push(r);
          }
          normalized.pairwiseAddress = mergedAddrs;
          preBuiltPlan = normalized;
        }
      }
    } catch { /* non-JSON summary falls back to collected tool findings */ }
  };

  const summarizeToolOutput = (toolName, outputObj) => {
    if (!isObj(outputObj)) return;
    if (toolName === "lookup_character" && Array.isArray(outputObj.characters)) {
      const names = outputObj.characters
        .slice(0, 6)
        .map((c) => `${s(c.name || c.character)}(model=${s(c.model)})`)
        .filter(Boolean);
      if (names.length) findings.push(`核实角色：${names.join("、")}`);
    } else if (toolName === "search_assets" && Array.isArray(outputObj.items)) {
      const ids = outputObj.items
        .slice(0, 4)
        .map((x) => s(x.id || x.cue || x.name))
        .filter(Boolean);
      if (ids.length) findings.push(`核实素材[${s(outputObj.kind)}]：${ids.join(" / ")}`);
    } else if (toolName === "search_official_corpus") {
      const stories = Array.isArray(outputObj.availableStories)
        ? outputObj.availableStories.slice(0, 3).map((st) => s(st.story)).filter(Boolean)
        : Array.isArray(outputObj.stories)
          ? outputObj.stories.slice(0, 3).map((st) => s(st.story)).filter(Boolean)
          : [];
      const expanded = isObj(outputObj.context) ? s(outputObj.context.text).slice(0, 420) : "";
      if (stories.length) findings.push(`官方参考故事：${stories.join("、")}`);
      if (expanded) findings.push(`官方上下文展开：\n${expanded}`);
    }
  };

  const tryExtractEnvelopeToolCall = (rawContent) => {
    try {
      const val = extractJson(rawContent);
      if (!isObj(val)) return null;
      if (isObj(val.tool_call)) {
        const fnName = s(val.tool_call.name);
        if (fnName && PHASE1_EXPLORE_TOOLS.has(fnName)) {
          return { name: fnName, arguments: val.tool_call.arguments || {} };
        }
      }
      if (typeof val.tool === "string" && PHASE1_EXPLORE_TOOLS.has(val.tool.trim())) {
        return { name: val.tool.trim(), arguments: val.args || val.arguments || {} };
      }
    } catch { /* ignore */ }
    return null;
  };

  let modeUsed = "native";
  let switchToReact = false;

  // ---- Mode 1: Native OpenAI tool calling ------------------------------------------------
  const nativeMessages = [
    { role: "system", content: baseSystemPrompt },
    { role: "user", content: userContent },
  ];

  try {
    for (let turn = 0; turn < maxTurns; turn++) {
      if (signal?.aborted) throw signal.reason || new Error("aborted");
      const isLast = turn === maxTurns - 1;
      const t0 = Date.now();
      const lastMsgs = [
        ...nativeMessages,
        {
          role: "user",
          content: "请立即综合已获取信息输出研究简报 JSON（含 researchBrief 与可选 recommendedAssets / optionalPlan），不要再调用工具。",
        },
      ];
      const res = isLast
        ? (typeof llm.json === "function"
            ? await llm.json(lastMsgs, { temperature: 0.3, signal, label: "hybrid-explore" })
            : await llm.chat(lastMsgs, { json: true, temperature: 0.3, signal, label: "hybrid-explore" }))
        : await llm.chat(nativeMessages, {
            tools: definitions, toolChoice: "auto", temperature: 0.3, signal, label: "hybrid-explore",
          });
      const dur = res.latencyMs ?? (Date.now() - t0);
      agentSteps += 1;
      latencyMs += dur;
      if (res.usage) usages.push(res.usage);
      stages.push({ stage: "hybrid-explore", latencyMs: dur, usage: res.usage || null, ok: true });

      const calls = (res.toolCalls || []).filter((c) => PHASE1_EXPLORE_TOOLS.has(c?.function?.name));
      if (calls.length > 0 && !isLast) {
        nativeMessages.push({ role: "assistant", content: res.content || null, tool_calls: calls });
        for (const call of calls) {
          toolCallsUsed.push(call.function.name);
          const outObj = await toolkit.execute(call.function.name, call.function.arguments, { signal });
          summarizeToolOutput(call.function.name, outObj);
          nativeMessages.push({
            role: "tool",
            tool_call_id: call.id,
            name: call.function.name,
            content: JSON.stringify(outObj),
          });
        }
        continue;
      }

      if (!isLast) {
        const inlineCall = tryExtractEnvelopeToolCall(res.content);
        if (inlineCall) {
          toolCallsUsed.push(inlineCall.name);
          const outObj = await toolkit.execute(inlineCall.name, inlineCall.arguments, { signal });
          summarizeToolOutput(inlineCall.name, outObj);
          nativeMessages.push({ role: "assistant", content: String(res.content || "").slice(0, 8000) });
          nativeMessages.push({
            role: "user",
            content: `工具 ${inlineCall.name} 返回结果：\n${JSON.stringify(outObj)}\n\n请继续调研或输出研究简报 JSON。`,
          });
          continue;
        }
      }

      tryParseExploreBrief(res.content);
      break;
    }
  } catch (err) {
    if (signal?.aborted) throw signal.reason || err;
    if (err?.toolCallingUnsupported) {
      logger?.info?.("[AI] Phase 1 does not support native tool calling; switching to ReAct JSON exploration");
      switchToReact = true;
    } else {
      errorMessage = err?.message || String(err);
      logger?.warn?.(`[AI] Phase 1 exploration fallback to staged: ${errorMessage}`);
      modeUsed = "staged-fallback";
      stages.push({ stage: "hybrid-explore", latencyMs: 0, usage: null, ok: false, note: errorMessage });
    }
  }

  // ---- Mode 2: ReAct JSON envelope fallback ---------------------------------------------
  if (switchToReact) {
    modeUsed = "react-json";
    const toolCatalogText = definitions
      .map((def) => `- ${def.function.name}: ${def.function.description} 参数: ${JSON.stringify(def.function.parameters)}`)
      .join("\n");
    const reactMessages = [
      {
        role: "system",
        content: [
          baseSystemPrompt,
          "",
          "## 可用只读工具（ReAct JSON 协议）",
          toolCatalogText,
          "每一轮只输出一个合法 JSON 对象：",
          "- 需要调研时输出：{\"tool_call\":{\"name\":\"工具名\",\"arguments\":{...}}}",
          "- 调研完成时输出：{\"researchBrief\":\"...\",\"recommendedAssets\":{...},\"optionalPlan\":{...}}",
        ].join("\n"),
      },
      { role: "user", content: userContent },
    ];

    try {
      for (let turn = 0; turn < maxTurns; turn++) {
        if (signal?.aborted) throw signal.reason || new Error("aborted");
        const isLast = turn === maxTurns - 1;
        const t0 = Date.now();
        const msgs = isLast
          ? [
              ...reactMessages,
              {
                role: "user",
                content: "请立即综合已获取信息输出研究简报 JSON（含 researchBrief 与可选 recommendedAssets / optionalPlan），不要再输出 tool_call。",
              },
            ]
          : reactMessages;
        const res = typeof llm.json === "function"
          ? await llm.json(msgs, { temperature: 0.3, signal, label: "hybrid-explore" })
          : await llm.chat(msgs, { json: true, temperature: 0.3, signal, label: "hybrid-explore" });
        const dur = res.latencyMs ?? (Date.now() - t0);
        agentSteps += 1;
        latencyMs += dur;
        if (res.usage) usages.push(res.usage);
        stages.push({ stage: "hybrid-explore", latencyMs: dur, usage: res.usage || null, ok: true });

        if (!isLast) {
          const inlineCall = tryExtractEnvelopeToolCall(res.content);
          if (inlineCall) {
            toolCallsUsed.push(inlineCall.name);
            const outObj = await toolkit.execute(inlineCall.name, inlineCall.arguments, { signal });
            summarizeToolOutput(inlineCall.name, outObj);
            reactMessages.push({ role: "assistant", content: String(res.content || "").slice(0, 8000) });
            reactMessages.push({
              role: "user",
              content: `工具 ${inlineCall.name} 返回结果：\n${JSON.stringify(outObj)}\n\n请继续调研或输出研究简报 JSON。`,
            });
            continue;
          }
        }

        tryParseExploreBrief(res.content);
        break;
      }
    } catch (err) {
      if (signal?.aborted) throw signal.reason || err;
      errorMessage = err?.message || String(err);
      logger?.warn?.(`[AI] Phase 1 ReAct exploration fallback to staged: ${errorMessage}`);
      modeUsed = "staged-fallback";
      stages.push({ stage: "hybrid-explore", latencyMs: 0, usage: null, ok: false, note: errorMessage });
    }
  }

  const researchBrief = [synthesizedBrief, ...findings].filter(Boolean).join("\n").slice(0, 2200);
  const combinedUsage = usages.length
    ? usages.reduce((acc, u) => {
        for (const [k, v] of Object.entries(u)) if (typeof v === "number") acc[k] = (acc[k] || 0) + v;
        return acc;
      }, {})
    : null;

  return {
    researchBrief,
    preBuiltPlan,
    toolCallsUsed,
    modeUsed,
    agentSteps,
    stages,
    usage: combinedUsage,
    latencyMs,
    ...(errorMessage ? { error: errorMessage } : {}),
  };
};
