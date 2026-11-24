// Local canon corpus loader for Ournotes RAG:
//   - Official episodes (`output/_official-sample/*/episode.json`, `resources/site/stories/*.json`, extra `localDirs`)
//   - Full persona / worldview markdown sheets from `story.personaDirs` and inline `story.personas`
//   - Optional `sekai-story-search`-compatible `.jsonl` / `.jsonl.br` corpora (native `node:zlib` brotli)
//
// Dialogue episodes are chunked into 8-line sliding windows (stride 6, 2-line overlap) with deterministic
// `chunkHash = sha256(text).slice(0, 32)` for bit-for-bit incremental SQ8 vector reuse.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";

export const WINDOW_LINES = 8;
export const WINDOW_STRIDE = 6;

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
  "zh-hans": ["simplifiedChinese", "traditionalChinese", "japanese", "english", "korean"],
  "zh-hant": ["traditionalChinese", "simplifiedChinese", "japanese", "english", "korean"],
  zh: ["simplifiedChinese", "traditionalChinese", "japanese", "english", "korean"],
  ja: ["japanese", "simplifiedChinese", "traditionalChinese", "english", "korean"],
  en: ["english", "japanese", "simplifiedChinese", "traditionalChinese", "korean"],
  ko: ["korean", "japanese", "simplifiedChinese", "traditionalChinese", "english"],
};

const pickTextField = (entry, language = "zh-Hans") => {
  if (!entry) return "";
  if (typeof entry === "string") return stripRichTags(entry);
  if (typeof entry !== "object") return "";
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
  return typeof entry.japanese === "string" && entry.japanese.trim() ? stripRichTags(entry.japanese) : "";
};

const uniqueStrings = (list) => [...new Set((list || []).map((x) => String(x || "").trim()).filter(Boolean))];

/**
 * Chunk an Ournotes `episode.json` object into 8-line sliding windows (stride 6).
 */
export const chunkEpisodeJson = (episode, { storyId = "", story = "", ep = "", scenarioId = "", language = "zh-Hans" } = {}) => {
  if (!episode || typeof episode !== "object") return [];
  const commands = Array.isArray(episode.commands) ? episode.commands : [];
  const textTable = (episode.text && typeof episode.text === "object")
    ? episode.text
    : (episode.lines && typeof episode.lines === "object" ? episode.lines : {});
  if (!commands.length) return [];

  let currentLocation = "";
  const rows = [];
  for (const cmd of commands) {
    if (!cmd || typeof cmd !== "object") continue;
    const type = String(cmd.cmd || cmd.CommandName || "");
    if (type === "Location") {
      const loc = pickTextField(textTable[cmd.AdvTextID], language);
      if (loc) currentLocation = loc;
      continue;
    }
    if (type !== "Talk") continue;
    const body = pickTextField(textTable[cmd.AdvTextID], language);
    if (!body) continue;
    const speaker = stripRichTags(cmd.TargetName || cmd.SpeakerName || cmd.CharacterName || "") || "旁白";
    const jpBody = pickJapaneseField(textTable[cmd.AdvTextID]);
    rows.push({ speaker, body, jpBody, location: currentLocation });
  }
  if (!rows.length) return [];

  const sid = scenarioId || storyId || "episode";
  const label = story || currentLocation || sid;
  const chunks = [];
  for (let start = 0; start < rows.length; start += WINDOW_STRIDE) {
    const slice = rows.slice(start, start + WINDOW_LINES);
    if (!slice.length) break;
    const chars = uniqueStrings(slice.map((r) => r.speaker).filter((s) => s !== "旁白"));
    const header = `[${label}${chars.length ? ` | ${chars.join(", ")}` : ""}]`;
    const bodyLines = slice.map((r) => `${r.speaker}: ${r.body}`);
    const text = `${header}\n${bodyLines.join("\n")}`;
    const jpLines = slice.filter((r) => r.jpBody).map((r) => `${r.speaker}: ${r.jpBody}`);
    const jpText = jpLines.length ? `${header}\n${jpLines.join("\n")}` : "";
    const lineStart = start;
    const lineEnd = start + slice.length - 1;
    chunks.push({
      id: `${sid}:${lineStart}-${lineEnd}`,
      chunkHash: hashChunkText(text),
      sourceKind: chars.length >= 2 ? "dialogue_voice" : "canon_story",
      storyId: storyId || sid,
      story: label,
      ep: String(ep || ""),
      scenarioId: sid,
      type: "episode",
      chars,
      lineStart,
      lineEnd,
      text,
      ...(jpText ? { jpText } : {}),
    });
    if (start + WINDOW_LINES >= rows.length) break;
  }
  return chunks;
};

/**
 * Chunk a persona / worldview markdown file by headings into searchable `worldview_lore` chunks.
 */
export const chunkPersonaMarkdown = (persona, { maxChunkChars = 650 } = {}) => {
  const name = String(persona?.name || "").trim();
  const prompt = String(persona?.prompt || "").replace(/\r\n?/g, "\n").trim();
  if (!name || !prompt) return [];
  const chars = uniqueStrings([name, ...(Array.isArray(persona.aliases) ? persona.aliases : [])]);
  const rawSections = prompt.split(/\n(?=#{1,3}\s+)/);
  const chunks = [];
  let seq = 0;

  for (const rawSection of rawSections) {
    const trimmed = rawSection.trim();
    if (!trimmed) continue;
    const lines = trimmed.split("\n");
    const heading = /^#{1,3}\s+/.test(lines[0]) ? lines[0].replace(/^#{1,3}\s+/, "").trim() : "设定";
    const content = /^#{1,3}\s+/.test(lines[0]) ? lines.slice(1).join("\n").trim() : trimmed;
    if (!content) continue;

    // Split overly long sections cleanly by paragraphs.
    const paras = content.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
    let buf = "";
    const flush = () => {
      if (!buf) return;
      const text = `[${name} · ${heading}]\n${buf}`;
      chunks.push({
        id: `persona:${name}:${seq}`,
        chunkHash: hashChunkText(text),
        sourceKind: "worldview_lore",
        storyId: `persona:${name}`,
        story: `${name}（${heading}）`,
        ep: "",
        scenarioId: `persona:${name}`,
        type: "persona",
        chars,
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
 * Load a `sekai-story-search`-compatible `.jsonl` or `.jsonl.br` file.
 */
export const loadJsonlCorpusFile = (filePath) => {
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
    const text = String(obj.text || "").trim();
    if (!text) continue;
    const chars = uniqueStrings(Array.isArray(obj.chars) ? obj.chars : []);
    const type = String(obj.type || "event");
    const sourceKind = obj.sourceKind
      || (type === "talk" || type === "self" ? "dialogue_voice" : "canon_story");
    chunks.push({
      id: String(obj.id || `${path.basename(filePath)}:${i}`),
      chunkHash: String(obj.chunkHash || obj.chunk_hash || hashChunkText(text)),
      sourceKind,
      storyId: String(obj.storyId || obj.story_id || obj.scenarioId || obj.scenario_id || path.basename(filePath)),
      story: String(obj.story || obj.title || ""),
      ep: String(obj.ep || ""),
      scenarioId: String(obj.scenarioId || obj.scenario_id || obj.storyId || obj.story_id || path.basename(filePath)),
      type,
      chars,
      lineStart: Number.isFinite(Number(obj.lineStart ?? obj.line_start)) ? Number(obj.lineStart ?? obj.line_start) : i,
      lineEnd: Number.isFinite(Number(obj.lineEnd ?? obj.line_end)) ? Number(obj.lineEnd ?? obj.line_end) : i,
      text,
      ...(typeof obj.jpText === "string" && obj.jpText.trim() ? { jpText: obj.jpText.trim() } : {}),
    });
  }
  return chunks;
};

const safeReadJson = (filePath) => {
  try { return JSON.parse(fs.readFileSync(filePath, "utf8")); } catch { return null; }
};

const collectEpisodeFilesFromDir = (dir, out, depth = 0) => {
  if (depth > 3 || !dir || !fs.existsSync(dir)) return;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectEpisodeFilesFromDir(full, out, depth + 1);
    } else if (entry.isFile()) {
      if (entry.name === "episode.json" || entry.name.endsWith(".jsonl") || entry.name.endsWith(".jsonl.br")) {
        out.push(full);
      } else if (entry.name.endsWith(".json") && depth === 0) {
        out.push(full);
      }
    }
  }
};

/**
 * Discover and load all configured local Ournotes canon corpora:
 * - `output/_official-sample/<advId>/episode.json`
 * - `resources/site/stories/*.json` (when they contain commands/text)
 * - any `localDirs` (supports `episode.json`, `*.json`, `*.jsonl`, `*.jsonl.br`, `*.md`)
 * - full persona/lore markdowns from `personas`
 */
export const loadOurnotesCorpus = ({
  rootDir = "",
  siteDir = "",
  localDirs = [],
  personas = [],
  useSiteStories = true,
  includePersonas = true,
  language = "zh-Hans",
  logger = console,
} = {}) => {
  const chunks = [];
  const seenHashes = new Set();
  const pushChunk = (c) => {
    if (!c || !c.text || seenHashes.has(c.chunkHash)) return;
    seenHashes.add(c.chunkHash);
    chunks.push(c);
  };

  const candidateFiles = [];
  if (useSiteStories) {
    if (rootDir) {
      collectEpisodeFilesFromDir(path.join(rootDir, "output", "_official-sample"), candidateFiles);
      collectEpisodeFilesFromDir(path.join(rootDir, "resources", "site", "stories"), candidateFiles);
    }
    if (siteDir) {
      collectEpisodeFilesFromDir(path.join(siteDir, "stories"), candidateFiles);
    }
  }
  for (const dir of localDirs || []) {
    if (!dir || !fs.existsSync(dir)) continue;
    const stat = fs.statSync(dir);
    if (stat.isFile()) candidateFiles.push(dir);
    else collectEpisodeFilesFromDir(dir, candidateFiles);
  }

  const seenFiles = new Set();
  for (const filePath of candidateFiles) {
    const abs = path.resolve(filePath);
    if (seenFiles.has(abs)) continue;
    seenFiles.add(abs);
    try {
      if (abs.endsWith(".jsonl") || abs.endsWith(".jsonl.br")) {
        for (const c of loadJsonlCorpusFile(abs)) pushChunk(c);
      } else if (abs.endsWith(".json")) {
        const data = safeReadJson(abs);
        if (!data || typeof data !== "object") continue;
        const epObj = Array.isArray(data.commands) ? data : (data.episode && Array.isArray(data.episode.commands) ? data.episode : null);
        if (!epObj) continue;
        const parentName = path.basename(path.dirname(abs));
        const baseName = path.basename(abs, ".json");
        const scenarioId = baseName === "episode" ? parentName : baseName;
        const storyTitle = String(data.title || data.storyTitle || scenarioId);
        for (const c of chunkEpisodeJson(epObj, { storyId: scenarioId, story: storyTitle, scenarioId, language })) {
          pushChunk(c);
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
  h.update(String(chunks.length));
  for (const c of chunks) {
    h.update("|");
    h.update(c.chunkHash);
  }
  return h.digest("hex").slice(0, 24);
};
