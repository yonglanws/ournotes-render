// Official Parity & Frame-by-Frame Comparison Harness for BanG Dream! Our Notes.
// Evaluates ultra-short-prompt AI story restoration against official bdon.moe story JSONs across:
//   (a) Cast & character speech-style / persona adherence (built-in non-PJSK sheets under personas/)
//   (b) Plot & beat restoration, dialogue turn count & pacing
//   (c) Directing commands (Stage, Placement, Motion diversity & exclusivity, Expression matching,
//       Camera/Shake restraint, Fade/Transition, BGM/SE timing)
//   (d) Compiled timeline & frame-by-frame audit (compiled-command-audit.mjs + frame-audit.mjs + rendered PNGs)
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ROOT, loadConfig } from "../../host/config.js";
import { LLMClient } from "../../host/ai/llm.js";
import { DEFAULT_BUILTIN_PERSONA_DIR, parsePersona, resolveBuiltinPersonaDir } from "../../host/ai/personas.js";
import { generateScript, prepareScript } from "../../host/ai/storyWriter.js";
import { createCanonRetriever } from "../../host/rag/retriever.js";
import { configureFfmpeg, validateFfmpeg } from "../../host/render/ffmpeg.js";
import { Renderer } from "../../host/render/renderer.js";
import { loadResourceGuide } from "../../host/story/resourceGuide.js";
import {
  CHARACTER_BANDS, CHARACTER_NAMES, catalogFromSite, costumeOf, materializeSiteStoryAssets, modelKey,
} from "../../host/story/siteFormat.js";
import { buildSiteStory, readSiteCatalog } from "../../host/tools/site-story.mjs";
import { createTtsClient, synthesizeStory, VoiceBook } from "../../host/tts/tts.js";
import { checkScript, motionStem, parseScript } from "../lib/story-author/script.js";
import { BENCH_STORIES, defaultBenchDirs, ensureBenchCorpus, extractEpisodeMetadata } from "./bench-corpus.mjs";
import { auditCompiledStory } from "./compiled-command-audit.mjs";
import { auditFrames, extractPng } from "./frame-audit.mjs";
import { closeRunAttribution, episodeText, episodeToLines, rawCommandDistributions, readEpisodeAsset } from "./official-corpus.mjs";
import { redactValue, redactingLogger } from "./redaction.mjs";
import { aggregate, summarize } from "./story-metrics.mjs";

export const DEFAULT_PERSONA_ROOT = resolveBuiltinPersonaDir(ROOT) || path.join(ROOT, DEFAULT_BUILTIN_PERSONA_DIR);
export const NON_PJSK_BAND_DIRS = Object.freeze(["鸡狗", "家团", "梦限大", "茉团"]);
export const PJSK_LEAK_TERMS = Object.freeze([
  "世界计划", "SEKAI", "sekai", "初音未来", "镜音铃", "镜音连", "巡音流歌", "KAITO", "MEIKO",
  "星乃一歌", "天马咲希", "望月穗波", "日野森志步", "花里实乃理", "桐谷遥", "桃井爱莉", "日野森雫",
  "小豆泽心羽", "白石杏", "东云彰人", "青柳冬弥", "天马司", "凤笑梦", "草薙宁宁", "神代类",
  "宵崎奏", "朝比奈真冬", "东云绘名", "晓山瑞希",
]);
const AI_CLICHE_PATTERNS = Object.freeze([
  /其实我一直想说/,
  /谢谢你总是这么温柔/,
  /今天的经历让我明白/,
  /内心深处/,
  /温柔地包容/,
  /心里暖暖的/,
  /未完待续/,
]);
const SHADOW_EXPRESSIONS = new Set([
  "exp_grinning01", "exp_shadow01", "exp_shadow02", "exp_hatred01",
  "exp_dispair01", "exp_mad02", "exp_sdeprecate01", "exp_nohighlight01",
]);
const POSITIVE_LINE_RE = /(开心|高兴|谢谢|太好了|喜欢|加油|明天见|晚安|没问题|一起|笑容|祝你|生日快乐)/;
const NEGATIVE_LINE_RE = /(讨厌|害怕|崩溃|绝望|滚|不要|痛苦|对不起|原谅|逃避|死|黑|冷|阴影|嫉妒)/;
const COSTUME_GROUP_RE = /^(school_winter|school_summer|casual_spring|live|virtual|roomwear|arbeit)/;

const clamp01 = (x) => Math.max(0, Math.min(1, Number.isFinite(x) ? x : 0));
const round = (x, digits = 3) => (Number.isFinite(x) ? Number(x.toFixed(digits)) : 0);
const rate = (n, d) => (d > 0 ? n / d : 0);
const mean = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0);

const normalizeCostumeCategory = (costume) => {
  const c = String(costume || "").toLowerCase();
  const m = COSTUME_GROUP_RE.exec(c);
  return m ? m[1] : c || "default";
};

const SHORT_KEY_ALIASES = Object.freeze({
  mortis: "sub_mortis",
  kanata: "sub_kanata",
  viola: "sub_viola",
  mana: "sub_mana",
  sadaharu: "sub_sadaharu",
  kiyotsugu: "sub_kiyotsugu",
  itsuki: "sub_itsuki",
  manager: "sub_yumemita_manager",
});
const CROWD_SPEAKER_RE = /^(?:four_people|three_people|two_people|everyone|all|child|netnews|journalist|emcee\d*|teacher\d*|passerby[a-z0-9]*|participant[a-z0-9]*|account_[a-z0-9]+|staff[a-z0-9]*|jk[a-z0-9]*)$/i;

const resolveSingleSpeakerName = (token, personas = []) => {
  const clean = String(token || "").trim();
  if (!clean || CROWD_SPEAKER_RE.test(clean)) return "";
  const mKey = modelKey(clean);
  if (mKey && CHARACTER_NAMES[mKey]) return CHARACTER_NAMES[mKey];
  const lower = clean.toLowerCase();
  if (CHARACTER_NAMES[lower]) return CHARACTER_NAMES[lower];
  if (SHORT_KEY_ALIASES[lower] && CHARACTER_NAMES[SHORT_KEY_ALIASES[lower]]) {
    return CHARACTER_NAMES[SHORT_KEY_ALIASES[lower]];
  }
  const hit = personas.find((p) => p.name === clean || (p.aliases || []).includes(lower));
  return hit ? hit.name : clean;
};

const characterNamesFromTarget = (target, personas = []) => {
  if (!target) return [];
  const raw = String(target).trim();
  if (!raw || CROWD_SPEAKER_RE.test(raw)) return [];
  if (raw.includes("・")) {
    return raw.split("・").map((part) => resolveSingleSpeakerName(part, personas)).filter(Boolean);
  }
  const one = resolveSingleSpeakerName(raw, personas);
  return one ? [one] : [];
};

const characterNameFromTarget = (target, personas = []) => characterNamesFromTarget(target, personas)[0] || "";

const extractSectionText = (markdown, headingKeyword) => {
  const lines = String(markdown || "").split(/\r?\n/);
  let capture = false;
  let level = 0;
  const out = [];
  for (const line of lines) {
    const m = /^(#{1,6})\s+(.+?)\s*$/.exec(line);
    if (m) {
      if (capture && m[1].length <= level) break;
      if (!capture && m[2].includes(headingKeyword)) {
        capture = true;
        level = m[1].length;
        continue;
      }
    }
    if (capture) out.push(line);
  }
  return out.join("\n").trim();
};

/**
 * Load non-PJSK persona sheets from the built-in `personas/` directory (explicitly skipping PJSK).
 */
export const loadNonPjskPersonas = (personaRoot = DEFAULT_PERSONA_ROOT) => {
  if (!personaRoot || !fs.existsSync(personaRoot)) return [];
  const personas = [];
  for (const bandDir of NON_PJSK_BAND_DIRS) {
    const dir = path.join(personaRoot, bandDir);
    if (!fs.existsSync(dir)) continue;
    const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".md")).sort();
    for (const file of files) {
      const fullPath = path.join(dir, file);
      const raw = fs.readFileSync(fullPath, "utf8");
      const parsed = parsePersona(raw, fullPath, { group: bandDir });
      const speechSection = extractSectionText(raw, "语言与风格");
      const relationSection = extractSectionText(raw, "人际关系");
      const catchphrases = [...raw.matchAll(/「([^」]{2,24})」/g)]
        .map((m) => m[1])
        .filter((s) => !/^[…—。？！]+$/.test(s))
        .slice(0, 20);
      personas.push({
        ...parsed,
        bandDir,
        speechSection,
        relationSection,
        catchphrases,
      });
    }
  }
  return personas;
};

const STOP_TOPIC_WORDS = new Set([
  "什么", "怎么", "为什么", "这样", "那样", "这个", "那个", "这里", "那里", "现在", "今天", "明天", "昨天",
  "大家", "我们", "你们", "他们", "自己", "因为", "所以", "但是", "不过", "如果", "虽然", "已经", "还是",
  "一直", "可以", "没有", "不是", "不会", "不能", "应该", "觉得", "知道", "事情", "时候", "东西", "地方",
  "一点", "一下", "一些", "这种", "那种", "真是", "果然", "难道", "刚才", "之后", "之前", "其实", "大概",
  "好像", "感觉", "怎么会", "没办法", "没关系", "怎么样", "然后", "而且", "于是", "哪怕", "只要", "居然",
  "本来", "稍微", "有点", "完全", "非常", "真的", "确实", "或者", "还是说", "总觉得", "差不多", "怎么了",
  "哈哈", "啊啊", "呜嘎", "小祥", "小睦", "小爱", "小灯", "小爽", "小立", "小初", "小海", "小由乃",
]);

/**
 * Extract distinctive topic tokens from dialogue lines for plot/beat restoration checks
 * and ultra-short prompt authoring (without copying dialogue lines verbatim).
 */
export const extractTopicKeywords = (lines, { castNames = [], limit = 16 } = {}) => {
  const castSet = new Set(castNames.flatMap((n) => [n, n.slice(-2), n.slice(-1), `小${n.slice(-1)}`, `小${n.slice(-2)}`]));
  const counts = new Map();
  for (const row of lines || []) {
    const text = String(row?.text ?? row?.body ?? "").replace(/<[^>]*>/g, "");
    const clauses = text
      .split(/[的了着过在是和与跟把被给到去来让叫向从对得地，。？！…—\s\n]+/)
      .map((c) => c.replace(/^(?:因为|所以|虽然|但是|不过|如果|只要|居然|本来|既然|难道|其实|大概|而且|然后|反正|明明|我|你|他|她|它|大家|我们|你们|这|那|都|也|就|还|再|很|太|真|好|才|要|想|会|能|可|去|来)+/, ""))
      .map((c) => c.replace(/(?:嘛|啊|呀|吧|呢|哦|啦|咯|么|吗|了|着)+$/, ""));
    for (const clause of clauses) {
      const segs = clause.match(/[\u4e00-\u9fff]{2,3}/g) || [];
      for (const seg of segs) {
        if (STOP_TOPIC_WORDS.has(seg) || castSet.has(seg)) continue;
        if (/(.)\1{1,}/.test(seg) && seg.length >= 3) continue;
        if (/^(?:一起|有个|一个|这儿|那儿|哪里|什么|有人|没人|好多|这么|那么|同学|前辈)/.test(seg)) continue;
        counts.set(seg, (counts.get(seg) || 0) + 1);
      }
    }
  }
  return [...counts.entries()]
    .filter(([w, c]) => c >= 2 || w.length === 3)
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)
    .slice(0, limit)
    .map(([w]) => w);
};

const TIME_ONLY_LOCATION_RE = /^(?:[一二三四五六七八九十百\d]+[天周月年][前后]|午休时间|演出结束后|第二天|次日|当天|数日后|几天后|稍后)$/;

const stageGuideEntry = (guide, stageId) => {
  const stages = guide?.stages;
  if (!stages || !stageId) return null;
  return stages instanceof Map ? stages.get(stageId) : stages[stageId];
};

const cleanLocationLabel = (meta, guide) => {
  let stageName = "";
  for (const stageId of meta.stages || []) {
    const entry = stageGuideEntry(guide, stageId);
    if (entry?.name) {
      stageName = entry.name;
      break;
    }
  }
  const loc = (meta.locations || []).find((l) => l && !/^[\s\d.?？]+$/.test(l));
  if (loc && !(stageName && TIME_ONLY_LOCATION_RE.test(loc.trim()))) return loc;
  if (stageName) return stageName;
  if (loc) return loc;
  return "日常场景";
};

export const scaleStoryBudget = ({
  officialLines = 0,
  targetMinutes = 2,
  maxLines = 40,
  customMaxLines = false,
} = {}) => {
  if (customMaxLines || !(officialLines > 60)) {
    return { targetMinutes, maxLines };
  }
  return {
    targetMinutes: Math.max(targetMinutes, Math.round((officialLines / 20) * 10) / 10),
    maxLines: Math.max(maxLines, Math.min(125, officialLines + 10)),
  };
};

const cleanTopicSlice = (lines, startFrac, endFrac, castNames, maxItems = 2) => {
  if (!lines.length) return [];
  const lo = Math.floor(lines.length * startFrac);
  const hi = Math.max(lo + 1, Math.ceil(lines.length * endFrac));
  return extractTopicKeywords(lines.slice(lo, hi), { castNames, limit: maxItems });
};

/**
 * Auto-extract an ultra-short restoration prompt (1-3 concise sentences, ~45-120 chars)
 * from any official bdon.moe story JSON without copying dialogue.
 */
export const extractShortRestorationPrompt = ({ episode, manifest, meta = null, entry = null, guide = null, language = "zh-Hans" }) => {
  const resolvedMeta = meta || extractEpisodeMetadata(episode, manifest, entry || {
    advId: manifest?.advId || 0,
    label: String(manifest?.advId || "story"),
    band: "",
    category: "story",
  }, language);
  const castNames = [...new Set(
    (resolvedMeta.speakers?.length ? resolvedMeta.speakers : resolvedMeta.models)
      .flatMap((m) => characterNamesFromTarget(m))
      .filter((name) => name && name !== "梦限大经纪人" && name !== "路人A")
  )].slice(0, 5);
  const location = cleanLocationLabel(resolvedMeta, guide);
  const rawTitle = String(resolvedMeta.title || "").trim();
  const isBdayTitle = /^\d+年生日[：:]/.test(rawTitle);
  const isLinkTitle = /&/.test(rawTitle);
  const title = isBdayTitle
    ? `${rawTitle.replace(/^\d+年生日[：:]?/, "").replace(/\([^)]*\)/g, "").trim()}生日`
    : (isLinkTitle ? "" : rawTitle);
  const lines = resolvedMeta.dialogue || [];

  const openKw = cleanTopicSlice(lines, 0, 0.3, castNames, 2);
  const midKw = cleanTopicSlice(lines, 0.35, 0.72, castNames, 2).filter((k) => !openKw.includes(k));
  const endKw = cleanTopicSlice(lines, 0.72, 1.0, castNames, 2).filter((k) => !openKw.includes(k) && !midKw.includes(k));

  const castPhrase = castNames.length ? castNames.join("、") : "乐队成员";
  const topicList = [...new Set([...openKw, ...midKw, ...endKw])].slice(0, 3);
  const topicHint = topicList.length ? `，提及${topicList.join("、")}` : "";
  const themePhrase = title ? `围绕「${title}」` : "在日常相处中";
  const s1 = `在${location}，${castPhrase}${themePhrase}展开对话${topicHint}。`;
  const s2 = endKw.length
    ? `过程情绪有微小起伏，最后围绕${endKw[0]}自然收尾。`
    : "最后在默契与余韵中自然收尾。";

  let prompt = `${s1}${s2}`;
  if (prompt.length > 105) prompt = s1;
  const sentences = prompt.split(/[。！？]/).filter((s) => s.trim().length > 0).length;
  return {
    advId: resolvedMeta.advId,
    band: resolvedMeta.band,
    title: resolvedMeta.title,
    castNames,
    location,
    keywords: extractTopicKeywords(lines, { castNames, limit: 12 }),
    prompt,
    promptChars: [...prompt.replace(/\s+/g, "")].length,
    promptSentences: sentences,
  };
};

/**
 * Detailed directing & per-speaker analysis of an episode.json (official or compiled AI).
 */
export const analyzeEpisodeDirecting = (episode, manifest = null, { language = "zh-Hans", personas = [] } = {}) => {
  const commands = Array.isArray(episode?.commands) ? episode.commands : [];
  const adapted = episodeToLines(episode, { id: String(manifest?.advId || "ep"), language });
  const summary = summarize(adapted.lines);
  const rawDist = rawCommandDistributions(episode, { language });
  const closeRuns = closeRunAttribution(episode, { language });

  const stages = [];
  const targetAssetByName = new Map();
  const motionStemsUsed = [];
  const expressionsUsed = [];
  const bgmCues = [];
  const seCues = [];
  const onStageSnapshots = [];
  const onStage = new Set();
  const speakerLines = new Map();
  let soloStart = null;
  let positionChanges = 0;
  let shakeCount = 0;
  let cameraShakeCount = 0;
  let flashCount = 0;
  let frameCount = 0;
  let postEffectCount = 0;
  let fadeInCount = 0;
  let fadeOutCount = 0;
  let roleCount = 0;
  let tiltCount = 0;
  let brightnessCount = 0;
  let standaloneExprCount = 0;
  let shadowOnPositive = 0;

  for (const row of commands) {
    if (!row || typeof row !== "object") continue;
    const cmd = row.cmd;
    if (cmd === "Character" && row.TargetName && row.TargetAssetName) {
      targetAssetByName.set(String(row.TargetName), String(row.TargetAssetName).split("/").pop());
    } else if (cmd === "Stage" && row.TargetAssetName) {
      const stageId = String(row.TargetAssetName).split("/").pop();
      if (!stages.includes(stageId)) stages.push(stageId);
    } else if (cmd === "In" && row.TargetName && !row.IgnoreData) {
      onStage.add(String(row.TargetName));
      positionChanges++;
    } else if (cmd === "Out" && row.TargetName && !row.IgnoreData) {
      onStage.delete(String(row.TargetName));
      positionChanges++;
    } else if (cmd === "MoveToDirection" && !row.IgnoreData) {
      positionChanges++;
    } else if (cmd === "Motion") {
      if (row.MotionName) motionStemsUsed.push(motionStem(row.MotionName).stem || String(row.MotionName));
      if (row.ExpressionName) expressionsUsed.push(String(row.ExpressionName));
    } else if (cmd === "Expression") {
      standaloneExprCount++;
      if (row.ExpressionName) expressionsUsed.push(String(row.ExpressionName));
    } else if (cmd === "Bgm" && row.BgmID) {
      const cue = episode.sounds?.[row.BgmID]?._cueName || String(row.BgmID);
      bgmCues.push(cue);
    } else if (cmd === "Se" && row.SeID && row.Parameter1 !== "Stop") {
      const cue = episode.sounds?.[row.SeID]?._cueName || String(row.SeID);
      seCues.push(cue);
    } else if (cmd === "Shake") shakeCount++;
    else if (cmd === "CameraShake") cameraShakeCount++;
    else if (cmd === "Flash") flashCount++;
    else if (cmd === "Frame") frameCount++;
    else if (cmd === "PostEffect") postEffectCount++;
    else if (cmd === "FadeIn") fadeInCount++;
    else if (cmd === "FadeOut") fadeOutCount++;
    else if (cmd === "Role") roleCount++;
    else if (cmd === "Tilt") tiltCount++;
    else if (cmd === "Brightness") brightnessCount++;
    else if (cmd === "Talk") {
      const text = episodeText(episode, row, language);
      if (text) {
        onStageSnapshots.push(onStage.size);
        if (soloStart === null) soloStart = onStage.size <= 1;
        const targetKey = targetAssetByName.get(String(row.TargetName || "")) || row.TargetName;
        const names = characterNamesFromTarget(targetKey, personas);
        for (const name of names) {
          if (!speakerLines.has(name)) speakerLines.set(name, []);
          speakerLines.get(name).push(text);
        }
      }
    }
  }

  // Check expression polarity mismatches across attributed Talk lines
  let activeExprByTarget = new Map();
  for (const row of commands) {
    if (!row || typeof row !== "object") continue;
    if ((row.cmd === "Motion" || row.cmd === "Expression") && row.TargetName && row.ExpressionName) {
      activeExprByTarget.set(String(row.TargetName), String(row.ExpressionName));
    } else if (row.cmd === "Talk" && row.TargetName) {
      const text = episodeText(episode, row, language);
      const expr = activeExprByTarget.get(String(row.TargetName)) || "";
      if (text && SHADOW_EXPRESSIONS.has(expr) && POSITIVE_LINE_RE.test(text) && !NEGATIVE_LINE_RE.test(text)) {
        shadowOnPositive++;
      }
    }
  }

  const uniqueMotionStems = [...new Set(motionStemsUsed)];
  const uniqueExpressions = [...new Set(expressionsUsed)];
  const idleExpressions = expressionsUsed.filter((e) => /^exp_idle/i.test(e)).length;
  const smileExpressions = expressionsUsed.filter((e) => /^exp_smile/i.test(e)).length;

  const perSpeakerStats = {};
  for (const [name, texts] of speakerLines) {
    const chars = texts.map((t) => [...t.replace(/\s/g, "")].length);
    perSpeakerStats[name] = {
      lineCount: texts.length,
      charsMean: round(mean(chars), 2),
      ellipsisShare: round(rate(texts.filter((t) => /[…‥⋯]|\.\.\./.test(t)).length, texts.length), 3),
      questionShare: round(rate(texts.filter((t) => /[?？]/.test(t)).length, texts.length), 3),
      exclaimShare: round(rate(texts.filter((t) => /[!！]/.test(t)).length, texts.length), 3),
      shortShare: round(rate(chars.filter((c) => c >= 2 && c <= 6).length, texts.length), 3),
    };
  }

  const textLineCount = adapted.lines.length;
  const models = Object.keys(manifest?.models || {});
  const castNames = [...new Set(models.map((m) => characterNameFromTarget(m, personas)).filter(Boolean))];
  const costumeCategories = [...new Set(models.map((m) => normalizeCostumeCategory(costumeOf(m))))];

  return {
    textLineCount,
    talkRowCount: adapted.talkRows,
    commandCount: commands.length,
    charsTotal: adapted.lines.reduce((s, l) => s + l.chars, 0),
    summary,
    rawDist,
    closeRuns,
    stages,
    models,
    castNames,
    costumeCategories,
    placement: {
      soloStart: Boolean(soloStart),
      positionChanges,
      duoShare: round(rate(rawDist.duoRows, rawDist.talkRows), 3),
      avgOnStage: round(mean(onStageSnapshots), 2),
    },
    motions: {
      total: motionStemsUsed.length,
      perTextLine: round(rate(motionStemsUsed.length, textLineCount), 3),
      noMotionShare: round(rate(rawDist.noMotionLines, rawDist.textLines), 3),
      twoActionShare: round(summary.perTextLine.twoActionShare, 3),
      uniqueStems: uniqueMotionStems.length,
      stemDiversity: round(rate(uniqueMotionStems.length, motionStemsUsed.length), 3),
      stems: uniqueMotionStems,
    },
    expressions: {
      total: expressionsUsed.length,
      standaloneCount: standaloneExprCount,
      uniqueCount: uniqueExpressions.length,
      diversity: round(rate(uniqueExpressions.length, expressionsUsed.length), 3),
      idleShare: round(rate(idleExpressions, expressionsUsed.length), 3),
      smileShare: round(rate(smileExpressions, expressionsUsed.length), 3),
      shadowOnPositive,
      names: uniqueExpressions,
    },
    camera: {
      focusCount: summary.focus,
      focusPerTextLine: round(rate(summary.focus, textLineCount), 3),
      distance2Share: round(rate(rawDist.distance2Rows, rawDist.talkRows), 3),
      distance3Share: round(rate(rawDist.distance3Rows, rawDist.talkRows), 3),
      distance4Share: round(rate(rawDist.distance4Rows, rawDist.talkRows), 3),
      closeRunOneOrTwoShare: round(rate(closeRuns.oneOrTwo, closeRuns.total), 3),
      zoomCount: summary.zoom,
      trackCount: summary.track,
      pedestalCount: summary.pedestal,
      panV2Count: summary.panV2,
      dofCount: summary.dof,
    },
    effects: {
      shakeCount,
      cameraShakeCount,
      flashCount,
      frameCount,
      postEffectCount,
      fadeInCount,
      fadeOutCount,
      roleCount,
      tiltCount,
      brightnessCount,
    },
    audio: {
      bgmCount: bgmCues.length,
      bgmCues: [...new Set(bgmCues)],
      seCount: seCues.length,
      seCues: [...new Set(seCues)],
    },
    gaze: {
      lookAnyCount: summary.lookAny,
      lookPerTextLine: round(rate(summary.lookAny, textLineCount), 3),
    },
    perSpeakerStats,
  };
};

const closenessScore = (actual, target, tolerance) => {
  if (tolerance <= 0) return actual === target ? 1 : 0;
  return clamp01(1 - Math.abs(actual - target) / tolerance);
};

/**
 * Compare AI-generated story vs Official episode across (a) Cast & Persona,
 * (b) Plot & Pacing, (c) Directing Commands, and (d) Timeline & Frame Audit.
 */
export const compareStoryPair = ({
  entry,
  officialEpisode,
  officialManifest = null,
  generatedScript = null,
  generatedEpisode,
  generatedManifest = null,
  personas = [],
  compiledAudit = null,
  officialFrameReport = null,
  generatedFrameReport = null,
  officialRender = null,
  generatedRender = null,
  promptMeta = null,
  language = "zh-Hans",
}) => {
  const off = analyzeEpisodeDirecting(officialEpisode, officialManifest, { language, personas });
  const gen = analyzeEpisodeDirecting(generatedEpisode, generatedManifest, { language, personas });
  const gaps = [];

  // ---- (a) Cast & Persona / Speech-Style Parity ----
  const offSpeakSet = new Set(Object.keys(off.perSpeakerStats));
  const genSpeakSet = new Set(Object.keys(gen.perSpeakerStats));
  const matchedCast = [...offSpeakSet].filter((n) => genSpeakSet.has(n));
  const missingCast = [...offSpeakSet].filter((n) => !genSpeakSet.has(n));
  const extraCast = [...genSpeakSet].filter((n) => !offSpeakSet.has(n));
  const castRecall = offSpeakSet.size ? matchedCast.length / offSpeakSet.size : 1;
  const castPrecision = genSpeakSet.size ? matchedCast.length / genSpeakSet.size : 0;

  // Check costume consistency per band in generated cast
  const genCastEntries = Object.values(generatedScript?.cast || {});
  const bandCostumes = new Map();
  for (const c of genCastEntries) {
    const key = modelKey(c?.model);
    const band = CHARACTER_BANDS[key] || "";
    if (!band) continue;
    if (!bandCostumes.has(band)) bandCostumes.set(band, new Set());
    bandCostumes.get(band).add(normalizeCostumeCategory(costumeOf(c?.model)));
  }
  const costumeConflicts = [...bandCostumes.entries()]
    .filter(([, cats]) => cats.size > 1)
    .map(([band, cats]) => `${band}: ${[...cats].join("+")}`);

  // Per-speaker style similarity on matched speakers
  const speakerStyleScores = [];
  for (const name of matchedCast) {
    const o = off.perSpeakerStats[name];
    const g = gen.perSpeakerStats[name];
    const charSim = closenessScore(g.charsMean, o.charsMean, Math.max(6, o.charsMean * 0.5));
    const punctSim = (
      closenessScore(g.ellipsisShare, o.ellipsisShare, 0.35) +
      closenessScore(g.questionShare, o.questionShare, 0.35) +
      closenessScore(g.exclaimShare, o.exclaimShare, 0.35)
    ) / 3;
    speakerStyleScores.push(0.55 * charSim + 0.45 * punctSim);
  }
  const speakerStyleParity = speakerStyleScores.length ? mean(speakerStyleScores) : 0;

  // Check generated text for PJSK leaks and AI clichés
  const genAllText = (generatedEpisode?.commands || [])
    .filter((r) => r?.cmd === "Talk")
    .map((r) => episodeText(generatedEpisode, r, language))
    .join("\n");
  const pjskLeaks = PJSK_LEAK_TERMS.filter((term) => genAllText.includes(term));
  const aiCliches = AI_CLICHE_PATTERNS.filter((re) => re.test(genAllText)).map((re) => re.source);

  const castPersonaScore = Math.round(100 * clamp01(
    0.40 * castRecall +
    0.15 * castPrecision +
    0.30 * speakerStyleParity +
    0.15 * (costumeConflicts.length === 0 ? 1 : 0.4) -
    (pjskLeaks.length > 0 ? 0.4 : 0) -
    Math.min(0.2, aiCliches.length * 0.05)
  ));

  if (missingCast.length) {
    gaps.push({
      owner: "agent-director", severity: "high", area: "cast",
      detail: `Missing official speaking cast: ${missingCast.join(", ")}`,
    });
  }
  if (pjskLeaks.length) {
    gaps.push({
      owner: "rag-persona", severity: "critical", area: "pjsk-leak",
      detail: `PJSK terms leaked into dialogue: ${pjskLeaks.join(", ")}`,
    });
  }
  if (aiCliches.length) {
    gaps.push({
      owner: "agent-director", severity: "medium", area: "speech-cliche",
      detail: `AI therapeutic/cliché phrasing detected: ${aiCliches.join(", ")}`,
    });
  }
  if (costumeConflicts.length) {
    gaps.push({
      owner: "agent-director", severity: "medium", area: "costume",
      detail: `Same-band costume mismatch: ${costumeConflicts.join("; ")}`,
    });
  }
  if (matchedCast.length && speakerStyleParity < 0.72) {
    gaps.push({
      owner: "rag-persona", severity: "medium", area: "persona-voice",
      detail: `Per-speaker speech style parity low (${round(speakerStyleParity, 2)}) vs official length/punctuation profile`,
    });
  }

  // ---- (b) Plot, Pacing & Dialogue Structure ----
  const lineCountRatio = off.textLineCount ? gen.textLineCount / off.textLineCount : 0;
  const lineCountParity = closenessScore(lineCountRatio, 1, 0.45);
  const charsMeanParity = closenessScore(gen.summary.charsMean, off.summary.charsMean, Math.max(5, off.summary.charsMean * 0.45));
  const twoLineParity = closenessScore(gen.summary.perTextLine.twoLineShare, off.summary.perTextLine.twoLineShare, 0.30);
  const shortParity = closenessScore(gen.summary.perTextLine.shortShare, off.summary.perTextLine.shortShare, 0.25);
  const speakerRunParity = closenessScore(gen.summary.soloRunShare, off.summary.soloRunShare, 0.30);

  const offLines = episodeToLines(officialEpisode, { id: "off", language }).lines;
  const offKeywords = promptMeta?.keywords?.length
    ? promptMeta.keywords
    : extractTopicKeywords(offLines, { castNames: off.castNames, limit: 12 });
  const matchedKeywords = offKeywords.filter((kw) => genAllText.includes(kw));
  const keywordCoverage = offKeywords.length ? matchedKeywords.length / offKeywords.length : 1;

  const pacingPlotScore = Math.round(100 * clamp01(
    0.25 * lineCountParity +
    0.20 * charsMeanParity +
    0.15 * twoLineParity +
    0.10 * shortParity +
    0.10 * speakerRunParity +
    0.20 * keywordCoverage
  ));

  if (lineCountRatio < 0.65 || lineCountRatio > 1.45) {
    gaps.push({
      owner: "agent-director", severity: "medium", area: "pacing",
      detail: `Line count ${gen.textLineCount} vs official ${off.textLineCount} (ratio ${round(lineCountRatio, 2)})`,
    });
  }
  if (offKeywords.length >= 4 && keywordCoverage < 0.25) {
    gaps.push({
      owner: "rag-persona", severity: "medium", area: "plot-restoration",
      detail: `Low topic/beat keyword coverage (${matchedKeywords.length}/${offKeywords.length}: matched [${matchedKeywords.join(", ")}])`,
    });
  }

  // ---- (c) Directing Commands Parity ----
  const stageOverlap = off.stages.filter((s) => gen.stages.includes(s)).length;
  const stageMatch = off.stages.length ? stageOverlap > 0 : gen.stages.length > 0;
  const placementScore = (
    closenessScore(gen.placement.duoShare, off.placement.duoShare, 0.40) +
    (gen.placement.soloStart === off.placement.soloStart ? 1 : 0.4)
  ) / 2;

  const motionRateScore = closenessScore(gen.motions.perTextLine, off.motions.perTextLine, 0.55);
  const motionDiversityScore = off.motions.uniqueStems > 0
    ? clamp01(gen.motions.uniqueStems / Math.max(1, Math.min(off.motions.uniqueStems, 8)))
    : 1;
  const exprDiversityScore = off.expressions.uniqueCount > 0
    ? clamp01(gen.expressions.uniqueCount / Math.max(1, Math.min(off.expressions.uniqueCount, 7)))
    : 1;
  const exprPolarityScore = gen.expressions.shadowOnPositive === 0 ? 1 : Math.max(0, 1 - gen.expressions.shadowOnPositive * 0.4);

  const focusScore = closenessScore(gen.camera.focusPerTextLine, off.camera.focusPerTextLine, 0.30);
  const closeScore = closenessScore(gen.camera.distance4Share, off.camera.distance4Share, 0.25);
  const dynamicCamMatch = (
    (off.camera.zoomCount > 0 ? (gen.camera.zoomCount > 0 ? 1 : 0.2) : 1) +
    (off.camera.trackCount > 0 ? (gen.camera.trackCount > 0 ? 1 : 0.3) : 1) +
    (off.camera.pedestalCount > 0 ? (gen.camera.pedestalCount > 0 ? 1 : 0.4) : 1) +
    (off.camera.panV2Count > 0 ? (gen.camera.panV2Count > 0 ? 1 : 0.4) : 1)
  ) / 4;
  const shakeRestraint = (
    (off.effects.shakeCount === 0 && gen.effects.shakeCount > 2 ? 0.3 : 1) +
    (off.effects.cameraShakeCount === 0 && gen.effects.cameraShakeCount > 1 ? 0.3 : 1)
  ) / 2;
  const audioGazeScore = (
    (off.audio.bgmCount > 0 ? (gen.audio.bgmCount > 0 ? 1 : 0.2) : 1) +
    closenessScore(gen.gaze.lookPerTextLine, off.gaze.lookPerTextLine, 0.25) +
    (off.audio.seCount > 0 ? (gen.audio.seCount > 0 ? 1 : 0.4) : 1)
  ) / 3;
  const auditPassScore = compiledAudit ? (compiledAudit.failures.length === 0 ? 1 : 0) : 1;

  const directingScore = Math.round(100 * clamp01(
    0.10 * (stageMatch ? 1 : 0.3) +
    0.10 * placementScore +
    0.15 * (0.5 * motionRateScore + 0.5 * motionDiversityScore) +
    0.15 * (0.6 * exprDiversityScore + 0.4 * exprPolarityScore) +
    0.20 * (0.4 * focusScore + 0.3 * closeScore + 0.3 * dynamicCamMatch) +
    0.10 * shakeRestraint +
    0.10 * audioGazeScore +
    0.10 * auditPassScore
  ));

  if (!stageMatch) {
    gaps.push({
      owner: "agent-director", severity: "medium", area: "stage",
      detail: `Stage mismatch: generated [${gen.stages.join(", ")}] vs official [${off.stages.join(", ")}]`,
    });
  }
  if (gen.motions.uniqueStems < Math.min(4, off.motions.uniqueStems)) {
    gaps.push({
      owner: "agent-director", severity: "medium", area: "motion-diversity",
      detail: `Low motion stem diversity: ${gen.motions.uniqueStems} unique stems (${gen.motions.stems.join(", ")}) vs official ${off.motions.uniqueStems}`,
    });
  }
  if (gen.expressions.uniqueCount < Math.min(3, off.expressions.uniqueCount)) {
    gaps.push({
      owner: "agent-director", severity: "medium", area: "expression-diversity",
      detail: `Low expression diversity: ${gen.expressions.uniqueCount} unique vs official ${off.expressions.uniqueCount}`,
    });
  }
  if (gen.expressions.shadowOnPositive > 0) {
    gaps.push({
      owner: "agent-director", severity: "high", area: "expression-mismatch",
      detail: `${gen.expressions.shadowOnPositive} positive/warm line(s) used dark/shadow expression`,
    });
  }
  if (off.effects.shakeCount === 0 && (gen.effects.shakeCount > 2 || gen.effects.cameraShakeCount > 1)) {
    gaps.push({
      owner: "agent-director", severity: "medium", area: "shake-restraint",
      detail: `Excessive Shake (${gen.effects.shakeCount}) / CameraShake (${gen.effects.cameraShakeCount}) vs official (${off.effects.shakeCount}/${off.effects.cameraShakeCount})`,
    });
  }
  if ((off.camera.panV2Count >= 3 && gen.camera.panV2Count === 0) ||
      (off.camera.trackCount + off.camera.pedestalCount >= 3 && gen.camera.trackCount + gen.camera.pedestalCount === 0)) {
    gaps.push({
      owner: "agent-director", severity: "low", area: "missing-dynamic-camera",
      detail: `Dynamic camera underused vs official: Track/Ped/PanV2=${gen.camera.trackCount}/${gen.camera.pedestalCount}/${gen.camera.panV2Count} vs official ${off.camera.trackCount}/${off.camera.pedestalCount}/${off.camera.panV2Count}`,
    });
  }
  if (off.motions.noMotionShare >= 0.04 && gen.motions.noMotionShare === 0) {
    gaps.push({
      owner: "agent-director", severity: "low", area: "zero-static-lines",
      detail: `0% static lines (every line forced Motion) vs official ${Math.round(off.motions.noMotionShare * 100)}% no-Motion pause/reaction lines`,
    });
  }
  if (compiledAudit?.failures?.length) {
    gaps.push({
      owner: "agent-director", severity: "critical", area: "compiled-audit",
      detail: `${compiledAudit.failures.length} compiled-command audit failure(s): ${compiledAudit.failures.slice(0, 3).map((f) => f.code).join(", ")}`,
    });
  }

  // ---- (d) Timeline & Frame-by-Frame Audit ----
  let timelineAndFrames = null;
  if (generatedFrameReport || generatedRender) {
    const genFailures = generatedFrameReport?.failures || [];
    const offFailures = officialFrameReport?.failures || [];
    const genDur = generatedRender?.duration || generatedFrameReport?.video?.duration || 0;
    const offDur = officialRender?.duration || officialFrameReport?.video?.duration || 0;
    const durParity = (genDur > 0 && offDur > 0) ? closenessScore(genDur / offDur, 1, 0.50) : 1;
    const genChecks = generatedFrameReport?.checks || [];
    const visualChangedRate = genChecks.filter((c) => c.visual !== false).length
      ? rate(genChecks.filter((c) => c.visual !== false && c.changed).length, genChecks.filter((c) => c.visual !== false).length)
      : 1;
    const frameScore = Math.round(100 * clamp01(
      0.50 * (genFailures.length === 0 ? 1 : 0) +
      0.25 * visualChangedRate +
      0.25 * durParity
    ));
    timelineAndFrames = {
      score: frameScore,
      official: officialRender ? {
        duration: round(offDur, 2),
        frames: officialRender.frames || 0,
        storySeconds: round(officialRender.storySeconds || 0, 2),
        frameChecks: officialFrameReport?.checks?.length || 0,
        frameFailures: offFailures.length,
      } : null,
      generated: {
        duration: round(genDur, 2),
        frames: generatedRender?.frames || 0,
        storySeconds: round(generatedRender?.storySeconds || 0, 2),
        frameChecks: genChecks.length,
        visualChangedRate: round(visualChangedRate, 3),
        frameFailures: genFailures.length,
        failureCodes: genFailures.map((f) => f.code),
      },
    };
    if (genFailures.length) {
      gaps.push({
        owner: "agent-director", severity: "critical", area: "frame-audit",
        detail: `${genFailures.length} frame-audit failure(s): ${genFailures.map((f) => `${f.code}:${f.message}`).slice(0, 3).join("; ")}`,
      });
    }
  }

  const weights = timelineAndFrames
    ? { cast: 0.25, plot: 0.25, directing: 0.30, frames: 0.20 }
    : { cast: 0.30, plot: 0.30, directing: 0.40, frames: 0 };
  const overallScore = Math.round(
    castPersonaScore * weights.cast +
    pacingPlotScore * weights.plot +
    directingScore * weights.directing +
    (timelineAndFrames ? timelineAndFrames.score * weights.frames : 0)
  );

  return {
    advId: entry.advId,
    label: entry.label,
    band: entry.band,
    category: entry.category,
    title: officialManifest?.story?.titles?.[language] || entry.label,
    promptChars: promptMeta?.promptChars || 0,
    overallScore,
    scores: {
      castAndPersona: castPersonaScore,
      pacingAndPlot: pacingPlotScore,
      directing: directingScore,
      ...(timelineAndFrames ? { timelineAndFrames: timelineAndFrames.score } : {}),
    },
    castAndPersona: {
      officialCast: [...offSpeakSet],
      generatedCast: [...genSpeakSet],
      missingCast,
      extraCast,
      castRecall: round(castRecall, 3),
      castPrecision: round(castPrecision, 3),
      costumeConflicts,
      speakerStyleParity: round(speakerStyleParity, 3),
      pjskLeaks,
      aiCliches,
      officialSpeakers: off.perSpeakerStats,
      generatedSpeakers: gen.perSpeakerStats,
    },
    pacingAndPlot: {
      officialLines: off.textLineCount,
      generatedLines: gen.textLineCount,
      lineCountRatio: round(lineCountRatio, 3),
      officialCharsMean: round(off.summary.charsMean, 2),
      generatedCharsMean: round(gen.summary.charsMean, 2),
      officialTwoLineShare: round(off.summary.perTextLine.twoLineShare, 3),
      generatedTwoLineShare: round(gen.summary.perTextLine.twoLineShare, 3),
      officialSoloRunShare: round(off.summary.soloRunShare, 3),
      generatedSoloRunShare: round(gen.summary.soloRunShare, 3),
      topicKeywordsTotal: offKeywords.length,
      topicKeywordsMatched: matchedKeywords,
      keywordCoverage: round(keywordCoverage, 3),
    },
    directing: {
      stageMatch,
      officialStages: off.stages,
      generatedStages: gen.stages,
      officialPlacement: off.placement,
      generatedPlacement: gen.placement,
      officialMotions: off.motions,
      generatedMotions: gen.motions,
      officialExpressions: off.expressions,
      generatedExpressions: gen.expressions,
      officialCamera: off.camera,
      generatedCamera: gen.camera,
      officialEffects: off.effects,
      generatedEffects: gen.effects,
      officialAudio: off.audio,
      generatedAudio: gen.audio,
      officialGaze: off.gaze,
      generatedGaze: gen.gaze,
      compiledAuditFailures: compiledAudit?.failures || [],
    },
    timelineAndFrames,
    gaps,
  };
};

const extractComparisonStills = ({ ffmpeg, videoPath, duration, outDir, prefix }) => {
  if (!videoPath || !fs.existsSync(videoPath) || !(duration > 0)) return [];
  fs.mkdirSync(outDir, { recursive: true });
  const stamps = [
    ["open", Math.min(Math.max(1.2, duration * 0.08), Math.max(0.2, duration - 0.5))],
    ["mid", Math.max(0.2, duration * 0.5)],
    ["end", Math.max(0.2, duration * 0.88)],
  ];
  const saved = [];
  for (const [tag, sec] of stamps) {
    const png = path.join(outDir, `${prefix}-${tag}.png`);
    try {
      extractPng(ffmpeg, { path: videoPath, lastFrameAt: Math.max(0, duration - 1 / 30) }, Number(sec.toFixed(3)), png);
      saved.push({ tag, seconds: Number(sec.toFixed(2)), file: path.basename(png) });
    } catch { /* non-fatal still extraction */ }
  }
  return saved;
};

const renderAndAuditEpisode = async ({
  siteDir, manifestRel, manifest, language, jobId, workDir, ffmpegPath, core, motionsync,
  width = 1300, height = 600, fps = 30, maxDurationSec = 300, cfg, logger, prefix,
}) => {
  const renderCfg = {
    ...cfg,
    paths: { ...cfg.paths, site: siteDir, output: workDir, cache: path.join(workDir, ".cache") },
    video: { ...cfg.video, width, height, fps, maxDurationSec },
    render: { ...cfg.render, core, motionsync },
  };
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(renderCfg.paths.cache, { recursive: true });
  const renderer = new Renderer({ config: renderCfg, logger });
  let renderResult;
  try {
    renderResult = await renderer.render({
      story: { manifest, manifestPath: manifestRel, files: new Map(), language, siteEngine: true },
      jobId,
      signal: null,
    });
  } finally {
    await renderer.close();
  }
  const epAsset = manifest?.files?.["episode.json"]?.asset;
  const episodeObj = readEpisodeAsset(path.join(siteDir, ...epAsset.split("/")));
  const episodeJsonPath = path.join(workDir, `${jobId}.episode.json`);
  fs.writeFileSync(episodeJsonPath, JSON.stringify(episodeObj, null, 2));

  const frameOut = path.join(workDir, `${prefix}-frames`);
  let frameReport = null;
  if (renderResult.timeline && fs.existsSync(renderResult.timeline)) {
    const audited = await auditFrames({
      video: renderResult.output,
      episode: episodeJsonPath,
      timeline: renderResult.timeline,
      out: frameOut,
      ffmpeg: ffmpegPath,
      logger,
    });
    frameReport = audited.report;
  }
  const stills = extractComparisonStills({
    ffmpeg: ffmpegPath,
    videoPath: renderResult.output,
    duration: renderResult.duration,
    outDir: frameOut,
    prefix,
  });
  return {
    output: renderResult.output,
    timeline: renderResult.timeline,
    duration: renderResult.duration,
    frames: renderResult.report?.frames || 0,
    storySeconds: renderResult.report?.storySeconds || 0,
    audio: renderResult.audio || null,
    frameReport,
    stills,
  };
};

export const runBaselineMode = ({
  stories = BENCH_STORIES,
  siteDir = defaultBenchDirs().siteDir,
  corpusDir = defaultBenchDirs().corpusDir,
  personaRoot = DEFAULT_PERSONA_ROOT,
  language = "zh-Hans",
  ensureCorpus = false,
} = {}) => {
  if (ensureCorpus) ensureBenchCorpus({ stories, siteDir, corpusDir, language });
  const guide = loadResourceGuide(siteDir);
  const personas = loadNonPjskPersonas(personaRoot);
  const episodes = [];
  const prompts = [];
  const allSummaries = [];

  for (const entry of stories) {
    const manifestFile = path.join(corpusDir, `${entry.advId}.manifest.json`);
    const episodeFile = path.join(corpusDir, `${entry.advId}.episode.json`);
    if (!fs.existsSync(manifestFile) || !fs.existsSync(episodeFile)) {
      throw new Error(`Missing cached corpus files for adv ${entry.advId} in ${corpusDir}; run bench-corpus.mjs first`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
    const episode = JSON.parse(fs.readFileSync(episodeFile, "utf8"));
    const meta = extractEpisodeMetadata(episode, manifest, entry, language);
    const directing = analyzeEpisodeDirecting(episode, manifest, { language, personas });
    const promptMeta = extractShortRestorationPrompt({ episode, manifest, meta, entry, guide, language });
    episodes.push({ ...entry, title: meta.title, directing });
    prompts.push(promptMeta);
    allSummaries.push(directing.summary);
  }

  const outRoot = path.dirname(corpusDir);
  const baselineReport = {
    schema: "ournotes-official-bench-baseline/1",
    generatedAt: new Date().toISOString(),
    language,
    personaCount: personas.length,
    episodeCount: episodes.length,
    aggregateSummary: aggregate(allSummaries),
    episodes,
  };
  const promptDoc = {
    schema: "ournotes-official-bench-prompts/1",
    generatedAt: new Date().toISOString(),
    count: prompts.length,
    meanPromptChars: round(mean(prompts.map((p) => p.promptChars)), 1),
    prompts,
  };
  fs.mkdirSync(outRoot, { recursive: true });
  fs.writeFileSync(path.join(outRoot, "baseline-report.json"), JSON.stringify(baselineReport, null, 2));
  fs.writeFileSync(path.join(outRoot, "prompts.json"), JSON.stringify(promptDoc, null, 2));
  return { baselineReport, promptDoc };
};

export const runEvalMode = async ({
  runName,
  ids = null,
  pipeline = "staged",
  render = false,
  renderLimit = 3,
  tts = false,
  targetMinutes = 2,
  maxLines = 40,
  customMaxLines = false,
  concurrency = 3,
  resume = false,
  siteDir = defaultBenchDirs().siteDir,
  corpusDir = defaultBenchDirs().corpusDir,
  personaRoot = DEFAULT_PERSONA_ROOT,
  configFile = path.join(ROOT, "config.yaml"),
  logger = console,
} = {}) => {
  if (!runName || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(runName)) {
    throw new Error("--run must be a safe name (letters, digits, . _ -)");
  }
  const cfg = loadConfig({ file: configFile });
  if (!cfg.llm.enabled || !cfg.llm.model) throw new Error("llm.enabled and llm.model are required in config");
  const secrets = [cfg.secrets.llmApiKey, cfg.secrets.ttsApiKey, cfg.secrets.apiKey]
    .filter((s) => typeof s === "string" && s.length >= 4);
  const safeLogger = redactingLogger(logger, secrets);
  const redact = (v) => redactValue(v, secrets);

  const personas = loadNonPjskPersonas(personaRoot);
  if (personas.length) cfg.story.personas = personas;
  cfg.llm.pipeline = pipeline;
  cfg.story.targetMinutes = targetMinutes;
  cfg.story.maxLines = maxLines;

  const retriever = cfg.llm?.rag?.enabled === true
    ? createCanonRetriever({
      config: cfg,
      personas: cfg.story.personas || [],
      rootDir: ROOT,
      siteDir,
      logger: safeLogger,
    })
    : null;

  const llm = new LLMClient({ ...cfg.llm, apiKey: cfg.secrets.llmApiKey },
    { logger: safeLogger, allowPrivate: cfg.security.allowPrivateServiceEndpoints });
  if (!llm.available) throw new Error("LLM client is not configured (missing API key?)");

  const guide = loadResourceGuide(siteDir);
  const selected = ids?.length
    ? ids.map((id) => BENCH_STORIES.find((s) => s.advId === id)).filter(Boolean)
    : BENCH_STORIES;
  const benchRoot = path.dirname(corpusDir);
  const runDir = path.join(benchRoot, "runs", runName);
  fs.mkdirSync(runDir, { recursive: true });

  let ffmpegPath = "";
  if (render) {
    configureFfmpeg();
    ffmpegPath = validateFfmpeg(cfg.video.ffmpegPath || "");
  }
  const core = cfg.render.core || path.join(siteDir, "vendor", "live2dcubismcore.min.js");
  const motionsync = cfg.render.motionsync || path.join(siteDir, "vendor", "live2dcubismmotionsynccore.min.js");

  const results = new Array(selected.length).fill(null);
  const failures = [];
  let renderBudget = render ? renderLimit : 0;
  let serializeChain = Promise.resolve();
  const serialized = (fn) => {
    const next = serializeChain.then(fn, fn);
    serializeChain = next.catch(() => {});
    return next;
  };

  const evaluateOne = async (entry, index) => {
    const storyDir = path.join(runDir, String(entry.advId));
    fs.mkdirSync(storyDir, { recursive: true });
    const compFile = path.join(storyDir, "comparison.json");
    if (resume && fs.existsSync(compFile)) {
      try {
        const cached = JSON.parse(fs.readFileSync(compFile, "utf8"));
        safeLogger.info?.(`[bench ${index + 1}/${selected.length}] adv ${entry.advId} resumed (overall=${cached.overallScore})`);
        results[index] = cached;
        return;
      } catch { /* regenerate if corrupt */ }
    }
    safeLogger.info?.(`[bench ${index + 1}/${selected.length}] adv ${entry.advId} (${entry.band} / ${entry.label})`);

    const offManifest = JSON.parse(fs.readFileSync(path.join(corpusDir, `${entry.advId}.manifest.json`), "utf8"));
    const offEpisode = JSON.parse(fs.readFileSync(path.join(corpusDir, `${entry.advId}.episode.json`), "utf8"));
    const offMeta = extractEpisodeMetadata(offEpisode, offManifest, entry, cfg.story.language || "zh-Hans");
    const promptMeta = extractShortRestorationPrompt({
      episode: offEpisode, manifest: offManifest, meta: offMeta, entry, guide, language: cfg.story.language || "zh-Hans",
    });

    const baseRel = `stories/${entry.advId}.json`;
    const catalog = catalogFromSite(siteDir, baseRel, cfg.story.language || "zh-Hans", { personas: cfg.story.personas });
    const compiler = readSiteCatalog(siteDir, catalog.manifest, catalog.language);
    const budget = scaleStoryBudget({
      officialLines: offMeta.dialogue?.length || 0,
      targetMinutes,
      maxLines,
      customMaxLines,
    });
    const request = {
      prompt: promptMeta.prompt,
      language: catalog.language,
      title: "",
      targetMinutes: budget.targetMinutes,
      maxLines: budget.maxLines,
    };

    try {
      const episodeConfig = (entry.band !== "MyGO!!!!!" && /MyGO/i.test(cfg.llm.systemPrompt || ""))
        ? { ...cfg, llm: { ...cfg.llm, systemPrompt: "台词用简体中文；严格保持出场角色的说话习惯与人设细节，不要写成书面旁白。" } }
        : cfg;
      const generated = await generateScript({
        llm, catalog, request, config: episodeConfig, logger: safeLogger, retriever,
        onProgress: (_phase, _p, msg) => {
          if (msg) safeLogger.info?.(`  [adv ${entry.advId}] ${msg}`);
        },
      });
      const prepared = prepareScript({ doc: generated.doc, catalog, request, config: episodeConfig, logger: safeLogger });
      const scriptDoc = prepared.doc || generated.doc;
      fs.writeFileSync(path.join(storyDir, "generated.script.json"), JSON.stringify(redact(scriptDoc), null, 2));
      if (prepared.errors?.length) {
        throw new Error(`prepareScript errors: ${JSON.stringify(prepared.errors.slice(0, 3))}`);
      }

      const parsed = parseScript(scriptDoc);
      if (parsed.errors.length) throw new Error(`parseScript: ${parsed.errors[0].message}`);
      const checked = checkScript(parsed.script, {
        base: compiler.base, models: compiler.models,
        actions: Object.fromEntries(compiler.actions), sounds: compiler.base.sounds,
      });
      if (checked.errors.length) throw new Error(`checkScript: ${checked.errors[0].message}`);

      await materializeSiteStoryAssets({
        site: siteDir, script: scriptDoc, language: request.language,
        allowPrivateUrl: cfg.security.allowPrivateServiceEndpoints === true, logger: safeLogger,
      });

      let voices = new Map();
      if (tts && cfg.tts.enabled) {
        configureFfmpeg();
        const ttsClient = createTtsClient(cfg.tts, {
          apiKey: cfg.secrets.ttsApiKey, logger: safeLogger,
          allowPrivate: cfg.security.allowPrivateServiceEndpoints,
        });
        ttsClient.setCacheDir(path.join(cfg.paths.cache, "tts"));
        voices = await synthesizeStory({
          script: prepared.script, catalog, config: { ...cfg.tts, translateForTts: cfg.llm.translateForTts },
          client: ttsClient, voiceBook: new VoiceBook(cfg.tts), llm, signal: null, logger: safeLogger,
        });
      }

      // Serialize site index updates + Chrome rendering so parallel LLM workers never race on stories.json.
      const { built, compiledAudit, officialRender, generatedRender } = await serialized(async () => {
        const aiAdvId = `98${entry.advId}`;
        const builtRes = buildSiteStory({
          site: siteDir, baseRel, script: scriptDoc, advId: aiAdvId,
          language: request.language, title: prepared.script.title, voices,
        });
        if (builtRes.errors) throw new Error(`buildSiteStory: ${builtRes.errors[0].message}`);

        const cmds = [...new Set(builtRes.episode.commands.map((r) => r.cmd))].sort();
        const auditRes = auditCompiledStory({
          episode: builtRes.episode,
          story: { ...builtRes.compiled.story, commands: cmds },
          script: parsed.script,
          requires: { ...(compiler.baseManifest.requires || {}), commands: cmds },
        });

        let offRend = null;
        let genRend = null;
        if (renderBudget > 0) {
          renderBudget--;
          const offCacheDir = path.join(benchRoot, "official-renders", String(entry.advId));
          const offReportFile = path.join(offCacheDir, "render-meta.json");
          if (fs.existsSync(offReportFile)) {
            offRend = JSON.parse(fs.readFileSync(offReportFile, "utf8"));
          } else {
            offRend = await renderAndAuditEpisode({
              siteDir, manifestRel: baseRel, manifest: offManifest, language: request.language,
              jobId: `off-${entry.advId}`, workDir: offCacheDir, ffmpegPath, core, motionsync,
              cfg, logger: safeLogger, prefix: "official",
            });
            fs.writeFileSync(offReportFile, JSON.stringify(offRend, null, 2));
          }
          genRend = await renderAndAuditEpisode({
            siteDir, manifestRel: builtRes.manifestPath, manifest: builtRes.manifest, language: request.language,
            jobId: `gen-${runName.toLowerCase().replace(/[^a-z0-9-]/g, "-")}-${entry.advId}`,
            workDir: storyDir, ffmpegPath, core, motionsync,
            cfg, logger: safeLogger, prefix: "generated",
          });
        }
        return { built: builtRes, compiledAudit: auditRes, officialRender: offRend, generatedRender: genRend };
      });

      const comparison = compareStoryPair({
        entry,
        officialEpisode: offEpisode,
        officialManifest: offManifest,
        generatedScript: scriptDoc,
        generatedEpisode: built.episode,
        generatedManifest: built.manifest,
        personas,
        compiledAudit,
        officialFrameReport: officialRender?.frameReport || null,
        generatedFrameReport: generatedRender?.frameReport || null,
        officialRender,
        generatedRender,
        promptMeta,
        language: request.language,
      });
      comparison.prompt = promptMeta.prompt;
      comparison.pipelineUsed = generated.agentFallback ? `${pipeline}->staged(fallback)` : pipeline;
      comparison.ragMeta = generated.meta?.rag || null;
      comparison.actingReport = generated.actingReport || null;
      comparison.usage = generated.usage || null;
      fs.writeFileSync(compFile, JSON.stringify(redact(comparison), null, 2));
      results[index] = comparison;
    } catch (err) {
      const rec = redact({
        advId: entry.advId,
        label: entry.label,
        band: entry.band,
        prompt: promptMeta.prompt,
        error: err instanceof Error ? err.message : String(err),
      });
      failures.push(rec);
      fs.writeFileSync(path.join(storyDir, "failure.json"), JSON.stringify(rec, null, 2));
      safeLogger.error?.(`  failed adv ${entry.advId}: ${rec.error}`);
    }
  };

  let cursor = 0;
  const workerCount = Math.max(1, Math.min(Number(concurrency) || 1, selected.length));
  await Promise.all(Array.from({ length: workerCount }, async () => {
    while (cursor < selected.length) {
      const idx = cursor++;
      await evaluateOne(selected[idx], idx);
    }
  }));
  const finalResults = results.filter(Boolean);

  const gapHistogram = {};
  for (const r of finalResults) {
    for (const g of r.gaps) {
      const k = `${g.owner}:${g.area}`;
      gapHistogram[k] = (gapHistogram[k] || 0) + 1;
    }
  }
  const report = redact({
    schema: "ournotes-official-bench-eval/1",
    generatedAt: new Date().toISOString(),
    run: runName,
    pipeline,
    evaluated: finalResults.length,
    failed: failures.length,
    meanOverallScore: round(mean(finalResults.map((r) => r.overallScore)), 1),
    meanDimensionScores: {
      castAndPersona: round(mean(finalResults.map((r) => r.scores.castAndPersona)), 1),
      pacingAndPlot: round(mean(finalResults.map((r) => r.scores.pacingAndPlot)), 1),
      directing: round(mean(finalResults.map((r) => r.scores.directing)), 1),
    },
    gapHistogram,
    results: finalResults,
    failures,
  });
  fs.writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
  return report;
};

const parseCliArgs = (argv) => {
  const o = {
    mode: "baseline", run: "", ids: null, pipeline: "staged",
    render: false, renderLimit: 3, tts: false, targetMinutes: 2, maxLines: 40, customMaxLines: false,
    concurrency: 3, resume: false, ensureCorpus: false, help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") o.help = true;
    else if (a === "--mode") o.mode = argv[++i] || "baseline";
    else if (a === "--run") o.run = argv[++i] || "";
    else if (a === "--ids") o.ids = (argv[++i] || "").split(",").map(Number).filter(Number.isInteger);
    else if (a === "--pipeline") o.pipeline = argv[++i] || "staged";
    else if (a === "--render") o.render = true;
    else if (a === "--render-limit") o.renderLimit = Number(argv[++i]) || 3;
    else if (a === "--tts") o.tts = true;
    else if (a === "--target-minutes") o.targetMinutes = Number(argv[++i]) || 2;
    else if (a === "--max-lines") { o.maxLines = Number(argv[++i]) || 40; o.customMaxLines = true; }
    else if (a === "--concurrency") o.concurrency = Math.max(1, Number(argv[++i]) || 1);
    else if (a === "--resume") o.resume = true;
    else if (a === "--ensure-corpus") o.ensureCorpus = true;
    else throw new Error(`unknown argument ${a}`);
  }
  return o;
};

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const o = parseCliArgs(process.argv.slice(2));
  if (o.help) {
    console.log("usage: node scripts/stories/official-bench.mjs --mode baseline|eval [--run <name>] [--ids 10459,...] [--pipeline hybrid|agent|staged|single] [--concurrency N] [--resume] [--render] [--render-limit N] [--tts]");
  } else if (o.mode === "baseline") {
    const { baselineReport, promptDoc } = runBaselineMode({ ensureCorpus: o.ensureCorpus });
    console.log(JSON.stringify({
      ok: true,
      episodes: baselineReport.episodeCount,
      personas: baselineReport.personaCount,
      meanPromptChars: promptDoc.meanPromptChars,
      meanLines: round(baselineReport.aggregateSummary.count, 1),
      meanChars: round(baselineReport.aggregateSummary.charsMean, 2),
    }, null, 2));
  } else if (o.mode === "eval") {
    runEvalMode({
      runName: o.run, ids: o.ids, pipeline: o.pipeline, render: o.render,
      renderLimit: o.renderLimit, tts: o.tts, targetMinutes: o.targetMinutes, maxLines: o.maxLines,
      customMaxLines: o.customMaxLines, concurrency: o.concurrency, resume: o.resume,
    }).then((report) => {
      console.log(JSON.stringify({
        ok: report.failed === 0,
        run: report.run,
        evaluated: report.evaluated,
        failed: report.failed,
        meanOverallScore: report.meanOverallScore,
        meanDimensionScores: report.meanDimensionScores,
        gapHistogram: report.gapHistogram,
      }, null, 2));
      if (report.failed > 0) process.exitCode = 1;
    }).catch((e) => {
      console.error(`official-bench: ${e.message}`);
      process.exitCode = 1;
    });
  } else {
    throw new Error(`unknown --mode: ${o.mode}`);
  }
}
