// Local BanG Dream! Our Notes canon corpus loader (strictly `domain: "ournotes"` ONLY):
//   - Official episodes (`output/_official-sample/*/episode.json`, `cache/official-bench/`, extra `localDirs`)
//   - Site story manifests (`resources/site/stories/*.json` -> safely resolves `files["episode.json"].asset` + `stories.json` titles)
//   - Both dialogue/plot sliding windows (`dialogue_voice` / `canon_story`) AND official directing/acting precedents (`directing_precedent`)
//   - Story-relevant persona lore/memory/relationship chunks (`worldview_lore`, skipping chatbot security/protocol boilerplate)
//   - Optional Ournotes `.jsonl` / `.jsonl.br` corpora (native `node:zlib` brotli), rejecting any foreign-domain data
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { isExcludedPersonaPath } from "../ai/personaParser.js";
import { CLOUD_CHARACTER_BANDS, CLOUD_CHARACTER_NAMES } from "../story/cloud-dictionaries.js";
import { RAG_DOMAIN } from "./vectorIndex.js";

// Cross-lingual CN / JP / romaji canonical entity registry for BanG Dream! Our Notes.
// Enables Chinese prompts to recall Japanese bdon.moe scripts and normalizes aliases across BM25 & char affinity.
const OURNOTES_CHAR_ENTITIES = [
  // MyGO!!!!!
  { key: "tomori", band: "MyGO!!!!!", aliases: ["高松灯", "高松燈", "小灯", "灯ちゃん", "ともり", "tomori"], jpBridge: "高松燈 燈" },
  { key: "anon", band: "MyGO!!!!!", aliases: ["千早爱音", "千早愛音", "爱音", "愛音", "あのん", "anon"], jpBridge: "千早愛音 愛音" },
  { key: "soyo", band: "MyGO!!!!!", aliases: ["长崎素世", "长崎爽世", "長崎そよ", "素世", "爽世", "そよ", "soyo"], jpBridge: "長崎そよ そよ" },
  { key: "taki", band: "MyGO!!!!!", aliases: ["椎名立希", "立希", "りっきー", "たき", "taki"], jpBridge: "椎名立希 立希" },
  { key: "rana", band: "MyGO!!!!!", aliases: ["要乐奈", "要楽奈", "乐奈", "楽奈", "らーな", "rana"], jpBridge: "要楽奈 楽奈" },
  // Ave Mujica
  { key: "sakiko", band: "Ave Mujica", aliases: ["丰川祥子", "豊川祥子", "祥子", "小祥", "白祥", "黑祥", "大祥", "さきこ", "sakiko", "oblivionis"], jpBridge: "豊川祥子 祥子" },
  { key: "mutsumi", band: "Ave Mujica", aliases: ["若叶睦", "若葉睦", "小睦", "睦头人", "むつみ", "mutsumi"], jpBridge: "若葉睦 睦" },
  { key: "sub_mortis", band: "Ave Mujica", aliases: ["墨提斯", "モーティス", "mortis", "sub_mortis"], jpBridge: "モーティス" },
  { key: "uika", band: "Ave Mujica", aliases: ["三角初华", "三角初華", "三角初音", "初华", "初華", "初音", "ういか", "uika", "doloris"], jpBridge: "三角初華 初華" },
  { key: "umiri", band: "Ave Mujica", aliases: ["八幡海铃", "八幡海鈴", "海铃", "海鈴", "うみり", "umiri", "timoris"], jpBridge: "八幡海鈴 海鈴" },
  { key: "nyamu", band: "Ave Mujica", aliases: ["祐天寺若麦", "祐天寺にゃむ", "若麦", "喵梦", "にゃむち", "にゃむ", "nyamu", "amoris"], jpBridge: "祐天寺にゃむ にゃむ" },
  // 梦限大 (Yumemita)
  { key: "arale", band: "梦限大", aliases: ["仲町阿拉蕾", "仲町あられ", "阿拉蕾", "あられ", "arale"], jpBridge: "仲町あられ あられ" },
  { key: "yuno", band: "梦限大", aliases: ["千石由乃", "千石ユノ", "由乃", "ユノ", "yuno"], jpBridge: "千石ユノ ユノ" },
  { key: "nonoka", band: "梦限大", aliases: ["宫永野乃花", "宮永ののか", "野乃花", "小野乃", "ののか", "nonoka"], jpBridge: "宮永ののか ののか" },
  { key: "ritsu", band: "梦限大", aliases: ["峰月律", "小律", "律ちゃん", "りつ", "ritsu"], jpBridge: "峰月律" },
  { key: "miyako", band: "梦限大", aliases: ["藤都子", "都子", "富士见夜子", "夜子老师", "みやこ", "miyako"], jpBridge: "藤都子 みやこ" },
  { key: "sub_viola", band: "梦限大", aliases: ["薇欧拉", "ヴィオラ", "viola", "sub_viola"], jpBridge: "ヴィオラ" },
  // 茉团 (Ikka Dumb Rock!)
  { key: "natsume", band: "茉团", aliases: ["伊泽枣", "伊澤棗", "小枣", "なつめ", "natsume"], jpBridge: "伊澤棗" },
  { key: "nagi", band: "茉团", aliases: ["琴平凪", "小凪", "なぎ", "nagi"], jpBridge: "琴平凪" },
  { key: "hotaru", band: "茉团", aliases: ["汐见萤", "汐見蛍", "小萤", "ほたる", "hotaru"], jpBridge: "汐見蛍" },
  { key: "houka", band: "茉团", aliases: ["和泉朋花", "朋花", "ほうか", "houka"], jpBridge: "和泉朋花" },
  { key: "mahoro", band: "茉团", aliases: ["滨崎茉幌", "浜崎茉幌", "茉幌", "まほろ", "mahoro"], jpBridge: "浜崎茉幌" },
  { key: "sub_kanata", band: "茉团", aliases: ["泽海奏多", "澤海奏多", "奏多", "かなた", "kanata", "sub_kanata"], jpBridge: "澤海奏多" },
  // 家团 (millsage)
  { key: "shizuku", band: "家团", aliases: ["四宫宁月", "四ノ宮寧月", "宁月", "寧月", "しずく", "shizuku"], jpBridge: "四ノ宮寧月" },
  { key: "chieri", band: "家团", aliases: ["梅里千樱梨", "梅里千桜梨", "千樱梨", "千桜梨", "ちえり", "chieri"], jpBridge: "梅里千桜梨" },
  { key: "yomogi", band: "家团", aliases: ["矢仓蓬咲", "矢倉蓬咲", "蓬咲", "よもぎ", "yomogi"], jpBridge: "矢倉蓬咲" },
  { key: "raika", band: "家团", aliases: ["须贺蕾叶", "須賀蕾葉", "蕾叶", "蕾葉", "らいか", "raika"], jpBridge: "須賀蕾葉" },
  { key: "miku", band: "家团", aliases: ["马桥心玖", "馬橋心玖", "心玖", "みく", "miku"], jpBridge: "馬橋心玖" },
];

const OURNOTES_BAND_ENTITIES = [
  { label: "MyGO!!!!!", token: "band:mygo", aliases: ["mygo", "mygo!!!!!", "迷子", "鸡狗"], jpBridge: "MyGO!!!!!" },
  { label: "Ave Mujica", token: "band:avemujica", aliases: ["ave mujica", "avemujica", "母鸡卡", "mujica", "crychic"], jpBridge: "Ave Mujica" },
  { label: "梦限大", token: "band:yumemita", aliases: ["梦限大", "夢限大", "mewtype", "yumemita", "ゆめみた"], jpBridge: "夢限大みゅーたいぷ" },
  { label: "茉团", token: "band:ikkadumbrock", aliases: ["茉团", "一家dumb rock", "ikka dumb rock", "dumb rock"], jpBridge: "一家Dumb Rock!" },
  { label: "家团", token: "band:millsage", aliases: ["家团", "millsage", "ミルサージュ"], jpBridge: "millsage" },
];

const OURNOTES_TOPIC_ENTITIES = [
  { token: "kw:rehearsal", aliases: ["排练", "合奏", "练习", "スタジオ", "練習", "リハ"], jpBridge: "練習 スタジオ" },
  { token: "kw:live", aliases: ["演唱会", "演出", "live", "ライブ", "舞台", "ステージ"], jpBridge: "ライブ ステージ" },
  { token: "kw:compose", aliases: ["作曲", "编曲", "写词", "作词", "歌词", "楽譜", "曲作り"], jpBridge: "作曲 歌詞" },
  { token: "kw:school", aliases: ["羽丘", "月之森", "花咲川", "教室", "天台", "学校", "羽丘女子"], jpBridge: "羽丘 教室" },
  { token: "kw:ring", aliases: ["ring", "livehouse", "咖啡", "カフェ", "乐器"], jpBridge: "RiNG ライブハウス" },
];

export const resolveBandLabel = (hint) => {
  const raw = String(hint || "").trim();
  if (!raw) return "";
  const lower = raw.toLowerCase();
  for (const b of OURNOTES_BAND_ENTITIES) {
    if (b.label.toLowerCase() === lower || b.aliases.some((a) => lower.includes(a))) {
      return b.label;
    }
  }
  const fromChar = CLOUD_CHARACTER_BANDS[lower];
  return fromChar || "";
};

export const resolveCharKeysFromHint = (hint) => {
  const raw = String(hint || "").trim();
  if (!raw) return [];
  const lower = raw.toLowerCase();
  const keys = [];
  for (const ent of OURNOTES_CHAR_ENTITIES) {
    if (
      ent.key === lower ||
      ent.aliases.some((a) => {
        const al = a.toLowerCase();
        return al.length >= 2 && lower.includes(al);
      })
    ) {
      keys.push(ent.key);
    }
  }
  return keys;
};

export const extractCanonicalEntityTokens = (text) => {
  const raw = String(text || "");
  if (!raw) return { tokens: [], charKeys: [], bandKeys: [], bridgeTerms: [] };
  const lower = raw.toLowerCase();
  const tokens = [];
  const charKeys = [];
  const bandKeys = [];
  const bridgeTerms = [];
  const seenTok = new Set();
  const seenBridge = new Set();

  const addTok = (t) => {
    if (!seenTok.has(t)) {
      seenTok.add(t);
      tokens.push(t);
    }
  };
  const addBridge = (b) => {
    for (const part of String(b || "").split(/\s+/).filter(Boolean)) {
      if (!seenBridge.has(part)) {
        seenBridge.add(part);
        bridgeTerms.push(part);
      }
    }
  };

  for (const ent of OURNOTES_CHAR_ENTITIES) {
    const matched = ent.aliases.some((a) => {
      const al = a.toLowerCase();
      if (/^[a-z0-9_]+$/.test(al)) {
        const re = new RegExp(`(?:^|[^a-z0-9_])${al.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:$|[^a-z0-9_])`);
        return re.test(lower);
      }
      return al.length >= 2 && lower.includes(al);
    });
    if (matched) {
      charKeys.push(ent.key);
      addTok(`char:${ent.key}`);
      addBridge(ent.jpBridge);
    }
  }

  for (const b of OURNOTES_BAND_ENTITIES) {
    if (b.aliases.some((a) => lower.includes(a))) {
      bandKeys.push(b.label);
      addTok(b.token);
      addBridge(b.jpBridge);
    }
  }

  for (const t of OURNOTES_TOPIC_ENTITIES) {
    if (t.aliases.some((a) => lower.includes(a))) {
      addTok(t.token);
      addBridge(t.jpBridge);
    }
  }

  return { tokens, charKeys, bandKeys, bridgeTerms };
};

const detectChunkLang = (text) => {
  const s = String(text || "");
  const kanaCount = (s.match(/[\u3040-\u30ff]/g) || []).length;
  return kanaCount >= 6 ? "jp" : "cn";
};

const inferChunkUnit = (charKeys, text) => {
  const counts = new Map();
  for (const k of charKeys || []) {
    const band = CLOUD_CHARACTER_BANDS[k];
    if (band) counts.set(band, (counts.get(band) || 0) + 1);
  }
  if (counts.size > 0) {
    return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
  }
  return resolveBandLabel(text);
};

const extractEpisodeNumber = (storyId, ep, episode) => {
  const raw = episode?.advId ?? episode?.master?._id ?? (ep || storyId);
  const m = /(\d{1,6})/.exec(String(raw ?? ""));
  return m ? Number(m[1]) : undefined;
};

export const WINDOW_LINES = 8;
export const WINDOW_STRIDE = 6;
export const DIRECTING_WINDOW_LINES = 6;
export const DIRECTING_WINDOW_STRIDE = 5;

const FOREIGN_PATH_RE = /(?:pjsk\.moe|sekai-story-search|unitstory|cn_actionsets|cn_events|cn_stories|jp_new_stories|[\\/]pjsk(?:[\\/]|$))/i;

const sha256Hex = (s) => crypto.createHash("sha256").update(String(s || "")).digest("hex");
export const hashChunkText = (text) => sha256Hex(text).slice(0, 32);

const stripRichTags = (value) =>
  String(value || "")
    .replace(/<[^>]+>/g, "")
    .replace(/\r\n?/g, "\n")
    .replace(/\n+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

const LANG_FIELD_ORDER = {
  "zh-hans": ["simplifiedChinese", "zh-Hans", "traditionalChinese", "zh-Hant", "japanese", "ja", "english", "en", "korean", "ko"],
  "zh-hant": ["traditionalChinese", "zh-Hant", "simplifiedChinese", "zh-Hans", "japanese", "ja", "english", "en", "korean", "ko"],
  zh: ["simplifiedChinese", "zh-Hans", "traditionalChinese", "zh-Hant", "japanese", "ja", "english", "en", "korean", "ko"],
  ja: ["japanese", "ja", "simplifiedChinese", "zh-Hans", "traditionalChinese", "zh-Hant", "english", "en", "korean", "ko"],
  en: ["english", "en", "japanese", "ja", "simplifiedChinese", "zh-Hans", "traditionalChinese", "zh-Hant", "korean", "ko"],
  ko: ["korean", "ko", "japanese", "ja", "simplifiedChinese", "zh-Hans", "traditionalChinese", "zh-Hant", "english", "en"],
};

export const pickLocalizedText = (entry, language = "zh-Hans") => {
  if (!entry) return "";
  if (typeof entry === "string") return stripRichTags(entry);
  if (typeof entry !== "object" || Array.isArray(entry)) return "";
  const order = LANG_FIELD_ORDER[String(language || "zh-Hans").toLowerCase()] || LANG_FIELD_ORDER["zh-hans"];
  for (const key of order) {
    if (typeof entry[key] === "string" && entry[key].trim()) return stripRichTags(entry[key]);
  }
  for (const value of Object.values(entry)) {
    if (typeof value === "string" && value.trim()) return stripRichTags(value);
  }
  return "";
};

const pickJapaneseField = (entry) => {
  if (!entry || typeof entry !== "object") return "";
  const raw = typeof entry.japanese === "string" ? entry.japanese : (typeof entry.ja === "string" ? entry.ja : "");
  return raw.trim() ? stripRichTags(raw) : "";
};

const uniqueStrings = (list) => [...new Set((list || []).map((x) => String(x || "").trim()).filter(Boolean))];

export const isForeignDomainPath = (filePath) => FOREIGN_PATH_RE.test(String(filePath || ""));

export const isForeignDomainObject = (obj) => {
  if (!obj || typeof obj !== "object") return false;
  if (typeof obj.domain === "string" && obj.domain.trim() && obj.domain.trim().toLowerCase() !== RAG_DOMAIN) {
    return true;
  }
  // Reject non-Ournotes story schemas that carry `Snippets` + `TalkData` arrays.
  if (Array.isArray(obj.Snippets) && Array.isArray(obj.TalkData)) return true;
  return false;
};

const resolveSpeakerName = (rawName, personas = [], textTable = null, targetTextIds = null, language = "zh-Hans") => {
  const clean = stripRichTags(rawName);
  if (!clean || clean === "speaker") return { name: clean || "旁白", key: "" };
  const lower = clean.toLowerCase();
  if (CLOUD_CHARACTER_NAMES[lower]) {
    return { name: CLOUD_CHARACTER_NAMES[lower], key: lower };
  }
  const hit = (personas || []).find((p) =>
    p.name === clean || (Array.isArray(p.aliases) && p.aliases.some((a) => String(a).toLowerCase() === lower)));
  if (hit) return { name: hit.name, key: lower !== hit.name.toLowerCase() ? lower : "" };
  if (textTable && Array.isArray(targetTextIds) && targetTextIds.length) {
    const localized = targetTextIds.map((id) => pickLocalizedText(textTable[id], language)).filter(Boolean).join(" & ");
    if (localized) return { name: localized, key: /^[a-z0-9_]+$/i.test(clean) ? lower : "" };
  }
  return { name: clean, key: /^[a-z0-9_]+$/i.test(clean) ? lower : "" };
};

const resolveEpisodeTitle = (episode, story, language, titleMap = null) => {
  const explicit = pickLocalizedText(story, language);
  if (explicit) return explicit;
  const fromEpTitle = pickLocalizedText(episode?.title, language);
  if (fromEpTitle) return fromEpTitle;
  const advId = episode?.advId ?? episode?.master?._id;
  if (advId != null && titleMap?.has(String(advId))) {
    const fromIndex = pickLocalizedText(titleMap.get(String(advId)), language);
    if (fromIndex) return fromIndex;
  }
  const titleId = episode?.master?._titleTextId;
  if (titleId && episode?.text?.[titleId]) {
    const fromText = pickLocalizedText(episode.text[titleId], language);
    if (fromText) return fromText;
  }
  return "";
};

/**
 * Chunk an Ournotes `episode.json` object into 8-line sliding windows (stride 6).
 * Supports both inline `cmd.lines` (real `bdon.moe` JSONs) and `episode.text[cmd.AdvTextID]`.
 */
export const chunkEpisodeJson = (
  episode,
  { storyId = "", story = "", ep = "", scenarioId = "", language = "zh-Hans", personas = [] } = {},
) => {
  if (!episode || typeof episode !== "object" || isForeignDomainObject(episode)) return [];
  const commands = Array.isArray(episode.commands) ? episode.commands : [];
  const textTable = (episode.text && typeof episode.text === "object")
    ? episode.text
    : (episode.lines && typeof episode.lines === "object" ? episode.lines : {});
  if (!commands.length) return [];

  let currentLocation = "";
  let currentStage = "";
  const rows = [];
  for (const cmd of commands) {
    if (!cmd || typeof cmd !== "object") continue;
    const type = String(cmd.cmd || cmd.CommandName || "");
    if (type === "Stage") {
      const st = String(cmd.TargetAssetName || "").split("/").pop();
      if (st) currentStage = st;
      continue;
    }
    if (type === "Location") {
      const loc = pickLocalizedText(cmd.lines || textTable[cmd.AdvTextID], language);
      if (loc) currentLocation = loc;
      continue;
    }
    if (type !== "Talk") continue;
    const body = pickLocalizedText(cmd.lines || textTable[cmd.AdvTextID], language);
    if (!body) continue;
    const rawSpeaker = cmd.TargetName || cmd.SpeakerName || cmd.CharacterName || "";
    const resolved = resolveSpeakerName(rawSpeaker, personas, textTable, cmd.TargetTextIDs, language);
    const speaker = resolved.name || "旁白";
    const jpBody = pickJapaneseField(cmd.lines || textTable[cmd.AdvTextID]);
    rows.push({ speaker, speakerKey: resolved.key, body, jpBody, location: currentLocation, stageId: currentStage });
  }
  if (!rows.length) return [];

  const sid = scenarioId || storyId || "episode";
  const resolvedStory = resolveEpisodeTitle(episode, story, language);
  const label = resolvedStory || currentLocation || sid;
  const chunks = [];
  for (let start = 0; start < rows.length; start += WINDOW_STRIDE) {
    const slice = rows.slice(start, start + WINDOW_LINES);
    if (!slice.length) break;
    const chars = uniqueStrings(slice.map((r) => r.speaker).filter((s) => s !== "旁白" && s !== "speaker"));
    const charKeys = uniqueStrings(slice.map((r) => r.speakerKey));
    const sliceLoc = uniqueStrings(slice.map((r) => r.location))[0] || "";
    const sliceStage = uniqueStrings(slice.map((r) => r.stageId))[0] || "";
    const stageTag = sliceLoc
      ? (sliceStage ? `地点: ${sliceLoc} (${sliceStage})` : `地点: ${sliceLoc}`)
      : (sliceStage ? `舞台: ${sliceStage}` : "");
    const header = `[${label}${stageTag ? ` | ${stageTag}` : ""}${chars.length ? ` | ${chars.join(", ")}` : ""}]`;
    const bodyLines = slice.map((r) => `${r.speaker}: ${r.body}`);
    const text = `${header}\n${bodyLines.join("\n")}`;
    const jpLines = slice.filter((r) => r.jpBody).map((r) => `${r.speaker}: ${r.jpBody}`);
    const jpText = jpLines.length ? `${header}\n${jpLines.join("\n")}` : "";
    const lineStart = start;
    const lineEnd = start + slice.length - 1;
    const resolvedKeys = uniqueStrings([
      ...charKeys,
      ...chars.flatMap((c) => resolveCharKeysFromHint(c)),
    ]);
    const unit = inferChunkUnit(resolvedKeys, `${label} ${text}`);
    const lang = detectChunkLang(text);
    const eventNum = extractEpisodeNumber(storyId || sid, ep, episode);
    chunks.push({
      id: `${sid}:${lineStart}-${lineEnd}`,
      domain: RAG_DOMAIN,
      chunkHash: hashChunkText(text),
      sourceKind: chars.length >= 2 ? "dialogue_voice" : "canon_story",
      storyId: storyId || sid,
      story: label,
      ep: String(ep || ""),
      ...(resolvedStory ? { epTitle: resolvedStory } : {}),
      scenarioId: sid,
      type: "episode",
      ...(unit ? { unit } : {}),
      ...(eventNum !== undefined ? { eventNum } : {}),
      lang,
      chars,
      ...(resolvedKeys.length ? { charKeys: resolvedKeys } : {}),
      ...(sliceLoc ? { location: sliceLoc } : {}),
      ...(sliceStage ? { stageId: sliceStage } : {}),
      lineStart,
      lineEnd,
      text,
      ...(jpText ? { jpText } : {}),
    });
    if (start + WINDOW_LINES >= rows.length) break;
  }
  return chunks;
};

const POS_LABEL = { 1: "far-left", 3: "left", 5: "center", 7: "right", 9: "far-right" };
const CAM_LABEL = { 0: "full", 1: "near", 2: "middle", 3: "far", 4: "close", 5: "very-close", 6: "macro" };
const DIRECTING_CMDS = new Set([
  "Stage", "Bgm", "In", "Out", "Focus", "Zoom", "Pedestal", "PanV2", "Track", "DoF",
  "LookTarget", "Look", "Motion", "Expression", "Se", "FadeOut", "FadeIn", "Angle",
  "Shake", "CameraShake", "Brightness", "PostEffect", "Frame", "MoveToDirection",
]);

/**
 * Extract official staging, camera, motion, expression, gaze, and SE/BGM directing precedents
 * from an official `bdon.moe` `episode.json` as searchable `directing_precedent` chunks.
 */
export const chunkEpisodeDirecting = (
  episode,
  { storyId = "", story = "", ep = "", scenarioId = "", language = "zh-Hans", personas = [] } = {},
) => {
  if (!episode || typeof episode !== "object" || isForeignDomainObject(episode)) return [];
  const commands = Array.isArray(episode.commands) ? episode.commands : [];
  if (!commands.some((c) => c && DIRECTING_CMDS.has(c.cmd))) return [];

  const textTable = (episode.text && typeof episode.text === "object")
    ? episode.text
    : (episode.lines && typeof episode.lines === "object" ? episode.lines : {});

  const positions = new Map();
  let currentStage = "";
  let currentLocation = "";
  let currentCam = { dist: "middle", focus: "5" };
  let pendingNotes = [];
  const lastMotionByChar = new Map();
  const beats = [];

  for (const cmd of commands) {
    if (!cmd || typeof cmd !== "object") continue;
    const type = String(cmd.cmd || "");
    if (type === "Stage") {
      currentStage = String(cmd.TargetAssetName || "").split("/").pop() || "";
      pendingNotes.push(`Stage:${currentStage}`);
    } else if (type === "Location") {
      const loc = pickLocalizedText(cmd.lines || textTable[cmd.AdvTextID], language);
      if (loc) { currentLocation = loc; pendingNotes.push(`地点:${loc}`); }
    } else if (type === "Bgm") {
      pendingNotes.push(cmd.BgmID ? `Bgm:${cmd.BgmID}` : "Bgm:stop");
    } else if (type === "In") {
      const who = resolveSpeakerName(cmd.TargetName, personas).name;
      const slot = POS_LABEL[cmd.PositionType] || cmd.PositionType || "center";
      positions.set(String(cmd.TargetName || ""), slot);
      pendingNotes.push(`In:${who}@${slot}`);
    } else if (type === "Out") {
      const who = resolveSpeakerName(cmd.TargetName, personas).name;
      positions.delete(String(cmd.TargetName || ""));
      pendingNotes.push(`Out:${who}`);
    } else if (type === "Focus") {
      const dist = CAM_LABEL[cmd.CameraDistance] || currentCam.dist;
      const foc = POS_LABEL[cmd.PositionType] || String(cmd.PositionType ?? currentCam.focus);
      currentCam = { dist, focus: foc };
      pendingNotes.push(`Cam:${dist}/${foc}`);
    } else if (type === "Zoom" && cmd.Parameter1) {
      pendingNotes.push(`Zoom:${cmd.Parameter1}(${Number(cmd.Duration || 0).toFixed(1)}s)`);
    } else if (type === "Pedestal" && cmd.Parameter1) {
      pendingNotes.push(`Pedestal:${cmd.Parameter1}`);
    } else if (type === "PanV2" && cmd.Parameter1) {
      pendingNotes.push(`Pan:${cmd.Parameter1}`);
    } else if (type === "Track" && cmd.Parameter1 != null) {
      pendingNotes.push(`Track:${cmd.Parameter1}`);
    } else if (type === "DoF" && cmd.Parameter1) {
      pendingNotes.push(`DoF:${cmd.Parameter1}`);
    } else if (type === "Shake" || type === "CameraShake") {
      pendingNotes.push(`${type}:${cmd.Parameter1 || "on"}`);
    } else if (type === "FadeOut" || type === "FadeIn") {
      pendingNotes.push(`${type}(${cmd.Parameter1 || ""})`);
    } else if (type === "Se" && cmd.SeID) {
      pendingNotes.push(`Se:${cmd.SeID}`);
    } else if (type === "LookTarget") {
      const who = resolveSpeakerName(cmd.TargetName, personas).name;
      pendingNotes.push(cmd.Parameter3 === "Stop" ? `LookStop:${who}` : `Look:${who}->${POS_LABEL[cmd.PositionType] || cmd.PositionType}`);
    } else if (type === "Motion" || type === "Expression") {
      const key = String(cmd.TargetName || "");
      const mtn = cmd.MotionName || "";
      const exp = cmd.ExpressionName || "";
      lastMotionByChar.set(key, [mtn, exp].filter(Boolean).join("+"));
    } else if (type === "Talk") {
      const body = pickLocalizedText(cmd.lines || textTable[cmd.AdvTextID], language);
      const rawSpeaker = cmd.TargetName || cmd.SpeakerName || "";
      const resolved = resolveSpeakerName(rawSpeaker, personas, textTable, cmd.TargetTextIDs, language);
      const acting = lastMotionByChar.get(String(rawSpeaker || "")) || "";
      lastMotionByChar.delete(String(rawSpeaker || ""));
      const slot = positions.get(String(rawSpeaker || "")) || "";
      const cues = [...pendingNotes];
      pendingNotes = [];
      if (!body && !cues.length && !acting) continue;
      beats.push({
        speaker: body ? resolved.name : "静默",
        speakerKey: resolved.key,
        slot,
        acting,
        cues,
        body: body ? body.slice(0, 60) : "(停顿/留白)",
      });
    }
  }
  if (beats.length < 3) return [];

  const sid = scenarioId || storyId || "episode";
  const resolvedStory = resolveEpisodeTitle(episode, story, language);
  const label = resolvedStory || currentLocation || sid;
  const chunks = [];
  for (let start = 0; start < beats.length; start += DIRECTING_WINDOW_STRIDE) {
    const slice = beats.slice(start, start + DIRECTING_WINDOW_LINES);
    if (slice.length < 2) break;
    const chars = uniqueStrings(slice.map((b) => b.speaker).filter((s) => s !== "旁白" && s !== "静默" && s !== "speaker"));
    const charKeys = uniqueStrings(slice.map((b) => b.speakerKey));
    const stageLoc = currentLocation ? `${currentLocation}${currentStage ? ` (${currentStage})` : ""}` : currentStage;
    const header = `[演出范例 · ${label}${stageLoc ? ` @ ${stageLoc}` : ""}${chars.length ? ` | ${chars.join(", ")}` : ""}]`;
    const lines = slice.map((b) => {
      const tag = [b.slot, b.acting, ...b.cues].filter(Boolean).join(" | ");
      return `• ${b.speaker}${tag ? ` [${tag}]` : ""}: ${b.body}`;
    });
    const text = `${header}\n${lines.join("\n")}`;
    const lineStart = start;
    const lineEnd = start + slice.length - 1;
    const resolvedKeys = uniqueStrings([
      ...charKeys,
      ...chars.flatMap((c) => resolveCharKeysFromHint(c)),
    ]);
    const unit = inferChunkUnit(resolvedKeys, `${label} ${text}`);
    const eventNum = extractEpisodeNumber(storyId || sid, ep, episode);
    chunks.push({
      id: `${sid}:dir:${lineStart}-${lineEnd}`,
      domain: RAG_DOMAIN,
      chunkHash: hashChunkText(text),
      sourceKind: "directing_precedent",
      storyId: storyId || sid,
      story: `${label}（演出范例）`,
      ep: String(ep || ""),
      ...(resolvedStory ? { epTitle: resolvedStory } : {}),
      scenarioId: `${sid}:dir`,
      type: "directing",
      ...(unit ? { unit } : {}),
      ...(eventNum !== undefined ? { eventNum } : {}),
      lang: detectChunkLang(text),
      chars,
      ...(resolvedKeys.length ? { charKeys: resolvedKeys } : {}),
      lineStart,
      lineEnd,
      text,
    });
    if (start + DIRECTING_WINDOW_LINES >= beats.length) break;
  }
  return chunks;
};

const SKIP_PERSONA_RAG_HEADINGS = /(?:安全与防御协议|身份防御|注入防御|交互协议|格式限制)/;
const CHATBOT_NOISE_RAG_LINE_RE =
  /^\s*-\s*(?:(?:格式限制|禁止换行|长度限制|长度控制|隐私保护|等待启动|向真人学习|有来有回|禁止CP话题|打字聊天感)[：:]|IF\s+(?:收到(?:类似)?图片|用户输入乱码|消息顺序混乱|遇到(?:类似)?好友验证|对方(?:明显在)?故意惹|对方死缠烂打|收到土味情话))/i;

const cleanPersonaSectionForRag = (content) =>
  String(content || "")
    .split("\n")
    .filter((line) => !CHATBOT_NOISE_RAG_LINE_RE.test(line))
    .join("\n")
    .replace(/严禁在输出中使用任何形式的换行[^。\n]*。?/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

/**
 * Chunk a persona / worldview markdown file by story-relevant headings into searchable `worldview_lore` chunks.
 * Skips chatbot security/injection/formatting sections so RAG never pollutes story prompts with AI-defense rules.
 */
export const chunkPersonaMarkdown = (persona, { maxChunkChars = 650 } = {}) => {
  const name = String(persona?.name || "").trim();
  const prompt = String(persona?.prompt || "").replace(/\r\n?/g, "\n").trim();
  if (!name || !prompt || isExcludedPersonaPath(persona?.source || "")) return [];
  const chars = uniqueStrings([name, ...(Array.isArray(persona.aliases) ? persona.aliases : [])]);
  const charKeys = uniqueStrings(chars.flatMap((c) => resolveCharKeysFromHint(c)));
  const unit = inferChunkUnit(charKeys, `${persona?.group || ""} ${name}`);
  const rawSections = prompt.split(/\n(?=#{1,3}\s+)/);
  const chunks = [];
  let seq = 0;

  for (const rawSection of rawSections) {
    const trimmed = rawSection.trim();
    if (!trimmed) continue;
    const lines = trimmed.split("\n");
    const heading = /^#{1,3}\s+/.test(lines[0]) ? lines[0].replace(/^#{1,3}\s+/, "").trim() : "设定";
    if (SKIP_PERSONA_RAG_HEADINGS.test(heading)) continue;
    const rawContent = /^#{1,3}\s+/.test(lines[0]) ? lines.slice(1).join("\n").trim() : trimmed;
    const content = cleanPersonaSectionForRag(rawContent);
    if (!content) continue;

    const paras = content.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    let buf = "";
    const flush = () => {
      if (!buf) return;
      const text = `[${name} · ${heading}]\n${buf}`;
      chunks.push({
        id: `persona:${name}:${seq}`,
        domain: RAG_DOMAIN,
        chunkHash: hashChunkText(text),
        sourceKind: "worldview_lore",
        storyId: `persona:${name}`,
        story: `${name}（${heading}）`,
        ep: "",
        scenarioId: `persona:${name}`,
        type: "persona",
        ...(unit ? { unit } : {}),
        lang: "cn",
        chars,
        ...(charKeys.length ? { charKeys } : {}),
        lineStart: seq,
        lineEnd: seq,
        text,
      });
      seq++;
      buf = "";
    };

    for (const para of paras) {
      if (buf && buf.length + para.length + 2 > maxChunkChars) flush();
      buf = buf ? `${buf}\n\n${para}` : para;
      if (buf.length >= maxChunkChars) flush();
    }
    flush();
  }
  return chunks;
};

/**
 * Load an Ournotes `.jsonl` or `.jsonl.br` corpus file, rejecting foreign-domain files/records.
 */
export const loadJsonlCorpusFile = (filePath) => {
  if (isForeignDomainPath(filePath)) return [];
  const rawBuf = fs.readFileSync(filePath);
  const utf8 = filePath.endsWith(".br")
    ? zlib.brotliDecompressSync(rawBuf).toString("utf8")
    : rawBuf.toString("utf8");
  const chunks = [];
  const lines = utf8.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    if (isForeignDomainObject(obj)) continue;
    const text = String(obj.text || "").trim();
    if (!text) continue;
    const chars = uniqueStrings(Array.isArray(obj.chars) ? obj.chars : []);
    const type = String(obj.type || "episode");
    const sourceKind = obj.sourceKind
      || (type === "directing" ? "directing_precedent"
        : (type === "talk" || type === "self" ? "dialogue_voice" : "canon_story"));
    const storyLabel = pickLocalizedText(obj.story || obj.title, "zh-Hans");
    const epTitle = pickLocalizedText(obj.epTitle || obj.ep_title, "zh-Hans");
    const storyId = String(obj.storyId || obj.story_id || obj.scenarioId || obj.scenario_id || path.basename(filePath));
    const scenarioId = String(obj.scenarioId || obj.scenario_id || obj.storyId || obj.story_id || path.basename(filePath));
    const epStr = String(obj.ep || "");
    const resolvedKeys = uniqueStrings([
      ...(Array.isArray(obj.charKeys) ? obj.charKeys : []),
      ...chars.flatMap((c) => resolveCharKeysFromHint(c)),
      ...extractCanonicalEntityTokens(`${storyLabel} ${text.slice(0, 240)}`).charKeys,
    ]);
    const unit = resolveBandLabel(obj.unit || obj.band) || inferChunkUnit(resolvedKeys, `${storyLabel} ${text.slice(0, 240)}`);
    const rawEventNum = Number(obj.eventNum ?? obj.event_num);
    const eventNum = Number.isFinite(rawEventNum) && rawEventNum > 0
      ? rawEventNum
      : extractEpisodeNumber(storyId, epStr, null);
    const lang = typeof obj.lang === "string" && obj.lang.trim() ? obj.lang.trim() : detectChunkLang(text);
    chunks.push({
      id: String(obj.id || `${path.basename(filePath)}:${i}`),
      domain: RAG_DOMAIN,
      chunkHash: String(obj.chunkHash || obj.chunk_hash || hashChunkText(text)),
      sourceKind,
      storyId,
      story: storyLabel,
      ep: epStr,
      ...(epTitle ? { epTitle } : {}),
      scenarioId,
      type,
      ...(unit ? { unit } : {}),
      ...(eventNum !== undefined ? { eventNum } : {}),
      lang,
      chars,
      ...(resolvedKeys.length ? { charKeys: resolvedKeys } : {}),
      lineStart: Number.isFinite(Number(obj.lineStart ?? obj.line_start)) ? Number(obj.lineStart ?? obj.line_start) : i,
      lineEnd: Number.isFinite(Number(obj.lineEnd ?? obj.line_end)) ? Number(obj.lineEnd ?? obj.line_end) : i,
      text,
      ...(typeof obj.jpText === "string" && obj.jpText.trim() ? { jpText: obj.jpText.trim() } : {}),
    });
  }
  return chunks;
};

const safeReadJson = (filePath) => {
  try {
    const raw = fs.readFileSync(filePath);
    if (filePath.endsWith(".br")) return JSON.parse(zlib.brotliDecompressSync(raw).toString("utf8"));
    if (filePath.endsWith(".gz")) return JSON.parse(zlib.gunzipSync(raw).toString("utf8"));
    return JSON.parse(raw.toString("utf8"));
  } catch {
    return null;
  }
};

/**
 * Resolve an Ournotes site story manifest (`{ advId, files: { "episode.json": { asset: "assets/<hash>.json" } } }`)
 * against its site root with strict path containment.
 */
export const resolveSiteManifestEpisode = (manifestData, manifestPath) => {
  const assetRel = manifestData?.files?.["episode.json"]?.asset
    || (typeof manifestData?.episode === "string" ? manifestData.episode : "");
  if (!assetRel || typeof assetRel !== "string") return null;
  const manifestDir = path.dirname(path.resolve(manifestPath));
  // Manifest lives at `<siteRoot>/stories/<id>.json`; try `<siteRoot>` then `<manifestDir>`.
  const candidateRoots = [path.dirname(manifestDir), manifestDir];
  for (const root of candidateRoots) {
    const resolvedRoot = path.resolve(root);
    const resolvedAsset = path.resolve(resolvedRoot, assetRel);
    if (resolvedAsset !== resolvedRoot && !resolvedAsset.startsWith(resolvedRoot + path.sep)) continue;
    if (!fs.existsSync(resolvedAsset)) continue;
    const ep = safeReadJson(resolvedAsset);
    if (ep && Array.isArray(ep.commands)) return ep;
  }
  return null;
};

const SKIP_INDEX_JSON_RE = /^(?:stories|models|site|cloud-pool|cues|frames|scene|manifest|report|stats|meta)(?:\.json)?$/i;

const collectEpisodeFilesFromDir = (dir, out, depth = 0, allowNestedJson = false) => {
  if (depth > 3 || !dir || !fs.existsSync(dir)) return;
  if (isForeignDomainPath(dir)) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (isForeignDomainPath(full)) continue;
    if (entry.isDirectory()) {
      collectEpisodeFilesFromDir(full, out, depth + 1, allowNestedJson);
    } else if (entry.isFile()) {
      if (entry.name === "episode.json" || entry.name.endsWith(".jsonl") || entry.name.endsWith(".jsonl.br")) {
        out.push(full);
      } else if (entry.name.endsWith(".json") && (depth === 0 || allowNestedJson) && !SKIP_INDEX_JSON_RE.test(entry.name)) {
        out.push(full);
      }
    }
  }
};

const loadStoriesIndexTitles = (siteRoots) => {
  const titleMap = new Map();
  for (const root of siteRoots) {
    if (!root) continue;
    const idxFile = path.join(root, "stories.json");
    if (!fs.existsSync(idxFile)) continue;
    const data = safeReadJson(idxFile);
    for (const s of data?.stories || []) {
      const id = s?.advId ?? s?.id;
      if (id != null && s?.titles) titleMap.set(String(id), s.titles);
    }
  }
  return titleMap;
};

/**
 * Discover and load all configured local Ournotes canon corpora (strictly `domain: "ournotes"`):
 * - `output/_official-sample/<advId>/episode.json`
 * - `resources/site/stories/*.json` (resolves site manifests via `files["episode.json"].asset`)
 * - any `localDirs` (supports `episode.json`, standalone `*.json`, site manifests, `*.jsonl`, `*.jsonl.br`)
 * - full persona/lore markdowns from `personas`
 */
export const loadOurnotesCorpus = ({
  rootDir = "",
  siteDir = "",
  localDirs = [],
  personas = [],
  useSiteStories = true,
  includePersonas = true,
  includeDirecting = true,
  language = "zh-Hans",
  logger = console,
} = {}) => {
  const chunks = [];
  const seenHashes = new Set();
  const pushChunk = (c) => {
    if (!c || !c.text || seenHashes.has(c.chunkHash)) return;
    if (c.domain && c.domain !== RAG_DOMAIN) return;
    seenHashes.add(c.chunkHash);
    chunks.push(c.domain ? c : { ...c, domain: RAG_DOMAIN });
  };

  const siteRoots = [
    siteDir,
    rootDir ? path.join(rootDir, "resources", "site") : "",
    rootDir ? path.join(rootDir, "cache", "official-bench", "site") : "",
  ].filter(Boolean);
  const titleMap = loadStoriesIndexTitles(siteRoots);

  const candidateFiles = [];
  if (useSiteStories) {
    if (rootDir) {
      collectEpisodeFilesFromDir(path.join(rootDir, "output", "_official-sample"), candidateFiles);
      collectEpisodeFilesFromDir(path.join(rootDir, "resources", "site", "stories"), candidateFiles);
      collectEpisodeFilesFromDir(path.join(rootDir, "cache", "official-bench", "corpus"), candidateFiles, 0, true);
    }
    if (siteDir) {
      collectEpisodeFilesFromDir(path.join(siteDir, "stories"), candidateFiles);
    }
  }
  for (const dir of localDirs || []) {
    if (!dir || !fs.existsSync(dir) || isForeignDomainPath(dir)) continue;
    const stat = fs.statSync(dir);
    if (stat.isFile()) candidateFiles.push(dir);
    else collectEpisodeFilesFromDir(dir, candidateFiles, 0, true);
  }

  const seenFiles = new Set();
  for (const filePath of candidateFiles) {
    const abs = path.resolve(filePath);
    if (seenFiles.has(abs) || isForeignDomainPath(abs)) continue;
    seenFiles.add(abs);
    try {
      if (abs.endsWith(".jsonl") || abs.endsWith(".jsonl.br")) {
        for (const c of loadJsonlCorpusFile(abs)) pushChunk(c);
      } else if (abs.endsWith(".json")) {
        const data = safeReadJson(abs);
        if (!data || typeof data !== "object" || isForeignDomainObject(data)) continue;
        const epObj = Array.isArray(data.commands)
          ? data
          : (data.episode && Array.isArray(data.episode.commands)
            ? data.episode
            : resolveSiteManifestEpisode(data, abs));
        if (!epObj || isForeignDomainObject(epObj)) continue;
        const parentName = path.basename(path.dirname(abs));
        const baseName = path.basename(abs, ".json");
        const scenarioId = baseName === "episode" ? parentName : String(data.advId ?? epObj.advId ?? baseName);
        const storyTitle = resolveEpisodeTitle(
          epObj,
          data.title || data.storyTitle || data.titles,
          language,
          titleMap,
        ) || scenarioId;
        const opts = { storyId: scenarioId, story: storyTitle, scenarioId, language, personas };
        for (const c of chunkEpisodeJson(epObj, opts)) pushChunk(c);
        if (includeDirecting) {
          for (const c of chunkEpisodeDirecting(epObj, opts)) pushChunk(c);
        }
      }
    } catch (e) {
      logger?.warn?.(`RAG corpus load skipped ${abs}: ${e.message}`);
    }
  }

  if (includePersonas && Array.isArray(personas)) {
    for (const p of personas) {
      for (const c of chunkPersonaMarkdown(p)) pushChunk(c);
    }
  }

  return chunks;
};

export const computeCorpusFingerprint = (chunks) => {
  const h = crypto.createHash("sha256");
  h.update(`${RAG_DOMAIN}|${chunks.length}`);
  for (const c of chunks) {
    h.update("|");
    h.update(c.chunkHash);
  }
  return h.digest("hex").slice(0, 24);
};
