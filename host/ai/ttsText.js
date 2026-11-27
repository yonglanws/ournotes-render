// Text hygiene, zero-width character guards, spoken stage-direction cleanup,
// and Irodori TTS emotion/caption alignment for `ournotes.story-script/1`.
// Ported from MSST `ttsText.ts` + `dialogueLinter.ts` parenthetical leak helpers.

import { sanitizeIrodoriCaption, capSpecialScenes } from "../tts/irodoriControl.js";
import { classifyLineTone, inferDramaticContext } from "./actingSemantics.js";

// Strip zero-width spaces / BOM / word-joiner / soft-hyphen while preserving ZWJ (\u200D) and VS16 (\uFE0F) for emoji.
const ZERO_WIDTH_RE = /(?:\u034F|\u115F|\u1160|\u17B4|\u17B5|\u200B|\u200C|\u200E|\u200F|\uFEFF|[\u00AD\u061C\u180E\u202A-\u202E\u2060-\u206F\u3164\uFFA0])/g;

export const hasZeroWidthChars = (text) => ZERO_WIDTH_RE.test(String(text || ""));

export const stripZeroWidthChars = (text) => String(text ?? "").replace(ZERO_WIDTH_RE, "");

// Normalize literal `\n` / `\\n` / `\r\n` escape sequences, clean LLM-leaked slash/⏎ line breaks
// in CJK dialogue, and strip dangling trailing backslashes.
const CJK_SLASH_LEAK_LEFT = String.raw`[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff，。！？…—～♪、）】」』”’]`;
const CJK_SLASH_LEAK_RIGHT = String.raw`[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff（【「『“‘…—]`;
const CJK_PUNCT_SLASH_LEAK_LEFT = String.raw`[，。！？…—、）】」』”’]`;

// Match spaced slash breaks wrapped by CJK text/punctuation (e.g. `一聊起画画， / 绘名名`, `嗯。 ／ 走吧`).
const CJK_SPACED_SLASH_BREAK_RE = new RegExp(
  `(${CJK_SLASH_LEAK_LEFT})[ \\t\\u3000]+[\\/／][ \\t\\u3000]+(?=${CJK_SLASH_LEAK_RIGHT})`,
  "g",
);

// Match fullwidth slash or one-sided spaced slash immediately after CJK punctuation
// (e.g. `画画，／绘名名`, `画画， /绘名名`, `嗯。 ／ MyGO!!!!!`, `嗯。 ／ Leo/need`).
const CJK_PUNCT_SLASH_LEAK_RIGHT = String.raw`[\u4e00-\u9fff\u3400-\u4dbf\u3040-\u30ff（【「『“‘…—A-Za-z0-9]`;
const CJK_PUNCT_SLASH_BREAK_RE = new RegExp(
  `(${CJK_PUNCT_SLASH_LEAK_LEFT})(?:[ \\t\\u3000]*／[ \\t\\u3000]*|[ \\t\\u3000]+\\/[ \\t\\u3000]*|[ \\t\\u3000]*\\/[ \\t\\u3000]+)(?=${CJK_PUNCT_SLASH_LEAK_RIGHT})`,
  "g",
);

// Also catch any accidental `⏎` return-glyph leaks from legacy prompt formatting.
const RETURN_GLYPH_BREAK_RE = /[ \t\u3000]*⏎[ \t\u3000]*/g;

/**
 * Normalize dialogue/subtitle line breaks:
 * 1. Restore literal `\n` / `\r\n` and CRLF into real `\n`;
 * 2. Clean LLM-leaked CJK slash/return-glyph breaks (`一聊起画画， / 绘名名`, `嗯。 ／ 走吧`, `画画，／绘名名`)
 *    while strictly preserving legitimate non-spaced slashes (`Leo/need`, `24/7`, `1/2`, `A/B`, `https://...`, `cloud/bg_...`).
 */
export const normalizeDialogueLineBreaks = (raw) => {
  if (!raw) return "";
  return String(raw)
    .replace(/\\+r\\+n|\\+n|\\+r/g, "\n")
    .replace(/\r\n?/g, "\n")
    .replace(CJK_SPACED_SLASH_BREAK_RE, "$1\n")
    .replace(CJK_PUNCT_SLASH_BREAK_RE, "$1\n")
    .replace(RETURN_GLYPH_BREAK_RE, "\n");
};

export const sanitizeDisplayText = (text) => {
  if (typeof text !== "string") return "";
  return normalizeDialogueLineBreaks(stripZeroWidthChars(text))
    .replace(/[ \t\u3000]+/g, " ")
    .replace(/[ \t]+$/gm, "")
    .replace(/^[ \t]+/gm, "")
    .replace(/\n{2,}/g, "\n")
    .trim();
};

export const normalizeLineEscapes = (text) =>
  normalizeDialogueLineBreaks(String(text ?? ""))
    .replace(/\\+\n/g, "\n")
    .replace(/\n\\+/g, "\n")
    .replace(/\\+$/gm, "")
    .replace(/\n{3,}/g, "\n");

// Stage direction parenthetical / asterisk detection (shared by dialogueLinter.js & ttsText.js).
const STAGE_CUE_WORDS = [
  "叹气", "叹了口气", "轻叹", "小声", "低声", "大声", "喃喃", "自言自语", "呢喃",
  "苦笑", "笑", "微笑", "冷笑", "偷笑", "坏笑", "干笑", "笑出声", "轻笑",
  "沉默", "停顿", "顿了顿", "犹豫", "迟疑", "摇头", "点头", "转身", "回头",
  "挥手", "招手", "鼓掌", "深呼吸", "吸气", "咽了口唾沫", "瞪大眼", "眨眼",
  "挠头", "叹息", "抽泣", "哽咽", "脸红", "慌张", "吓一跳", "撇嘴", "皱眉",
  "抱起吉他", "端起茶杯", "合上乐谱", "翻开草图本", "移开视线", "别过视线",
  "别过头", "别过脸", "冷哼", "垂眸", "耳根微红", "咬唇", "叉腰", "欠身", "跳起来",
  "whisper", "whispers", "whispering", "sigh", "sighs", "sighing",
  "laugh", "laughs", "chuckle", "chuckles", "giggle", "nod", "nods",
  "pause", "pauses", "hesitate", "hesitates", "murmur", "murmurs",
  "smiling", "frowning", "crying", "sobbing", "blushing",
  "ため息", "小声", "笑い", "沈黙", "頷", "苦笑", "焦", "泣",
];
const STAGE_CUE_RE = new RegExp(`(?:${STAGE_CUE_WORDS.join("|")})`, "i");

export const isStageDirectionParenthetical = (inner) => {
  const s = String(inner || "").trim();
  if (!s || s.length > 32) return false;
  return STAGE_CUE_RE.test(s);
};

const PAREN_BLOCK_RE = /[（(]([^（）()]{1,40})[）)]/g;
const STAR_BLOCK_RE = /\*([^*\n]{1,28})\*/g;

export const hasSpokenStageDirectionLeak = (text) => {
  const s = String(text || "");
  if (!s) return false;
  let m;
  PAREN_BLOCK_RE.lastIndex = 0;
  while ((m = PAREN_BLOCK_RE.exec(s)) !== null) {
    if (isStageDirectionParenthetical(m[1])) return true;
  }
  STAR_BLOCK_RE.lastIndex = 0;
  while ((m = STAR_BLOCK_RE.exec(s)) !== null) {
    if (isStageDirectionParenthetical(m[1])) return true;
  }
  return false;
};

export const repairSpokenStageDirections = (text) => {
  const raw = normalizeLineEscapes(stripZeroWidthChars(text));
  if (!raw) return "";
  const cleaned = raw
    .replace(PAREN_BLOCK_RE, (full, inner) => (isStageDirectionParenthetical(inner) ? "" : full))
    .replace(STAR_BLOCK_RE, (full, inner) => (isStageDirectionParenthetical(inner) ? "" : full));
  return cleaned
    .replace(/\n{3,}/g, "\n")
    .replace(/^[ \t]+|[ \t]+$/gm, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
};

const NEGATIVE_CAPTION_RE = /哽咽|哭|委屈|低落|难过|悲伤|怒|愤怒|冷硬|咬牙|颤抖/i;
const HAPPY_CAPTION_RE = /欢快|开心|轻快|明朗|灿烂|雀跃|兴奋|鼻歌|楽しそう|嬉しそう|朗らか/i;
const HUMMING_OR_MUSICAL_RE = /[♪♫]|啦啦|哼歌|鼻歌/;

export const alignScriptTtsEmotionsAndCaptions = (doc, { prompt = "" } = {}) => {
  if (!doc || !Array.isArray(doc.beats)) return { updated: 0, strippedZwc: 0, specialSceneDemoted: 0 };
  const dramatic = inferDramaticContext({ prompt, beats: doc.beats });
  let updated = 0;
  let strippedZwc = 0;
  let specialSceneDemoted = 0;

  // Per-speaker tracking prevents stale emotion carryover across unrelated turns.
  const prevBySpeaker = new Map();
  const saySlots = [];

  for (let i = 0; i < doc.beats.length; i++) {
    const beat = doc.beats[i];
    if (!beat || typeof beat !== "object") continue;

    for (const field of ["text", "ttsText", "ttsCaption"]) {
      if (typeof beat[field] === "string" && hasZeroWidthChars(beat[field])) {
        beat[field] = stripZeroWidthChars(beat[field]);
        strippedZwc += 1;
      }
    }
    if (typeof beat.narrate === "string" && hasZeroWidthChars(beat.narrate)) {
      beat.narrate = stripZeroWidthChars(beat.narrate);
      strippedZwc += 1;
    }

    if (typeof beat.say !== "string") continue;
    const speaker = beat.say;
    const text = String(beat.text || "");
    const tone = classifyLineTone(text);
    const prev = prevBySpeaker.get(speaker) || null;
    let emotion = typeof beat.emotion === "string" ? beat.emotion.trim() : "";
    let caption = typeof beat.ttsCaption === "string" ? sanitizeIrodoriCaption(beat.ttsCaption) : "";

    // 1. Prevent stale sadness/crying carryover onto light teasing or cheerful banter.
    if ((emotion === "悲伤" || emotion === "哭泣" || emotion === "难过") && (tone.lightTease || tone.happy) && !tone.sad) {
      emotion = tone.lightTease ? "调侃" : "开心";
      beat.emotion = emotion;
      updated += 1;
    }

    // 2. Override stale happy/warm/negative mismatches (e.g. 生气 on a cheerful humming line, or 开心 on angry/sad line).
    const isHummingOrHappyCaption = (HUMMING_OR_MUSICAL_RE.test(text) || (caption && HAPPY_CAPTION_RE.test(caption))) && !tone.angry && !tone.sad;
    if ((emotion === "生气" || emotion === "愤怒" || emotion === "悲伤" || emotion === "难过" || emotion === "低落") && isHummingOrHappyCaption) {
      emotion = "开心";
      beat.emotion = emotion;
      updated += 1;
    } else if ((emotion === "开心" || emotion === "高兴" || emotion === "温柔" || emotion === "平静") && tone.angry) {
      emotion = "生气";
      beat.emotion = emotion;
      updated += 1;
    } else if ((emotion === "开心" || emotion === "高兴") && tone.sad && !tone.forcedWrySmile) {
      emotion = "难过";
      beat.emotion = emotion;
      updated += 1;
    } else if (!emotion && prev?.emotion && !tone.isPositive && !tone.angry && !tone.sad && dramatic.tension) {
      emotion = "";
    }

    // 3. Reconcile contradictory ttsCaption against emotion/line tone.
    if (caption) {
      if ((emotion === "开心" || tone.isPositive) && NEGATIVE_CAPTION_RE.test(caption) && !tone.sad && !tone.angry) {
        caption = tone.lightTease ? "轻快略带打趣地" : "自然柔和地";
        beat.ttsCaption = caption;
        updated += 1;
      } else if ((tone.angry || tone.sad) && HAPPY_CAPTION_RE.test(caption)) {
        caption = tone.angry ? "语速略紧地" : "声音低沉轻缓地";
        beat.ttsCaption = caption;
        updated += 1;
      } else if (caption !== beat.ttsCaption) {
        beat.ttsCaption = caption;
        updated += 1;
      }
    }

    prevBySpeaker.set(speaker, { emotion, tone });
    saySlots.push(beat);
  }

  // Enforce specialScene <= 15% cap via shared irodoriControl helper.
  if (saySlots.some((b) => b.specialScene === true)) {
    const capRes = capSpecialScenes(saySlots);
    if (capRes.demoted > 0) specialSceneDemoted = capRes.demoted;
  }

  return { updated, strippedZwc, specialSceneDemoted };
};
