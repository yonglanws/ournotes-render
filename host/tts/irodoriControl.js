// Irodori-TTS Two-Layer Emotional Control helpers:
//   - sanitizeIrodoriCaption: strips speaker-identity / age / gender / base-timbre words that conflict with ref_wav/LoRA
//   - normalizeIrodoriSpeechText: guards against non-verbal punctuation-only hallucinations/0ms drops and enforces
//     a curated PJSK/Bandori-safe inline emoji budget (max 2 per line, stripping unsafe ASMR emojis)
//   - clampIrodoriSpeed: clamps delivery speed to [0.92, 1.08] normal / [0.85, 1.18] specialScene
//   - capSpecialScenes: enforces a deterministic <= 15% special-scene budget across dialogue lines

export const IRODORI_NORMAL_SPEED_MIN = 0.92;
export const IRODORI_NORMAL_SPEED_MAX = 1.08;
export const IRODORI_SPECIAL_SPEED_MIN = 0.85;
export const IRODORI_SPECIAL_SPEED_MAX = 1.18;
export const IRODORI_SPECIAL_SCENE_MAX_RATIO = 0.15;
export const IRODORI_MIN_SPEAKER_CFG_SPECIAL = 4.5;
export const IRODORI_DEFAULT_SPECIAL_CFG_CAPTION = 3.6;

// Curated PJSK / Bandori-safe inline emojis from Irodori-TTS's official 45-emoji palette.
// Excludes ASMR / out-of-genre emojis (🥵, 👅, 💋, 😴, 🥤, 🥴, 👃).
export const CURATED_IRODORI_EMOJIS = Object.freeze([
  // Delivery / emotion
  "😆", "😊", "😠", "😭", "🥺", "😰", "🫣", "😲", "😟", "😌", "🙄", "😏", "😎",
  "🫶", "🙏", "😖", "🤔", "💪", "💥", "😪", "📖",
  // Non-verbal / vocal cues
  "😮‍💨", "🤭", "😮", "😱", "🌬️", "🌬", "⏸️", "⏸", "😒", "🤧", "🥱", "👌", "🎵",
  // Pacing / acoustic
  "⏩", "🐢", "👂",
]);

export const UNSAFE_ASMR_EMOJIS = Object.freeze([
  "🥵", "👅", "💋", "😴", "🥤", "🥴", "👃",
]);

const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const UNSAFE_EMOJI_RE = new RegExp(
  [...UNSAFE_ASMR_EMOJIS].sort((a, b) => b.length - a.length).map(escapeRe).join("|"),
  "gu",
);

const CURATED_EMOJI_RE = new RegExp(
  [...CURATED_IRODORI_EMOJIS].sort((a, b) => b.length - a.length).map(escapeRe).join("|"),
  "gu",
);

// Speaker-identity / age / gender / base-timbre phrases that fight reference audio + LoRA in Irodori-TTS.
// Longest/most-specific patterns come first so compound phrases are removed cleanly without stray particles.
const IDENTITY_PATTERNS = [
  /(?:とても|少し|やや)?(?:若い|幼い|大人っぽい|大人の|中年の|年配の|落ち着いた|明るい|元気な|優しい|凛とした|クールな)?(?:女性|男性|少女|少年|女の子|男の子|女子高生|男子高校生|お姉さん|お兄さん|おばあ?さん|おじい?さん|子供|子ども)(?:の)?(?:声質|声色|ボイス|声)?(?:で|の)?/gu,
  /(?:若い|幼い|低い|低めの|高い|高めの|太い|細い|アニメ調の?|アニメ|ロリ|イケボ|カワボ|少年|少女|中性的な?|ハスキーな?|透き通る|澄んだ|甘い|可愛[いく]?|かわいい|凛とした|大人っぽい)(?:声質|声色|声|ボイス)(?:で|の)?/gu,
  /(?:女声|男声|アニメ声|ロリ声|イケボ|カワボ|少年声|少女声)(?:で|の)?/gu,
  /\b(?:young|adult|teenage|old|elderly|little|high[- ]pitched|low[- ]pitched|deep|husky|cute|sweet|anime)\s+(?:female|male|woman|man|girl|boy)(?:'s)?\s*(?:voice|tone)?\b/giu,
  /\b(?:female|male|girl|boy|woman|man|anime)\s+voice\b/giu,
];

/**
 * Strip speaker-identity, age, gender, and base-timbre terms from an Irodori delivery caption,
 * and cap its length/clause count so conditioning stays focused on prosody and emotion.
 */
export const sanitizeIrodoriCaption = (caption, { maxChars = 120, maxClauses = 4 } = {}) => {
  let out = String(caption ?? "").replace(/\r\n?/g, " ").trim();
  if (!out) return "";

  for (const re of IDENTITY_PATTERNS) {
    out = out.replace(re, " ");
  }

  // Clean up dangling punctuation, particles, and whitespace left after stripping identity phrases.
  out = out
    .replace(/\s+/g, " ")
    .replace(/^[、。,.\sのとでがをは]+/u, "")
    .replace(/([、。])\s*[、。]+/gu, "$1")
    .replace(/\s+([、。！？!?])/gu, "$1")
    .replace(/([、。])\s+/gu, "$1")
    .trim();

  if (!out) return "";

  // Cap to at most `maxClauses` clauses when separated by Japanese punctuation.
  if (maxClauses > 0) {
    const parts = out.split(/(?<=[。、！？!?])/u).map((p) => p.trim()).filter(Boolean);
    if (parts.length > maxClauses) {
      out = parts.slice(0, maxClauses).join("");
    }
  }

  if (maxChars > 0 && [...out].length > maxChars) {
    const sliced = [...out].slice(0, maxChars).join("");
    // Prefer cutting at a natural Japanese clause boundary if one exists in the latter half.
    const lastBreak = Math.max(sliced.lastIndexOf("。"), sliced.lastIndexOf("、"));
    out = lastBreak >= Math.floor(sliced.length * 0.5)
      ? sliced.slice(0, lastBreak + 1).trim()
      : sliced.trim();
  }

  return out;
};

// Strips punctuation, whitespace, brackets, dashes, ellipsis, emojis, and lone sokuon (っ/ッ) to test
// whether a line has any actual spoken syllables left.
const NON_VERBAL_STRIP_RE = /(?:[\s…‥⋯.。、,!！?？—―─\-~～「」『』()（）【】[\]・っッ]|\uFE0F|\u200D)/gu;
const HAS_SOKUON_RE = /[っッ]/u;
const HAS_EXCLAMATION_RE = /[!！]/u;
const CRY_HINT_RE = /泣|涙|嗚咽|すすり|悲痛|悲傷|伤心|悲伤|低落|哭|呜|😭|🥺/u;
const PANT_HINT_RE = /息切|喘|息が上|走|はっ|🌬/u;
const SIGH_HINT_RE = /溜息|ため息|吐息|安堵|ほっと|ホッ|疲|嘆|叹|😌|😮‍💨/u;
const GASP_HINT_RE = /驚|惊|息をのむ|ハッ|緊張|焦|動揺|衝撃|😲|😱|😮/u;

const pickNonVerbalCue = (rawText, caption, emotion) => {
  const hint = `${caption || ""} ${emotion || ""} ${rawText || ""}`;
  if (CRY_HINT_RE.test(hint)) return "😭 うっ……";
  if (PANT_HINT_RE.test(hint)) return "🌬️ はっ……";
  if (SIGH_HINT_RE.test(hint)) return "😮‍💨 ふぅ……";
  if (GASP_HINT_RE.test(hint) || HAS_EXCLAMATION_RE.test(rawText) || HAS_SOKUON_RE.test(rawText)) {
    return "😮 あっ……";
  }
  return "😮‍💨 ふぅ……";
};

/**
 * Normalize speech text before sending to Irodori-TTS:
 * - Strips unsafe ASMR emojis (🥵, 👅, 💋, 😴, 🥤, 🥴, 👃)
 * - Caps curated PJSK/Bandori-safe inline emojis to at most `maxEmojis` (default 2) per line
 * - Prevents non-verbal punctuation-only / lone-sokuon lines (e.g. `……っ`, `……！`, `…………っ！！`)
 *   from causing phantom-word hallucinations or 0ms drops by mapping them to safe paralinguistic cues.
 *
 * Accepts either `(text, caption, emotion)` or `(text, { caption, emotion, maxEmojis })`.
 */
export const normalizeIrodoriSpeechText = (text, captionOrOpts = "", emotionArg = "") => {
  const opts = captionOrOpts && typeof captionOrOpts === "object"
    ? captionOrOpts
    : { caption: captionOrOpts, emotion: emotionArg };
  const caption = String(opts.caption || "");
  const emotion = String(opts.emotion || "");
  const maxEmojis = Number.isInteger(opts.maxEmojis) && opts.maxEmojis >= 0 ? opts.maxEmojis : 2;

  let out = String(text ?? "").replace(/\r\n?/g, "\n").trim();
  if (!out) return "";

  // 1. Strip unsafe ASMR emojis.
  out = out.replace(UNSAFE_EMOJI_RE, "");

  // 2. Enforce curated emoji budget (keep at most `maxEmojis` curated emojis per line).
  let kept = 0;
  out = out.replace(CURATED_EMOJI_RE, (match) => {
    if (kept < maxEmojis) {
      kept++;
      return match;
    }
    return "";
  });

  out = out.replace(/[ \t]{2,}/g, " ").trim();

  // 3. Guard against bare punctuation / lone sokuon lines (e.g. `……っ`, `……！`, `…………っ！！`).
  const withoutEmojis = out.replace(CURATED_EMOJI_RE, "");
  const residual = withoutEmojis.replace(NON_VERBAL_STRIP_RE, "");
  if (!residual) {
    return pickNonVerbalCue(out, caption, emotion);
  }

  return out;
};

/**
 * Clamp Irodori delivery speed to safe bounds:
 * - normal: [0.92, 1.08]
 * - specialScene: [0.85, 1.18]
 */
export const clampIrodoriSpeed = (speed, { specialScene = false } = {}) => {
  const n = Number(speed);
  if (!Number.isFinite(n)) return undefined;
  const min = specialScene ? IRODORI_SPECIAL_SPEED_MIN : IRODORI_NORMAL_SPEED_MIN;
  const max = specialScene ? IRODORI_SPECIAL_SPEED_MAX : IRODORI_NORMAL_SPEED_MAX;
  return Math.round(Math.max(min, Math.min(max, n)) * 1000) / 1000;
};

const SPECIAL_INTENSITY_RE = /泣|涙|叫|悲鳴|嗚咽|震え|囁|ささや|崩|絶望|怒鳴|激|必死|限界|回想|cry|shout|whisper|scream|breakdown/iu;

/**
 * Deterministically cap `specialScene: true` across an array of speaking items/beats so at most
 * `maxRatio` (default 15%) of dialogue lines unlock special-scene timbre/ref overrides.
 * For very short fixtures (< 7 lines), allows at most 1 specialScene line so single-climax tests work.
 * Mutates items in place (setting demoted items' `specialScene = false` and re-clamping `ttsSpeed`)
 * and returns `{ kept, demoted, maxAllowed }`.
 */
export const capSpecialScenes = (items, { maxRatio = IRODORI_SPECIAL_SCENE_MAX_RATIO } = {}) => {
  if (!Array.isArray(items) || !items.length) return { kept: 0, demoted: 0, maxAllowed: 0 };
  const maxAllowed = items.length >= 7
    ? Math.floor(items.length * maxRatio)
    : Math.min(1, items.length);
  const flagged = [];
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item && item.specialScene === true) flagged.push({ item, index: i });
  }
  if (flagged.length <= maxAllowed) {
    return { kept: flagged.length, demoted: 0, maxAllowed };
  }

  const score = ({ item, index }) => {
    let s = 0;
    const text = String(item.text || item.ttsText || "");
    const hint = `${item.ttsCaption || ""} ${item.emotion || ""}`;
    if (/[!！]{2,}/.test(text)) s += 40;
    else if (/[!！]/.test(text)) s += 20;
    if (SPECIAL_INTENSITY_RE.test(hint)) s += 35;
    // Slight preference for later beats (narrative climax) to break ties deterministically.
    s += (index / Math.max(1, items.length)) * 10;
    return s;
  };

  const ranked = [...flagged].sort((a, b) => score(b) - score(a) || a.index - b.index);
  const keepSet = new Set(ranked.slice(0, maxAllowed).map((entry) => entry.index));
  let demoted = 0;
  for (const { item, index } of flagged) {
    if (keepSet.has(index)) continue;
    item.specialScene = false;
    if (typeof item.ttsSpeed === "number") {
      item.ttsSpeed = clampIrodoriSpeed(item.ttsSpeed, { specialScene: false });
    }
    demoted++;
  }
  return { kept: keepSet.size, demoted, maxAllowed };
};
