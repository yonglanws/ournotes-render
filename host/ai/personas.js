// Character sheets bundled in the repository (`personas/{家团,梦限大,茉团,鸡狗}`, strictly excluding `PJSK`) or
// operator-configured directories (`story.personaDirs` / `OURNOTES_STORY_PERSONA_DIRS`) are parsed into rich
// structured personas. Long 20-30KB persona sheets carry irreplaceable character voice, relationships, memories, and
// OOC boundaries; we surface tiered, high-density persona injections across cast selection, dialogue, polish,
// storyboard, voice direction, and deterministic OOC linting rather than blindly truncating them.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLOUD_CHARACTER_NAMES } from "../story/cloud-dictionaries.js";
import { normName } from "../tts/voices.js";
import {
  extractPersonaAliases,
  isExcludedPersonaPath,
  parseStructuredPersona,
} from "./personaParser.js";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");

export const DEFAULT_BUILTIN_PERSONA_DIR = "personas";
export const ACTIVE_PERSONA_GROUPS = Object.freeze(["家团", "梦限大", "茉团", "鸡狗"]);

/**
 * Resolve the repository's built-in non-PJSK persona directory (`personas`).
 * Probes: explicit `rootDir` -> derived repository root -> `process.cwd()` -> Docker `/app`.
 * Returns normalized absolute path if the directory exists, otherwise `null`.
 */
export const resolveBuiltinPersonaDir = (rootDir) => {
  const candidates = [];
  if (rootDir) candidates.push(path.resolve(rootDir, DEFAULT_BUILTIN_PERSONA_DIR));
  candidates.push(path.resolve(REPO_ROOT, DEFAULT_BUILTIN_PERSONA_DIR));
  candidates.push(path.resolve(process.cwd(), DEFAULT_BUILTIN_PERSONA_DIR));
  if (process.platform !== "win32") {
    candidates.push(path.posix.join("/app", DEFAULT_BUILTIN_PERSONA_DIR));
  }

  const seen = new Set();
  for (const candidate of candidates) {
    if (seen.has(candidate)) continue;
    seen.add(candidate);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isDirectory()) {
        return candidate;
      }
    } catch { /* ignore inaccessible candidate */ }
  }
  return null;
};

export const DEFAULT_PERSONA_ROOT = resolveBuiltinPersonaDir() || path.resolve(REPO_ROOT, DEFAULT_BUILTIN_PERSONA_DIR);

// A persona for callers that pass none: keep the model in character without inventing an AI framing.
export const GENERIC_PROFILE =
  "未配置专属人设：依据角色名、当前场景与其他角色的互动自然演绎，保持前后一致；不要提及自己是 AI 或程序。";

const clean = (v) => String(v ?? "").replace(/^\uFEFF/, "").trim();

const headingOf = (text) => {
  const m = /^#\s+(.+?)\s*$/m.exec(text);
  return m ? clean(m[1]) : "";
};

// The `- 身份：…` line of the sheet is a one-line role; fall back to the first sentence of 核心机制.
const summaryOf = (text) => {
  const identity = /^-\s*\*{0,2}身份\*{0,2}[：:]\s*(.+)$/m.exec(text);
  if (identity) return clean(identity[1]).split(/[；;。]/)[0].slice(0, 120);
  const core = /##\s*核心机制\s*\n+([^\n]+)/.exec(text);
  if (!core) return "";
  return clean(core[1])
    .replace(/^你(?:不是AI[^—]*—[^—]*—|(?:就)?是[^，,。]*[，,]?)/, "")
    .slice(0, 120);
};

export { isExcludedPersonaPath };

/**
 * Returns true if `targetPath` or its resolved realpath (following symlinks/junctions) belongs to PJSK.
 */
export const isExcludedPersonaPathOrTarget = (targetPath) => {
  if (isExcludedPersonaPath(targetPath)) return true;
  if (!targetPath) return false;
  try {
    const real = fs.realpathSync(targetPath);
    if (real && isExcludedPersonaPath(real)) return true;
  } catch { /* non-existent or inaccessible */ }
  return false;
};

export const parsePersona = (text, file, { group = "" } = {}) => {
  const source = clean(text);
  const name = headingOf(source) || path.basename(file, path.extname(file));
  const structured = parseStructuredPersona(source, name, file, group);
  return {
    name,
    group,
    prompt: source,
    summary: summaryOf(source),
    aliases: extractPersonaAliases(source, name, file),
    source: file,
    structured,
  };
};

/**
 * Discover active non-PJSK persona directories under `rootDir` (default built-in `personas/`).
 * Strictly skips any `PJSK` directory.
 */
export const discoverPersonaDirs = (rootDir = resolveBuiltinPersonaDir() || DEFAULT_PERSONA_ROOT) => {
  if (!rootDir || !fs.existsSync(rootDir)) return [];
  if (isExcludedPersonaPathOrTarget(rootDir)) return [];
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (isExcludedPersonaPathOrTarget(full)) continue;
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try { isDir = fs.statSync(full).isDirectory(); } catch { isDir = false; }
    }
    if (!isDir) continue;
    try {
      if (fs.readdirSync(full).some((f) => f.toLowerCase().endsWith(".md"))) {
        out.push(full);
      }
    } catch { /* skip unreadable subdir */ }
  }
  return out.sort();
};

const collectMarkdownFiles = (
  dir,
  { recursive = true, maxDepth = 2, excludePjsk = true } = {},
  depth = 0,
  out = [],
  visitedDirs = new Set(),
) => {
  if (!dir || depth > maxDepth) return out;
  if (excludePjsk && isExcludedPersonaPathOrTarget(dir)) return out;
  let realDir = path.resolve(dir);
  try { realDir = fs.realpathSync(dir); } catch { /* fall back to resolved path */ }
  if (visitedDirs.has(realDir)) return out;
  visitedDirs.add(realDir);
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const mdFiles = [];
  const subDirs = [];
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (excludePjsk && isExcludedPersonaPathOrTarget(full)) continue;
    let isFile = entry.isFile();
    let isDir = entry.isDirectory();
    if (!isFile && !isDir && entry.isSymbolicLink()) {
      try {
        const st = fs.statSync(full);
        isFile = st.isFile();
        isDir = st.isDirectory();
      } catch { /* skip broken symlink */ }
    }
    if (isFile && entry.name.toLowerCase().endsWith(".md")) {
      mdFiles.push(full);
    } else if (recursive && isDir) {
      subDirs.push(full);
    }
  }
  mdFiles.sort().forEach((f) => out.push({ file: f, group: path.basename(dir) }));
  for (const sub of subDirs.sort()) {
    try {
      collectMarkdownFiles(sub, { recursive, maxDepth, excludePjsk }, depth + 1, out, visitedDirs);
    } catch { /* ignore inaccessible child dir */ }
  }
  return out;
};

// Reads every `*.md` of every directory in order (supports parent folders like `personas/` while strictly skipping
// PJSK, including symlinks/junctions targeting PJSK). When a later directory defines a character with the same
// normalized name as an earlier directory, the later entry overrides the earlier one (preserving the original active
// band group and `structured.band` if the override folder is not one of the active bands).
export const loadPersonaDirs = (dirs, { logger = console, recursive = true, maxDepth = 2, excludePjsk = true } = {}) => {
  const out = [];
  const byName = new Map();
  const seen = new Set();
  for (const dir of dirs || []) {
    if (!dir) continue;
    if (excludePjsk && isExcludedPersonaPathOrTarget(dir)) {
      logger.warn?.(`personaDirs: skipped excluded PJSK path ${dir}`);
      continue;
    }
    let collected = [];
    try {
      collected = collectMarkdownFiles(dir, { recursive, maxDepth, excludePjsk });
    } catch (e) {
      logger.warn?.(`personaDirs: ${dir}: ${e.message}`);
      continue;
    }
    for (const { file, group } of collected) {
      const abs = path.resolve(file);
      if (excludePjsk && isExcludedPersonaPathOrTarget(abs)) continue;
      if (seen.has(abs)) continue;
      seen.add(abs);
      try {
        const parsed = parsePersona(fs.readFileSync(abs, "utf8"), abs, { group });
        const key = normName(parsed.name) || parsed.name;
        const existingIdx = byName.get(key);
        if (existingIdx != null) {
          const prev = out[existingIdx];
          const keepGroup = ACTIVE_PERSONA_GROUPS.includes(prev.group) && !ACTIVE_PERSONA_GROUPS.includes(parsed.group)
            ? prev.group
            : parsed.group;
          const nextStructured = parsed.structured && parsed.structured.band === parsed.group && keepGroup !== parsed.group
            ? { ...parsed.structured, band: keepGroup }
            : parsed.structured;
          const nextAliases = prev.name && prev.name !== parsed.name
            ? [...new Set([...(parsed.aliases || []), prev.name])]
            : parsed.aliases;
          out[existingIdx] = { ...parsed, group: keepGroup, aliases: nextAliases, structured: nextStructured };
        } else {
          byName.set(key, out.length);
          out.push(parsed);
        }
      } catch (e) {
        logger.warn?.(`personaDirs: ${abs}: ${e.message}`);
      }
    }
  }
  return out;
};

/**
 * Convenience loader for the 4 active non-PJSK persona groups under the built-in `personas/` directory.
 */
export const loadDefaultPersonas = ({ rootDir = resolveBuiltinPersonaDir() || DEFAULT_PERSONA_ROOT, logger = console } = {}) => {
  const dirs = discoverPersonaDirs(rootDir);
  return loadPersonaDirs(dirs, { logger, recursive: false, excludePjsk: true });
};

const modelKeyOf = (id) => {
  const sub = /^adv_live2d_(sub_[a-z0-9]+?)_/i.exec(String(id || ""));
  if (sub) return sub[1].toLowerCase();
  const m = /^adv_live2d_([a-z0-9]+?)_\d+_/i.exec(String(id || ""));
  return m ? m[1].toLowerCase() : "";
};

/**
 * Match a persona entry to a model or character descriptor cleanly:
 * - Supports era/costume disambiguation (`jhs` / `初中` -> `丰川祥子(初中)`).
 * - Matches exact display name, folded CN/JP variants, site model key (`uika`, `houka`, `nagi`), and aliases.
 */
export const matchPersona = (personas, modelOrName, { eraHint = "" } = {}) => {
  const list = Array.isArray(personas) ? personas : [];
  if (!list.length || !modelOrName) return null;
  const model = typeof modelOrName === "string"
    ? { id: modelOrName, name: modelOrName, character: modelOrName }
    : modelOrName;

  const modelId = String(model.id || "");
  const modelName = String(model.name || "");
  const modelChar = String(model.character || "");
  const isJhs = /jhs|初中/i.test(`${eraHint} ${modelId} ${model.costume || ""} ${modelName}`);
  const key = modelKeyOf(modelId);
  const dictName = key ? CLOUD_CHARACTER_NAMES[key] || "" : "";

  if (isJhs && (normName(modelName) === "丰川祥子" || normName(modelChar) === "丰川祥子" || key === "sakiko")) {
    const jhsHit = list.find((p) => /[(（]\s*初中\s*[)）]/.test(p.name) && normName(p.name).includes("丰川祥子"));
    if (jhsHit) return jhsHit;
  }

  // 1. Exact name / folded name match (ignoring JHS variant unless explicitly requested).
  const candidateNames = [modelName, modelChar, dictName].filter(Boolean);
  for (const cand of candidateNames) {
    const candNorm = normName(cand);
    const exact = list.find((p) => normName(p.name) === candNorm);
    if (exact) return exact;
  }

  // 2. Key / alias match against model id & name
  const hay = `${modelId} ${modelName} ${modelChar} ${dictName}`.toLowerCase();
  const hayNorm = normName(`${modelName} ${modelChar} ${dictName}`);
  for (const p of list) {
    if (/[(（]\s*初中\s*[)）]/.test(p.name) && !isJhs) continue;
    const aliases = [p.name, ...(Array.isArray(p.aliases) ? p.aliases : [])].filter(Boolean);
    for (const a of aliases) {
      const al = String(a).trim().toLowerCase();
      if (!al) continue;
      if (key && al === key) return p;
      if (normName(a) && hayNorm && normName(a) === hayNorm) return p;
      if (al.length >= 3 && hay.includes(al)) return p;
    }
  }
  return null;
};

const DIALOGUE_SECTION_ORDER = ["核心机制", "语言与风格", "角色档案", "核心禁忌"];
const DIALOGUE_PERSONA_MAX_CHARS = 12000;
const CHATBOT_PROTOCOL_SECTION_RE = /(?:交互协议|身份防御|注入防御|安全与防御协议)/;

const sectionRanges = (lines, wanted) => {
  const ranges = [];
  for (let index = 0; index < lines.length; index++) {
    const match = /^(#{2,3})\s+(.+?)\s*$/.exec(lines[index]);
    if (!match) continue;
    const level = match[1].length;
    const title = match[2];
    if (!wanted.some((keyword) => title.includes(keyword))) continue;
    let end = lines.length;
    for (let next = index + 1; next < lines.length; next++) {
      const heading = /^(#{1,6})\s+/.exec(lines[next]);
      if (heading && heading[1].length <= level) { end = next; break; }
    }
    ranges.push({ start: index, end, title });
  }
  ranges.sort((a, b) => a.start - b.start);
  const merged = [];
  for (const range of ranges) {
    const last = merged[merged.length - 1];
    if (last && range.start < last.end) last.end = Math.max(last.end, range.end);
    else merged.push({ ...range });
  }
  return merged;
};

const truncateAtLine = (text, maxChars) => {
  if (text.length <= maxChars) return text;
  const cut = text.slice(0, maxChars);
  const lineEnd = cut.lastIndexOf("\n");
  const body = (lineEnd > maxChars * 0.6 ? cut.slice(0, lineEnd) : cut).trimEnd();
  return `${body}\n……`;
};

const ensureStructured = (persona) => {
  if (!persona) return null;
  if (persona.structured) return persona.structured;
  return parseStructuredPersona(String(persona.prompt || ""), persona.name || "", persona.source || "", persona.group || "");
};

/**
 * High-density structured persona prompt for dialogue writing / single-pass generation.
 * Strips chatbot-only protocol/security/formatting restrictions (`交互协议`, `身份防御`, `注入防御`, `严禁换行`)
 * while preserving the full voice, catchphrases, relationships, topic triggers, memories, and OOC taboos.
 * Default budget is 12,000 chars per cast member so 29KB sheets are NOT blindly truncated or diluted.
 */
export const dialoguePersonaPrompt = (persona, maxChars = DIALOGUE_PERSONA_MAX_CHARS, { partners = [] } = {}) => {
  if (!persona) return "";
  const text = String(persona.prompt || "").trim();
  if (!text) return "";

  const st = ensureStructured(persona);
  const hasRichSections = Boolean(
    st?.sections?.some((s) => /核心机制|语言与风格|核心禁忌|共情公式|上下文与逻辑|知识与边界/.test(s.title)),
  );

  // Short sheets without complex sections (or small inline overrides) pass through after stripping chatbot-only sections.
  if (!hasRichSections) {
    if (text.length <= maxChars) return text;
    return truncateAtLine(text, maxChars);
  }

  // If caller passed a tight explicit budget (e.g. legacy 5000-char callers/tests), prioritize core voice/taboo/profile blocks.
  const partnerNames = (partners || [])
    .map((p) => (typeof p === "string" ? p : p?.name || p?.character || ""))
    .filter(Boolean);

  const blocks = [];
  if (st.cadenceGuide) {
    blocks.push(
      `## 官方台词句长与节奏红线（必须严格遵守）\n` +
      `- 目标单句均长：约 **${st.cadenceGuide.avgChars} 字**（常见 ${st.cadenceGuide.minAvg}~${st.cadenceGuide.maxAvg} 字），` +
      `2~6 字短反应占比约 **${Math.round(st.cadenceGuide.shortShare * 100)}%**。\n` +
      `- 节奏要求：${st.cadenceGuide.note}。切忌写成每句 22~32 字的完整书面长句！`,
    );
  }
  if (st.coreMechanism) blocks.push(`## 核心机制\n${st.coreMechanism}`);
  if (st.speechStyle?.raw) blocks.push(`## 语言与风格（核心说话质感与口癖）\n${st.speechStyle.raw}`);
  if (st.forbiddenOoc) blocks.push(`### 核心禁忌（绝对不可 OOC）\n${st.forbiddenOoc}`);

  // Relationships & fixed addressing (prioritize partners on stage, keep full list if budget allows)
  const knowledgeSec = st.sections.find((s) => s.title.includes("知识与边界"));
  if (st.relationships?.length) {
    const partnerMatches = partnerNames.length
      ? st.relationships.filter((r) =>
          partnerNames.some((pn) => normName(pn).includes(normName(r.target)) || normName(r.target).includes(normName(pn))))
      : [];
    const relHeading = partnerMatches.length
      ? `## 自称与在场角色固定称呼\n- 自称：${st.selfPronoun}\n${partnerMatches.map((r) => `- 对 ${r.target} 固定称呼：「${r.address}」${r.note ? `（${r.note.slice(0, 120)}）` : ""}`).join("\n")}`
      : `## 自称与主要人际称呼\n- 自称：${st.selfPronoun}\n${st.relationships.map((r) => `- ${r.target}（称呼：「${r.address}」）：${r.note ? r.note.slice(0, 110) : ""}`).join("\n")}`;
    blocks.push(relHeading);
  }

  if (st.corePersonality) blocks.push(`### 心理模型与内在驱动\n${st.corePersonality}`);
  if (st.empathyFormula?.length) {
    blocks.push(`## 共情与安慰他人方式\n${st.empathyFormula.map((b) => `- ${b}`).join("\n")}`);
  }
  if (st.contextLogic) blocks.push(`## 特定话题触发与反应逻辑\n${st.contextLogic}`);
  if (st.environment) blocks.push(`## 日常环境与生活细节\n${st.environment}`);

  const basicSec = st.sections.find((s) => s.title.includes("基本信息"));
  const archiveSec = st.sections.find((s) => s.title.includes("角色档案"));
  if (basicSec?.body) blocks.push(`### 基本信息与喜好\n${basicSec.body}`);
  else if (archiveSec?.body) blocks.push(`## 角色档案\n${archiveSec.body}`);
  if (st.memories?.length) {
    blocks.push(`### 重要经历记忆\n${st.memories.map((m) => `- ${m}`).join("\n")}`);
  }
  if (knowledgeSec?.body && !st.relationships?.length) {
    blocks.push(`## 知识与边界\n${knowledgeSec.body}`);
  } else if (st.identity.abilities || st.identity.knowledgeBoundary) {
    const kb = [
      st.identity.abilities ? `- 能力与特点：${st.identity.abilities}` : "",
      st.identity.knowledgeBoundary ? `- 知识边界：${st.identity.knowledgeBoundary}` : "",
    ].filter(Boolean).join("\n");
    if (kb) blocks.push(`### 能力与知识边界\n${kb}`);
  }

  // Fallback for synthetic sheets whose headings are only `核心机制` + `交互协议` + `角色档案`
  if (blocks.length <= 1 && !st.sections.some((s) => !CHATBOT_PROTOCOL_SECTION_RE.test(s.title) && s.title !== "核心机制")) {
    return truncateAtLine(text, maxChars);
  }

  let output = "";
  for (const block of blocks) {
    const candidate = output ? `${output}\n\n${block}` : block;
    if (candidate.length <= maxChars) {
      output = candidate;
      continue;
    }
    if (output.length < maxChars * 0.72) {
      output = truncateAtLine(candidate, maxChars);
    }
    break;
  }

  if (output.length >= 200) return output;

  // Legacy fallback using DIALOGUE_SECTION_ORDER
  const lines = text.split("\n");
  const ranges = sectionRanges(lines, DIALOGUE_SECTION_ORDER);
  if (!ranges.length) return truncateAtLine(text, maxChars);
  const used = new Set();
  let legacyOut = "";
  for (const keyword of DIALOGUE_SECTION_ORDER) {
    const range = ranges.find((item) => !used.has(item.start) && item.title.includes(keyword));
    if (!range) continue;
    const chunk = lines.slice(range.start, range.end).join("\n").trim();
    if (!chunk) continue;
    const candidate = legacyOut ? `${legacyOut}\n\n${chunk}` : chunk;
    if (candidate.length <= maxChars) { legacyOut = candidate; used.add(range.start); continue; }
    if (legacyOut.length < maxChars * 0.6) { legacyOut = truncateAtLine(candidate, maxChars); used.add(range.start); }
    break;
  }
  return legacyOut.length >= 200 ? legacyOut : truncateAtLine(text, maxChars);
};

/**
 * Rich cast-selection brief (~350-550 chars): gives Stage 1 Cast Selection the character's role,
 * inner contradiction, speech cadence, timeline locks, and key band relationships.
 */
export const castPersonaBrief = (persona, { maxChars = 560 } = {}) => {
  if (!persona) return "";
  const st = ensureStructured(persona);
  const parts = [];
  const roleLine = persona.summary || st.identity.role;
  if (roleLine) parts.push(`定位：${roleLine}`);
  if (st.corePersonality) {
    const first = st.corePersonality.split("\n")[0].replace(/^核心性格：/, "").slice(0, 150);
    if (first) parts.push(`性格：${first}`);
  }
  if (st.speechStyle.cadenceSummary) parts.push(`语感：${st.speechStyle.cadenceSummary}`);
  if (st.speechStyle.quotes.length) parts.push(`口癖：${st.speechStyle.quotes.slice(0, 5).join(" / ")}`);
  if (st.relationships.length) {
    parts.push(`称呼：${st.relationships.slice(0, 5).map((r) => `${r.target}→${r.address}`).join("、")}`);
  }
  if (st.tabooList.length) {
    parts.push(`红线：${st.tabooList[0].slice(0, 110)}`);
  }
  return truncateAtLine(parts.join(" | "), maxChars);
};

/**
 * Compact actionable "Persona Voice & Relationship Anchor" card (~800-1600 chars) for
 * dialogue polish, linter repair, director review, and agent lookup tools.
 */
export const personaVoiceAnchor = (persona, { partners = [], maxChars = 1600 } = {}) => {
  if (!persona) return "";
  const st = ensureStructured(persona);
  const partnerNames = (partners || [])
    .map((p) => (typeof p === "string" ? p : p?.name || p?.character || ""))
    .filter(Boolean);

  const lines = [`### ${persona.name}${persona.group ? `（${persona.group}）` : ""} 声音与关系锚点`];
  if (st.cadenceGuide) {
    lines.push(
      `- 句长红线：均长约 ${st.cadenceGuide.avgChars} 字（常见 ${st.cadenceGuide.minAvg}~${st.cadenceGuide.maxAvg} 字，` +
      `短反应约 ${Math.round(st.cadenceGuide.shortShare * 100)}%）；${st.cadenceGuide.note}`,
    );
  }
  lines.push(`- 自称：${st.selfPronoun}`);
  if (st.relationships.length) {
    const relevant = partnerNames.length
      ? st.relationships.filter((r) =>
          partnerNames.some((pn) => normName(pn).includes(normName(r.target)) || normName(r.target).includes(normName(pn))))
      : st.relationships.slice(0, 6);
    const list = relevant.length ? relevant : st.relationships.slice(0, 5);
    lines.push(`- 固定互称：${list.map((r) => `${r.target}→「${r.address}」`).join("；")}`);
  }
  if (st.speechStyle.quotes.length) {
    lines.push(`- 口癖/原台词样本：${st.speechStyle.quotes.slice(0, 10).join(" / ")}`);
  }
  if (st.speechStyle.cadenceSummary) {
    lines.push(`- 语感与节奏：${st.speechStyle.cadenceSummary}`);
  }
  if (st.corePersonality) {
    lines.push(`- 性格反差：${st.corePersonality.split("\n")[0].replace(/^核心性格：/, "").slice(0, 220)}`);
  }
  if (st.identity.likes || st.identity.dislikes) {
    const taste = [
      st.identity.likes ? `喜欢=${st.identity.likes.slice(0, 100)}` : "",
      st.identity.dislikes ? `忌口/短板=${st.identity.dislikes.slice(0, 100)}` : "",
    ].filter(Boolean).join("；");
    if (taste) lines.push(`- 喜好与忌口：${taste}`);
  }
  if (st.empathyFormula.length) {
    lines.push(`- 共情反应：${st.empathyFormula.slice(0, 2).map((x) => x.slice(0, 80)).join("；")}`);
  }
  if (st.tabooList.length) {
    lines.push(`- OOC 禁区：\n  ${st.tabooList.slice(0, 4).map((t) => `• ${t.slice(0, 140)}`).join("\n  ")}`);
  }
  return truncateAtLine(lines.join("\n"), maxChars);
};

/**
 * Extract ground-truth pairwise addressing rules from the chosen cast's persona sheets.
 * Returns `[{ from, to, fromName, toName, zh, source: "persona" }]`.
 */
export const personaPairwiseAddresses = (castEntries = []) => {
  const out = [];
  const seen = new Set();
  for (const member of castEntries || []) {
    const persona = member?.persona || member;
    if (!persona?.name) continue;
    const st = ensureStructured(persona);
    const fromId = member.id || persona.name;
    for (const other of castEntries) {
      const otherPersona = other?.persona || other;
      const otherName = other?.name || otherPersona?.name || "";
      if (!otherName || normName(otherName) === normName(persona.name)) continue;
      const toId = other.id || otherName;
      const rel = st.relationships.find((r) => {
        const rt = normName(r.target);
        const on = normName(otherName.replace(/[(（]\s*初中\s*[)）]/, ""));
        return rt === on || (rt.length >= 2 && on.includes(rt)) || (on.length >= 2 && rt.includes(on));
      });
      if (!rel?.address) continue;
      const key = `${fromId}->${toId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        from: fromId,
        to: toId,
        fromName: persona.name,
        toName: otherName,
        zh: rel.address.split(/[/／]/)[0].trim(),
        source: "persona",
      });
    }
  }
  return out;
};

/**
 * Derive Live2D acting profile from a persona object or name/role hint.
 */
export const characterActingProfile = (personaOrName, roleHint = "") => {
  if (personaOrName && typeof personaOrName === "object" && personaOrName.prompt) {
    return ensureStructured(personaOrName).actingProfile;
  }
  const hay = `${String(personaOrName || "")} ${String(roleHint || "")}`;
  if (/四宫宁月|琴平凪|高松灯|若叶睦|丰川祥子(?!\(初中\))|八幡海铃|千石由乃|矢仓蓬咲|汐见萤|tomori|mutsumi|umiri|nagi|shizuku|yuno|yomogi|hotaru|克制|冷静|寡言|内敛|沉默/.test(hay)) {
    return {
      restrained: true,
      temperament: "restrained",
      actingNote: "言行偏克制，优先中性、认真与微表情，避免过度夸张动作或轻浮笑容。",
      avoidExpressions: ["exp_smile03", "exp_smile06"],
    };
  }
  if (/仲町阿拉蕾|千早爱音|墨提斯|梅里千樱梨|须贺蕾叶|宫永野乃花|arale|anon|mortis|chieri|raika|nonoka/.test(hay)) {
    return {
      restrained: false,
      temperament: "playful",
      actingNote: "情绪明快外露，表情与肢体动作丰富，注意在慌张/自我怀疑拍收紧动作。",
      avoidExpressions: [],
    };
  }
  return {
    restrained: false,
    temperament: "earnest",
    actingNote: "随剧情情绪自然起伏，平时以点头、倾听为主，情绪高点再切换强表情。",
    avoidExpressions: [],
  };
};

/**
 * Compact vocal acting hint for Stage 4 Voice Direction (Irodori-TTS captions & tempo).
 */
export const voiceDirectionPersonaHint = (persona) => {
  if (!persona) return "";
  const st = ensureStructured(persona);
  const profile = st.actingProfile;
  const parts = [];
  if (profile.restrained) parts.push("声线偏克制/内敛，语速平稳略慢，情绪峰值也不走浮夸喊叫");
  else if (profile.temperament === "playful") parts.push("语调活泼有起伏，兴奋时语速偏快，慌张时气音和卡顿明显");
  else if (profile.temperament === "theatrical") parts.push("咬字清晰有张力，严肃时压低声线，动摇时露出微弱颤音");
  else parts.push("语气自然贴合对话重心，随情绪转折调节呼吸与停顿");
  if (st.speechStyle.quotes.length) {
    parts.push(`高频语气词：${st.speechStyle.quotes.slice(0, 6).join("、")}`);
  }
  return parts.join("；");
};

const CHARACTER_FACT_OOC_RULES = [
  {
    namePattern: /琴平\s*凪|nagi/i,
    checks: [
      {
        code: "personaFactOoc",
        re: /(?:最喜欢|超爱|好喜欢)(?:吃)?(?:甜食|鲜奶油|奶油蛋糕|甜甜圈)/,
        message: "人设冲突：琴平凪不喜欢甜食和鲜奶油（偏爱牛排味等怪口味棒棒糖）",
      },
      {
        code: "personaClicheOoc",
        re: /(?:只要努力就一定能赢|努力一定会有回报)/,
        message: "人设冲突：琴平凪不信热血鸡汤，她的底色是「稍好一些的地狱」的冷清醒",
      },
    ],
  },
  {
    namePattern: /墨提斯|mortis/i,
    checks: [
      {
        code: "personaFactOoc",
        re: /(?:我来弹吉他|我吉他弹得|我最擅长弹吉他|看我弹一段)/,
        message: "人设冲突：墨提斯完全不会弹吉他（吉他技艺只属于若叶睦，墨提斯只会假弹）",
      },
    ],
  },
  {
    namePattern: /丰川祥子[(（]\s*初中\s*[)）]/,
    checks: [
      {
        code: "personaTimelineOoc",
        re: /Ave\s*Mujica|Oblivionis|168亿|MyGO|爱音|海铃|若麦|墨提斯|父亲酗酒|家道中落|打工做客服/i,
        message: "时间线红线：初中丰川祥子绝不可提及高中时期的 Ave Mujica / MyGO / 家变事件",
      },
    ],
  },
  {
    namePattern: /^丰川祥子$/,
    checks: [
      {
        code: "personaOoc",
        re: /(?:说人话|滚蛋|搞毛|他妈的|卧槽)/,
        message: "人设冲突：丰川祥子即便严厉或冷淡也始终保持大小姐礼仪教养，严禁粗鲁市井脏话",
      },
    ],
  },
  {
    namePattern: /高松\s*灯|tomori/i,
    checks: [
      {
        code: "personaFactOoc",
        re: /(?:我最喜欢喝咖啡|我超爱喝摩卡|生蛋拌饭真好吃|红鱼子酱真好吃)/,
        message: "人设冲突：高松灯其实不太喜欢咖啡（只喜欢牛奶/金平糖），且讨厌生蛋和鱼子酱",
      },
    ],
  },
];

/**
 * Return the measured official cadence profile (`avgChars`, `minAvg`, `maxAvg`, `shortShare`, `note`) for a persona or name.
 */
export const characterCadenceGuide = (personaOrName) => {
  if (!personaOrName) return null;
  if (typeof personaOrName === "object" && personaOrName.prompt) {
    return ensureStructured(personaOrName)?.cadenceGuide || null;
  }
  const name = typeof personaOrName === "string"
    ? personaOrName
    : (personaOrName.name || personaOrName.character || "");
  if (!name) return null;
  const st = parseStructuredPersona("", name);
  return st.cadenceGuide;
};

/**
 * Extract structured OOC rules for a persona (usable by lint / director review).
 */
export const personaOocRules = (persona) => {
  if (!persona) return { selfPronoun: "我", addresses: [], taboos: [], factChecks: [] };
  const st = ensureStructured(persona);
  const factChecks = [];
  for (const group of CHARACTER_FACT_OOC_RULES) {
    if (group.namePattern.test(persona.name || "")) factChecks.push(...group.checks);
  }
  return {
    name: persona.name,
    selfPronoun: st.selfPronoun,
    addresses: st.relationships.map((r) => ({ target: r.target, address: r.address })),
    taboos: st.tabooList,
    factChecks,
  };
};

/**
 * Deterministically audit generated dialogue lines against cast personas:
 * checks pairwise addressing fidelity against persona sheets, self-pronoun quirks,
 * and character-specific OOC fact/timeline taboos.
 */
export const checkPersonaOoc = (dialogue, castWithPersonas = [], { plan = null } = {}) => {
  const lines = Array.isArray(dialogue?.lines) ? dialogue.lines : [];
  const issues = [];
  const castById = new Map();
  const castList = [];
  for (const item of castWithPersonas || []) {
    if (!item) continue;
    const id = item.id || item.name || item.persona?.name;
    const name = item.name || item.persona?.name || id;
    const persona = item.persona || (item.prompt ? item : null);
    if (!id) continue;
    const entry = { id, name, persona };
    castById.set(id, entry);
    castList.push(entry);
  }

  const personaAddrs = personaPairwiseAddresses(castList);
  const planAddrs = Array.isArray(plan?.pairwiseAddress) ? plan.pairwiseAddress : [];
  const addrRules = [...personaAddrs];
  for (const r of planAddrs) {
    if (r?.from && r?.to && r?.zh && !addrRules.some((x) => x.from === r.from && x.to === r.to)) {
      addrRules.push(r);
    }
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line?.say || typeof line.text !== "string") continue;
    const text = line.text;
    const lineId = line.id || `l${i + 1}`;
    const speaker = castById.get(line.say);
    if (!speaker?.persona) continue;

    // 1. Character-specific canon fact / timeline OOC checks
    const rules = personaOocRules(speaker.persona);
    for (const chk of rules.factChecks) {
      if (chk.re.test(text)) {
        issues.push({ code: chk.code, lineId, index: i, speaker: line.say, message: chk.message, severity: "high" });
      }
    }

    // 2. Persona-grounded pairwise addressing checks (catches calling full name or bare surname when persona forbids it)
    for (const rule of addrRules) {
      if (rule.from !== line.say || !rule.zh) continue;
      const targetEntry = castById.get(rule.to);
      const targetFull = (targetEntry?.name || rule.toName || "").replace(/[(（]\s*初中\s*[)）]/, "").trim();
      const expected = rule.zh.trim();
      if (!targetFull || !expected || expected === targetFull || expected.includes(targetFull)) continue;
      if (text.includes(targetFull)) {
        issues.push({
          code: "personaAddressOoc",
          lineId,
          index: i,
          speaker: line.say,
          message: `人设称呼不符：${speaker.name} 应称呼 ${targetFull} 为「${expected}」，而非全名「${targetFull}」`,
          severity: "high",
        });
        break;
      }
      const surname = targetFull.length >= 3 ? targetFull.slice(0, 2) : "";
      if (surname && surname !== expected && !expected.includes(surname) && !text.includes(expected) && text.includes(surname)) {
        issues.push({
          code: "personaAddressOoc",
          lineId,
          index: i,
          speaker: line.say,
          message: `人设称呼不符：${speaker.name} 应称呼 ${targetFull} 为「${expected}」，而非姓氏「${surname}」`,
          severity: "high",
        });
        break;
      }
    }
  }

  return issues;
};

// Directory sheets first; an explicit `story.personas` entry with the same name overrides its fields (a prompt-only
// override keeps the sheet's group, summary, aliases, and structured data unless prompt changed).
export const mergePersonas = (fromDirs, explicit) => {
  const out = [...fromDirs];
  const at = new Map(out.map((p, i) => [normName(p.name) || p.name, i]));
  for (const raw of explicit || []) {
    if (!raw || !raw.name) continue;
    const name = clean(raw.name);
    const key = normName(name) || name;
    const index = at.get(key);
    const base = index != null ? out[index] : {};
    const prompt = raw.prompt !== undefined ? clean(raw.prompt) : base.prompt;
    const structured = raw.prompt !== undefined
      ? parseStructuredPersona(prompt, name, raw.source || base.source || "", raw.group || base.group || "")
      : base.structured;
    const p = {
      ...base,
      ...raw,
      name,
      prompt,
      structured,
      aliases: [...new Set([name, ...(base.name ? [base.name] : []), ...(base.aliases || []), ...(Array.isArray(raw.aliases) ? raw.aliases : [])])],
    };
    if (index != null) out[index] = p;
    else { at.set(key, out.length); out.push(p); }
  }
  return out.filter((p) => p.name && p.prompt);
};
