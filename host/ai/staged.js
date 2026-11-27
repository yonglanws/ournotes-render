// Staged story writing for long character prompts: pass 1 picks a small cast and a micro-event, pass 2 writes only the
// dialogue with the full persona prompts of the chosen cast, pass 3 directs that finished dialogue (stage, blocking,
// camera, motion, expression, gaze, listener reactions, BGM). The dialogue is final after pass 2: pass 3 references
// line ids and mergeStagedScript restores the exact text, so a direction pass can never silently rewrite a line.
import {
  BEAT_KEYS as GRAMMAR_BEAT_KEYS, FADE_RULES, KINDS as GRAMMAR_KINDS, LOOK_STOP, MUSIC_STOP,
} from "../../scripts/lib/story-author/grammar.js";
import { motionStem, motionStems, nearest } from "../../scripts/lib/story-author/script.js";
import { frameChoices, postEffectChoices, soundChoices, transitionChoices, transitionRuleOf } from "../story/resourceGuide.js";
import { budgetCount, dialogueBudgetFor, directionBudgetFor, gazeBudgetFor, OFFICIAL_TARGETS } from "./official-targets.js";
import {
  castPersonaBrief, dialoguePersonaPrompt, personaPairwiseAddresses, personaVoiceAnchor, voiceDirectionPersonaHint,
} from "./personas.js";
import { buildCanonDialogueReferenceBlock, getOfficialDirectingGuidelines } from "./corpusExamples.js";
import { MAX_PROMPT_MODELS, expressionListFor, motionListFor, officialDenominatorNote, personaEntryFor, stagingRules, voiceStyleFor } from "./prompt.js";
import {
  formatCategorizedMusic, formatCategorizedSounds, formatCategorizedStages,
  selectPromptCharacterGroups, selectPromptSounds,
} from "./catalogSelection.js";
import { frameLine, postEffectLine, transitionLine } from "./resourceLines.js";
import {
  capSpecialScenes, clampIrodoriSpeed, normalizeIrodoriSpeechText, sanitizeIrodoriCaption,
} from "../tts/irodoriControl.js";
import { characterActingProfile, inferDramaticContext, isCharacterSignatureMotionAllowed } from "./actingSemantics.js";
import { normalizeDialogueLineBreaks, normalizeLineEscapes, stripZeroWidthChars } from "./ttsText.js";

export { normalizeDialogueLineBreaks };

const MAX_CAST = 3;

const pct = (value) => Math.round(value * 100);
const pct1 = (value) => (Math.round(value * 1000) / 10).toFixed(1);
const fixed = (value, digits = 2) => Number(value).toFixed(digits);
// Formats a checked per-text-line rate as a per-episode count.
const perEpisode = (rate) =>
  (rate * OFFICIAL_TARGETS.textLinesPerEpisodeMean).toFixed(1);

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const s = (v) => String(v ?? "").trim();
const lower = (s) => String(s || "").trim().toLowerCase();

// The cast list shows "name（group）" to help the model choose across bands; models often copy the whole label as
// the display name, which then shows in the talk window. Strip a trailing group suffix equal to the model's group.
const cleanCastName = (name, group) => {
  const out = s(name);
  if (!out || !group) return out;
  for (const [open, close] of [["（", "）"], ["(", ")"]]) {
    const suffix = `${open}${group}${close}`;
    if (out.endsWith(suffix)) return out.slice(0, -suffix.length).trim();
  }
  return out;
};

const unwrap = (doc) => {
  if (!isObj(doc)) return doc;
  for (const k of ["plan", "cast_plan", "dialogue", "storyboard", "script", "story", "data", "result"]) {
    if (isObj(doc[k]) && (Array.isArray(doc[k].cast) || Array.isArray(doc[k].lines) || Array.isArray(doc[k].beats))) {
      return doc[k];
    }
  }
  return doc;
};

const minutes = (request, config) => Number(request.targetMinutes ?? config.story?.targetMinutes ?? 3);

// The shared official line budget; maxLines is a strict configured cap.
const lineBudgetFor = (request, config) => {
  const maxLines = Number(request.maxLines ?? config.story?.maxLines ?? 120);
  const budget = dialogueBudgetFor(minutes(request, config));
  return Math.min(maxLines, Math.max(1, budget.lines, budget.minLines));
};

// One model per character (the site lists each costume separately), and only models whose motions are loaded: a cast
// pass cannot pick a model the storyboard has no action names for.
const castableModels = (catalog) => {
  const out = [];
  for (const m of catalog.models || []) {
    if (m.actionsKnown === false) continue;
    const key = m.character || m.name;
    if (out.some((x) => (x.character || x.name) === key)) continue;
    out.push(m);
    if (out.length >= MAX_PROMPT_MODELS) break;
  }
  return out;
};

const castableCharacters = (catalog, query = "") =>
  selectPromptCharacterGroups(catalog.models || [], { query, maxCap: MAX_PROMPT_MODELS });

export const modelIndex = (catalog) => {
  const byId = new Map((catalog.models || []).map((m) => [m.id, m]));
  const byText = new Map();
  for (const m of catalog.models || []) {
    for (const k of [m.name, m.character, m.id, m.key]) {
      if (!k) continue;
      const lk = lower(k);
      if (!byText.has(lk)) byText.set(lk, m);
      const compact = lk.replace(/\s+/g, "");
      if (compact && !byText.has(compact)) byText.set(compact, m);
    }
  }
  return { byId, byText };
};

export const resolveModel = (index, text) => {
  const raw = s(text);
  if (!raw) return null;
  const lk = lower(raw);
  return index.byId.get(raw) || index.byText.get(lk) || index.byText.get(lk.replace(/\s+/g, "")) || null;
};

const sanitizeId = (v) => (/^[A-Za-z][A-Za-z0-9_]*$/.test(s(v)) ? s(v) : "");

// `adv_live2d_anon_002_school_winter_hs_1st` / `adv_live2d_anon_002_live_01` -> `anon`;
// other sites fall back to the character field, then c1/c2…
const castIdFor = (model, used) => {
  const candidates = [];
  const m = /^adv_live2d_(?:sub_)?([a-z0-9]+?)_\d+_/i.exec(s(model.id));
  if (m) candidates.push(m[1].toLowerCase());
  const character = s(model.character).toLowerCase().replace(/[^a-z0-9_]/g, "");
  if (/^[a-z][a-z0-9_]*$/.test(character)) candidates.push(character);
  let n = used.size + 1;
  candidates.push(`c${n}`);
  for (const c of candidates) if (!used.has(c)) return c;
  while (used.has(`c${n}`)) n++;
  return `c${n}`;
};

const byName = (plan) => {
  const out = new Map();
  for (const c of plan.cast) {
    out.set(lower(c.name), c.id);
    out.set(lower(c.model), c.id);
  }
  return out;
};

const formatDialogueLineForPrompt = (text) =>
  String(text ?? "").replace(/\r\n?/g, "\n").replace(/\n/g, "\\n");

const cleanText = (v) =>
  normalizeDialogueLineBreaks(String(v ?? ""))
    .replace(/[ \t]+$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

const firstOf = (list, preferred = []) => {
  const names = [...new Set(list || [])];
  for (const p of preferred) if (names.includes(p)) return p;
  return names[0] || "";
};

const motionChoices = (model) => {
  const motions = motionStems(model?.motions || []);
  const expressions = model?.expressions || [];
  return {
    motions,
    expressions,
    a: firstOf(motions, ["mtn_smile01", "mtn_smile02", "mtn_nod01", "mtn_idle01"]),
    b: firstOf(motions, ["mtn_nod01", "mtn_smile01", "mtn_thinking01", "mtn_idle01"]),
    smile: firstOf(expressions, ["exp_smile01", "exp_smile02", "exp_idle01"]),
    idle: firstOf(expressions, ["exp_idle01", "exp_idle02", "exp_idle03"]),
  };
};

const castBlock = (plan) => plan.cast
  .map((c) => `- ${c.id}（${c.name}${c.group ? ` / ${c.group}` : ""}）${c.role ? ` — ${c.role}` : ""}`)
  .join("\n") || "(none)";

// ---------------------------------------------------------------------------
// Pass 1: cast and micro-event
// ---------------------------------------------------------------------------

export const buildCastMessages = ({ catalog, request, config, ragContext = null, researchBrief = "" }) => {
  const language = request.language || catalog.language;
  const budget = lineBudgetFor(request, config);
  const maxOnStage = Math.max(2, Math.min(3, Math.round(Number(config.story?.maxOnStage ?? 3) || 3)));
  // One line per character with every costume the site ships, so the cast pass can pick a consistent outfit instead
  // of receiving one arbitrary costume (the old base-story order put 爱音 in her stage outfit next to 灯's school one).
  const byCharacter = castableCharacters(catalog, request.prompt || "");
  const castBands = [...byCharacter.values()].map((list) => list[0]?.band).filter(Boolean);
  const modelLines = [...byCharacter.entries()].map(([name, choices]) => {
    const first = choices[0];
    const p = personaEntryFor(config.story?.personas, first);
    const group = first.band || p?.group || first.group || "";
    const brief = p ? castPersonaBrief(p, { maxChars: 420 }) : "";
    const summary = brief || p?.summary || "";
    const costumes = choices.map((m) => `${m.id}（${m.costumeLabel || m.costume || "默认"}）`).join("、");
    return `- ${name}${group ? `（${group}）` : ""}${summary ? `：${summary}` : ""}\n  服装：${costumes}`;
  }).join("\n") || "(none)";
  const stages = formatCategorizedStages(catalog.stages || [], {
    query: request.prompt || "",
    castBands,
    limit: 64,
  });
  const musicLines = formatCategorizedMusic(catalog.music || [], {
    query: request.prompt || "",
    limit: 91,
  });
  const fixed = config.story?.cast?.length
    ? "\n本单只允许从清单里的角色选（配置的 story.cast 已限定可用角色）。" : "";
  const ragBlock = ragContext ? formatCanonGroundingBrief({ ragContext, stage: "cast", maxChars: 1500 }) : "";
  const briefBlock = researchBrief && String(researchBrief).trim()
    ? `\n## 前期只读调研简报（Phase 1 核实结论，优先采纳已核实的素材与记忆边界）\n${String(researchBrief).trim().slice(0, 1800)}\n`
    : "";

  return [
    {
      role: "system",
      content: [
        "你是《BanG Dream! Our Notes》的编剧兼选角。",
        "这是多轮写作的第一轮：深度理解用户意图、选角色、设计一个很小的具体事件，并给出剧情大纲、角色互称（pairwiseAddress）与检索关键词（retrievalQueries）。",
        "不要写台词，不要写镜头、动作、表情或 BGM。只输出一个 JSON 对象。",
      ].join("\n"),
    },
    {
      role: "user",
      content: `## 任务
${request.prompt || "写一段安静的日常对话。"}

- 语言：${language}
- 目标时长：约 ${minutes(request, config)} 分钟，约 ${budget} 句台词（按官方有文本 Talk 行计；单集常见 ${OFFICIAL_TARGETS.textLinesPerEpisodeMin}~${OFFICIAL_TARGETS.textLinesPerEpisodeMax} 条，本场按时长换算）
- 底本：${catalog.manifest}
${briefBlock}${ragBlock}
## 可选角色（每个角色列出全部服装；model 必须写完整 id）
${modelLines}
${fixed}
## 可选场景
${stages}

## 可选音乐（可选；必须来自这里，也可以省略）
${musicLines}

## 要求
- 选 ${maxOnStage === 2 ? "2 名" : "2~3 名"}角色（用户明确要求独白时才可以 1 人）。同一角色的不同服装只能选一个模型，model 写完整 id（含服装后缀），不要只写角色名。两人同台用 left / right；${maxOnStage === 2 ? "同台最多 2 人，所以不要选第三个人。" : "三人同台时用 far-left / center / far-right，默认 near 群像（focus 5、track 0）；近景只拍单人特写（close/very-close，focus 该角色），不用 far（1.8× 会裁切两侧角色）或群像推近。"}
- 服装按乐队尽量统一：同一支乐队同台的角色优先穿同一类服装（队服 / 校服 / 便服 / 虚拟舞台服 / 打工服；校服的不同年级算同一类）。先选覆盖出场角色最多的一类；个别角色没有这一类时可以例外，但不要让一个例外角色把全队带偏（例如不要为了一个便服角色让其他人全换便服）。**避免一个人穿队服、另一个人穿初中校服这种强烈冲突。**
- 两位角色的说话量要有反差：至少一位话多、愿意解释或吐槽，另一位可以寡言；不要两位都只会 2~5 字的短句。
- 选的角色要能自然演完一个日常小事件：拍照、找东西、等人、收拾器材、分零食、试新曲、发消息之类。
- 给每个角色一个本场功能（谁发起、谁回应、谁吐槽/拆台、谁收尾），第三轮分镜会按这个安排反应。
- 先看「可选场景」，选定一个地点，再写能在这个地点里发生的小事件；event 和大纲不要出现清单外的地点，也不要写这个地点里做不到的事（卧室里不会有操场，家庭餐厅里不会有练习室的鼓架）。
- 舞台名里带具体学校/店铺（如水濑女子学园、RiNG、千石家）时，只有选中的角色属于那里才选它；不确定就选不带专名的通用地点。
- 地点的时间、天气、道具必须和场景描述一致；台词里不要出现和场景矛盾的“夕阳/清晨/下雨”。
- setting.music 可选：按 tone 和括号里的情绪选一首最贴合的；认真谈心/道歉/安慰/伤感时不要选轻巧、调侃、喜剧的曲子。没有合适的就省略，不要硬选。
- 整场只用一个舞台（就是 setting.stage），不要中途换地点；不要比赛结果、生离死别、世界观解说。
- 大纲 4~6 条，每条一句话，写“发生什么”，不要写镜头，也不要写台词。
- tone 是整场的整体情绪，只能从「温暖日常 / 认真谈心 / 轻松搞笑 / 安静内省 / 紧张不安 / 明亮庆祝 / 伤感离别」里选一个；必须和事件、大纲一致，不能因为开头一两句轻松就选成喜剧。
- title 是短标题（不超过 12 个字），logline 一句话，event 是这一场的小事件。
- 深度理解（understanding）：拆解用户明示要求（explicitRequests）、隐含潜台词（implicitSubtext）、角色关系张力（relationshipDynamic）、情绪弧线（emotionalArc）、中段转折点（turningPoint：情绪温度在哪一拍发生转折及原因）、开场日常意象（openingMotif：前 1~4 句出现的具体物件或感官细节）、收尾回扣（closingCallback：结尾 2~3 句如何轻巧呼应开场意象，替代说教总结）、各角色表里动机（characterGoals：想得到什么 vs 隐瞒什么）、可呼应的官方设定/事件钩子（canonHooks）以及需规避的雷区（avoidList）。
- 角色互称（pairwiseAddress）：给出选中角色之间准确的中文称呼（zh）与日文称呼（ja，可选，供日语配音翻译对齐敬语与昵称）。
- 检索词（retrievalQueries）：给下一轮 RAG 提供 2~3 条简短查询词（plot 剧情/事件、voice 角色互动口吻、worldview 地点/设定）。

## 输出 JSON
{
  "title": "短标题",
  "logline": "一句话概括",
  "event": "这一场的小事件",
  "tone": "认真谈心",
  "setting": { "stage": "舞台 id", "location": "地点字幕", "music": "可选 BGM cue" },
  "cast": [
    { "id": "anon", "model": "模型 id", "name": "显示名", "role": "本场功能" }
  ],
  "outline": ["开场……", "闲聊……", "发现/请求……", "情绪转一次……", "收尾……"],
  "understanding": {
    "explicitRequests": ["用户明确要求的元素"],
    "implicitSubtext": "潜台词与未说出口的顾虑",
    "relationshipDynamic": "两人当前的关系张力与距离感",
    "emotionalArc": "开头试探 -> 中段轻微触动 -> 结尾自然收束",
    "turningPoint": "中段发现对方留下的乐谱批注，语气从拘谨转为坦诚",
    "openingMotif": "桌上逐渐变凉的罐装玉米浓汤",
    "closingCallback": "离开前顺手把空罐扔进分类垃圾桶，轻描淡写约好明天排练",
    "characterGoals": [
      { "cast": "anon", "wants": "确认对方没生气", "hides": "担心自己拖了排练后腿" }
    ],
    "canonHooks": ["可自然带出的官方细节"],
    "avoidList": ["避免说教总结、避免OOC"]
  },
  "pairwiseAddress": [
    { "from": "anon", "to": "tomori", "zh": "灯", "ja": "燈" }
  ],
  "retrievalQueries": {
    "plot": "相关剧情或地点关键词",
    "voice": "出场角色互动与日常对话风格",
    "worldview": "乐队或地点设定关键词"
  }
}

只输出 JSON 对象本身，不要 markdown 或解释。`,
    },
  ];
};

const normalizeCharacterGoals = (raw) => {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item === "string" && s(item)) {
      out.push({ cast: "", wants: s(item).slice(0, 120), hides: "" });
    } else if (isObj(item)) {
      const cast = s(item.cast || item.id || item.speaker).slice(0, 40);
      const wants = s(item.wants || item.goal || item.desire).slice(0, 120);
      const hides = s(item.hides || item.secret || item.conceals).slice(0, 120);
      if (wants || hides) out.push({ cast, wants, hides });
    }
    if (out.length >= 6) break;
  }
  return out;
};

const normalizeUnderstanding = (raw) => {
  if (!isObj(raw)) return null;
  const listOf = (v, limit = 6) => (Array.isArray(v) ? v.map((x) => s(x).slice(0, 120)).filter(Boolean).slice(0, limit) : []);
  const out = {
    explicitRequests: listOf(raw.explicitRequests),
    implicitSubtext: s(raw.implicitSubtext).slice(0, 200),
    relationshipDynamic: s(raw.relationshipDynamic).slice(0, 200),
    emotionalArc: s(raw.emotionalArc).slice(0, 200),
    turningPoint: s(raw.turningPoint).slice(0, 200),
    openingMotif: s(raw.openingMotif).slice(0, 140),
    closingCallback: s(raw.closingCallback).slice(0, 160),
    characterGoals: normalizeCharacterGoals(raw.characterGoals),
    canonHooks: listOf(raw.canonHooks),
    avoidList: listOf(raw.avoidList),
  };
  const hasAny = out.explicitRequests.length || out.implicitSubtext || out.relationshipDynamic ||
    out.emotionalArc || out.turningPoint || out.openingMotif || out.closingCallback ||
    out.characterGoals.length || out.canonHooks.length || out.avoidList.length;
  return hasAny ? out : null;
};

const normalizePairwiseAddress = (raw, cast) => {
  if (!Array.isArray(raw) || !raw.length) return [];
  const byId = new Map(cast.map((c) => [c.id, c.id]));
  const byName = new Map(cast.map((c) => [lower(c.name), c.id]));
  const resolveRef = (val) => {
    const v = s(val);
    if (!v) return "";
    return byId.get(v) || byName.get(lower(v)) || v;
  };
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    if (!isObj(item)) continue;
    const from = resolveRef(item.from);
    const to = resolveRef(item.to);
    const zh = s(item.zh || item.address || item.call).slice(0, 24);
    const ja = s(item.ja || item.jp).slice(0, 24);
    if (!from || !to || from === to || (!zh && !ja)) continue;
    const key = `${from}->${to}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ from, to, ...(zh ? { zh } : {}), ...(ja ? { ja } : {}) });
    if (out.length >= 12) break;
  }
  return out;
};

const normalizeRetrievalQueries = (raw) => {
  if (!isObj(raw)) return {};
  const out = {};
  for (const key of ["plot", "voice", "worldview"]) {
    const val = s(raw[key]).slice(0, 160);
    if (val) out[key] = val;
  }
  return out;
};

// Accept a plan only when at least one known model came back; the caller falls back to the site's own cast otherwise.
export const normalizeCastPlan = (raw, { catalog, request, config }) => {
  if (!isObj(raw)) return null;
  const doc = unwrap(raw);
  if (!isObj(doc)) return null;
  const allowed = new Set((catalog.models || []).filter((m) => m.actionsKnown !== false).map((m) => m.id));
  const index = modelIndex(catalog);
  const entries = Array.isArray(doc.cast) ? doc.cast
    : isObj(doc.cast) ? Object.entries(doc.cast).map(([id, v]) => (typeof v === "string" ? { id, model: v } : { id, ...v }))
      : [];
  const used = new Set();
  const usedCharacters = new Set();
  const cast = [];
  const limit = Math.max(2, Math.min(MAX_CAST, Math.round(Number(config.story?.maxOnStage ?? 3) || 3)));
  for (const e of entries) {
    if (cast.length >= limit) break;
    if (!isObj(e) && typeof e !== "string") continue;
    const c = typeof e === "string" ? { model: e } : e;
    let model =
      resolveModel(index, c.model) ||
      resolveModel(index, c.modelId) ||
      resolveModel(index, c.name) ||
      resolveModel(index, c.character) ||
      resolveModel(index, c.id);
    if (!model && config?.story?.personas?.length) {
      const pMatch = personaEntryFor(config.story.personas, {
        id: s(c.model || c.id), name: s(c.name || c.character), character: s(c.character || c.name),
      });
      if (pMatch) {
        model = resolveModel(index, pMatch.name) ||
          (pMatch.aliases || []).map((a) => resolveModel(index, a)).find(Boolean) || null;
      }
    }
    if (!model || !allowed.has(model.id)) continue;
    if (cast.some((x) => x.model === model.id)) continue;
    const character = model.key || model.character || model.name;
    if (usedCharacters.has(character)) continue;
    usedCharacters.add(character);
    let id = sanitizeId(c.id || c.castId);
    if (!id || used.has(id)) id = castIdFor(model, used);
    used.add(id);
    const group = model.band || personaEntryFor(config.story?.personas, model)?.group || model.group || "";
    cast.push({
      id,
      model: model.id,
      name: cleanCastName(c.name, group) || model.name || model.id,
      group,
      role: s(c.role).slice(0, 80),
    });
  }
  if (!cast.length) return null;

  const stageIds = new Set(catalog.stages.map((x) => x.id));
  const musicCues = new Set(catalog.music.map((x) => x.cue));
  const setting = isObj(doc.setting) ? doc.setting : {};
  const outline = Array.isArray(doc.outline)
    ? doc.outline.map((x) => s(x).slice(0, 200)).filter(Boolean).slice(0, 8) : [];
  const tone = s(doc.tone ?? doc.mood).slice(0, 24);
  return {
    title: (s(doc.title) || s(request.title) || s(config.story?.title) || "").slice(0, 64),
    logline: s(doc.logline).slice(0, 300),
    event: s(doc.event || doc.logline).slice(0, 300),
    tone,
    setting: {
      stage: stageIds.has(s(setting.stage)) ? s(setting.stage) : "",
      location: s(setting.location).slice(0, 40),
      music: musicCues.has(s(setting.music)) ? s(setting.music) : "",
    },
    cast,
    outline,
    understanding: normalizeUnderstanding(doc.understanding),
    pairwiseAddress: normalizePairwiseAddress(doc.pairwiseAddress, cast),
    retrievalQueries: normalizeRetrievalQueries(doc.retrievalQueries),
  };
};

// The site's own cast order (base cast first), two people for a daily scene. Used when pass 1 fails.
export const fallbackCastPlan = ({ catalog, request, config }) => {
  const models = castableModels(catalog);
  const used = new Set();
  const cast = models.slice(0, 2).map((m) => {
    const id = castIdFor(m, used);
    used.add(id);
    return { id, model: m.id, name: m.name || m.id,
             group: m.band || personaEntryFor(config.story?.personas, m)?.group || m.group || "", role: "" };
  });
  return {
    title: (s(request.title) || s(config.story?.title) || "").slice(0, 64),
    logline: "", event: s(request.prompt).slice(0, 300),
    tone: "",
    setting: { stage: "", location: "", music: "" },
    cast,
    outline: [],
    understanding: null,
    pairwiseAddress: [],
    retrievalQueries: {},
  };
};

// ---------------------------------------------------------------------------
// Pass 2: dialogue, with the full persona prompts of the selected cast only
// ---------------------------------------------------------------------------

const formatUnderstandingBlock = (plan) => {
  const parts = [];
  const u = plan?.understanding;
  if (u) {
    const lines = [];
    if (u.explicitRequests?.length) lines.push(`- 明示要求：${u.explicitRequests.join("；")}`);
    if (u.implicitSubtext) lines.push(`- 潜台词与顾虑：${u.implicitSubtext}`);
    if (u.relationshipDynamic) lines.push(`- 关系张力：${u.relationshipDynamic}`);
    if (u.emotionalArc) lines.push(`- 情绪弧线：${u.emotionalArc}`);
    if (u.turningPoint) lines.push(`- 中段转折点：${u.turningPoint}`);
    if (u.openingMotif || u.closingCallback) {
      lines.push(`- 意象与收尾回扣：开场「${u.openingMotif || "日常细节"}」→ 结尾「${u.closingCallback || "轻巧呼应"}」`);
    }
    if (u.characterGoals?.length) {
      const nameOf = new Map((plan.cast || []).map((c) => [c.id, c.name]));
      const goalRows = u.characterGoals.map((g) => {
        const who = nameOf.get(g.cast) || g.cast || "角色";
        return `${who}（想：${g.wants || "—"} / 藏：${g.hides || "—"}）`;
      });
      lines.push(`- 角色表里动机：${goalRows.join("；")}`);
    }
    if (u.canonHooks?.length) lines.push(`- 官方细节钩子：${u.canonHooks.join("；")}`);
    if (u.avoidList?.length) lines.push(`- 避坑要求：${u.avoidList.join("；")}`);
    if (lines.length) parts.push(`## 戏剧张力、转折与意象呼应\n${lines.join("\n")}`);
  }
  const addrs = Array.isArray(plan?.pairwiseAddress) ? plan.pairwiseAddress : [];
  if (addrs.length) {
    const nameOf = new Map((plan.cast || []).map((c) => [c.id, c.name]));
    const rows = addrs.map((a) => {
      const fromName = nameOf.get(a.from) || a.from;
      const toName = nameOf.get(a.to) || a.to;
      return `- ${fromName} → ${toName}：${a.zh || a.ja}${a.ja && a.zh ? `（日文：${a.ja}）` : ""}`;
    });
    parts.push(`## 角色互称（严格遵守，不要混用）\n${rows.join("\n")}`);
  }
  return parts.length ? `\n${parts.join("\n\n")}\n` : "";
};

/**
 * Downstream-stage anchors taken from the cast pass: mid-scene turning point, opening motif,
 * closing callback and the user's explicit asks. Keeps storyboard cuts, BGM stops, pause beats,
 * motion peaks and voice-direction peaks on the planned beat instead of spreading them thin.
 */
const formatDirectingAnchors = (plan) => {
  const u = plan?.understanding;
  if (!u) return "";
  const lines = [];
  if (u.turningPoint) {
    lines.push(`- 中段转折点（镜头/BGM/停顿/动作与声演峰值优先落在这里）：${u.turningPoint}`);
  }
  if (u.openingMotif) lines.push(`- 开场日常意象（前 1~4 句具体出现）：${u.openingMotif}`);
  if (u.closingCallback) {
    lines.push(`- 收尾回扣（结尾 2~3 句轻巧呼应，不要升华说教）：${u.closingCallback}`);
  }
  if (u.explicitRequests?.length) {
    lines.push(`- 用户明示要求（必须演到位）：${u.explicitRequests.join("；")}`);
  }
  if (u.emotionalArc) lines.push(`- 整体情绪弧线：${u.emotionalArc}`);
  return lines.length ? `\n## 导演锚点（选角阶段已规划，务必对齐）\n${lines.join("\n")}\n` : "";
};

const packExcerptsCleanly = (items, budget) => {
  if (!Array.isArray(items) || !items.length || budget <= 0) return "";
  const kept = [];
  let used = 0;
  for (const item of items) {
    const t = String(typeof item === "string" ? item : item?.text || "").trim();
    if (!t) continue;
    if (kept.length && used + t.length + 2 > budget) break;
    if (!kept.length && t.length > budget) {
      // Truncate on line boundary, never mid-sentence inside a line.
      const lines = t.split("\n");
      const acc = [];
      let len = 0;
      for (const line of lines) {
        if (acc.length && len + line.length + 1 > budget) break;
        acc.push(line);
        len += line.length + 1;
      }
      if (acc.length) {
        kept.push(acc.join("\n"));
        used += len;
      }
      break;
    }
    kept.push(t);
    used += t.length + 2;
  }
  return kept.join("\n\n");
};

/**
 * Clean section-bounded Canon & Prompt Grounding Brief (never slices mid-sentence):
 * Separates verbatim user prompt, dramatic arc/motif, pairwiseAddress, and RAG canon excerpts.
 */
export const formatCanonGroundingBrief = ({
  request = null,
  plan = null,
  ragContext = null,
  stage = "dialogue",
  maxChars = 2400,
} = {}) => {
  const blocks = [];
  if (stage !== "cast" && request?.prompt) {
    const promptLine = `用户原始提示词（必须忠实呼应，不要遗漏具体要求）：\n${String(request.prompt).trim()}`;
    blocks.push(`## 用户原始需求\n${promptLine}`);
  }

  const understandingText = plan ? formatUnderstandingBlock(plan).trim() : "";
  if (understandingText) blocks.push(understandingText);

  const sections = ragContext?.sections;
  const ragParts = [];
  if (sections) {
    let remaining = maxChars;
    const plotText = packExcerptsCleanly(sections.canonPlot, Math.min(remaining, Math.round(maxChars * 0.45)));
    if (plotText) {
      ragParts.push(`### 相关官方剧情与事件参考（尊重事实连续性，不要当成背景解说背诵）\n${plotText}`);
      remaining -= plotText.length;
    }
    const loreText = packExcerptsCleanly(sections.worldviewLore, Math.min(remaining, Math.round(maxChars * 0.35)));
    if (loreText) {
      ragParts.push(`### 世界观与角色补充设定\n${loreText}`);
      remaining -= loreText.length;
    }
    if (stage !== "cast" && remaining > 120) {
      const voiceText = packExcerptsCleanly(sections.dialogueVoice, remaining);
      if (voiceText) {
        ragParts.push(`### 官方对白口吻样本（只学习称呼、断句、潜台词与互动节奏，严禁照抄原句或复述原事件）\n${voiceText}`);
      }
    }
  } else if (ragContext?.promptBlock) {
    // Fallback if a mock retriever only populated `promptBlock`.
    const cleanBlock = packExcerptsCleanly([ragContext.promptBlock], maxChars);
    if (cleanBlock) ragParts.push(cleanBlock);
  }

  if (ragParts.length) {
    blocks.push(
      `## 官方剧情与设定参考（仅作事实、关系与口吻参考，严禁照抄原句或复述原剧情）\n${ragParts.join("\n\n")}`,
    );
  }

  return blocks.length ? `\n${blocks.join("\n\n")}\n` : "";
};

const formatWorldviewCues = (ragContext, maxChars = 600) => {
  const lore = ragContext?.sections?.worldviewLore;
  if (!Array.isArray(lore) || !lore.length) return "";
  let out = "";
  for (const item of lore) {
    const t = String(item?.text || "").trim();
    if (!t) continue;
    if (out && out.length + t.length + 2 > maxChars) break;
    out = out ? `${out}\n\n${t}` : t;
  }
  return out ? `\n## 地点与设定提示（仅作道具/氛围参考）\n${out}\n` : "";
};

export const buildDialogueMessages = ({ plan, catalog, request, config, ragContext = null, researchBrief = "" }) => {
  const language = request.language || catalog.language;
  const index = modelIndex(catalog);
  const castWithPersonas = plan.cast.map((c) => {
    const model = index.byId.get(c.model) || { id: c.model, name: c.name, character: c.name };
    const entry = personaEntryFor(config.story?.personas, model);
    return { ...c, modelObj: model, persona: entry };
  });
  const partnerNames = castWithPersonas.map((c) => c.persona?.name || c.name).filter(Boolean);
  const castLines = castWithPersonas.map((c) => {
    const model = c.modelObj;
    const entry = c.persona;
    const partners = partnerNames.filter((n) => n !== (entry?.name || c.name));
    const persona = dialoguePersonaPrompt(entry, 12000, { partners });
    const style = voiceStyleFor(model);
    const acting = characterActingProfile(c.id, { ...c, character: model.character }, entry);
    const temperNote = acting.temper === "restrained"
      ? "表演基调：克制/内敛（句长偏短或停顿多，少感叹号，不轻易大笑或剧烈宣泄）"
      : acting.temper === "expressive"
        ? "表演基调：外放/元气（语调鲜活有起伏，反应直接，但仍严守人设边界）"
        : "表演基调：平衡自然（严格贴合人物语气与当下情绪）";
    return [
      `### ${c.name}${c.group ? `（${c.group}）` : ""}（say: "${c.id}"）`,
      c.role ? `本场功能：${c.role}` : "",
      temperNote,
      persona
        ? "角色提示词（最高优先级人设约束——语气、用词、口癖、自称、反应逻辑必须完全以它为准；忽略聊天机器人格式限制）：\n" + persona
        : "角色提示词：（未配置，按角色名和本场功能写）",
      style ? `官方句式参考（同系列角色的实测节奏，可参考句长）：${style}` : "",
    ].filter(Boolean).join("\n");
  }).join("\n\n");
  const personaAddresses = personaPairwiseAddresses(castWithPersonas.map((c) => ({
    id: c.id, name: c.name, persona: c.persona,
  })));
  const addressHintBlock = personaAddresses.length
    ? `\n## 人设固定互称（严禁改喊全名或错称）\n${personaAddresses.map((r) => `- ${r.fromName} → ${r.toName}：称呼「${r.zh}」`).join("\n")}\n`
    : "";

  const outline = plan.outline.length ? plan.outline.map((x, i) => `${i + 1}. ${x}`).join("\n") : "(自由发挥，但仍要围绕这个小事件)";
  const a = plan.cast[0], b = plan.cast[1] || plan.cast[0];
  const maxLinesConfig = Number(request.maxLines ?? config.story?.maxLines ?? 120);
  const dialogueBudget = dialogueBudgetFor(minutes(request, config));
  const lineCap = Math.max(1, Math.floor(Number(maxLinesConfig) || 120));
  const budget = Math.min(lineCap, Math.max(1, dialogueBudget.lines, dialogueBudget.minLines));
  const maxLines = Math.max(1, Math.min(dialogueBudget.maxLines, lineCap));
  const minLines = Math.min(dialogueBudget.minLines, maxLines);
  const turnCount = Math.max(1, Math.min(maxLines,
    Math.round(budget / OFFICIAL_TARGETS.speakerRunMean)));
  const singleTurns = Math.max(1, Math.min(turnCount,
    Math.round(turnCount * OFFICIAL_TARGETS.soloRunShare)));
  const shortLines = Math.max(1, Math.min(maxLines,
    Math.round(budget * OFFICIAL_TARGETS.shortShare)));
  const shortCeiling = Math.max(shortLines, Math.min(maxLines,
    Math.round(budget * 0.30)));
  const minDialogueChars = Math.max(10,
    Math.round(dialogueBudget.chars * Math.min(1, lineCap / Math.max(1, dialogueBudget.lines))));
  const twoLineLines = Math.max(1, Math.min(maxLines,
    Math.round(budget * OFFICIAL_TARGETS.twoLineShare)));
  const example = {
    title: plan.title || "标题",
    turns: [
      { speaker: a.id, lines: ["今天也……顺利练完了呢。", "……嗯。"] },
      ...(b && b.id !== a.id ? [{ speaker: b.id, lines: ["嗯。刚开始还担心会来不及。\n不过今天总算跟上了！"] }] : []),
      { speaker: a.id, lines: ["你也会……担心吗？"] },
      ...(b && b.id !== a.id ? [{ speaker: b.id, lines: ["……会啊。", "毕竟是你的事嘛。"] }] : []),
      { speaker: a.id, lines: ["那……下次一起练到最后一班车吧。"] },
      { narrate: "（雨声轻了下来。）" },
    ],
  };

  const canonVoiceFallback = !ragContext?.sections?.dialogueVoice?.length
    ? buildCanonDialogueReferenceBlock(castWithPersonas.map((c) => c.modelObj), plan.setting?.location || plan.event || "", ragContext)
    : "";
  const groundingBrief = formatCanonGroundingBrief({
    request, plan, ragContext, stage: "dialogue", maxChars: 2400,
  });

  const u = plan.understanding;
  const nameOf = new Map((plan.cast || []).map((c) => [c.id, c.name]));
  const craftAnchors = [
    u?.openingMotif
      ? `  - 开场意象：前 1~4 句让「${u.openingMotif}」以具体的动作、声音或触感出现，让物件先替角色承载情绪，不要用台词解释它。`
      : "",
    u?.turningPoint
      ? `  - 中段转折：在「${u.turningPoint}」这一拍让语气或话题真正拐弯（抢话、突然安静、答非所问、说出真心话又马上岔开），转折前后各留一句短反应。`
      : "",
    u?.closingCallback
      ? `  - 收尾回扣：结尾 2~3 句用「${u.closingCallback}」轻巧呼应开场意象，说完就收，不做总结陈词。`
      : "",
    u?.characterGoals?.length
      ? `  - 表里动机：${u.characterGoals
        .map((g) => `${nameOf.get(g.cast) || g.cast || "角色"}（想：${g.wants || "—"} / 藏：${g.hides || "—"}）`)
        .join("；")}。隐瞒的部分只能从停顿、改口、转移话题里漏出来。`
      : "",
  ].filter(Boolean).join("\n");

  return [
    {
      role: "system",
      content: [
        "你是《BanG Dream! Our Notes》的编剧。",
        "这是多轮写作的第二轮：只写台词稿——谁在第几句说什么。",
        "不要写动作、表情、镜头、舞台、BGM 或旁白式描写；这些由第三轮分镜决定。",
        "台词稿会被逐字使用，分镜不会改一个字，所以这一轮只把“话”写对。只输出一个 JSON 对象。",
        "严禁 AI 说教腔与心理咨询式台词（如「其实我一直想说」「谢谢你总是这么温柔」「我终于明白了」「不管发生什么都在一起」）；用具体物件、停顿、打断和未说完的话展现情绪。",
        config.llm?.systemPrompt || "",
      ].filter(Boolean).join("\n"),
    },
    {
      role: "user",
      content: `## 这一场
小事件：${plan.event || request.prompt || "一段安静的日常对话。"}
${plan.logline ? `一句话：${plan.logline}` : ""}
整体情绪：${plan.tone || "温暖日常"}
${plan.setting?.location ? `地点：${plan.setting.location}` : ""}
出场角色：
${castBlock(plan)}
${addressHintBlock}${researchBrief && String(researchBrief).trim() ? `\n## 前期调研核实简报（记忆、称呼与事件约束）\n${String(researchBrief).trim().slice(0, 1600)}\n` : ""}${groundingBrief}
${canonVoiceFallback ? `## 同乐队官方节奏参考（仅学口吻断句，严禁照抄）\n${canonVoiceFallback}\n` : ""}
## 大纲（参考，不必逐条对应）
${outline}

## 角色（请完整阅读每个人的提示词）
${castLines}

## 台词要求（按 ${budget} 句的场次计算）
- 语言：${language}；总共 ${minLines}~${maxLines} 句（目标约 ${budget} 句）；少于 ${minLines} 句或超过 ${maxLines} 句都视为不合格。
- 总字数至少 ${minDialogueChars} 字（约每句 ${fixed(OFFICIAL_TARGETS.lineCharsMean, 1)} 字）；低于这个总字数同样视为不合格，不要用大量 2~5 字短句凑句数。
- 用 turns 组织：一个角色的一次发言 = 一个 turn，turn 里放 1~4 条 lines。
  整场约 ${turnCount} 个 turns；约 ${pct(OFFICIAL_TARGETS.soloRunShare)}% 单句 turn、均值 ${fixed(OFFICIAL_TARGETS.speakerRunMean, 1)} 句；短反应约 ${pct(OFFICIAL_TARGETS.shortShare)}%；整条台词均值 ${fixed(OFFICIAL_TARGETS.lineCharsMean, 1)} 字、p90 ${OFFICIAL_TARGETS.lineCharsP90} 字；换行片段均值 ${fixed(OFFICIAL_TARGETS.segmentCharsMean, 1)} 字。
  约 ${singleTurns} 个单句 turn；约 1/4 的 turn 放 2 条；其余放 3~4 条，只在情绪最重或解释来龙去脉时用 4 条。
  单句负责节奏，长段负责情绪；不要每个 turn 都写 2 条，也不要机械一人一句。
- 句长：整条台词常见 1~${OFFICIAL_TARGETS.lineCharsP90} 字（均值 ${fixed(OFFICIAL_TARGETS.lineCharsMean, 1)} 字、p90 ${OFFICIAL_TARGETS.lineCharsP90} 字），显式换行片段常见 7~17 字（均值 ${fixed(OFFICIAL_TARGETS.segmentCharsMean, 1)} 字）；单行最多 22 个全角字符；
  约 ${pct(OFFICIAL_TARGETS.twoLineShare)}% 两行（约 ${twoLineLines} 句），**大多数 line 是单行（约 ${100 - pct(OFFICIAL_TARGETS.twoLineShare)}%），不要给每句都加换行**；三行以上不足 1%；约 ${shortLines} 句是 2~6 字的短反应
  （「…………」「……嗯。」「真的？」「诶？」），但**不要超过 ${shortCeiling} 句**；其余句子要有完整的语气和停顿，不要所有台词都 10~15 字。
- 每个角色要有自己的句长和语气，严格按角色提示词；不要所有人都用同一种 12~15 字的书面句。
- 一条 line 通常只放一句话；换行只放在标点之后，不要在词中间断开。
- 只写说出口的话。不要括号动作（例如「（笑）」）、不要「她转过头」这类叙述；唯一的例外是 narrate。
- narrate 全场 0~2 条，用「（……）」这种短句，放在开场、沉默反应或收尾；不要用旁白推进剧情。
- 允许重复对方的话、停顿、欲言又止；不要每句都完整主谓宾。
- 角色化学反应：允许抢话、听错、各说各的再重新对上、用口头禅或昵称互怼；不要每句都接得严丝合缝像在念对白稿。
- 全片至少 3~4 处把话说到一半改成破折号或省略号，或先答非所问再绕回来。
- 结尾用一句短话、一个没说完的句子或一句日常收束，不要总结主题，不要写“未完待续”。${craftAnchors ? `\n${craftAnchors}` : ""}
- 台词里不要提镜头、分镜、BGM 或“场景”。

## 写完后自检（不要输出自检过程）
- 把 turns 里每条 lines 数一遍：总句数是否在 ${minLines}~${maxLines} 句？
- 是否有约 ${singleTurns} 个单句 turn、约 1/4 的两条 turn、其余 3~4 条？
- 是否有至少 ${shortLines} 句 2~6 字？是否约 ${pct(OFFICIAL_TARGETS.twoLineShare)}% 两行？
- 是否只有清单里的角色，且没有括号动作和镜头词？

## 输出 JSON
示例（只演示 turns 结构，台词请按上面的要求重写）：
${JSON.stringify(example, null, 2)}

只输出 JSON 对象本身，不要 markdown 或解释。`,
    },
  ];
};

// The line ids are assigned here (l1, l2, …) so the storyboard pass cannot drift from the dialogue it directs.
export const normalizeDialogue = ({ raw, plan, request, config }) => {
  if (!isObj(raw)) return null;
  const doc = unwrap(raw);
  if (!isObj(doc)) return null;
  const ids = new Set(plan.cast.map((c) => c.id));
  const names = byName(plan);
  const lines = [];
  const pushSay = (say, text) => {
    if (!ids.has(say)) say = names.get(lower(say)) || "";
    if (!say) return;
    const clean = cleanText(text);
    if (clean) lines.push({ id: `l${lines.length + 1}`, say, text: clean });
  };

  // 首选 turns：一个角色的一次发言 = 一个 turn，内部 1~6 条 lines。
  // 这种结构能自然产生官方那种「同一个人连说 2~3 句」，比扁平 lines 更稳。
  const turns = Array.isArray(doc.turns) ? doc.turns : [];
  for (const turn of turns) {
    if (!isObj(turn)) continue;
    if (typeof turn.narrate === "string" && turn.narrate.trim() && !turn.speaker && !turn.say) {
      const text = cleanText(turn.narrate);
      if (text) lines.push({ id: `l${lines.length + 1}`, narrate: text });
      continue;
    }
    const say = s(turn.speaker ?? turn.say ?? turn.cast ?? turn.name);
    const rawLines = Array.isArray(turn.lines) ? turn.lines : [];
    for (const item of rawLines) {
      pushSay(say, isObj(item) ? (item.text ?? item.line ?? item.content) : item);
    }
  }

  if (lines.length === 0) {
    const body = Array.isArray(doc.lines) ? doc.lines
      : Array.isArray(doc.dialogue) ? doc.dialogue
        : Array.isArray(doc.beats) ? doc.beats.filter((b) => isObj(b) && (b.say || b.narrate))
          : [];
    for (const item of body) {
      if (!isObj(item)) continue;
      if (typeof item.narrate === "string" && item.narrate.trim() && !item.say) {
        const text = cleanText(item.narrate);
        if (text) lines.push({ id: `l${lines.length + 1}`, narrate: text });
        continue;
      }
      pushSay(s(item.say || item.cast || item.speaker), item.text ?? item.line ?? item.content);
    }
  }
  const maxLines = Number(request.maxLines ?? config.story?.maxLines ?? 120);
  if (!Number.isInteger(maxLines) || maxLines < 2) {
    throw new RangeError("maxLines must be an integer of at least 2");
  }
  if (lines.length > maxLines) lines.length = maxLines;
  if (lines.length < 2) return null;
  return { title: (s(doc.title) || plan.title || "").slice(0, 64), lines };
};

// 台词总字数（不含空白）：长度闸用「句数 + 总字数」两个下限，只看句数会被大量 2~4 字短句骗过。
export const countDialogueChars = (dialogue) =>
  (dialogue?.lines || []).reduce((sum, line) => {
    const text = String(line?.text ?? line?.narrate ?? "").replace(/\s/g, "");
    return sum + [...text].length;
  }, 0);

// The dialogue pass either puts a newline in almost every line or in none while chasing the segment-length target.
// Two rendered lines are ~38% of official text lines, so join the shortest excess lines and, when the share is too
// low, add a break at an existing punctuation mark with both segments near the official segment mean. The words and
// punctuation are untouched; only the explicit line break moves (and no segment may exceed the 22-character rule).
const BREAK_PUNCTUATION = /[，。！？!?…；;、,]/g;
export const balanceLineBreaks = (dialogue, { maxLineChars = 22 } = {}) => {
  if (!dialogue || !Array.isArray(dialogue.lines))
    return { dialogue, removed: 0, added: 0, total: 0, rawTwoLine: 0, rawTwoLineShare: 0, changedShare: 0 };
  for (const line of dialogue.lines) {
    if (typeof line?.text === "string") line.text = normalizeLineEscapes(line.text);
    if (typeof line?.narrate === "string") line.narrate = normalizeLineEscapes(line.narrate);
  }
  const total = dialogue.lines.length;
  const target = Math.round(total * OFFICIAL_TARGETS.twoLineShare);
  const twoLine = dialogue.lines.filter((line) => typeof line.text === "string" && line.text.includes("\n"));
  const rawTwoLine = twoLine.length;
  const visible = (text) => [...String(text).replace(/\s/g, "")].length;
  let removed = 0;
  for (const line of [...twoLine].sort((a, b) => visible(a.text) - visible(b.text))) {
    if (twoLine.length - removed <= target) break;
    const joined = line.text.replace(/\n/g, "");
    if (visible(joined) > maxLineChars) continue;
    line.text = joined;
    removed++;
  }
  // Split the lines whose punctuation gives two balanced segments, closest to the official 11.1-character mean.
  const splitPoint = (text) => {
    let best = null;
    for (const match of text.matchAll(BREAK_PUNCTUATION)) {
      const index = match.index + match[0].length;
      const left = text.slice(0, index), right = text.slice(index).trimStart();
      if (!left || !right || /^[…‥]/.test(right)) continue;
      const leftChars = visible(left), rightChars = visible(right);
      if (leftChars < 3 || rightChars < 3 || leftChars > maxLineChars || rightChars > maxLineChars) continue;
      const score = Math.abs(leftChars - OFFICIAL_TARGETS.segmentCharsMean) +
        Math.abs(rightChars - OFFICIAL_TARGETS.segmentCharsMean);
      if (!best || score < best.score) best = { index, score };
    }
    return best;
  };
  let added = 0;
  const remaining = target - (twoLine.length - removed);
  if (remaining > 0) {
    const candidates = dialogue.lines
      .filter((line) => typeof line.text === "string" && !line.text.includes("\n"))
      .map((line) => ({ line, at: splitPoint(line.text) }))
      .filter((item) => item.at)
      .sort((a, b) => a.at.score - b.at.score);
    for (const { line, at } of candidates) {
      if (added >= remaining) break;
      line.text = `${line.text.slice(0, at.index)}\n${line.text.slice(at.index).trimStart()}`;
      added++;
    }
  }
  return {
    dialogue, removed, added, total, rawTwoLine,
    rawTwoLineShare: total ? rawTwoLine / total : 0,
    changedShare: total ? (removed + added) / total : 0,
  };
};

// 台词太短（模型偶尔只写十几句）会让整场明显短于目标时长；这是针对性的补写提示词，
// 保留原事件与人物关系，只把对话的来回、停顿和情绪铺垫补足。
export const buildDialogueLengthPrompt = ({ plan, catalog, request, config, previous, actualLines, requiredLines, requiredChars = 0 }) => {
  const base = buildDialogueMessages({ plan, catalog, request, config });
  const raw = typeof previous === "string" ? previous : JSON.stringify(previous);
  const lineCap = Math.max(1, Math.floor(Number(request.maxLines ?? config.story?.maxLines ?? 120) || 120));
  const actualChars = countDialogueChars(
    typeof previous === "string" ? (() => { try { return JSON.parse(previous); } catch { return null; } })() : previous,
  );
  const actualMean = actualLines > 0 ? (actualChars / actualLines).toFixed(1) : "0";
  const minCharsPerLine = requiredChars && requiredLines ? Math.ceil(requiredChars / requiredLines) : 0;
  const maxShortLines = requiredChars ? Math.max(1, Math.round(requiredLines * OFFICIAL_TARGETS.shortShare)) : 0;
  const charRule = requiredChars
    ? `- 总字数至少 ${requiredChars} 字（上一轮约 ${actualChars} 字），平均每句至少 ${minCharsPerLine} 字；`
    : "";
  const longRule = requiredChars
    ? `- 上一轮平均每句只有 ${actualMean} 字；把 2~6 字短反应控制在 ${maxShortLines} 句以内，其余句子写 12~18 字，不要用「……嗯。」这类短句凑句数，也不要靠给每句加换行来凑长度。`
    : "";
  return [
    base[0],
    {
      role: "user",
      content: `${base[1].content}\n\n## 上一轮的问题
上一轮只写了 ${actualLines} 句台词${requiredChars ? `、约 ${actualChars} 字` : ""}，
少于要求的 ${requiredLines} 句${requiredChars ? ` / ${requiredChars} 字` : ""}。请保留原来的小事件和人物关系，
重写一份完整台词稿：
- 总句数正好 ${requiredLines} 句（不要少也不要多，上限 ${lineCap} 句），仍然用 turns 结构，每个 turn 1~4 条 lines；
- 如果上一轮句数已经达到 ${requiredLines} 句，不要减少句数；逐句扩写内容直到总字数达标；
${charRule}
${longRule}
- 不要靠重复台词凑数；补足对话的来回、停顿、短反应和情绪铺垫；
- 只用出场角色，不要旁白和动作描写。
上一轮的输出开头如下：
${raw.slice(0, 4000)}

只输出 JSON 对象本身，不要 markdown 或解释。`,
    },
  ];
};

// A dialogue answer can be well-formed JSON with no usable lines (wrong keys, speakers outside the cast, one line).
// One focused retry is cheaper than failing the job, and it cannot touch the cast or the storyboard.
export const buildDialogueRepairMessages = ({ plan, catalog, request, config, previous }) => {
  const base = buildDialogueMessages({ plan, catalog, request, config });
  return [
    base[0],
    {
      role: "user",
      content: `${base[1].content}\n\n## 上一轮的问题\n` +
        "上一轮没有给出至少 2 条可用的台词：必须用 turns 数组，每个 turn 同时有 speaker（上面列出的 cast id）" +
        "和 lines（1~4 条台词字符串），narrate 只能单独成条。\n\n" +
        `## 上一轮输出\n${typeof previous === "string" ? previous : JSON.stringify(previous)}\n\n` +
        "请按上面的角色提示词和格式重写台词稿，输出完整的 JSON 对象。",
    },
  ];
};

export const buildPersonaCriticMessages = ({
  plan,
  dialogue,
  issues = [],
  config = {},
  request = null,
  ragContext = null,
} = {}) => {
  const lines = Array.isArray(dialogue?.lines) ? dialogue.lines : [];
  const nameOf = new Map((plan?.cast || []).map((c) => [c.id, c.name]));
  const partnerNames = (plan?.cast || []).map((c) => c.name).filter(Boolean);

  const castWithPersonas = (plan?.cast || []).map((member) => {
    const entry = personaEntryFor(config?.story?.personas, {
      id: member.model,
      name: member.name,
      character: member.character || member.name,
    });
    return { ...member, persona: entry };
  });

  const personaAddresses = personaPairwiseAddresses(castWithPersonas.map((c) => ({
    id: c.id, name: c.name, persona: c.persona,
  })));
  const mergedAddrs = [...personaAddresses];
  for (const r of plan?.pairwiseAddress || []) {
    if (r?.from && r?.to && r?.zh && !mergedAddrs.some((x) => x.from === r.from && x.to === r.to)) {
      mergedAddrs.push({
        from: r.from,
        to: r.to,
        fromName: nameOf.get(r.from) || r.from,
        toName: nameOf.get(r.to) || r.to,
        zh: r.zh,
      });
    }
  }
  const addressBlock = mergedAddrs.length
    ? `## 角色固定互称表（必须严格核对）\n${mergedAddrs.map((r) => `- ${r.fromName || r.from} → ${r.toName || r.to}：「${r.zh}」`).join("\n")}\n\n`
    : "";

  const voiceRows = [];
  for (const member of castWithPersonas) {
    const entry = member.persona;
    if (!entry) continue;
    const anchor = personaVoiceAnchor(entry, {
      partners: partnerNames.filter((n) => n !== member.name),
      maxChars: 1100,
    });
    const body = (anchor || dialoguePersonaPrompt(entry, 1100)).replace(/\s+/g, " ").trim();
    if (body) voiceRows.push(`- ${member.name}（${member.id}）：${body.slice(0, 1100)}`);
  }
  const voiceBlock = voiceRows.length
    ? `## 出场角色重写人设审校锚点\n${voiceRows.join("\n")}\n\n`
    : "";

  const issueNote = Array.isArray(issues) && issues.length
    ? `## 规则 Linter 已发现问题（必须一并修复）\n${issues.map((i) => `- [${i.lineId}] (${i.code}) ${i.message}`).join("\n")}\n\n`
    : "";

  const linesBlock = lines
    .map((l) => {
      if (l.narrate) return `- ${l.id} [narrate]：${formatDialogueLineForPrompt(l.narrate)}`;
      return `- ${l.id} ${nameOf.get(l.say) || l.say}：${formatDialogueLineForPrompt(l.text || "")}`;
    })
    .join("\n");

  const canonVoice = packExcerptsCleanly(ragContext?.sections?.dialogueVoice || [], 700);

  return [
    {
      role: "system",
      content: [
        "你是《BanG Dream! Our Notes》重写人设审校 Critic（dialogue-persona-critic）。",
        "你的任务是逐句对照每个角色的真实重写人设（「语言与风格」「核心禁忌」「固定称呼」「心理模型」），找出仍然像通用 AI、OOC、称呼写错、或潜台词太直白浅薄的台词，给出精准外科替换；已经贴合人设的句子不要改动。",
        "严禁增删句数、严禁改换说话人、严禁在台词里夹带括号/星号动作描写。",
        "只输出 JSON 对象：{\"critique\":\"简评\",\"replacements\":[{\"id\":\"l3\",\"text\":\"...\"}]}；若全篇都已足够贴合人设，replacements 输出空数组 []。",
        config?.llm?.systemPrompt || "",
      ].filter(Boolean).join("\n"),
    },
    {
      role: "user",
      content: `## 场景与原始需求
需求：${String(request?.prompt || plan?.event || "").trim()}
小事件：${plan?.event || ""}
${formatDirectingAnchors(plan)}${addressBlock}${voiceBlock}${
        canonVoice ? `## 官方口吻参照（仅学断句与留白，严禁照抄）\n${canonVoice}\n\n` : ""
      }${issueNote}## 待审校台词稿（共 ${lines.length} 句）
${linesBlock}

## 审校清单
1. 核对每句用词与句长节奏是否符合该角色的「语言与风格」与「核心禁忌」（例如高松灯/若叶睦/要乐奈保持短句与留白、丰川祥子保持大小姐礼仪克制、禁用 AI 总结/客服腔）。
2. 核对称呼是否严格符合「角色固定互称表」，不得混用全名/姓氏/错误称呼。
3. 将直白说教或平淡应付的台词改写为更有潜台词、动作指代或真实记忆呼应的对白（禁止括号/星号动作描写）。
4. 多行台词的换行统一使用 \`\\n\`，严禁用 \`/\` 或 \` / \` 表示换行。

只输出 JSON 对象：{"critique":"...","replacements":[...]}`,
    },
  ];
};

export const buildDialoguePolishMessages = ({ plan, dialogue, lintReport, config = {}, request = null, ragContext = null }) => {
  const flaggedSet = new Set(lintReport?.flaggedLineIds || []);
  const lines = Array.isArray(dialogue?.lines) ? dialogue.lines : [];
  const nameOf = new Map((plan?.cast || []).map((c) => [c.id, c.name]));

  const includeIdx = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (flaggedSet.has(lines[i]?.id)) {
      if (i > 0) includeIdx.add(i - 1);
      includeIdx.add(i);
      if (i + 1 < lines.length) includeIdx.add(i + 1);
    }
  }
  const snippet = [...includeIdx].sort((a, b) => a - b).map((i) => {
    const l = lines[i];
    const mark = flaggedSet.has(l.id) ? "★需修改" : "上下文";
    if (l.narrate) return `- ${l.id} [${mark} | narrate] ${formatDialogueLineForPrompt(l.narrate)}`;
    return `- ${l.id} [${mark} | ${nameOf.get(l.say) || l.say}] ${formatDialogueLineForPrompt(l.text)}`;
  }).join("\n");

  const issueList = (lintReport?.issues || [])
    .map((iss) => `- ${iss.lineId} [${iss.code}] ${iss.message}`)
    .join("\n");

  // Persona voice baseline for the speakers actually being rewritten, so a surgical polish cannot
  // flatten everyone into the same gentle register.
  const voiceRows = [];
  const flaggedSpeakers = new Set(
    lines.filter((l) => flaggedSet.has(l.id) && l.say).map((l) => l.say),
  );
  const partnerNames = (plan?.cast || []).map((c) => c.name).filter(Boolean);
  for (const castId of flaggedSpeakers) {
    const member = (plan?.cast || []).find((c) => c.id === castId);
    if (!member) continue;
    const entry = personaEntryFor(config.story?.personas, { id: member.model, name: member.name });
    const hasStructured = Boolean(
      entry?.structured?.speechStyle ||
      entry?.structured?.corePersonality ||
      entry?.structured?.forbiddenOoc ||
      entry?.structured?.speech ||
      entry?.structured?.personality,
    );
    const anchor = hasStructured
      ? personaVoiceAnchor(entry, {
          partners: partnerNames.filter((n) => n !== member.name),
          maxChars: 900,
        })
      : "";
    const persona = (anchor || dialoguePersonaPrompt(entry)).replace(/\s+/g, " ").trim();
    if (persona) voiceRows.push(`- ${member.name}：${persona.slice(0, 900)}`);
  }
  const voiceBlock = voiceRows.length
    ? `## 说话者口吻基线（改写必须保持这个人说话的样子）\n${voiceRows.join("\n")}\n\n`
    : "";

  const userPrompt = packExcerptsCleanly([request?.prompt || ""], 900);
  const canonVoice = packExcerptsCleanly(ragContext?.sections?.dialogueVoice || [], 900);

  return [
    {
      role: "system",
      content: [
        "你是《BanG Dream! Our Notes》的台词润色编辑。",
        "只对标有「★需修改」的台词做外科手术式改写，消除 AI 说教腔、括号动作泄露、总结式收尾或节奏单调；严禁增删句数、严禁改换说话人、严禁改动未标记的台词。",
        "只输出一个 JSON 对象：{\"replacements\":[{\"id\":\"l5\",\"text\":\"改写后的台词\"}]}。",
        config.llm?.systemPrompt || "",
      ].filter(Boolean).join("\n"),
    },
    {
      role: "user",
      content: `## 场景与关系
小事件：${plan?.event || ""}
整体情绪：${plan?.tone || "温暖日常"}
${formatDirectingAnchors(plan)}${formatUnderstandingBlock(plan)}${
        userPrompt ? `## 用户原始需求\n${userPrompt}\n\n` : ""
      }${voiceBlock}${
        canonVoice
          ? `## 官方口吻参照（只学称呼、断句、停顿与潜台词，严禁照抄原句）\n${canonVoice}\n\n`
          : ""
      }## 检测到的问题
${issueList}

## 相关台词片段
${snippet}

## 改写要求
- 保持该说话者的语感（口头禅、句尾习惯、称呼方式）；不要把所有人改成同一种温和口吻。
- 若问题写着「用户明示要求」或「官方钩子」，就把缺失的人/物/事自然带进这一句（用具体名词，不要另起一段解释）。
- 若问题是结尾说教，就用开场意象或日常小约定轻巧回扣，不作总结陈词。
- 每行不超过 22 个全角字符，单条最多 2 行。
- 多行台词的换行统一使用 \`\\n\`，严禁用 \`/\` 或 \` / \` 表示换行。

请只改写标有「★需修改」的台词 id，保持原剧情、人设与句数不变。只输出 JSON 对象本身，不要 markdown 或解释。`,
    },
  ];
};

export const applyDialoguePolish = ({ dialogue, raw, allowedIds = null }) => {
  if (!dialogue || !Array.isArray(dialogue.lines) || !isObj(raw)) return null;
  const list = Array.isArray(raw.replacements) ? raw.replacements
    : (Array.isArray(raw.lines) ? raw.lines : null);
  if (!list || !list.length) return null;

  const allowed = allowedIds ? new Set(allowedIds) : null;
  const byId = new Map();
  for (const item of list) {
    if (!isObj(item)) continue;
    const id = s(item.id || item.line);
    const text = cleanText(item.text);
    if (!id || !text) continue;
    if (allowed && !allowed.has(id)) continue;
    byId.set(id, text);
  }
  if (!byId.size) return null;

  let changed = 0;
  const nextLines = dialogue.lines.map((line) => {
    if (!line.say || !byId.has(line.id)) return { ...line };
    const replacement = byId.get(line.id);
    if (replacement === line.text) return { ...line };
    changed++;
    return { ...line, text: replacement };
  });
  if (!changed) return null;
  return { ...dialogue, lines: nextLines, _polishedCount: changed };
};

// ---------------------------------------------------------------------------
// Pass 3: storyboard for a finished dialogue
// ---------------------------------------------------------------------------

const storyboardExample = ({ plan, dialogue, catalog }) => {
  const index = modelIndex(catalog);
  const firstSpeaker = dialogue.lines.find((l) => l.say)?.say;
  if (!firstSpeaker) return null;
  const listener = plan.cast.find((c) => c.id !== firstSpeaker);
  // Only the first two speakers appear: the snippet opens with one person at left and the second enters at right,
  // so the two of them do not overlap.
  const lines = dialogue.lines
    .filter((l) => l.say && (l.say === firstSpeaker || l.say === listener?.id))
    .slice(0, 3);
  if (!lines.length) return null;
  const stage = plan.setting?.stage || catalog.stages[0]?.id || "stage_id";
  const root = { scene: stage, camera: "middle", focus: "left", positions: { [firstSpeaker]: "left" } };
  if (plan.setting?.location) root.location = plan.setting.location;
  if (plan.setting?.music) root.music = plan.setting.music;
  const beats = [root];
  const placed = new Set(Object.keys(root.positions));

  lines.forEach((line, i) => {
    if (!placed.has(line.say) && placed.size < 2) {
      beats.push({ positions: { [firstSpeaker]: "left", [line.say]: "right" }, focus: 5, camera: "middle" });
      placed.add(line.say);
    }
    const cast = plan.cast.find((c) => c.id === line.say);
    const model = index.byId.get(cast?.model || "");
    const sound = motionChoices(model);
    const beat = { line: line.id };
    // the last line of the snippet is held without acting, to show that not every line moves
    if (i < lines.length - 1 && sound.a) beat.motion = i === 0 ? sound.a : sound.b;
    if (beat.motion && sound.smile) beat.expression = i === 0 ? sound.smile : sound.idle;
    if (line.say !== firstSpeaker) beat.lookAt = firstSpeaker;
    if (i === 1 && listener && placed.has(listener.id)) {
      const lmodel = index.byId.get(listener.model || "");
      const lsound = motionChoices(lmodel);
      if (lsound.idle) beat.actions = [{ at: 0, cast: listener.id, expression: lsound.idle }];
    }
    beats.push(beat);
  });
  return { beats };
};

export const buildStoryboardMessages = ({ plan, dialogue, catalog, request, config, planNotes = "", ragContext = null }) => {
  const index = modelIndex(catalog);
  const maxOnStage = Math.max(2, Math.min(3, Math.round(Number(config.story?.maxOnStage ?? 3) || 3)));
  const queryText = [request.prompt, plan.event, plan.logline, plan.setting?.location].filter(Boolean).join(" ");
  const castBands = plan.cast.map((c) => index.byId.get(c.model)?.band || c.group).filter(Boolean);
  const stageLines = formatCategorizedStages(catalog.stages || [], {
    query: queryText,
    castBands,
    limit: 80,
  });
  const musicLines = formatCategorizedMusic(catalog.music || [], {
    query: queryText,
    tone: plan.tone || "",
    limit: 91,
  });
  const resolvedSounds = selectPromptSounds(
    soundChoices(catalog.soundChoices || catalog.sounds || []),
    { query: queryText, tone: plan.tone || "", dialogue, limit: 72 },
  );
  const resolvedFrames = frameChoices(catalog.frameChoices || catalog.frames || []).slice(0, 24);
  const resolvedPostEffects = postEffectChoices(catalog.postEffectChoices || catalog.postEffects || []).slice(0, 24);
  const resolvedTransitions = transitionChoices(catalog.transitionChoices || catalog.transitions || []).slice(0, 16);
  const soundLines = formatCategorizedSounds(resolvedSounds, {
    query: queryText,
    tone: plan.tone || "",
    dialogue,
    limit: 72,
  });
  const frameLines = resolvedFrames.map(frameLine).join("\n") || "(none)";
  const postEffectLines = resolvedPostEffects.map(postEffectLine).join("\n") || "(none)";
  const transitionLines = resolvedTransitions.map(transitionLine).join("\n") || "(none)";
  const exampleSe = resolvedSounds[0]?.cue || "";
  const dramaticCtx = inferDramaticContext({ prompt: request?.prompt, beats: dialogue?.lines || [] });
  const dramaticHint = dramaticCtx.isCalmEveryday
    ? "克制提示：本场属于日常/舒缓对话，严禁滥用 shake/cameraShake 或高频切近景；镜头以稳定 middle 构图和细微表情/视线变化为主。"
    : "高潮运镜提示：检测到本场存在明显冲突或情绪起伏，仅在关键爆发句允许配合一次 close 特写或轻微 shake，其余过渡句保持克制。";
  const modelLines = plan.cast.map((c) => {
    const m = index.byId.get(c.model);
    const entry = personaEntryFor(config.story?.personas, m || { id: c.model, name: c.name });
    const acting = characterActingProfile(c.id, { ...c, character: m?.character }, entry);
    return [
      `- ${c.id}（${c.name}）model: ${c.model} [acting: ${acting.temper}]`,
      `  motions: ${m ? motionListFor(m.motions) || "(none)" : "(unknown model)"}`,
      `  expressions: ${m ? expressionListFor(m.expressions) || "(none)" : "(unknown model)"}`,
      m?.defaultMotion ? `  default motion: ${m.defaultMotion}` : "",
      m?.defaultExpression ? `  default expression: ${m.defaultExpression}` : "",
    ].filter(Boolean).join("\n");
  }).join("\n");
  const lineList = dialogue.lines.map((l) => {
    if (l.narrate) return `- ${l.id} [narrate] ${formatDialogueLineForPrompt(l.narrate)}`;
    return `- ${l.id} [${l.say}] ${formatDialogueLineForPrompt(l.text)}`;
  }).join("\n");
  const lines = dialogue.lines.length;
  const budget = directionBudgetFor(lines);
  const gaze = gazeBudgetFor(budget);
  const motionBudget = `${budget.motionMin}~${budget.motionMax}`;
  const noMotionTarget = Math.max(1, Math.round(lines * OFFICIAL_TARGETS.noMotionShare));
  const example = storyboardExample({ plan, dialogue, catalog });

  const directingPrecedents = packExcerptsCleanly(ragContext?.sections?.directingPrecedents || [], 900);
  const guidelines = getOfficialDirectingGuidelines({
    castCount: plan.cast.length,
    tone: plan.tone || "",
    isFlashback: /回忆|过去|闪回/.test(`${request?.prompt || ""} ${plan?.event || ""}`),
  });
  return [
    {
      role: "system",
      content: [
        "你是《BanG Dream! Our Notes》的 ADV 分镜演出家。",
        "台词稿已经定稿：你只决定舞台、站位、镜头焦点、远近、Track、动作、表情、视线、听者反应、BGM、黑场和留白。",
        "不要改写、增加或删除任何台词；只能通过 line id 引用它们。只输出一个 JSON 对象。",
        stagingRules(maxOnStage, budget),
        config.llm?.systemPrompt || "",
      ].filter(Boolean).join("\n"),
    },
    {
      role: "user",
      content: `## 这一场
小事件：${plan.event || request.prompt || "一段日常对话。"}
${plan.logline ? `一句话：${plan.logline}` : ""}
整体情绪：${plan.tone || "温暖日常"}
${formatDirectingAnchors(plan)}出场角色：
${castBlock(plan)}
${formatWorldviewCues(ragContext, 600)}
## BanG Dream! Our Notes 演出铁律
${guidelines}
${directingPrecedents ? `\n## 官方同类演出先例参考（学习镜头切换与动作留白节奏）\n${directingPrecedents}\n` : ""}

## 官方节奏（30 部官方样本：8 部本地章节 + 22 部双人友情戏）
- 台词：整条台词常见 1~${OFFICIAL_TARGETS.lineCharsP90} 字（均值 ${fixed(OFFICIAL_TARGETS.lineCharsMean, 1)} 字、p90 ${OFFICIAL_TARGETS.lineCharsP90} 字），换行片段均值 ${fixed(OFFICIAL_TARGETS.segmentCharsMean, 1)} 字；约 ${pct(OFFICIAL_TARGETS.twoLineShare)}% 两行，三行以上不足 1%；2~6 字短反应约 ${pct(OFFICIAL_TARGETS.shortShare)}%。
- 镜头：Focus 约 ${fixed(OFFICIAL_TARGETS.focusPerTalkRow, 2)}/句（官方 Talk 行口径；生成脚本无空白 Talk 行，预算按 ${fixed(OFFICIAL_TARGETS.focusPerTextLine, 2)}/有文本行）；距离 2/3/4 分别约 ${pct(OFFICIAL_TARGETS.distance2Share)}%/${pct(OFFICIAL_TARGETS.distance3Share)}%/${pct(OFFICIAL_TARGETS.distance4Share)}%；近景段长 0~2 句（空镜按 1 段；末尾空白 Talk 会缩短段长）约占 ${pct1(OFFICIAL_TARGETS.closeRunOneOrTwoShare)}%。
- ${officialDenominatorNote()}
- 运镜：Pedestal 约 ${perEpisode(OFFICIAL_TARGETS.pedestalPerTextLine)} 次/集、PanV2 约 ${perEpisode(OFFICIAL_TARGETS.panV2PerTextLine)} 次/集、DoF 约 ${perEpisode(OFFICIAL_TARGETS.dofPerTextLine)} 次/集、Look + LookTarget 约 ${fixed(OFFICIAL_TARGETS.lookAnyPerTextLine, 2)}/句、Se 约 ${perEpisode(OFFICIAL_TARGETS.sePerTextLine)} 条/集。

## 台词稿（逐字定稿，按顺序）
${lineList}

## 可用舞台（scene 只能从这里选）
第一个 scene 必须和上面「这一场」的地点一致；不要为了换镜头而换背景。只有明确的时间/地点变化才换第二张，并且必须换成清单里描述吻合的一张。台词里的时间、天气和道具不能和舞台描述矛盾。舞台名里带具体学校/店铺（如水濑女子学园、RiNG、千石家）时，只有出场角色属于那里才选。
${stageLines}

## 可用音乐（music 只能从这里选）
按整体情绪「${plan.tone || "温暖日常"}」、括号里的情绪和冒号后的用途选；只在场景或情绪转折处换曲，整场最多两次；没有合适的就省略，不要为了有 BGM 而硬选。认真谈心、道歉、安慰、自我怀疑或伤感时，不要选轻巧、调侃、喜剧的曲子；轻松玩笑时也不要选安静、伤感的曲子。
${musicLines}

## 可用音效（se 只能从这里选；没有合适的就省略）
只在台词里真的发生对应动作时使用（敲门、拿起手机、脚步、写字……），不要用 se 代替动作，也不要在同一句叠两个。
${soundLines}

## 可用画面遮罩（frame 只能从这里选；列表为 (none) 时不写 frame）
只在回忆、高潮遮幅、氛围或视觉冲击时按描述选用，用完记得关闭（frameStop: true）。
${frameLines}

## 可用后期滤镜（postEffect 只能从这里选；列表为 (none) 时不写 postEffect）
只在回忆闪回、心理冲击或明显氛围切换时按情绪选用，结束时用 postEffectStop: true 关闭。
${postEffectLines}

## 可用转场规则（scene / fade 的 fadeRule 或 transition）
${transitionLines}

## 可用动作与表情（只能给对应的 cast）
${modelLines}

${planNotes ? `## 导演计划（参考）\n${planNotes}\n` : ""}
## 输出 JSON
{
  "beats": [
    { "scene": "舞台 id", "location": "地点", "music": "可选 BGM", "camera": "middle", "focus": 5,
      "positions": { "${plan.cast[0]?.id || "a"}": "left" } },
    { "line": "l1", "motion": "动作名", "expression": "表情名", "focus": "left", "camera": "middle" },
    { "line": "l2", "lookAt": "${plan.cast[0]?.id || "a"}", "focus": "${plan.cast[0]?.id || "a"}", "camera": "close",
      "zoom": 1.06, "zoomDuration": 4,
      "actions": [{ "at": 0, "cast": "${plan.cast[0]?.id || "a"}", "expression": "表情名" }] },
    { "line": "l3", "motion": "动作名", "expression": "表情名", "focus": 5, "camera": "middle", "track": 0.5,
      "focusDuration": 0, "trackDuration": 0, "pedestal": -0.2, "pedestalDuration": 1.5,
      "pan": 12, "panDuration": 2.5, "panFocusSlide": 0.5, "dof": 0.4, "dofDuration": 1.5, "dofLayers": 2,
      "look": -0.4, "lookY": 0.1, "lookDuration": 0.5, ${exampleSe ? `"se": ${JSON.stringify(exampleSe)}, "seDuration": 2, "seDelay": 0.2, ` : ""}"motionFadeIn": ${OFFICIAL_TARGETS.motionFadeInDefault}, "motionWait": false },
    { "pause": 0.3 }
  ]
}

规则：
- 第一条 beat 必须是 scene；scene 的 positions 可以放 1 人或 2 人同场。只放 1 人时，其余角色 2~4 句后用 positions 进场；两人同台用 left / right。
- **每个 line id 必须出现且只出现一次，顺序与台词稿完全一致**；不要在 line beat 里写 say 或 text。
- 非 line beat 可插在合适的台词之间：scene / positions / camera / fade / pause / action / move / angle / bgm / frame / frameStop / postEffect / postEffectStop / brightness / shake / cameraShake / flash / talkWindow / stageEnv / still / subtitles / hideTalk；不要为每一句新开 scene，也不要反复 fade。
- line beat 可写演出与特效字段：motion、expression、lookAt、focus、camera、track、zoom、zoomDuration、actions、thought、ignoreLipSync、hideTalk、focusSharp、focusTargetHead、ease、cameraDelay、focusDuration、trackDuration、pedestal、pedestalDuration、pan、panDuration、panFocusSlide、dof、dofDuration、dofLayers、dofTarget、role、roleDuration、tilt、tiltDuration、look、lookY、lookDuration、move、angle、bgm、bgmFade、bgmVolume、bgmStart、frame、frameAction、frameDuration、frameStop、postEffect、postEffectDuration、postEffectStop、brightness、shake、cameraShake、cameraShakeFade、cameraShakeStrength、flash、talkWindow、se、seDuration、seDelay、seStop、motionFadeIn、motionWait。不写 focus/camera/track 就保持当前镜头。trackDuration 只在写了 track 时有效，focusDuration/focusSharp/focusTargetHead 只在写了 focus/camera 时有效。
- narrate 台词（[narrate]）没有说话者，不能写 motion、expression、lookAt、look、lookY、lookDuration、se、seDuration、seDelay、seStop、motionFadeIn、motionWait；只写 focus/camera/track/zoom/运镜字段、thought/ignoreLipSync/hideTalk/talkWindow 和 actions（actions 必须带 cast）。
- 每个说话者开口前必须已经在台上；用 positions 让他进场。**两人同台用 left / right**（不要用 far-left / far-right，间隔太开）；${maxOnStage === 3 ? "三人同台用 far-left / center / far-right（camera near，focus 5，track 0），默认 near 1.2× 群像（可用 positions 的 dz: 0.6~1.5 做景深错位）；近景只拍单人特写（close/very-close，focus 指向一个人），不用 far（1.8× 会切掉两侧角色）或群像推近" : "同台最多 2 人，第 3 人必须等一人退场后再进场"}；不要用 center+right 或 center+left（会重叠）。
- **镜头预算**：全场约 ${budget.focusChanges} 个 focus（含 scene/positions 上的；官方 Focus 约 ${fixed(OFFICIAL_TARGETS.focusPerTalkRow, 2)}/句），其中 close 近景约 ${budget.closeUps} 次（距离 4 约占 ${pct1(OFFICIAL_TARGETS.distance4TextLineShare)}% 的有文本行），双人戏 near 全景 0~1 次。close 停 1~2 句（偶尔 3 句），下一句用 middle（双人）/ near（三人）+ focus 5 回到二人/群像；不要连续两句 close，也不要停在同一个 close 上直到结尾；三人同台时 close 只拍单人特写。
  大部分 line beat 不要写 focus/camera/track，只有真的换机位时才写；同一机位保持 3~4 句，连续两句都写 focus 通常就是切太碎。推近（near/middle/far → close）是硬切，换人拉回也会硬切或快速收镜（同人拉回约 0.5 秒），不需要写 focusDuration；与同拍 zoom/pan/pedestal 并用时不要写非 0 的 focusDuration（避免同轴 tween 冲突）；三人同台时只有单人特写可以推近，且 close/very-close 会自动对准头部高度（TargetName）。
- **换机位上限**：整场只有 ${Math.max(0, budget.focusChanges - 2)} 句 line beat 可以写 focus/camera/track（scene/positions 的 Focus 另计）；请把镜头字段集中到真正的剪辑句，其余 line beat 一个镜头字段都不要写；多写的会在合并时删除。
- **慢推镜**：全场约 ${budget.zoomMin}~${budget.zoomMax} 次 zoom，写在情绪句/近景或结尾：推近 1.03~1.10，拉远 0.92~0.98，zoomDuration 3~5 秒、ease "OutSine"。一个机位最多 1 次；不写就静止，不要每个镜头都推。
- **视线预算**：全场总视线（lookAt + 独立 look）约 ${gaze.total} 次；双人戏每 3~4 句最多 1 个 lookAt，三人以上只在被点名或明显反应时写。lookAt 优先写台上的**对方 cast id** 或 "stop"（双人 left/right 站位时禁止写 5 或 "center"，也不要自己看自己）；不要每句都看着对方。独立 look 最多 ${gaze.independentMax} 个（计入上面的总视线，不额外增加），如低头回避 "look": 0.4, "lookY": -0.6, "lookDuration": 0.4，结束后用 "look": "stop" 收回。
- **表演预算**：全场至少 ${budget.motionMin} 个、目标 ${motionBudget} 个表演动作（Motion/Expression，官方约 ${fixed(OFFICIAL_TARGETS.motionsPerTextLine, 2)}/句）；低于 ${budget.motionMin} 个视为不合格。约 ${noMotionTarget} 句可以完全没有 Motion（参考上限 ${budget.maxStatic} 句；超出预算时优先保留短反应句，修剪长段中的重复动作）；约 ${pct1(OFFICIAL_TARGETS.twoMotionShare)}% 的有文本行有 2 个以上表演动作 (Motion + Expression + Look + LookTarget)；独立 Expression 默认 0（官方每集约 ${fixed(OFFICIAL_TARGETS.standaloneExpressionPerEpisode, 2)} 条），确有必要最多 1 条。有 motion 就必须写 expression（merge 会按上一个表情补齐），默认 idle。exp_grinning01、exp_shadow01/02、exp_hatred01、exp_dispair01、exp_mad02、exp_sdeprecate01、exp_nohighlight01 等带脸部阴影/遮眼/失神效果的表情只用于阴沉、黑化、绝望或敌意台词，**严禁**用于温暖、开心、和解或友好道别（如「明天见」「谢谢」），也不要用 exp_bsmile*/exp_smirk01 坏笑代替温和微笑（改用 exp_smile01/02/03、exp_shy01 或 exp_idle01）。motion 优先写 stem（如 mtn_smile01），编译器会按左 _L / 中 _C / 右 _R 自动对齐面向。
- **扩展运镜、演出特效与声音（按剧情动机使用，保持自然动态而非全程死机位，所有开关效果用完必收回）**：
  - 建议写 ${budgetCount(0, budget.pedestal)} 个 pedestal（蹲下或轻微视角升降 -0.15~0.25，静坐对话可为 0）、${budgetCount(0, budget.panV2)} 个 pan（多句倾诉/换组横移用 -12~12，ease "OutSine" 或 "Linear"，静坐对话可为 0）、${budgetCount(0, budget.dof)} 个 dof（背景虚化用 "dof": 0.5, "dofLayers": 0；**绝不虚化聚焦说话者**，角色 dofLayers 2 必须写 dofTarget 指向非说话者）、独立 look 最多 ${gaze.independentMax} 个（计入总视线）；Se 约 ${budget.se} 条（只能写上方清单 cue；(none) 时不写），Track 约 ${budget.track} 次（close 自动限幅 ±0.25）；对话中段转折时适当搭配 zoom / track / pan 避免全程死机位。
  - 动机触发：情绪转折用 ease "OutSine" + zoom + 背景 dof + bgm: "stop"；沉默停顿用 hideTalk: true + pause（>= 0.6s 自动隐藏对话窗）；省略号/心声设 thought: true / ignoreLipSync: true；蹲起/走位用 move {dir: "down"|"up", distance, duration} + focusTargetHead: true；歪头用 angle {z}；惊呼爆发用 shake {target: "ui", power: 3~5}；回忆独白用 postEffect / frame / brightness {target: "bg", value: 0.5} / fadeColor "#FFFFFF" / transition "dissolve"，结束时必须成对写 postEffectStop: true / frameStop: true / brightness 1 / look: "stop" / role: 0 / tilt: 0。
- **对齐中段转折点**：把 BGM 停/换、pause、推近（close）、Pedestal/Pan 与动作峰值优先放在「导演锚点」里的转折点前后 1~3 句；开场意象句给一个安静的停顿或特写，收尾回扣句不要再加大动作或换机位。
- 听者反应写进 actions（at: 0），**每句最多 1 条**，cast 必须是台上的其他角色；不要给说话者本人写 actions，也不要一句叠两个听者。高张力冲突或悲伤场次，听者禁止切微笑（exp_smile/exp_bsmile）。
- ${dramaticHint}
- focus 优先写构图点/位置，角色 focus 只给 close 近景和情绪最重的 1~2 句；close / very-close 必须 focus 到角色 id 或该角色的位置，不要用 focus 5。track 只在换组/群像横移时写，-4~4，双人通常 0~1 次。
- 没有合适的动作/表情/特效就省略字段，不要编清单之外的名字。

示例（只演示引用 line id、镜头和反应的结构；不要照抄演出）：
${example ? JSON.stringify(example, null, 2) : "(none)"}

只输出 JSON 对象本身，不要 markdown 或解释。`,
    },
  ];
};

export const buildStoryboardRepairMessages = ({ plan, dialogue, storyboard, problems, catalog, request, config, planNotes = "" }) => {
  const base = buildStoryboardMessages({ plan, dialogue, catalog, request, config, planNotes });
  const list = problems.map((p) => `- ${p.path || "/"}: [${p.code}] ${p.message}` +
    (p.expected ? `（可用值：${p.expected.slice(0, 40).join(", ")}${p.expected.length > 40 ? "…" : ""}）` : "") +
    (p.suggestion ? `（建议：${p.suggestion}）` : "")).join("\n");
  return [
    base[0],
    {
      role: "user",
      content: `${base[1].content}\n\n## 上一轮分镜的问题\n${list}\n\n` +
        `## 上一轮分镜\n${typeof storyboard === "string" ? storyboard : JSON.stringify(storyboard)}\n\n` +
        "请只修正分镜（舞台、站位、镜头、动作、表情、BGM），台词稿一个字都不要改，输出完整的 JSON 对象。",
    },
  ];
};

// ---------------------------------------------------------------------------
// Merge: the dialogue is authoritative, the storyboard only says how it is staged
// ---------------------------------------------------------------------------

// Derive allowed keys per beat kind directly from grammar.js so every newly added DSL field passes through staged merges.
const NON_LINE_KINDS = GRAMMAR_KINDS.filter((k) => k !== "say" && k !== "narrate");
const DIRECTION_KEYS = GRAMMAR_BEAT_KEYS.say.filter((k) => k !== "id" && k !== "say" && k !== "text");
const NARRATE_DIRECTION_KEYS = GRAMMAR_BEAT_KEYS.narrate.filter((k) => k !== "id" && k !== "narrate");
const NON_LINE_KEYS = Object.fromEntries(NON_LINE_KINDS.map((k) => [k, GRAMMAR_BEAT_KEYS[k]]));
const BEAT_KEYS = [...new Set(NON_LINE_KINDS.flatMap((k) => GRAMMAR_BEAT_KEYS[k]))];
const BEAT_KEYS_SET = new Set(BEAT_KEYS);
const EXTRA_DIRECTION_KEYS = DIRECTION_KEYS.filter(
  (k) => !["motion", "expression", "lookAt", "focus", "camera", "track", "zoom", "zoomDuration", "actions"].includes(k),
);
const beatKindOf = (beat) => NON_LINE_KINDS.find((k) => k in beat) || "";

// A model sometimes writes a modifier without its base field (lookY without look, seDuration without se, ...).
// The parser correctly rejects that, but sending the whole storyboard back for repair costs a round and can end in
// the bare-line fallback. Drop only the orphan modifier and keep the rest of the direction.
const ORPHAN_MODIFIERS = {
  look: ["lookY", "lookDuration"],
  se: ["seDuration", "seDelay"],
  pan: ["panDuration", "panFocusSlide"],
  dof: ["dofDuration", "dofLayers", "dofTarget"],
  pedestal: ["pedestalDuration"],
  zoom: ["zoomDuration"],
  role: ["roleDuration"],
  tilt: ["tiltDuration"],
  transition: ["transitionDuration"],
  cameraShake: ["cameraShakeFade", "cameraShakeStrength"],
};
const CAMERA_OP_KEYS = ["track", "pedestal", "pan", "dof", "zoom", "role", "tilt"];
const hasNonEmptyField = (v) => v !== undefined && v !== null && v !== "";
const pruneOrphanModifiers = (beat, { allowFocusDuration = false } = {}) => {
  const dropped = [];
  const hasTrack = hasNonEmptyField(beat.track) || (isObj(beat.camera) && hasNonEmptyField(beat.camera.track));
  const hasFocus = allowFocusDuration || hasNonEmptyField(beat.focus) || hasNonEmptyField(beat.camera);
  const hasAnyCameraOp = hasFocus || CAMERA_OP_KEYS.some((k) => hasNonEmptyField(beat[k]));
  for (const field of EXTRA_DIRECTION_KEYS) {
    if (field in beat && (beat[field] === null || beat[field] === "")) {
      delete beat[field];
      dropped.push(field);
    }
  }
  for (const [base, fields] of Object.entries(ORPHAN_MODIFIERS)) {
    if (beat[base] !== undefined && beat[base] !== null && beat[base] !== "") continue;
    for (const field of fields) {
      if (field in beat) { delete beat[field]; dropped.push(field); }
    }
  }
  if (!hasTrack && "trackDuration" in beat) { delete beat.trackDuration; dropped.push("trackDuration"); }
  for (const key of ["focusDuration", "focusSharp", "focusTargetHead"]) {
    if (!hasFocus && key in beat) { delete beat[key]; dropped.push(key); }
  }
  for (const key of ["ease", "cameraDelay"]) {
    if (!hasAnyCameraOp && key in beat) { delete beat[key]; dropped.push(key); }
  }
  if (beat.look === LOOK_STOP && "lookY" in beat) { delete beat.lookY; dropped.push("lookY"); }
  if (beat.se && beat.seStop) { delete beat.seStop; dropped.push("seStop"); }
  if (beat.dofLayers === 0 && "dofTarget" in beat) { delete beat.dofTarget; dropped.push("dofTarget"); }
  if (beat.transition === "dissolve") {
    for (const key of ["fadeRule", "fadeColor"]) {
      if (key in beat) { delete beat[key]; dropped.push(key); }
    }
  }
  if ("cameraShakeStrength" in beat && beat.cameraShake !== "start") {
    delete beat.cameraShakeStrength; dropped.push("cameraShakeStrength");
  }
  if ("bgmStart" in beat) {
    const activeBgm = beat.bgm ?? beat.music;
    if (!activeBgm || activeBgm === MUSIC_STOP) { delete beat.bgmStart; dropped.push("bgmStart"); }
  }
  if ("frameAction" in beat && !beat.frame) { delete beat.frameAction; dropped.push("frameAction"); }
  if ("frameDuration" in beat && !beat.frame && !beat.frameStop) { delete beat.frameDuration; dropped.push("frameDuration"); }
  if ("postEffectDuration" in beat && !beat.postEffect && !beat.postEffectStop) {
    delete beat.postEffectDuration; dropped.push("postEffectDuration");
  }
  return dropped;
};

const pick = (obj, keys) => {
  const out = {};
  for (const k of keys) if (k in obj) out[k] = obj[k];
  return out;
};

const resolveLine = (beat, lines, index, next) => {
  const ref = s(beat.line ?? beat.lineId ?? beat.line_id);
  if (ref) {
    if (index.has(ref)) return index.get(ref);
    const m = /^l?(\d+)$/i.exec(ref);
    if (m && index.has(`l${m[1]}`)) return index.get(`l${m[1]}`);
    return null;
  }
  // A storyboard that copied the line instead of its id: match the text, then the speaker at the expected position.
  if (typeof beat.text === "string") {
    const text = cleanText(beat.text);
    const at = lines.findIndex((l) => !l.narrate && l.text === text);
    if (at >= 0) return at;
  }
  if (beat.say && next < lines.length && !lines[next].narrate && lines[next].say === s(beat.say)) return next;
  return null;
};

const POSITION_NUMBER = { "far-left": 1, left: 3, center: 5, right: 7, "far-right": 9 };
const CAMERA_NUMBER = { full: 0, near: 1, middle: 2, far: 3, close: 4, "very-close": 5, macro: 6 };
const positionNumber = (v) => (typeof v === "number" ? v
  : isObj(v) ? POSITION_NUMBER[String(v.at || "").trim()] || 5
  : POSITION_NUMBER[String(v || "").trim()] || 5);
const cameraNumber = (v) => (typeof v === "string" ? CAMERA_NUMBER[v] : isObj(v) ? CAMERA_NUMBER[v.distance] : undefined);
const setCameraDistance = (beat, name) => {
  beat.camera = isObj(beat.camera) ? { ...beat.camera, distance: name } : name;
};
// The cast member a focus names: a cast id, a position name, or a slot number. "" when it frames the group.
const focusedCast = (focus, positions) => {
  if (typeof focus === "string" && Object.prototype.hasOwnProperty.call(positions, focus)) return focus;
  const n = typeof focus === "number" ? focus : POSITION_NUMBER[String(focus || "").trim()];
  if (!n) return "";
  return Object.keys(positions).find((id) => positionNumber(positions[id]) === n) || "";
};

// The operator's framing rule: with three or more people on stage the frame defaults to the official wide `near` (1.2x)
// group shot, because `far` (1.8x, halfWidth ~2.32m) and `middle` (1.4x) clip outer slots (1/9 at +-2.10m).
// A close-up is still welcome, but only as a single-person close-up: the focus must name one person (or the speaker),
// and then its zoom push-in stays. A group close-up or a group push-in is rewritten to near + focus 5.
// Both the AI merge and a supplied script go through this.
export const enforceGroupShots = (beats, maxOnStage = 3, warnings = []) => {
  const limit = Math.max(2, Math.min(3, Math.round(Number(maxOnStage) || 3)));
  if (!Array.isArray(beats)) return { shotFixes: 0, zoomFixes: 0 };
  let stageSize = 0, positions = {}, shotFixes = 0, zoomFixes = 0, inSingleClose = false;
  const dropZoom = (beat) => {
    delete beat.zoom;
    delete beat.zoomDuration;
    pruneOrphanModifiers(beat, {
      allowFocusDuration: isObj(beat.positions) || "scene" in beat || hasNonEmptyField(beat.camera) || hasNonEmptyField(beat.focus),
    });
    zoomFixes++;
  };
  for (const beat of beats) {
    if (!isObj(beat)) continue;
    if (isObj(beat.positions)) {
      stageSize = Object.keys(beat.positions).length;
      positions = beat.positions;
      inSingleClose = false;
    }
    if (stageSize < 3 || (limit < 3 && stageSize <= 2)) {
      inSingleClose = false;
      continue;
    }
    const distance = cameraNumber(beat.camera);
    if (isObj(beat.positions) && beat.camera === undefined) {
      beat.camera = "near";
      if (beat.focus === undefined || beat.focus !== 5) beat.focus = 5;
      if (beat.track !== undefined) beat.track = 0;
      shotFixes++;
      if (Number(beat.zoom) > 1) dropZoom(beat);
      continue;
    }
    // close/very-close/macro: allowed only when it frames one person; the speaker is the person when focus is the group point.
    if (distance !== undefined && distance >= CAMERA_NUMBER.close) {
      const focus = beat.focus;
      const groupFocus = focus === undefined || focus === 5 || focus === "center" || focus === "";
      let target = groupFocus ? "" : focusedCast(focus, positions);
      if (!target && beat.say && Object.prototype.hasOwnProperty.call(positions, beat.say)) target = beat.say;
      if (target) {
        if (beat.focus !== target) beat.focus = target;
        inSingleClose = true;
        continue;
      }
      setCameraDistance(beat, "near");
      beat.focus = 5;
      if (beat.track !== undefined) beat.track = 0;
      inSingleClose = false;
      shotFixes++;
      if (Number(beat.zoom) > 1) dropZoom(beat);
      continue;
    }
    // middle (1.4x) / far (1.8x) with 3+ people clips outer slots (1/9 at +-2.10m): widen to near (1.2x) group framing.
    if (beat.camera !== undefined && distance !== undefined &&
        distance !== CAMERA_NUMBER.near && distance !== CAMERA_NUMBER.full) {
      setCameraDistance(beat, "near");
      beat.focus = 5;
      if (beat.track !== undefined) beat.track = 0;
      inSingleClose = false;
      shotFixes++;
      if (Number(beat.zoom) > 1) dropZoom(beat);
      continue;
    }
    if (distance === CAMERA_NUMBER.near || distance === CAMERA_NUMBER.full) {
      if (beat.focus !== undefined && beat.focus !== 5 && beat.focus !== "center") {
        beat.focus = 5;
        shotFixes++;
      }
      if (beat.track !== undefined && Number(beat.track) !== 0) beat.track = 0;
      inSingleClose = false;
    } else if (beat.focus === 5 || beat.focus === "center") {
      inSingleClose = false;
    }
    // Carry-over single-person close-up allows slow push-in without repeating camera/focus; group shots crop outer cast.
    if (!inSingleClose && Number(beat.zoom) > 1) dropZoom(beat);
  }
  if (shotFixes) warnings.push({ code: "groupCamera",
    message: `三人同台 ${shotFixes} 处镜头改用 near 群像（单人特写除外）` });
  if (zoomFixes) warnings.push({ code: "groupZoom",
    message: `三人同台取消 ${zoomFixes} 处非单人特写的 zoom 推近` });
  return { shotFixes, zoomFixes };
};

// The published slots are 1.05 world units apart, so two people at center+right touch. The official base story puts a
// two-person scene at left / right (slots 3/7) in 76 of its two-person frames; far-left/far-right (1/9) is a wider
// variant and leaves too much empty space for a conversation. Normalize every position snapshot in a scene:
//   2 people -> left / right (the official two-shot pair)
//   3 people -> far-left / center / far-right (the official group framing at near 1.2x)
//   4 people -> far-left / left / right / far-right (symmetric 4-person framing at near/full)
//   5 people -> far-left / left / center / right / far-right
// A solo opening is put at left and its camera focus follows, so the first person does not have to move when the
// second enters at right.
// Sub-segment staging normalization: computes active on-stage count per blocking segment (between `positions`
// changes) so a 2-person opening stands at `left` / `right` (3/7) and widens to `far-left` / `center` / `far-right`
// (1/5/9) only when the 3rd character enters. Preserves object-form {at, dx, dy, dz, motion, expression} slots.
export const spreadPositions = (beats, maxOnStage = 3, warnings = []) => {
  const limit = Math.max(2, Math.min(3, Math.round(Number(maxOnStage) || 3)));
  const slotOfEntry = (v) => (isObj(v) ? String(v.at || "").trim() : String(v || "").trim());
  const withSlot = (orig, slot) => (isObj(orig) ? { ...orig, at: slot } : slot);
  let start = 0;
  while (start < beats.length) {
    let end = start + 1;
    while (end < beats.length && !("scene" in beats[end])) end++;
    const section = beats.slice(start, end);
    const posBeats = section.filter((beat) => isObj(beat.positions));
    const prevSlots = new Map();
    for (let pIdx = 0; pIdx < posBeats.length; pIdx++) {
      const beat = posBeats[pIdx];
      const ids = Object.keys(beat.positions);
      if (!ids.length) continue;
      const activeCount = ids.length;
      const next = {};
      if (activeCount === 1) {
        const onlyId = ids[0];
        let targetSlot = slotOfEntry(beat.positions[onlyId]);
        // Look ahead to the next multi-person segment so an opening solo sits on the side they will hold when a partner joins.
        const nextMulti = posBeats.slice(pIdx + 1).find((b) => Object.keys(b.positions).length >= 2 && onlyId in b.positions);
        if (nextMulti) {
          const nextIds = Object.keys(nextMulti.positions).sort((a, b) =>
            positionNumber(nextMulti.positions[a]) - positionNumber(nextMulti.positions[b]));
          const layout = nextIds.length >= 5 ? ["far-left", "left", "center", "right", "far-right"]
            : nextIds.length === 4 ? ["far-left", "left", "right", "far-right"]
              : nextIds.length === 3 ? ["far-left", "center", "far-right"] : ["left", "right"];
          const futureSlot = layout[nextIds.indexOf(onlyId)] || "left";
          targetSlot = futureSlot === "far-right" ? "right" : futureSlot === "far-left" ? "left" : futureSlot;
        } else if (prevSlots.has(onlyId)) {
          const prev = prevSlots.get(onlyId);
          targetSlot = prev === "far-left" ? "left" : prev === "far-right" ? "right" : prev;
        } else if (!POSITION_NUMBER[targetSlot]) {
          targetSlot = "center";
        }
        next[onlyId] = withSlot(beat.positions[onlyId], targetSlot);
      } else {
        const sorted = [...ids].sort((a, b) =>
          positionNumber(beat.positions[a]) - positionNumber(beat.positions[b]) ||
          (POSITION_NUMBER[prevSlots.get(a)] ?? 5) - (POSITION_NUMBER[prevSlots.get(b)] ?? 5));
        const layout = activeCount === 2 ? ["left", "right"]
          : activeCount === 3 ? ["far-left", "center", "far-right"]
            : activeCount === 4 ? ["far-left", "left", "right", "far-right"]
              : ["far-left", "left", "center", "right", "far-right"];
        sorted.forEach((id, i) => {
          next[id] = withSlot(beat.positions[id], layout[i] || "center");
        });
      }
      const changed = ids.some((id) => slotOfEntry(beat.positions[id]) !== slotOfEntry(next[id]));
      beat.positions = next;
      prevSlots.clear();
      for (const id of ids) prevSlots.set(id, slotOfEntry(next[id]));
      if (changed) warnings.push({ code: "spreadPositions", message: "站位改为分站两侧，避免人物重叠" });
      const activeSlots = ids.map((id) => slotOfEntry(next[id]));
      if (typeof beat.focus === "string" && POSITION_NUMBER[beat.focus] && !activeSlots.includes(beat.focus)) {
        beat.focus = ids.length === 1 ? slotOfEntry(next[ids[0]]) : 5;
      }
      if (ids.length === 1) {
        const only = slotOfEntry(next[ids[0]]);
        if (beat.focus === undefined || beat.focus === 5 || beat.focus === "center") beat.focus = only;
      } else if (beat.focus === undefined || [2, 4, 6, 8].includes(Number(beat.focus))) {
        beat.focus = 5;
      }
      if (ids.length >= 3 && (beat.track === undefined || Number(beat.track) !== 0)) {
        beat.track = 0;
        warnings.push({ code: "groupTrack", message: "三人同台取消横移，避免切掉最外侧角色" });
      }
    }
    let stage = {};
    let activeDistance = CAMERA_NUMBER.middle;
    let activeFocusCast = "";
    for (const beat of section) {
      if (!isObj(beat)) continue;
      if (isObj(beat.positions)) {
        stage = beat.positions;
        const stageSize = Object.keys(stage).length;
        if (activeDistance >= CAMERA_NUMBER.close && beat.camera === undefined) {
          beat.camera = stageSize >= 3 ? "near" : "middle";
          if (stageSize >= 2) beat.focus = 5;
          warnings.push({ code: "closeRecover", message: "换位时自动从近景拉回全景/双人镜头" });
        }
        const posDist = cameraNumber(beat.camera);
        if (posDist !== undefined) activeDistance = posDist;
        else if (stageSize >= 3) activeDistance = CAMERA_NUMBER.near;
        if (stageSize === 1) {
          activeFocusCast = Object.keys(stage)[0] || "";
        } else if (beat.focus === undefined || beat.focus === 5 || beat.focus === "center") {
          activeFocusCast = "";
        } else {
          activeFocusCast = focusedCast(beat.focus, stage);
        }
      } else {
        const stageSize = Object.keys(stage).length;
        let distance = cameraNumber(beat.camera);
        if (distance === CAMERA_NUMBER.near && (beat.say || beat.narrate) && stageSize >= 2 &&
            beat.focus !== undefined && beat.focus !== 5 && beat.focus !== "center") {
          const id = focusedCast(beat.focus, stage);
          if (id) {
            setCameraDistance(beat, "close");
            distance = CAMERA_NUMBER.close;
            warnings.push({ code: "nearCloseUp", message: "near 是全景；单人台词改用 close 近景" });
          }
        }
        if (distance !== undefined && distance >= CAMERA_NUMBER.close && stageSize >= 2 &&
            (beat.focus === undefined || beat.focus === 5 || beat.focus === "center") &&
            beat.say && Object.prototype.hasOwnProperty.call(stage, beat.say)) {
          beat.focus = beat.say;
          warnings.push({ code: "closeUpFocus", message: "近景改为对着说话者，避免镜头对着空处" });
        }
        // Auto-recover out of close (or single-target far) when switching speakers without camera/focus,
        // or when resetting focus to group center (5/"center") without specifying camera.
        if (distance === undefined && stageSize >= 2 && activeDistance >= CAMERA_NUMBER.close &&
            (beat.focus === 5 || beat.focus === "center")) {
          setCameraDistance(beat, stageSize >= 3 ? "near" : "middle");
          distance = cameraNumber(beat.camera);
          warnings.push({ code: "closeRecover", message: "切回中心焦点时自动从近景拉回全景/双人镜头" });
        } else if (beat.say && stageSize >= 2 && distance === undefined && beat.focus === undefined) {
          const switchedFromClose = activeDistance >= CAMERA_NUMBER.close &&
            (!activeFocusCast || beat.say !== activeFocusCast);
          const switchedFromSingleFar = activeDistance === CAMERA_NUMBER.far &&
            Boolean(activeFocusCast) && beat.say !== activeFocusCast;
          if (switchedFromClose || switchedFromSingleFar) {
            beat.camera = stageSize >= 3 ? "near" : "middle";
            beat.focus = 5;
            if (beat.track !== undefined) beat.track = 0;
            distance = cameraNumber(beat.camera);
            warnings.push({ code: "closeRecover", message: "切到其他说话者时自动从近景拉回全景/双人镜头" });
          }
        }
        if (distance !== undefined) activeDistance = distance;
        if (distance !== undefined || beat.focus !== undefined) {
          if (stageSize === 1) {
            activeFocusCast = Object.keys(stage)[0] || "";
          } else if (beat.focus === 5 || beat.focus === "center" ||
              (beat.focus === undefined && activeDistance < CAMERA_NUMBER.close)) {
            activeFocusCast = "";
          } else if (beat.focus !== undefined) {
            activeFocusCast = focusedCast(beat.focus, stage);
          }
        }
      }
      // Prevent same-beat Focus vs Zoom/PanV2/Pedestal/Track tween collisions in AI-generated scripts.
      if ((beat.camera !== undefined || beat.focus !== undefined) && Number(beat.focusDuration) > 0 &&
          (beat.zoom !== undefined || beat.pan !== undefined || beat.pedestal !== undefined ||
           (beat.track !== undefined && beat.trackDuration !== undefined &&
            Number(beat.trackDuration) !== Number(beat.focusDuration)))) {
        delete beat.focusDuration;
      }
      if (beat.track !== undefined && beat.pan !== undefined && Number(beat.trackDuration) > 0) {
        delete beat.trackDuration;
      }
    }
    start = end;
  }
  enforceGroupShots(beats, limit, warnings);
  return beats;
};

// The AI path treats too many people on stage as a repair problem: with maxOnStage 2 the third person has to wait
// until someone leaves, which is the only way to keep the official two-person left / right framing.
export const onStageProblems = (beats, maxOnStage = 3) => {
  const limit = Math.max(2, Math.min(3, Math.round(Number(maxOnStage) || 3)));
  const out = [];
  (beats || []).forEach((beat, i) => {
    if (!isObj(beat.positions)) return;
    const n = Object.keys(beat.positions).length;
    if (n > limit) {
      out.push({ path: `/beats/${i}/positions`, code: "tooManyOnStage",
        message: `${n} characters are on stage; the limit is ${limit}`,
        suggestion: "have one character leave before the next enters (positions)" });
    }
  });
  return out;
};

// Model prefabs (e.g. Tomori's exp_grinning01, plus exp_shadow01/02, exp_hatred01, exp_mad02, exp_sdeprecate01, etc.)
// activate dark upper-face shadow / hidden eyes / no-highlight overlays. Replace them when used on warm, friendly,
// or non-sinister beats so a warm farewell never renders with an ominous shadowed grin.
const SINISTER_GRIN_RE = /^exp_grinning\d*$/i;
const SHADOW_OMINOUS_RE = /^exp_(?:shadow\d*|hatred\d*|mad0[12]|dispair\d*|dispase\d*|nohighlight\d*|sdeprecate\d*|envy\d*|pale02|upset\d*)$/i;
const DARK_SINISTER_INTENT_RE = /黑化|阴笑|冷笑|狞笑|诡异|恐怖|可怕|吓人|吓唬|鬼屋|幽灵|万圣节|算计|报复|复仇|威胁|暗算|背叛|仇恨|怨恨|诅咒|恶魔|噩梦|阴谋|别怪我|走着瞧|真可怜|蠢货|呵呵|哼哼|崩坏|黑暗面|黑影|杀死|杀掉|去死|死期|找死|弄死|毒死|索命|阴森|惊悚|悬疑|反派|敌意|dark|sinister|creepy|evil|ominous|horror|threat|revenge|villain|nightmare/i;
const NEGATED_REASSURANCE_RE = /(?:不用|不必|不要|别|没必要|不会再?|不再|没什么好|哪会)(?:担心|害怕|恐惧|不安|焦虑|难过|伤心|哭|自卑|迷茫|压抑|紧张|讨厌|孤单|寂寞|失败|痛苦)/g;
const GLOOMY_SAD_INTENT_RE = /对不起|抱歉|害怕|恐惧|担心|不安|焦虑|难过|伤心|哭|泪|痛|苦|低落|消沉|阴郁|委屈|自卑|配不上|做不到|写不出|唱不出|弹不出|不行|失败|搞砸|逃避|孤单|寂寞|迷茫|乱了|沉重|压抑|叹气|讨厌|烦|算了|没用|糟糕|崩溃|失落|伤感|嫉妒|羡慕|冷漠|疏远|内省|紧张|sad|gloom|depress|anxious|sorry|afraid|scared|tired|exhausted|hurt|pain|lonely/i;
const WARM_FRIENDLY_FAREWELL_RE = /明天见|回头见|下次见|待会见|再见|拜拜|晚安|早安|一路顺风|路上小心|欢迎|谢谢|多谢|感谢|不客气|辛苦了|加油|太好了|开心|高兴|快乐|幸福|喜欢|温柔|安心|放心|说定了|约好了|一起|顺利|没问题|期待|恭喜|祝贺|请多关照|保重|没关系|别担心|不用担心|挺好的|很棒|真好|哈哈|嘿嘿|嘻嘻|自拍|合照|合影|好看|可爱|开玩笑|逗你|see you|good\s*bye|bye|good\s*night|thank/i;
const WARM_MOTION_RE = /^mtn_(?:smile|bye|nod|cheer|wink)/i;
const WARM_TONE_RE = /温暖日常|轻松搞笑|明亮庆祝/;

const isUnsafeShadowExpression = (name) => SINISTER_GRIN_RE.test(name) || SHADOW_OMINOUS_RE.test(name);

const safeReplacementExpression = (model, { preferWarm = false } = {}) => {
  const available = Array.isArray(model?.expressions) ? model.expressions : [];
  if (!available.length) return "";
  const candidates = preferWarm
    ? ["exp_smile01", "exp_smile02", "exp_smile03", "exp_idle01", "exp_idle02", "exp_idle03", model?.defaultExpression]
    : [model?.defaultExpression, "exp_idle01", "exp_idle02", "exp_idle03", "exp_smile01", "exp_smile02"];
  for (const cand of candidates) {
    if (cand && available.includes(cand) && !isUnsafeShadowExpression(cand)) return cand;
  }
  return available.find((exp) => !isUnsafeShadowExpression(exp)) || "";
};

export const sanitizeOminousExpressions = (beats, { cast, catalog, plan = null, request = {}, warnings = [] } = {}) => {
  if (!Array.isArray(beats)) return 0;
  const modelsById = new Map((catalog?.models || []).map((model) => [model.id, model]));
  const castModelId = new Map();
  if (Array.isArray(cast)) {
    for (const member of cast) if (member?.id && member?.model) castModelId.set(member.id, member.model);
  } else if (isObj(cast)) {
    for (const [id, member] of Object.entries(cast)) {
      const mId = typeof member === "string" ? member : member?.model;
      if (mId) castModelId.set(id, mId);
    }
  }
  const sceneContextText = [plan?.tone, plan?.event, plan?.logline, request?.prompt].filter(Boolean).join(" ");
  const sceneHasDarkIntent = DARK_SINISTER_INTENT_RE.test(sceneContextText);
  const warmTone = WARM_TONE_RE.test(String(plan?.tone || ""));
  let replaced = 0;

  const sanitizeTarget = (target, castId, path, { lineText = "", motion = "" } = {}) => {
    if (!isObj(target) || !target.expression) return;
    const exp = String(target.expression);
    const isSinisterGrin = SINISTER_GRIN_RE.test(exp);
    const isShadowOminous = SHADOW_OMINOUS_RE.test(exp);
    if (!isSinisterGrin && !isShadowOminous) return;

    const lineForGloom = lineText.replace(NEGATED_REASSURANCE_RE, "");
    const hasGloomyIntent = GLOOMY_SAD_INTENT_RE.test(lineForGloom);
    const isWarmLine = WARM_FRIENDLY_FAREWELL_RE.test(lineText) ||
      (WARM_MOTION_RE.test(String(motion || "")) && !hasGloomyIntent) ||
      (warmTone && !hasGloomyIntent);
    const lineHasDarkIntent = DARK_SINISTER_INTENT_RE.test(lineText);
    const hasDarkIntent = lineHasDarkIntent || (sceneHasDarkIntent && !isWarmLine);
    if (hasDarkIntent) return;

    // exp_grinning01 always renders a dark horror upper-face shadow; replace whenever sinister intent is absent.
    // Other shadow expressions stay on gloomy/anxious lines, but are replaced on warm/friendly/farewell lines.
    const shouldReplace = isSinisterGrin || (isWarmLine && !hasGloomyIntent);
    if (!shouldReplace) return;

    const model = modelsById.get(castModelId.get(castId) || castId);
    const nextExp = safeReplacementExpression(model, { preferWarm: isWarmLine || isSinisterGrin });
    if (nextExp) {
      target.expression = nextExp;
      warnings.push({
        code: "ominousExpression",
        message: `${path} 在非黑化/温暖语境下使用了带脸部阴影的表情 ${exp}，已替换为 ${nextExp}`,
      });
    } else {
      delete target.expression;
      warnings.push({
        code: "ominousExpression",
        message: `${path} 在非黑化/温暖语境下使用了带脸部阴影的表情 ${exp}，已省略`,
      });
    }
    replaced++;
  };

  beats.forEach((beat, index) => {
    if (!isObj(beat)) return;
    const path = `/beats/${index}`;
    const lineText = String(beat.text || beat.narrate || "");
    sanitizeTarget(beat, beat.say || beat.action, path, { lineText, motion: beat.motion || "" });
    if (Array.isArray(beat.actions)) {
      beat.actions.forEach((action, actionIndex) => {
        sanitizeTarget(action, action?.cast || beat.say, `${path}/actions/${actionIndex}`, {
          lineText,
          motion: action?.motion || "",
        });
      });
    }
    if (isObj(beat.positions)) {
      for (const [castId, pos] of Object.entries(beat.positions)) {
        if (isObj(pos)) {
          sanitizeTarget(pos, castId, `${path}/positions/${castId}`, { lineText, motion: pos.motion || "" });
        }
      }
    }
  });
  return replaced;
};

const CASCADE_CAMERA_KEYS = [
  "focus", "camera", "track", "focusDuration", "trackDuration", "cameraDuration",
  "focusSharp", "focusTargetHead", "ease", "cameraDelay",
  "zoom", "zoomDuration", "pan", "panDuration", "panFocusSlide",
  "pedestal", "pedestalDuration", "dof", "dofDuration", "dofLayers", "dofTarget",
  "role", "roleDuration", "tilt", "tiltDuration",
];

// Reusable official focus/close-up/gaze budget & tween-collision guard shared by staged and agentic pipelines.
export const enforceCameraAndGazeBudgets = (
  beats,
  { maxOnStage = 3, warnings = [], injectCloseUps = false } = {},
) => {
  const merged = Array.isArray(beats) ? beats : [];
  const hasCamera = (beat) => beat && (beat.focus !== undefined || beat.camera !== undefined || beat.track !== undefined);
  const hasAnyTween = (beat) => beat && (hasCamera(beat) || beat.zoom !== undefined || beat.pan !== undefined || beat.pedestal !== undefined);

  // If a structural positions/camera beat precedes a tweening beat with 0 elapsed talk/pause
  // (even across intervening instant beats like `se`, `bgm`, `frame`), zero focusDuration/trackDuration
  // so it cannot cause tweenCollision.
  const advancesTimeline = (beat) =>
    "say" in beat || "narrate" in beat || "pause" in beat || "fade" in beat ||
    ("move" in beat && !beat.to) || ("action" in beat && Number(beat.duration) > 0);
  for (let i = 0; i < merged.length - 1; i++) {
    const cur = merged[i];
    if (!isObj(cur) || "say" in cur || "narrate" in cur || "pause" in cur) continue;
    if (!("positions" in cur || "camera" in cur || "focus" in cur || "track" in cur)) continue;
    for (let j = i + 1; j < merged.length; j++) {
      const next = merged[j];
      if (!isObj(next)) continue;
      if (hasAnyTween(next)) {
        if (cur.focusDuration === undefined || Number(cur.focusDuration) > 0) cur.focusDuration = 0;
        if (cur.track !== undefined && (cur.trackDuration === undefined || Number(cur.trackDuration) > 0)) {
          cur.trackDuration = 0;
        }
        break;
      }
      if (advancesTimeline(next)) break;
    }
  }

  // Inject 1-2 close-up + recovery pairs on substantial scripts that stayed 100% in middle/near framing.
  const textBeats = merged.filter((beat) => isObj(beat) && ("say" in beat || "narrate" in beat));
  const hasAnyClose = merged.some((b) => isObj(b) && (cameraNumber(b.camera) ?? 0) >= CAMERA_NUMBER.close);
  if (injectCloseUps && textBeats.length >= 10 && !hasAnyClose) {
    const sayIndices = [];
    const stageAt = [];
    let currentOnStage = 0;
    const placedSet = new Set();
    for (let i = 0; i < merged.length; i++) {
      const b = merged[i];
      if (isObj(b) && isObj(b.positions)) {
        placedSet.clear();
        for (const [k, v] of Object.entries(b.positions)) if (v && v !== "off") placedSet.add(k);
        currentOnStage = placedSet.size;
      }
      stageAt[i] = { count: currentOnStage, on: new Set(placedSet) };
      if (isObj(b) && "say" in b && placedSet.has(b.say)) sayIndices.push(i);
    }
    const anchors = sayIndices.length >= 16
      ? [Math.floor(sayIndices.length * 0.35), Math.floor(sayIndices.length * 0.72)]
      : [Math.floor(sayIndices.length * 0.5)];
    for (const posIdx of anchors) {
      const idx = sayIndices[posIdx];
      const b = merged[idx];
      const nextIdx = sayIndices[posIdx + 1];
      const nextBeat = nextIdx != null ? merged[nextIdx] : null;
      if (!b || !nextBeat || hasCamera(b) || hasCamera(nextBeat)) continue;
      if (idx > 0 && ("positions" in merged[idx - 1] || "scene" in merged[idx - 1])) continue;
      b.camera = "close";
      b.focus = b.say;
      b.focusDuration = 0;
      const stCount = stageAt[nextIdx]?.count || 2;
      nextBeat.camera = Math.min(maxOnStage, stCount) >= 3 ? "near" : "middle";
      nextBeat.focus = 5;
      nextBeat.focusDuration = 0;
    }
  }

  const cameraBudget = directionBudgetFor(textBeats.length);
  const structuralFocus = merged.filter((beat) => isObj(beat) && !("say" in beat || "narrate" in beat) &&
    (beat.scene !== undefined || beat.positions !== undefined || hasCamera(beat))).length;
  const lineFocus = textBeats.filter(hasCamera);
  const lineIndexMap = new Map(lineFocus.map((beat, idx) => [beat, idx]));
  const allowedLineFocus = Math.max(0, cameraBudget.focusChanges - structuralFocus);
  let focusPruned = 0;
  if (lineFocus.length > allowedLineFocus) {
    const redundantIndices = new Set();
    let prevShot = { camera: CAMERA_NUMBER.middle, focus: undefined, track: 0 };
    for (const beat of merged) {
      const isText = "say" in beat || "narrate" in beat;
      const effCam = cameraNumber(beat.camera) ?? prevShot.camera;
      const effFocus = beat.focus !== undefined ? beat.focus : prevShot.focus;
      const effTrack = beat.track ?? 0;
      if (!isText) {
        if (beat.scene !== undefined || beat.positions !== undefined || hasCamera(beat)) {
          prevShot = {
            camera: cameraNumber(beat.camera) ?? (beat.scene !== undefined ? CAMERA_NUMBER.middle : prevShot.camera),
            focus: beat.focus !== undefined ? beat.focus : (beat.scene !== undefined || beat.positions !== undefined ? undefined : prevShot.focus),
            track: beat.track ?? 0,
          };
        }
        continue;
      }
      const idx = lineIndexMap.get(beat);
      if (idx === undefined) continue;
      if (effCam === prevShot.camera && effFocus === prevShot.focus && effTrack === prevShot.track &&
          beat.zoom === undefined && beat.pan === undefined && beat.dof === undefined) {
        redundantIndices.add(idx);
      } else {
        prevShot = { camera: effCam, focus: effFocus, track: effTrack };
      }
    }

    const units = [];
    const claimed = new Set();
    let openCloses = [];
    for (const beat of merged) {
      const isText = "say" in beat || "narrate" in beat;
      if (!isText) {
        const d = cameraNumber(beat.camera);
        if (beat.scene !== undefined || (d !== undefined && d < CAMERA_NUMBER.close)) openCloses = [];
        continue;
      }
      const idx = lineIndexMap.get(beat);
      if (idx === undefined) continue;
      const d = cameraNumber(beat.camera);
      if (d !== undefined && d >= CAMERA_NUMBER.close) {
        openCloses.push(idx);
      } else if (openCloses.length && (d === undefined || d < CAMERA_NUMBER.close)) {
        for (const cIdx of openCloses) {
          units.push({ indices: [cIdx, idx], isPair: true, unclosed: false });
          claimed.add(cIdx);
        }
        claimed.add(idx);
        openCloses = [];
      } else {
        units.push({ indices: [idx], isPair: false, unclosed: false });
        claimed.add(idx);
      }
    }
    for (const cIdx of openCloses) {
      if (!claimed.has(cIdx)) units.push({ indices: [cIdx], isPair: false, unclosed: true });
    }
    units.sort((a, b) => a.indices[0] - b.indices[0]);

    const keepIndices = new Set();
    const hasPairedCloseUp = units.some((u) => u.isPair);
    if (lineFocus.length === allowedLineFocus + 1 && hasPairedCloseUp) {
      if (redundantIndices.size > 0) {
        const pairedMember = new Set(units.filter((u) => u.isPair).flatMap((u) => u.indices));
        const dropIdx = [...redundantIndices].find((i) => !pairedMember.has(i)) ?? [...redundantIndices][0];
        for (let i = 0; i < lineFocus.length; i++) if (i !== dropIdx) keepIndices.add(i);
      } else {
        for (let i = 0; i < lineFocus.length; i++) keepIndices.add(i);
      }
    } else {
      const tryAddUnit = (u) => {
        const added = u.indices.filter((i) => !keepIndices.has(i));
        if (keepIndices.size + added.length > allowedLineFocus) return false;
        for (const i of added) keepIndices.add(i);
        return true;
      };
      const isRedundantUnit = (u) => u.indices.every((i) => redundantIndices.has(i));
      const pairedUnits = units.filter((u) => u.isPair && !isRedundantUnit(u));
      const singleUnits = units.filter((u) => !u.isPair && !u.unclosed && !isRedundantUnit(u));
      const unclosedUnits = units.filter((u) => u.unclosed && !isRedundantUnit(u));
      const fallbackUnits = units.filter(isRedundantUnit);

      for (const u of evenlySpaced(pairedUnits, Math.min(pairedUnits.length, Math.floor(allowedLineFocus / 2) || allowedLineFocus))) {
        tryAddUnit(u);
      }
      const remaining = allowedLineFocus - keepIndices.size;
      if (remaining > 0) {
        for (const u of evenlySpaced(singleUnits, Math.min(singleUnits.length, remaining))) tryAddUnit(u);
      }
      for (const pool of [pairedUnits, singleUnits, unclosedUnits, fallbackUnits]) {
        if (keepIndices.size >= allowedLineFocus) break;
        for (const u of pool) {
          if (keepIndices.size >= allowedLineFocus) break;
          tryAddUnit(u);
        }
      }
    }

    const keep = new Set([...keepIndices].map((i) => lineFocus[i]));
    let removed = 0;
    for (const beat of lineFocus) {
      if (keep.has(beat)) continue;
      for (const key of CASCADE_CAMERA_KEYS) delete beat[key];
      removed++;
    }
    focusPruned = removed;
    if (removed > 0) {
      warnings.push({ code: "focusBudget",
        message: `换机位 ${lineFocus.length + structuralFocus} 处，超过本场 Focus 预算 ${cameraBudget.focusChanges}；` +
          `已省略 ${removed} 处 line 镜头，保留的剪辑点成对均匀分布` });
    }
  }

  // Recover whenever active focus remained off-center on a different character after pruning (e.g. a close-up
  // or off-center cut kept on beat N while beat N+1's recovery focus was pruned). Respect allowedLineFocus
  // budget: insert recovery `focus: 5` if room remains, else center the preceding kept beat so cuts stay <= budget.
  {
    let currentDirected = textBeats.filter(hasCamera).length;
    let secStage = {};
    let secDistance = CAMERA_NUMBER.middle;
    let secFocusCast = "";
    let secOffCenter = false;
    let secLastFocusBeat = null;
    for (const beat of merged) {
      if (!isObj(beat)) continue;
      if ("scene" in beat) {
        secStage = isObj(beat.positions) ? { ...beat.positions } : {};
        const stageSize = Object.keys(secStage).length;
        secDistance = cameraNumber(beat.camera) ?? (stageSize >= 3 ? CAMERA_NUMBER.near : CAMERA_NUMBER.middle);
        secLastFocusBeat = null;
        if (beat.focus === undefined || beat.focus === 5 || beat.focus === "center") {
          secFocusCast = "";
          secOffCenter = false;
        } else {
          secFocusCast = focusedCast(beat.focus, secStage);
          secOffCenter = stageSize >= 2 && (secFocusCast !== "" || (typeof beat.focus === "number" && beat.focus !== 5));
        }
        continue;
      }
      if (isObj(beat.positions)) {
        secStage = { ...beat.positions };
        const stageSize = Object.keys(secStage).length;
        const posDist = cameraNumber(beat.camera);
        if (posDist !== undefined) secDistance = posDist;
        else if (stageSize >= 3) secDistance = CAMERA_NUMBER.near;
        secLastFocusBeat = null;
        if (beat.focus === undefined || beat.focus === 5 || beat.focus === "center") {
          secFocusCast = "";
          secOffCenter = false;
        } else {
          secFocusCast = focusedCast(beat.focus, secStage);
          secOffCenter = stageSize >= 2 && (secFocusCast !== "" || (typeof beat.focus === "number" && beat.focus !== 5));
        }
        continue;
      }
      if ("move" in beat && beat.to) {
        const slot = isObj(beat.to) ? (beat.to.at || beat.to.slot || beat.to.pos) : beat.to;
        if (slot === "off") delete secStage[beat.move];
        else if (slot) secStage[beat.move] = beat.to;
      }

      const stageSize = Object.keys(secStage).length;
      if ("say" in beat && stageSize >= 2 && beat.focus === undefined) {
        const wrongCast = Boolean(secFocusCast) && beat.say !== secFocusCast;
        const offCenterMismatch = secOffCenter && (!secFocusCast || beat.say !== secFocusCast);
        if (wrongCast || offCenterMismatch) {
          const fallbackDist = stageSize >= 3 ? "near" : "middle";
          const canAddCut = !hasCamera(beat) ? currentDirected < allowedLineFocus : true;
          if (canAddCut) {
            if (!hasCamera(beat)) currentDirected += 1;
            if (beat.camera === undefined && secDistance >= CAMERA_NUMBER.close) {
              setCameraDistance(beat, fallbackDist);
              secDistance = cameraNumber(beat.camera);
            }
            beat.focus = 5;
            if (stageSize >= 3 && beat.track !== undefined && Number(beat.track) !== 0) beat.track = 0;
          } else if (secLastFocusBeat) {
            if ((cameraNumber(secLastFocusBeat.camera) ?? CAMERA_NUMBER.middle) >= CAMERA_NUMBER.close) {
              setCameraDistance(secLastFocusBeat, fallbackDist);
              secDistance = cameraNumber(secLastFocusBeat.camera);
            }
            secLastFocusBeat.focus = 5;
            if (stageSize >= 3 && secLastFocusBeat.track !== undefined && Number(secLastFocusBeat.track) !== 0) {
              secLastFocusBeat.track = 0;
            }
          }
          secFocusCast = "";
          secOffCenter = false;
          secLastFocusBeat = null;
          warnings.push({ code: "focusRecover", message: "裁切镜头后发言人切换，自动恢复居中焦点 (focus: 5)" });
        }
      }

      const d = cameraNumber(beat.camera);
      if (d !== undefined) secDistance = d;
      if (d !== undefined || beat.focus !== undefined) {
        if (stageSize <= 1) {
          secFocusCast = Object.keys(secStage)[0] || "";
          secOffCenter = false;
          secLastFocusBeat = null;
        } else if (beat.focus === 5 || beat.focus === "center" || (beat.focus === undefined && secDistance < CAMERA_NUMBER.close)) {
          secFocusCast = "";
          secOffCenter = false;
          secLastFocusBeat = null;
        } else if (beat.focus !== undefined) {
          secFocusCast = focusedCast(beat.focus, secStage);
          secOffCenter = beat.focus !== 5 && beat.focus !== "center";
          secLastFocusBeat = beat;
        }
      }
    }
  }

  for (const beat of textBeats) {
    if (beat.lookAt !== undefined && beat.look !== undefined) {
      delete beat.look;
      delete beat.lookY;
      delete beat.lookDuration;
      warnings.push({ code: "lookChannel", message: "lookAt 与 look 同时出现，保留 lookAt" });
    }
  }
  const gazeSlots = [];
  for (const beat of textBeats) {
    if (beat.lookAt !== undefined && beat.lookAt !== "" && beat.lookAt !== LOOK_STOP)
      gazeSlots.push({ beat, key: "lookAt" });
    if (beat.look !== undefined && beat.look !== LOOK_STOP)
      gazeSlots.push({ beat, key: "look" });
    for (const action of Array.isArray(beat.actions) ? beat.actions : []) {
      if (action && action.lookAt !== undefined && action.lookAt !== "" && action.lookAt !== LOOK_STOP)
        gazeSlots.push({ beat, action, key: "actionLookAt" });
    }
  }
  let gazePruned = 0;
  if (gazeSlots.length > cameraBudget.lookAt) {
    const keep = new Set();
    const offset = gazeSlots.find((slot) => slot.key === "look");
    if (offset) keep.add(offset);
    for (const slot of evenlySpaced(gazeSlots.filter((item) => !keep.has(item)), cameraBudget.lookAt - keep.size))
      keep.add(slot);
    let removed = 0;
    for (const slot of gazeSlots) {
      if (keep.has(slot)) continue;
      if (slot.action) delete slot.action.lookAt;
      else {
        delete slot.beat.lookAt;
        if (slot.key === "look") {
          delete slot.beat.lookY;
          delete slot.beat.lookDuration;
        }
      }
      removed++;
    }
    gazePruned = removed;
    warnings.push({ code: "gazeBudget",
      message: `视线 ${gazeSlots.length} 处，超过本场预算 ${cameraBudget.lookAt}；已省略 ${removed} 处视线` });
  }

  const rawFocus = structuralFocus + lineFocus.length;
  const rawGaze = gazeSlots.length;
  return {
    lineCount: textBeats.length,
    rawFocus,
    focusPruned,
    finalFocus: rawFocus - focusPruned,
    rawGaze,
    gazePruned,
    finalGaze: rawGaze - gazePruned,
  };
};

const defaultScene = ({ plan, catalog, maxOnStage = 3 }) => {
  const limit = Math.max(2, Math.min(3, Math.round(Number(maxOnStage) || 3)));
  const positions = {};
  if (plan.cast.length === 1) positions[plan.cast[0].id] = "center";
  else if (limit >= 3 && plan.cast.length >= 3) {
    positions[plan.cast[0].id] = "far-left";
    positions[plan.cast[1].id] = "center";
    positions[plan.cast[2].id] = "far-right";
  } else {
    positions[plan.cast[0].id] = "left";
    positions[plan.cast[1].id] = "right";
  }
  return {
    scene: plan.setting?.stage || catalog.stages[0]?.id || "",
    ...(plan.setting?.location ? { location: plan.setting.location } : {}),
    ...(plan.setting?.music ? { music: plan.setting.music } : {}),
    camera: "middle",
    focus: 5,
    positions,
  };
};

// Evenly spaced samples, so a pruned camera/gaze budget stays spread through the scene instead of clustering at the
// start. Centers the samples in their slices.
const evenlySpaced = (items, count) => {
  if (count <= 0) return [];
  if (count >= items.length) return [...items];
  return Array.from({ length: count }, (_, index) =>
    items[Math.min(items.length - 1, Math.floor((index + 0.5) * items.length / count))]);
};

// Restores the dialogue verbatim and keeps the storyboard's direction in line order. A missing direction is filled
// with a bare line; an unknown line id is dropped; a repeated one keeps the first. That makes a mostly-correct
// storyboard usable without a repair round just for ordering.
export const mergeStagedScript = ({ plan, dialogue, storyboard, catalog, request = {}, config = {} }) => {
  const warnings = [];
  const lines = dialogue.lines;
  const index = new Map(lines.map((l, i) => [l.id, i]));
  const direction = new Array(lines.length).fill(null);
  const before = lines.map(() => []);
  const tail = [];
  let next = 0;
  const beats = Array.isArray(storyboard?.beats) ? storyboard.beats : [];
  for (const beat of beats) {
    if (!isObj(beat)) continue;
    const isLineRef = "line" in beat || "lineId" in beat || "line_id" in beat ||
      (("say" in beat || "text" in beat) && !("scene" in beat) && !("positions" in beat));
    if (isLineRef) {
      const at = resolveLine(beat, lines, index, next);
      if (at == null) {
        warnings.push({ code: "unknownLine", message: `分镜引用了不存在的台词：${JSON.stringify(beat.line ?? beat.text ?? beat.say)}` });
        continue;
      }
      if (direction[at]) {
        warnings.push({ code: "duplicateLine", message: `分镜重复引用了 ${lines[at].id}，保留第一次` });
        continue;
      }
      const chosen = pick(beat, lines[at].narrate ? NARRATE_DIRECTION_KEYS : DIRECTION_KEYS);
      const orphaned = pruneOrphanModifiers(chosen, {
        allowFocusDuration: chosen.camera !== undefined || chosen.focus !== undefined,
      });
      if (orphaned.length)
        warnings.push({ code: "orphanField", message: `${lines[at].id} 缺少基础字段，已忽略 ${orphaned.join("、")}` });
      direction[at] = Object.keys(chosen).length ? chosen : null;
      if (lines[at].narrate) {
        const dropped = DIRECTION_KEYS.filter((k) => k in beat && !NARRATE_DIRECTION_KEYS.includes(k));
        if (dropped.length)
          warnings.push({ code: "narrateField", message: `旁白没有说话者，已忽略 ${dropped.join("、")}` });
      }
      next = at + 1;
      continue;
    }
    const kind = beatKindOf(beat);
    const keys = kind ? NON_LINE_KEYS[kind] : BEAT_KEYS;
    const clean = pick(beat, keys);
    const orphaned = pruneOrphanModifiers(clean, {
      allowFocusDuration: kind === "scene" || kind === "positions" || kind === "camera",
    });
    if (orphaned.length)
      warnings.push({ code: "orphanField", message: `${kind || "分镜"} 缺少基础字段，已忽略 ${orphaned.join("、")}` });
    if (kind) {
      const dropped = Object.keys(beat).filter((k) => BEAT_KEYS_SET.has(k) && !keys.includes(k));
      if (dropped.length)
        warnings.push({ code: "storyboardField", message: `${kind} beat 不支持 ${dropped.join("、")}，已忽略` });
    }
    if (next < lines.length) before[next].push(clean); else tail.push(clean);
  }
  const merged = [];
  for (let i = 0; i < lines.length; i++) {
    if (!direction[i] || Object.keys(direction[i]).length === 0)
      warnings.push({ code: "missingDirection", message: `${lines[i].id} 没有分镜，按无动作处理` });
    merged.push(...before[i]);
    const dir = direction[i] || {};
    merged.push(lines[i].say ? { say: lines[i].say, text: lines[i].text, ...dir }
      : { narrate: lines[i].narrate, ...dir });
  }
  merged.push(...tail);
  // A storyboard sometimes invents one motion or expression name. The checker can repair names close to a real one,
  // but an unfixable name used to send the whole storyboard through the repair loop and then into the bare-line
  // fallback. Repair what is close and drop only the unknown field (with a warning); the line and its other direction
  // stay intact.
  const actionModels = new Map((catalog.models || []).map((model) => [model.id, model]));
  const castModelId = new Map((plan.cast || []).map((member) => [member.id, member.model]));
  const nameStats = { repaired: 0, dropped: 0 };
  const repairedNames = (beat, castId, path) => {
    if (!castId) return;
    const model = actionModels.get(castModelId.get(castId) || castId);
    if (!model) return;
    if (beat.motion !== undefined) {
      const motions = [...new Set([...(model.motions || []), ...motionStems(model.motions || [])])];
      if (!motions.includes(beat.motion)) {
        const suggestion = nearest(String(beat.motion), motions);
        if (suggestion) {
          warnings.push({ code: "unknownMotion",
            message: `${path} 的动作 ${beat.motion} 不在 ${castId} 的动作表，已改为 ${suggestion}` });
          beat.motion = suggestion;
          nameStats.repaired++;
        } else {
          warnings.push({ code: "unknownMotion",
            message: `${path} 的动作 ${beat.motion} 不在 ${castId} 的动作表，已省略该动作` });
          delete beat.motion;
          nameStats.dropped++;
        }
      }
    }
    if (beat.expression !== undefined && !(model.expressions || []).includes(beat.expression)) {
      const suggestion = nearest(String(beat.expression), model.expressions || []);
      if (suggestion) {
        warnings.push({ code: "unknownExpression",
          message: `${path} 的表情 ${beat.expression} 不在 ${castId} 的表情表，已改为 ${suggestion}` });
        beat.expression = suggestion;
        nameStats.repaired++;
      } else {
        warnings.push({ code: "unknownExpression",
          message: `${path} 的表情 ${beat.expression} 不在 ${castId} 的表情表，已省略该表情` });
        delete beat.expression;
        nameStats.dropped++;
      }
    }
  };
  merged.forEach((beat, index) => {
    const path = `/beats/${index}`;
    repairedNames(beat, beat.say || beat.action, path);
    (Array.isArray(beat.actions) ? beat.actions : []).forEach((action, actionIndex) =>
      repairedNames(action, action?.cast || beat.say, `${path}/actions/${actionIndex}`));
    if (beat.positions && typeof beat.positions === "object") {
      for (const [castId, position] of Object.entries(beat.positions)) {
        if (position && typeof position === "object") repairedNames(position, castId, `${path}/positions/${castId}`);
      }
    }
    const hasAssetMatch = (list, raw, prefix = "") => {
      if (!Array.isArray(list) || !list.length || !raw) return raw;
      if (list.includes(raw)) return raw;
      const tail = raw.includes("/") ? raw.split("/").pop() : raw;
      const pref = prefix && !tail.startsWith(prefix) ? `${prefix}${tail}` : "";
      const hit = list.find((k) => {
        const kt = k.includes("/") ? k.split("/").pop() : k;
        return kt === tail || (pref && (k === pref || kt === pref));
      });
      return hit || "";
    };
    if (beat.frame) {
      if (Array.isArray(catalog.frames) && catalog.frames.length) {
        const resolved = hasAssetMatch(catalog.frames, String(beat.frame));
        if (resolved) beat.frame = resolved;
        else {
          warnings.push({ code: "unknownFrame", message: `${path} 的 frame ${beat.frame} 不在站点清单，已省略` });
          delete beat.frame; delete beat.frameAction; delete beat.frameDuration;
        }
      }
    }
    if (beat.postEffect) {
      if (Array.isArray(catalog.postEffects) && catalog.postEffects.length) {
        const resolved = hasAssetMatch(catalog.postEffects, String(beat.postEffect), "adv_effect_posteffect_");
        if (resolved) beat.postEffect = resolved;
        else {
          warnings.push({ code: "unknownPostEffect", message: `${path} 的 postEffect ${beat.postEffect} 不在站点清单，已省略` });
          delete beat.postEffect; delete beat.postEffectDuration;
        }
      }
    }
    if (beat.fadeRule) {
      const rule = transitionRuleOf(beat.fadeRule);
      if (FADE_RULES.includes(rule)) beat.fadeRule = rule;
    }
  });
  sanitizeOminousExpressions(merged, { cast: plan.cast, catalog, plan, request, warnings });
  const maxOnStage = Math.max(2, Math.min(3, Math.round(Number(config.story?.maxOnStage ?? 3) || 3)));
  const camStats = enforceCameraAndGazeBudgets(merged, { maxOnStage, warnings, injectCloseUps: false });
  // The storyboard pass sometimes over-directs: keep one listener reaction per line and one standalone expression per
  // scene. Both limits are what the official episodes do and what the prompt asks for.
  let standaloneExpressions = 0;
  for (const beat of merged) {
    if (!("say" in beat)) continue;
    if (Array.isArray(beat.actions) && beat.actions.length > 1) {
      warnings.push({
        code: "tooManyActions",
        message: `台词「${String(beat.text).slice(0, 12)}」有 ${beat.actions.length} 个听者反应，保留第一个`,
      });
      beat.actions = beat.actions.slice(0, 1);
    }
    if (beat.expression && !beat.motion) {
      standaloneExpressions++;
      if (standaloneExpressions > 1) {
        delete beat.expression;
        warnings.push({ code: "standaloneExpression", message: "独立表情一场最多 1 次，已省略多余的表情" });
      }
    }
  }
  // 表演预算：一行 say 编译出一条说话者 Motion（motion/expression 取其一即一条），
  // 每条 actions 编译出一条听者表演行；字段不再重复计数。
  // 优先保护短反应句（含 ?/!/…… 或可见字数 < 6），优先裁剪长对话段中的连续冗余动作。
  const says = merged.filter((beat) => "say" in beat);
  const budget = directionBudgetFor(says.length);
  const performanceRows = (beat) => {
    let count = beat.motion || beat.expression ? 1 : 0;
    for (const a of Array.isArray(beat.actions) ? beat.actions : []) {
      if (a && (a.motion || a.expression)) count++;
    }
    return count;
  };
  let totalRows = says.reduce((sum, beat) => sum + performanceRows(beat), 0);
  if (totalRows > budget.motionMax) {
    const beforeRows = totalRows;
    let removedUnits = 0;
    const scoreTrimPriority = (beat, idx) => {
      const compact = String(beat.text || "").replace(/\s/g, "");
      const length = [...compact].length;
      let score = 0;
      if (length < 6) score += 100;
      if (/[?？!！]/.test(compact)) score += 60;
      if (/[…‥⋯]|\.\.\./.test(compact)) score += 50;
      if (beat.camera || beat.focus || beat.shake || beat.angle || beat.move || beat.zoom) score += 40;
      const prev = idx > 0 ? says[idx - 1] : null;
      if (prev && prev.say === beat.say && (prev.motion || prev.expression)) score -= 40;
      let prevSame = null;
      for (let j = idx - 1; j >= 0; j--) {
        if (says[j].say === beat.say) { prevSame = says[j]; break; }
      }
      if (prevSame && beat.motion && prevSame.motion &&
          motionStem(beat.motion).stem === motionStem(prevSame.motion).stem) {
        score -= 35;
      }
      if (prev && (prev.motion || prev.expression) && idx + 1 < says.length &&
          (says[idx + 1].motion || says[idx + 1].expression)) {
        score -= 20;
      }
      score -= Math.min(25, length);
      return score;
    };
    const candidates = says
      .map((beat, index) => ({ beat, index, priority: scoreTrimPriority(beat, index) }))
      .filter((item) => performanceRows(item.beat) > 0)
      .sort((a, b) => a.priority - b.priority || b.index - a.index);
    for (const item of candidates) {
      if (totalRows <= budget.motionMax) break;
      // Speaker motion + expression compile to one Motion row: remove them together.
      if (item.beat.motion || item.beat.expression) {
        delete item.beat.motion;
        delete item.beat.expression;
        totalRows -= 1;
        removedUnits += 1;
      }
      // Listener actions compile one row each: pop whole entries one at a time.
      while (totalRows > budget.motionMax && Array.isArray(item.beat.actions) && item.beat.actions.length) {
        const action = item.beat.actions.pop();
        if (action && (action.motion || action.expression)) totalRows -= 1;
        removedUnits += 1;
      }
    }
    const staticLines = says.filter((beat) => performanceRows(beat) === 0).length;
    warnings.push({ code: "performanceBudget",
      message: `表演行 ${beforeRows} 条，超过官方目标 ${budget.motionMin}~${budget.motionMax}；` +
        `已摘掉 ${removedUnits} 个表演单元（现在 ${totalRows} 条，${staticLines} 句静止）` });
  }
  // Official samples name an expression on every Motion row. The storyboard pass often writes a motion without one,
  // so inherit the character's last shown expression (including entry positions) and fall back to the model default.
  // Only lines that already carry a motion are filled: an expression-only line stays a standalone expression. This runs
  // after every prune, so a filled expression never changes the performance or standalone-expression budgets.
  const lastExpression = new Map();
  const defaultExpressionFor = (castId) =>
    actionModels.get(castModelId.get(castId) || castId)?.defaultExpression || "exp_idle01";
  const fillMotionExpression = (target, castId) => {
    if (!isObj(target) || !castId) return;
    if (!target.expression) {
      if (!target.motion) return;
      target.expression = lastExpression.get(castId) || defaultExpressionFor(castId);
    }
    lastExpression.set(castId, target.expression);
  };
  for (const beat of merged) {
    if (!isObj(beat)) continue;
    if (isObj(beat.positions)) {
      for (const [castId, position] of Object.entries(beat.positions))
        if (isObj(position) && position.expression) lastExpression.set(castId, position.expression);
    }
    fillMotionExpression(beat, beat.say || beat.action);
    for (const action of Array.isArray(beat.actions) ? beat.actions : [])
      fillMotionExpression(action, action?.cast || beat.say);
  }
  if (!merged.length || !("scene" in merged[0])) merged.unshift(defaultScene({ plan, catalog, maxOnStage }));
  spreadPositions(merged, maxOnStage, warnings);

  const cast = Object.fromEntries(plan.cast.map((c) => [c.id, { model: c.model, name: c.name }]));
  return {
    warnings,
    normalization: {
      direction: { ...camStats },
      names: { ...nameStats },
    },
    doc: {
      format: "ournotes.story-script/1",
      base: catalog.manifest,
      language: request.language || catalog.language,
      title: dialogue.title || plan.title || request.title || config.story?.title || "",
      font: config.story?.font || "sans",
      cast,
      beats: merged,
    },
  };
};

// ---------------------------------------------------------------------------
// Pass 4: voiceDirection (runs AFTER storyboard so vocal acting aligns with Live2D expressions & scene tone)
// ---------------------------------------------------------------------------

const extractSayBeatsWithContext = (doc) => {
  const beats = Array.isArray(doc?.beats) ? doc.beats : [];
  const cast = isObj(doc?.cast) ? doc.cast : {};
  let currentScene = "";
  let currentLocation = "";
  const out = [];
  let seq = 0;
  for (let i = 0; i < beats.length; i++) {
    const b = beats[i];
    if (!isObj(b)) continue;
    if ("scene" in b) {
      currentScene = s(b.scene);
      if (s(b.location)) currentLocation = s(b.location);
      continue;
    }
    if (!("say" in b)) continue;
    seq++;
    const speakerId = s(b.say);
    const speakerName = s(cast[speakerId]?.name) || speakerId;
    const id = s(b.id) || `v${seq}`;
    out.push({
      id,
      seq,
      beatIndex: i,
      beat: b,
      speakerId,
      speakerName,
      text: s(b.text),
      expression: s(b.expression),
      motion: s(b.motion),
      scene: currentLocation || currentScene,
    });
  }
  return out;
};

export const buildVoiceDirectionMessages = ({ plan, doc, request = {}, config = {} }) => {
  const items = extractSayBeatsWithContext(doc);
  const emotionLabels = [
    ...((config.tts?.emotion?.labels) || []),
    ...((config.tts?.irodori?.emotionLabels) || []),
  ].map((x) => s(x)).filter(Boolean);
  const labelHint = emotionLabels.length
    ? `优先从以下情绪标签中选择 emotion（也可在必要时写更贴切的简短中文情绪词）：${[...new Set(emotionLabels)].join("、")}`
    : "emotion 填简短中文情绪标签（如：开心、温柔、紧张、害羞、惊讶、担忧、生气、伤心、低落、认真、调侃、安堵；只有在真正平淡过渡句才用「平静」）";

  const lineList = items.map((item) => {
    const visual = [
      item.scene ? `scene=${item.scene}` : "",
      item.expression ? `expression=${item.expression}` : "",
      item.motion ? `motion=${item.motion}` : "",
    ].filter(Boolean).join(", ");
    return `- ${item.id} [${item.speakerName}${visual ? ` | ${visual}` : ""}] ${formatDialogueLineForPrompt(item.text)}`;
  }).join("\n");

  const maxSpecial = items.length >= 7 ? Math.floor(items.length * 0.15) : Math.min(1, items.length);
  const voicePersonaHints = (plan?.cast || [])
    .map((c) => {
      const entry = personaEntryFor(config?.story?.personas, { id: c.model, name: c.name });
      const hint = voiceDirectionPersonaHint(entry);
      return hint ? `- ${c.name}（${c.id}）：${hint}` : "";
    })
    .filter(Boolean)
    .join("\n");

  return [
    {
      role: "system",
      content: [
        "你是《BanG Dream! Our Notes》的配音演出导演（Voice Director），负责为已经完成分镜的台词设计逐句语音表演方向（供 Irodori-TTS 合成）。",
        "核心原则：两层情绪控制（常态锁定角色基础音色，仅靠细腻的日语表演描述 ttsCaption 与微调语速 ttsSpeed 表达情绪；仅在真正的高潮/崩溃/哭喊/耳语/回忆闪回句开启 specialScene: true）。",
        "关键规则：",
        "1. 声画一致：必须结合每句的 Live2D expression、motion、scene 与整场情绪 plan.tone 来定语气（例如 exp_sad/exp_cry 配哽咽颤抖，exp_angry 配紧绷急促，exp_shy 配局促羞怯，exp_surprised 配吸气惊愕，exp_smile 配温暖轻快）。",
        "2. 禁止把情绪高峰或真情流露的台词默认标成「平静」或「落ち着いた、穏やかな口調」；道歉、颤抖、喊叫、质问、强忍泪水都必须给出贴合情境的细腻表演描述。",
        "3. ttsCaption 必须是 2~4 个简短日语短语，只描述表演/情绪/呼吸/语速/紧张度/犹豫/温度（例：「少し照れながら、早口で慌てたように話している。」「深く傷つき、今にも泣き出しそうな様子で声が震えている。」）。",
        "4. ttsCaption 严禁出现任何年龄、性别或基础音色词（严禁写：若い女性、大人の女性、少女、少年、女の子、男の子、女性、男性、幼い声、低い声、高い声、アニメ声等），因为角色音色已由参考音频与 LoRA 锁定。",
        "5. ttsSpeed 常态范围 0.92~1.08（犹豫/低落/温柔放慢 0.92~0.96，急促/激动/慌张加快 1.03~1.08）；仅在 specialScene: true 时可用 0.85~1.18。",
        `6. specialScene 默认 false；整场最多 ${maxSpecial} 句（不超过 15%）设为 true，只留给真正的高潮、爆发、哭泣、喊叫、贴耳低语或回忆闪回句。`,
        "7. 只输出一个 JSON 对象，不要 markdown 或解释。",
      ].join("\n"),
    },
    {
      role: "user",
      content: `## 这一场
小事件：${plan?.event || request.prompt || "一段日常对话。"}
${plan?.logline ? `一句话：${plan.logline}` : ""}
整体情绪：${plan?.tone || "温暖日常"}
${plan?.understanding?.relationshipDynamic ? `关系张力：${plan.understanding.relationshipDynamic}\n` : ""}${formatDirectingAnchors(plan)}出场角色：
${plan ? castBlock(plan) : "(未提供)"}
${voicePersonaHints ? `\n## 角色声线与情感克制提示\n${voicePersonaHints}\n` : ""}

## 情绪标签说明
${labelHint}

## 已分镜台词（按顺序，含 Live2D 表情与动作）
${lineList}

## 声演规则
- specialScene、最慢的语速与最不稳的气息优先落在「导演锚点」的中段转折点附近；开场意象句和收尾回扣句保持克制（常态语速、温柔或轻微情绪），不要提前把情绪拉满。
- 每句 ttsCaption 要写出这句话独有的呼吸与停顿，不要整场复用同一条模板描述；同一角色相邻台词的语气要连贯，只在剧情真的转折时换档。

## 输出 JSON
{
  "lines": [
    {
      "id": "${items[0]?.id || "v1"}",
      "emotion": "温柔",
      "ttsCaption": "少し照れながら、柔らかく温かい口調で話している。",
      "ttsSpeed": 0.98,
      "specialScene": false
    }
  ]
}

只输出 JSON 对象本身，不要 markdown 或解释。`,
    },
  ];
};

export const normalizeVoiceDirection = ({ raw, doc, warnings = [] } = {}) => {
  const items = extractSayBeatsWithContext(doc);
  if (!items.length) return { entries: [], byIndex: new Map(), applied: 0, specialScenes: 0, demotedSpecialScenes: 0 };

  const rawList = Array.isArray(raw)
    ? raw
    : (isObj(raw) && Array.isArray(raw.lines) ? raw.lines
      : isObj(raw) && Array.isArray(raw.directions) ? raw.directions : null);

  if (!rawList || !rawList.length) {
    return { entries: [], byIndex: new Map(), applied: 0, specialScenes: 0, demotedSpecialScenes: 0 };
  }

  const byId = new Map(items.map((item) => [item.id, item]));
  const matched = new Map();

  for (let i = 0; i < rawList.length; i++) {
    const entry = rawList[i];
    if (!isObj(entry)) continue;
    const rawId = s(entry.id || entry.line || entry.lineId);
    let target = rawId ? byId.get(rawId) : null;
    if (!target && i < items.length && !matched.has(items[i].beatIndex)) {
      target = items[i];
    }
    if (!target || matched.has(target.beatIndex)) continue;

    const emotion = typeof entry.emotion === "string" ? s(entry.emotion) : "";
    const ttsCaption = typeof entry.ttsCaption === "string" ? sanitizeIrodoriCaption(entry.ttsCaption) : "";
    const specialScene = entry.specialScene === true || String(entry.specialScene || "").trim().toLowerCase() === "true";
    const ttsSpeed = entry.ttsSpeed !== undefined && entry.ttsSpeed !== null && entry.ttsSpeed !== ""
      ? clampIrodoriSpeed(entry.ttsSpeed, { specialScene })
      : undefined;
    const ttsText = typeof entry.ttsText === "string" && s(entry.ttsText)
      ? normalizeIrodoriSpeechText(entry.ttsText, { caption: ttsCaption, emotion })
      : "";

    if (!emotion && !ttsCaption && ttsSpeed === undefined && !specialScene && !ttsText) continue;

    matched.set(target.beatIndex, {
      id: target.id,
      beatIndex: target.beatIndex,
      text: target.text,
      ...(emotion ? { emotion } : {}),
      ...(ttsCaption ? { ttsCaption } : {}),
      ...(ttsSpeed !== undefined ? { ttsSpeed } : {}),
      ...(specialScene ? { specialScene: true } : { specialScene: false }),
      ...(ttsText ? { ttsText } : {}),
    });
  }

  // Enforce deterministic <= 15% specialScene budget across ALL say beats in the script.
  const orderedSlots = items.map((item) => matched.get(item.beatIndex) || {
    id: item.id, beatIndex: item.beatIndex, text: item.text, specialScene: false,
  });
  const capResult = capSpecialScenes(orderedSlots);
  if (capResult.demoted > 0) {
    warnings.push({
      code: "specialSceneBudget",
      message: `specialScene 超过 15% 上限（最多 ${capResult.maxAllowed} 句），已自动降级 ${capResult.demoted} 句为常态锁定音色`,
    });
  }

  const entries = orderedSlots.filter((slot) => matched.has(slot.beatIndex));
  return {
    entries,
    byIndex: matched,
    applied: entries.length,
    specialScenes: capResult.kept,
    demotedSpecialScenes: capResult.demoted,
  };
};

export const applyVoiceDirection = ({ doc, direction, warnings = [] } = {}) => {
  const normalized = normalizeVoiceDirection({ raw: direction, doc, warnings });
  if (!Array.isArray(doc?.beats) || !normalized.applied) return normalized;
  for (const entry of normalized.entries) {
    const beat = doc.beats[entry.beatIndex];
    if (!isObj(beat) || !("say" in beat)) continue;
    if (entry.emotion) beat.emotion = entry.emotion;
    if (entry.ttsCaption) beat.ttsCaption = entry.ttsCaption;
    if (entry.ttsSpeed !== undefined) beat.ttsSpeed = entry.ttsSpeed;
    if (entry.specialScene === true) beat.specialScene = true;
    else if ("specialScene" in beat) beat.specialScene = false;
    if (entry.ttsText) beat.ttsText = entry.ttsText;
  }
  return normalized;
};

// ---- Stage 5.5: Director Review & Surgical Patching ----------------------------------------------------------
// Reviews the fully staged + voice-directed script as a cohesive ADV episode against character personas,
// acting continuity, camera/shake restraint, and official-linter findings, returning minimal surgical patches.

export const buildDirectorReviewMessages = ({
  doc,
  plan = null,
  catalog = null,
  request = {},
  config = {},
  actingAudit = null,
  reviewHints = null,
} = {}) => {
  const idx = modelIndex(catalog || { models: [] });
  const castObj = doc?.cast || {};
  const castEntriesList = Object.entries(castObj);
  const partnerNames = castEntriesList.map(([, entry]) => entry?.name).filter(Boolean);
  const castLines = castEntriesList.map(([cid, entry]) => {
    const m = idx.byId.get(entry?.model) || { id: entry?.model, name: entry?.name, character: entry?.name };
    const pEntry =
      personaEntryFor(config?.story?.personas, {
        id: entry?.model,
        name: entry?.name || m?.name,
        character: entry?.name || m?.character,
      }) || personaEntryFor(config?.story?.personas, m);
    const hasStructured = Boolean(
      pEntry?.structured?.speechStyle ||
      pEntry?.structured?.corePersonality ||
      pEntry?.structured?.forbiddenOoc ||
      pEntry?.structured?.speech ||
      pEntry?.structured?.personality,
    );
    const anchor = hasStructured
      ? personaVoiceAnchor(pEntry, {
          partners: partnerNames.filter((n) => n !== (entry?.name || m?.name)),
          maxChars: 1100,
        })
      : "";
    const personaSnippet = (anchor || dialoguePersonaPrompt(pEntry, 950)).replace(/\s+/g, " ").trim();
    const acting = characterActingProfile(cid, { ...entry, character: m?.character }, pEntry);
    return [
      `### ${cid}（${entry?.name || m?.name || cid}）model: ${entry?.model || ""} [acting: ${acting.temper}]`,
      personaSnippet ? `人设口吻要点：${personaSnippet}` : "人设：按角色公开设定与上下文表现",
      m?.motions?.length ? `可用 motions: ${motionListFor(m.motions)}` : "",
      m?.expressions?.length ? `可用 expressions: ${expressionListFor(m.expressions)}` : "",
    ].filter(Boolean).join("\n");
  }).join("\n\n");

  const beats = Array.isArray(doc?.beats) ? doc.beats : [];
  const beatRows = beats.map((b, i) => {
    if (!isObj(b)) return null;
    if ("scene" in b) return `[${i}] SCENE ${b.scene}${b.bgm ? ` bgm=${b.bgm}` : ""} pos=${JSON.stringify(b.positions || {})}`;
    if ("say" in b) {
      const bits = [
        `[${i}] SAY ${b.say}`,
        b.motion ? `mtn=${b.motion}` : "",
        b.expression ? `exp=${b.expression}` : "",
        b.lookAt ? `look=${b.lookAt}` : "",
        b.camera ? `cam=${b.camera}` : "",
        b.focus != null ? `focus=${b.focus}` : "",
        b.emotion ? `tts=${b.emotion}` : "",
        b.ttsCaption ? `cap="${b.ttsCaption}"` : "",
        Array.isArray(b.actions) && b.actions.length ? `actions=${JSON.stringify(b.actions)}` : "",
      ].filter(Boolean).join(" ");
      return `${bits} | "${formatDialogueLineForPrompt(b.text || "")}"`;
    }
    if ("narrate" in b) return `[${i}] NARRATE | "${formatDialogueLineForPrompt(b.narrate || "")}"`;
    return `[${i}] ${JSON.stringify(b)}`;
  }).filter(Boolean).join("\n");

  const findings = [
    ...(actingAudit?.lint?.errors || []).map((e) => `- [ERROR beat=${e.beatIndex}] ${e.code}: ${e.message}`),
    ...(actingAudit?.lint?.warnings || []).slice(0, 12).map((w) => `- [WARN beat=${w.beatIndex}] ${w.code}: ${w.message}`),
  ].join("\n");

  const hintsBlock = reviewHints
    ? [
        reviewHints.telemetrySummary ? `## 声画遥测摘要\n${reviewHints.telemetrySummary}` : "",
        Array.isArray(reviewHints.reviewFocusPoints) && reviewHints.reviewFocusPoints.length
          ? `## 导演重点检查项\n${reviewHints.reviewFocusPoints.map((x) => `- ${x}`).join("\n")}`
          : "",
        Array.isArray(reviewHints.actingIssueHints) && reviewHints.actingIssueHints.length
          ? `## 局部演技修复候选（onlyIssues）\n${reviewHints.actingIssueHints
              .map((h) => `- beat[${h.beatIndex}] ${h.speaker}: ${h.issues.join("；")} -> 推荐表情=[${(h.recommendedExpressions || []).join(", ")}] 推荐动作=[${(h.recommendedMotions || []).join(", ")}]`)
              .join("\n")}`
          : "",
      ].filter(Boolean).join("\n\n")
    : "";

  return [
    {
      role: "system",
      content: [
        "你是《BanG Dream! Our Notes》的总导演兼表演监修。",
        "你的职责是在不破坏剧情主干与台词数量的前提下，对已完成的剧本做一轮高精度「导演审阅 + 外科手术补丁」。",
        "重点审查：",
        "1. 角色人格与口吻还原（OOC 检查）：是否有人说出了通用 AI 客服/心理咨询腔、违背性格的台词，或者使用了错误的称呼？只做轻量精准润色，禁止大段重写或删减 say beat。",
        "2. 表情与动作语义匹配：是否有开心表情配难过台词、阴影/绝望表情配温暖日常、或张力冲突场次里听者还在傻笑？必须替换为下方该角色实际拥有的 expression / motion。",
        "3. 听者反应与留白节制：沉默超过 4 句的台上听者是否需要一个细微 lookAt 或 expression；日常场次是否滥用了 shake/高频切近景；未关闭的 frame/postEffect 是否已收回。",
        "4. 只输出一个 JSON 对象，不要 markdown 或额外解释。",
        "5. 若通过 update 修改台词正文，多行换行统一使用 \\n，严禁用 / 或 \" / \" 表示换行。",
        config?.llm?.systemPrompt || "",
      ].filter(Boolean).join("\n"),
    },
    {
      role: "user",
      content: `## 用户原始需求
${String(request?.prompt || plan?.event || "(无)").trim()}

## 角色人设与可用资产（只能使用各自列出的 motion / expression）
${castLines || "(无)"}

${hintsBlock ? `${hintsBlock}\n\n` : ""}${findings ? `## 自动演出检查发现的问题\n${findings}\n\n` : ""}## 当前剧本时间线（索引从 0 开始，多行台词以 \\n 表示换行）
${beatRows}

## 输出 JSON 格式
{
  "passed": true,
  "score": 90,
  "summary": "简短中文总评（1~2 句）",
  "issues": [
    { "beatIndex": 4, "severity": "warning", "category": "acting|persona|camera|tts", "reason": "问题描述" }
  ],
  "patches": [
    {
      "beatIndex": 4,
      "action": "update",
      "fields": { "expression": "exp_serious01", "motion": "mtn_nod01", "text": "仅当台词明显OOC或说教时才改写" }
    }
  ]
}
注意：
- action 仅限 "update" | "remove" | "insert_after"；绝对不要 remove any SAY or SCENE beat。
- 如果剧本已足够贴合人设与演出规范，可返回 passed: true 且 patches: []。`,
    },
  ];
};

export const normalizeDirectorReviewResult = (raw) => {
  const src = unwrap(raw);
  if (!isObj(src)) {
    return { passed: true, score: 80, summary: "", issues: [], patches: [] };
  }
  const issues = Array.isArray(src.issues)
    ? src.issues
        .filter((x) => isObj(x))
        .map((x) => ({
          beatIndex: Number.isInteger(Number(x.beatIndex)) ? Number(x.beatIndex) : -1,
          severity: x.severity === "error" ? "error" : "warning",
          category: s(x.category) || "acting",
          reason: s(x.reason || x.message),
        }))
        .filter((x) => x.reason)
    : [];
  const patches = Array.isArray(src.patches)
    ? src.patches
        .filter((p) => isObj(p) && Number.isInteger(Number(p.beatIndex)))
        .map((p) => ({
          beatIndex: Number(p.beatIndex),
          action: p.action === "remove" || p.action === "insert_after" ? p.action : "update",
          ...(isObj(p.fields) ? { fields: p.fields } : {}),
          ...(isObj(p.beat) ? { fields: p.beat } : {}),
        }))
    : [];
  const scoreNum = Number(src.score);
  return {
    passed: typeof src.passed === "boolean" ? src.passed : patches.length === 0,
    score: Number.isFinite(scoreNum) ? Math.max(0, Math.min(100, Math.round(scoreNum))) : 80,
    summary: s(src.summary),
    issues,
    patches,
  };
};

const ALLOWED_PATCH_FIELDS = new Set([
  "text", "motion", "expression", "lookAt", "actions", "camera", "focus", "track",
  "zoom", "zoomDuration", "emotion", "ttsCaption", "ttsSpeed", "specialScene",
  "se", "bgm", "pause", "frameStop", "postEffectStop",
]);

export const applyDirectorReviewPatches = ({ doc, review, catalog = null, warnings = [] } = {}) => {
  if (!doc || !Array.isArray(doc.beats)) return { doc, applied: 0 };
  const normalized = normalizeDirectorReviewResult(review);
  if (!normalized.patches.length) return { doc, applied: 0, review: normalized };

  const out = structuredClone(doc);
  const idx = catalog ? modelIndex(catalog) : null;
  let applied = 0;

  // Apply updates first, then removals/insertions sorted descending by beatIndex so indices remain stable.
  const updates = normalized.patches.filter((p) => p.action === "update" && isObj(p.fields));
  const structural = normalized.patches
    .filter((p) => p.action === "remove" || p.action === "insert_after")
    .sort((a, b) => b.beatIndex - a.beatIndex);

  for (const p of updates) {
    const beat = out.beats[p.beatIndex];
    if (!isObj(beat)) continue;
    const cid = beat.say || beat.action || "";
    const castEntry = cid ? out.cast?.[cid] : null;
    const model = idx && castEntry?.model ? idx.byId.get(castEntry.model) : null;
    let touched = false;

    for (const [k, v] of Object.entries(p.fields)) {
      if (!ALLOWED_PATCH_FIELDS.has(k)) continue;
      if (k === "text") {
        if (!("say" in beat)) continue;
        const nextText = normalizeDialogueLineBreaks(stripZeroWidthChars(String(v ?? ""))).trim();
        if (!nextText) continue;
        const prevText = normalizeDialogueLineBreaks(stripZeroWidthChars(String(beat.text ?? ""))).trim();
        if (nextText !== prevText) {
          beat.text = nextText;
          // Only drop cached ttsText when spoken text substantively changed; preserve Irodori emoji ttsText otherwise.
          if (typeof beat.ttsText === "string" && beat.ttsText) delete beat.ttsText;
          touched = true;
        } else if (nextText !== String(beat.text ?? "").trim()) {
          beat.text = nextText;
          touched = true;
        }
      } else if (k === "motion") {
        const mVal = s(v);
        if (!mVal) continue;
        if (model?.motions?.length && !model.motions.some((m) => m === mVal || motionStem(m) === motionStem(mVal))) {
          warnings.push(`director-review: ignored unknown motion "${mVal}" for ${cid}`);
          continue;
        }
        if (!isCharacterSignatureMotionAllowed(mVal, {
          character: model?.character, modelId: castEntry?.model, name: castEntry?.name,
        })) {
          warnings.push(`director-review: blocked character-exclusive motion "${mVal}" for ${cid}`);
          continue;
        }
        beat.motion = mVal;
        touched = true;
      } else if (k === "expression") {
        const eVal = s(v);
        if (!eVal) continue;
        if (model?.expressions?.length && !model.expressions.includes(eVal)) {
          warnings.push(`director-review: ignored unknown expression "${eVal}" for ${cid}`);
          continue;
        }
        beat.expression = eVal;
        touched = true;
      } else if (k === "actions") {
        if (!Array.isArray(v)) continue;
        const cleanActs = v.filter((a) => isObj(a) && s(a.cast) && out.cast?.[s(a.cast)]);
        beat.actions = cleanActs.slice(0, 2);
        touched = true;
      } else if (k === "ttsCaption") {
        beat.ttsCaption = sanitizeIrodoriCaption(String(v || ""));
        touched = true;
      } else if (k === "ttsSpeed") {
        beat.ttsSpeed = clampIrodoriSpeed(v);
        touched = true;
      } else {
        beat[k] = v;
        touched = true;
      }
    }
    if (touched) applied += 1;
  }

  for (const p of structural) {
    if (p.beatIndex < 0 || p.beatIndex >= out.beats.length) continue;
    const target = out.beats[p.beatIndex];
    if (!isObj(target)) continue;
    if (p.action === "remove") {
      // Never delete dialogue, narration, or scene roots.
      if ("say" in target || "narrate" in target || "scene" in target || "positions" in target) continue;
      out.beats.splice(p.beatIndex, 1);
      applied += 1;
    } else if (p.action === "insert_after" && isObj(p.fields)) {
      if ("say" in p.fields || "narrate" in p.fields || "scene" in p.fields) continue;
      out.beats.splice(p.beatIndex + 1, 0, p.fields);
      applied += 1;
    }
  }

  return { doc: out, applied, review: normalized };
};
