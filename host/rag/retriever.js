// Adaptive Multi-Facet Canon Retriever for BanG Dream! Our Notes (`domain: "ournotes"`):
//   - Stage 1: Wide multi-channel recall (BM25 + 2~6 char CJK exact phrase + coverage + cast/pair affinity + dense SQ8)
//              fused via Reciprocal Rank Fusion (RRF k=60) -> top `candidatePool` (default 32)
//   - Stage 2: `qwen3-reranker-8b` / `bge-reranker-v2-m3` cross-encoder reranking & calibrated score fusion (graceful fallback)
//   - Stage 3: Adaptive variable-volume cutoff + ±1 adjacent-chunk context expansion + overlap-deduplicated merging
//   - Facet discipline:
//       * `cast` / `dialogue` / `polish`: canonPlot + dialogueVoice + bounded worldviewLore (never lets persona chunks
//         displace full persona cards or pollute dialogue prompts with camera/motion logs)
//       * `storyboard` / `directing` / `voice`: prioritizes `directingPrecedents` (official staging/camera/motion/SE/BGM)
//   - Strict Ournotes-only domain isolation across chunks and disk caches
import path from "node:path";
import { normName } from "../tts/voices.js";
import { EmbeddingClient } from "./embeddingClient.js";
import { RerankClient } from "./rerankClient.js";
import {
  WINDOW_LINES,
  computeCorpusFingerprint,
  extractCanonicalEntityTokens,
  loadOurnotesCorpus,
  resolveBandLabel,
  resolveCharKeysFromHint,
} from "./storyCorpus.js";
import {
  RAG_DOMAIN, Sq8VectorStore, cacheSubdirName, dotSq8, loadFullSq8Index, saveFullSq8Index,
} from "./vectorIndex.js";

export const SMALL_CORPUS_THRESHOLD = 2000;
export const LARGE_CORPUS_PREFILTER_M = 160;
const STAGE1_CHANNEL_TOP_K = 64;
const RRF_K = 60;

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;
const CJK_PHRASE_RE = /[\u3040-\u30ff\u3400-\u9fff]{2,6}/gu;

/**
 * Tokenize multilingual CJK + ASCII text into CJK character bigrams, lowercase ASCII tokens,
 * and cross-lingual BanG Dream! Our Notes canonical entity tokens (`char:sakiko`, `band:avemujica`, etc.).
 */
export const tokenizeForLexical = (text) => {
  const src = String(text || "").toLowerCase();
  const tokens = [];
  const ascii = src.match(/[a-z0-9_]{2,}/g);
  if (ascii) tokens.push(...ascii);

  let run = "";
  const flushRun = () => {
    if (!run) return;
    const chars = [...run];
    if (chars.length === 1) tokens.push(chars[0]);
    else {
      for (let i = 0; i < chars.length - 1; i++) tokens.push(chars[i] + chars[i + 1]);
    }
    run = "";
  };
  for (const ch of src) {
    if (CJK_RE.test(ch)) run += ch;
    else flushRun();
  }
  flushRun();

  const canonical = extractCanonicalEntityTokens(src);
  for (const tok of canonical.tokens) tokens.push(tok);
  return tokens;
};

const bigramJaccard = (a, b) => {
  const sa = new Set(tokenizeForLexical(a));
  const sb = new Set(tokenizeForLexical(b));
  if (!sa.size || !sb.size) return 0;
  let inter = 0;
  for (const t of sa) if (sb.has(t)) inter++;
  return inter / (sa.size + sb.size - inter);
};

class LexicalIndex {
  constructor(chunks) {
    this.chunks = chunks;
    this.docCount = chunks.length;
    this.docLengths = new Float32Array(chunks.length);
    this.docTfs = new Array(chunks.length);
    this.df = new Map();
    let totalLen = 0;

    for (let i = 0; i < chunks.length; i++) {
      const c = chunks[i];
      const indexText = Array.isArray(c.chars) && c.chars.length
        ? `${c.text}\n${c.chars.join(" ")}`
        : c.text;
      const toks = tokenizeForLexical(indexText);
      this.docLengths[i] = toks.length;
      totalLen += toks.length;
      const tf = new Map();
      for (const tok of toks) tf.set(tok, (tf.get(tok) || 0) + 1);
      this.docTfs[i] = tf;
      for (const tok of tf.keys()) this.df.set(tok, (this.df.get(tok) || 0) + 1);
    }
    this.avgdl = this.docCount ? totalLen / this.docCount : 1;
  }

  scoreAll(queries) {
    const scores = new Float32Array(this.docCount);
    if (!this.docCount || !queries.length) return scores;
    const qTokens = [...new Set(queries.flatMap((q) => tokenizeForLexical(q)))];
    if (!qTokens.length) return scores;

    const k1 = 1.2;
    const b = 0.75;
    const rawPhrases = queries.map((q) => String(q || "").trim().toLowerCase()).filter((q) => q.length >= 3);
    const cjkPhrases = [...new Set(
      queries.flatMap((q) => String(q || "").match(CJK_PHRASE_RE) ?? []),
    )].slice(0, 12);

    for (let i = 0; i < this.docCount; i++) {
      const tf = this.docTfs[i];
      const dl = this.docLengths[i] || 1;
      let bm25 = 0;
      let hits = 0;
      for (const tok of qTokens) {
        const f = tf.get(tok);
        if (!f) continue;
        hits++;
        const df = this.df.get(tok) || 0;
        const idf = Math.log(1 + (this.docCount - df + 0.5) / (df + 0.5));
        bm25 += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (dl / this.avgdl))));
      }
      if (bm25 > 0) {
        const coverageBoost = (hits / qTokens.length) * 0.8;
        let norm = (bm25 + coverageBoost) / (bm25 + coverageBoost + 2.5);
        const text = this.chunks[i].text;
        const lowerText = text.toLowerCase();
        if (rawPhrases.some((p) => lowerText.includes(p))) norm = Math.min(1, norm + 0.08);
        if (cjkPhrases.length) {
          let phraseHits = 0;
          for (const p of cjkPhrases) if (text.includes(p)) phraseHits++;
          if (phraseHits > 0) norm = Math.min(1, norm + Math.min(0.14, phraseHits * 0.045));
        }
        scores[i] = norm;
      }
    }
    return scores;
  }
}

const prepareCastMembers = (cast) => {
  const out = [];
  for (const c of cast || []) {
    if (!c) continue;
    const rawNames = typeof c === "string"
      ? [c]
      : [c.name, c.fullName, c.character, c.key, ...(Array.isArray(c.aliases) ? c.aliases : [])];
    const normNames = [...new Set(rawNames.map((r) => normName(r)).filter(Boolean))];
    const charKeys = [...new Set(rawNames.flatMap((r) => resolveCharKeysFromHint(r)))];
    if (normNames.length || charKeys.length) {
      out.push({ normNames, charKeys });
    }
  }
  return out;
};

const isDirectingStage = (stage) => stage === "storyboard" || stage === "directing" || stage === "voice";

const computeRecencyFactor = (chunk) => {
  if (!chunk || chunk.type === "persona") return 0;
  if (typeof chunk.eventNum === "number" && Number.isFinite(chunk.eventNum) && chunk.eventNum > 0) {
    // Normalize episode / advId into a gentle [0, 1] recency factor without dominating relevance.
    return clamp(Math.log10(chunk.eventNum + 1) / 4.5, 0, 1);
  }
  return 0;
};

const charAffinityPrecomputed = (chunk, chunkHaystack, chunkCharKeys, preparedCast, stage) => {
  let score = 0;
  let matchedCastCount = 0;
  if (preparedCast.length > 0) {
    for (const member of preparedCast) {
      let hit = false;
      for (const k of member.charKeys) {
        if (chunkCharKeys.has(k)) { hit = true; break; }
      }
      if (!hit && chunkHaystack) {
        for (const cn of member.normNames) {
          if (cn.length >= 2 && chunkHaystack.includes(cn)) { hit = true; break; }
        }
      }
      if (hit) matchedCastCount += 1;
    }
    if (matchedCastCount >= 2) score += 0.11;
    else if (matchedCastCount === 1) score += 0.04;
  }
  if (stage === "cast" && (chunk.sourceKind === "canon_story" || chunk.sourceKind === "worldview_lore")) {
    score += 0.05;
  } else if ((stage === "dialogue" || stage === "polish") && chunk.sourceKind === "dialogue_voice") {
    score += 0.06;
  } else if (isDirectingStage(stage) && chunk.sourceKind === "directing_precedent") {
    score += 0.10;
  }
  return { charScore: Math.min(0.18, score), matchedCastCount };
};

const mergeSceneTexts = (aText, bText) => {
  const curLines = String(aText || "").split("\n");
  const nextLines = String(bText || "").split("\n");
  const header = curLines[0] || "";
  const curBody = curLines.slice(1);
  const nextBody = nextLines[0]?.startsWith("[") ? nextLines.slice(1) : nextLines;
  const tailSet = new Set(curBody.slice(-4));
  const extra = nextBody.filter((l) => !tailSet.has(l));
  return [header, ...curBody, ...extra].join("\n");
};

const getSectionQuotas = (stage, charBudget, maxChunks, wantDirecting) => {
  if (isDirectingStage(stage) && wantDirecting) {
    return [
      { kind: "directing_precedent", charCap: Math.round(charBudget * 0.55), maxSlots: Math.max(2, Math.ceil(maxChunks * 0.55)) },
      { kind: "canon_story", charCap: Math.round(charBudget * 0.25), maxSlots: Math.max(1, Math.ceil(maxChunks * 0.25)) },
      { kind: "worldview_lore", charCap: Math.round(charBudget * 0.25), maxSlots: Math.max(1, Math.ceil(maxChunks * 0.25)) },
    ];
  }
  if (stage === "cast") {
    return [
      { kind: "canon_story", charCap: Math.round(charBudget * 0.55), maxSlots: Math.max(2, Math.ceil(maxChunks * 0.55)) },
      { kind: "worldview_lore", charCap: Math.round(charBudget * 0.30), maxSlots: Math.max(1, Math.ceil(maxChunks * 0.35)) },
      { kind: "dialogue_voice", charCap: Math.round(charBudget * 0.20), maxSlots: Math.max(1, Math.ceil(maxChunks * 0.25)) },
    ];
  }
  return [
    { kind: "canon_story", charCap: Math.round(charBudget * 0.45), maxSlots: Math.max(2, Math.ceil(maxChunks * 0.45)) },
    { kind: "dialogue_voice", charCap: Math.round(charBudget * 0.35), maxSlots: Math.max(2, Math.ceil(maxChunks * 0.40)) },
    { kind: "worldview_lore", charCap: Math.round(charBudget * 0.25), maxSlots: Math.max(1, Math.ceil(maxChunks * 0.25)) },
  ];
};

const mergeAdjacentChunks = (ranked, mergeGap = 4) => {
  if (!ranked.length || mergeGap < 0) return ranked;
  const byScenario = new Map();
  const others = [];
  for (const item of ranked) {
    const sid = item.chunk.scenarioId;
    if (!sid || item.chunk.type === "persona") {
      others.push(item);
      continue;
    }
    if (!byScenario.has(sid)) byScenario.set(sid, []);
    byScenario.get(sid).push(item);
  }

  const merged = [...others];
  for (const group of byScenario.values()) {
    group.sort((a, b) => a.chunk.lineStart - b.chunk.lineStart);
    let cur = { ...group[0], chunk: { ...group[0].chunk } };
    for (let i = 1; i < group.length; i++) {
      const next = group[i];
      if (next.chunk.lineStart - cur.chunk.lineEnd <= mergeGap) {
        const curLines = cur.chunk.text.split("\n");
        const nextLines = next.chunk.text.split("\n");
        const header = curLines[0];
        const curBody = curLines.slice(1);
        const nextBody = nextLines[0]?.startsWith("[") ? nextLines.slice(1) : nextLines;
        const tailSet = new Set(curBody.slice(-4));
        const extra = nextBody.filter((l) => !tailSet.has(l));
        cur.chunk.text = [header, ...curBody, ...extra].join("\n");
        if (cur.chunk.jpText && next.chunk.jpText) {
          const curJp = cur.chunk.jpText.split("\n");
          const nextJp = next.chunk.jpText.split("\n");
          const jpTail = new Set(curJp.slice(-4));
          const extraJp = nextJp.slice(1).filter((l) => !jpTail.has(l));
          cur.chunk.jpText = [...curJp, ...extraJp].join("\n");
        }
        if (Array.isArray(cur.chunk.chars) || Array.isArray(next.chunk.chars)) {
          cur.chunk.chars = [...new Set([...(cur.chunk.chars || []), ...(next.chunk.chars || [])])];
        }
        cur.chunk.lineEnd = Math.max(cur.chunk.lineEnd, next.chunk.lineEnd);
        if (next.score > cur.score || (cur.expanded && !next.expanded)) {
          cur.chunk.id = next.chunk.id;
          cur.chunk.sourceKind = next.chunk.sourceKind;
          cur.expanded = Boolean(next.expanded);
        }
        cur.score = Math.max(cur.score, next.score);
      } else {
        merged.push(cur);
        cur = { ...next, chunk: { ...next.chunk } };
      }
    }
    merged.push(cur);
  }

  merged.sort((a, b) => b.score - a.score);
  return merged;
};

const formatPromptBlock = (sections, { stage = "dialogue" } = {}) => {
  const parts = [];
  if (sections.canonPlot?.length) {
    parts.push(
      "### 相关官方剧情与事件参考\n" +
      sections.canonPlot.map((x) => x.text).join("\n\n"),
    );
  }
  if (sections.dialogueVoice?.length && stage !== "cast") {
    parts.push(
      "### 角色口吻与互动对白样本\n" +
      sections.dialogueVoice.map((x) => x.text).join("\n\n"),
    );
  }
  if (sections.worldviewLore?.length) {
    parts.push(
      "### 世界观与角色补充设定\n" +
      sections.worldviewLore.map((x) => x.text).join("\n\n"),
    );
  }
  if (sections.directingPrecedents?.length && stage !== "cast") {
    parts.push(
      "### 官方分镜与演出范例（动作/表情/镜头/音效节奏参考）\n" +
      sections.directingPrecedents.map((x) => x.text).join("\n\n"),
    );
  }
  if (!parts.length) return "";
  const header = "## 官方剧情与设定参考（仅作事实、关系、口吻与演出节奏参考，严禁照抄原句或复述原剧情）";
  return `${header}\n${parts.join("\n\n")}`;
};

export const buildRetrievalQueries = ({
  prompt = "",
  event = "",
  location = "",
  cast = [],
  retrievalQueries = null,
  outline = [],
  stage = "dialogue",
} = {}) => {
  const queries = [];
  const add = (q) => {
    const s = String(q || "").replace(/\s+/g, " ").trim();
    if (s && !queries.includes(s)) queries.push(s);
  };
  if (Array.isArray(retrievalQueries)) {
    for (const q of retrievalQueries) add(q);
  } else if (retrievalQueries && typeof retrievalQueries === "object") {
    if (isDirectingStage(stage)) add(retrievalQueries.directing);
    add(retrievalQueries.plot);
    add(retrievalQueries.voice);
    add(retrievalQueries.worldview);
  }
  const plotQuery = [prompt, event].filter(Boolean).join(" ").trim();
  add(plotQuery);
  const castNames = (cast || []).map((c) => (typeof c === "string" ? c : c?.name || c?.fullName || "")).filter(Boolean);
  if (castNames.length >= 2) {
    add(`${castNames.join(" ")} ${location || ""} 互动`.trim());
  } else if (castNames.length || location) {
    add([castNames.join(" "), location, Array.isArray(outline) && outline[0] ? outline[0] : ""].filter(Boolean).join(" "));
  }
  // Cross-lingual JP entity bridge query so CN prompts recall JP bdon.moe official episodes.
  const entitySeed = [prompt, event, location, ...castNames].filter(Boolean).join(" ");
  const extracted = extractCanonicalEntityTokens(entitySeed);
  if (extracted.bridgeTerms.length > 0) {
    add([...extracted.bridgeTerms.slice(0, 8), event, location].filter(Boolean).join(" "));
  }
  return queries.slice(0, 5);
};

const buildPrimaryRerankQuery = ({ prompt = "", event = "", cast = [], location = "" } = {}) => {
  const castNames = (cast || []).map((c) => (typeof c === "string" ? c : c?.name || c?.fullName || "")).filter(Boolean);
  return [
    String(prompt || "").trim(),
    event && event !== prompt ? String(event).trim() : "",
    castNames.length ? `角色: ${castNames.join("、")}` : "",
    location ? `地点: ${location}` : "",
  ].filter(Boolean).join(" | ").slice(0, 600);
};

export class CanonRetriever {
  constructor({ config = {}, chunks = [], embeddingClient = null, rerankClient = null, pruneStaleCache = undefined, logger = console } = {}) {
    this.config = config || {};
    this.domain = RAG_DOMAIN;
    this.adaptive = {
      minScore: 0.42,
      highScore: 0.62,
      relativeDropRatio: 0.78,
      elbowDropDelta: 0.065,
      minChunks: 0,
      maxChunks: 12,
      softCharBudget: 1800,
      maxCharBudget: 4800,
      maxPerStory: 2,
      mergeAdjacentGap: 4,
      expandAdjacentContext: true,
      ...(this.config.adaptive || {}),
    };
    this.candidatePool = Math.max(4, Math.min(128, Math.round(Number(this.config.rerank?.candidatePool || 32))));
    this.enabled = this.config.enabled !== false;
    this.fallbackLexical = this.config.fallbackLexical !== false;
    this.embeddingClient = embeddingClient;
    this.rerankClient = rerankClient;
    this.logger = logger;
    // Enforce Ournotes-only domain isolation even if chunks are passed directly.
    this.chunks = (Array.isArray(chunks) ? chunks : []).filter((c) => c && (!c.domain || c.domain === RAG_DOMAIN));
    this.corpusFingerprint = computeCorpusFingerprint(this.chunks);
    this.lexical = new LexicalIndex(this.chunks);
    this._scenarioChunksMap = this._buildScenarioMap(this.chunks);
    this._recencyFactors = new Float32Array(this.chunks.length);
    this._chunkHaystacks = new Array(this.chunks.length);
    this._chunkCharKeySets = new Array(this.chunks.length);

    for (let i = 0; i < this.chunks.length; i++) {
      const c = this.chunks[i];
      this._recencyFactors[i] = computeRecencyFactor(c);
      const hay = normName(`${(c.chars || []).join(" ")} ${c.story || ""} ${String(c.text || "").slice(0, 180)}`);
      this._chunkHaystacks[i] = hay;
      const keySet = new Set(Array.isArray(c.charKeys) ? c.charKeys : []);
      for (const k of extractCanonicalEntityTokens(`${(c.chars || []).join(" ")} ${c.story || ""} ${String(c.text || "").slice(0, 180)}`).charKeys) {
        keySet.add(k);
      }
      this._chunkCharKeySets[i] = keySet;
    }

    this._store = null;
    this._fullIndex = null;
    this._storyCatalogCache = null;
    this._pruneStaleCache = pruneStaleCache;
    if (this.config.cacheDir && this.chunks.length > 0 && pruneStaleCache !== false) {
      const store = this._ensureStore();
      if (store.size > 0) {
        const validHashes = new Set(this.chunks.map((c) => c.chunkHash));
        let overlap = 0;
        for (const h of validHashes) if (store.has(h)) overlap += 1;
        const isFullCorpus = pruneStaleCache === true ||
          (this.chunks.length >= store.size * 0.7 && overlap >= store.size * 0.7);
        if (isFullCorpus) {
          const pruned = store.prune(validHashes);
          if (pruned > 0) {
            try { store.save(); } catch { /* non-fatal cache prune save error */ }
          }
        }
      }
    }
  }

  get chunkCount() {
    return this.chunks.length;
  }

  /**
   * Drill-down API: expand consecutive chunks around `aroundLine` for a given `scenarioId`.
   */
  expandScenarioContext(scenarioId, aroundLine = undefined, radiusChunks = 2) {
    const list = this._scenarioChunksMap.get(String(scenarioId || ""));
    if (!list || !list.length) return null;
    const radius = Math.max(0, Math.floor(Number(radiusChunks) || 0));
    let centerIdx = 0;
    if (aroundLine !== undefined && Number.isFinite(Number(aroundLine))) {
      const target = Number(aroundLine);
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (target >= c.lineStart && target <= c.lineEnd) {
          bestIdx = i;
          break;
        }
        const dist = Math.min(Math.abs(target - c.lineStart), Math.abs(target - c.lineEnd));
        if (dist < bestDist) {
          bestDist = dist;
          bestIdx = i;
        }
      }
      centerIdx = bestIdx;
    }

    const startIdx = Math.max(0, centerIdx - radius);
    const endIdx = Math.min(list.length - 1, centerIdx + radius);
    const slice = list.slice(startIdx, endIdx + 1);

    let mergedText = slice[0].text;
    for (let i = 1; i < slice.length; i++) {
      mergedText = mergeSceneTexts(mergedText, slice[i].text);
    }
    const anchor = slice[0];
    return {
      scenarioId: anchor.scenarioId,
      storyId: anchor.storyId,
      story: anchor.story,
      ...(anchor.ep ? { ep: anchor.ep } : {}),
      ...(anchor.epTitle ? { epTitle: anchor.epTitle } : {}),
      ...(anchor.unit ? { unit: anchor.unit } : {}),
      ...(anchor.eventNum !== undefined ? { eventNum: anchor.eventNum } : {}),
      ...(anchor.lang ? { lang: anchor.lang } : {}),
      totalChunks: list.length,
      windowStartIdx: startIdx,
      windowEndIdx: endIdx,
      lineStart: slice[0].lineStart,
      lineEnd: slice[slice.length - 1].lineEnd,
      text: mergedText,
      chunks: slice,
    };
  }

  _getStoryCatalog() {
    if (this._storyCatalogCache) return this._storyCatalogCache;
    const byStory = new Map();
    for (const chunk of this.chunks) {
      let item = byStory.get(chunk.storyId);
      if (!item) {
        item = {
          storyId: chunk.storyId,
          story: chunk.story,
          type: chunk.type,
          sourceKind: chunk.sourceKind,
          ...(chunk.unit ? { unit: chunk.unit } : {}),
          ...(chunk.eventNum !== undefined ? { eventNum: chunk.eventNum } : {}),
          ...(chunk.lang ? { lang: chunk.lang } : {}),
          _sourceKinds: new Set(chunk.sourceKind ? [chunk.sourceKind] : []),
          _charSet: new Set(),
          _scenarioMap: new Map(),
        };
        byStory.set(chunk.storyId, item);
      } else {
        if (!item.unit && chunk.unit) item.unit = chunk.unit;
        if (item.eventNum === undefined && chunk.eventNum !== undefined) item.eventNum = chunk.eventNum;
        if (chunk.sourceKind) item._sourceKinds.add(chunk.sourceKind);
      }
      for (const ch of chunk.chars || []) item._charSet.add(ch);
      for (const ck of chunk.charKeys || []) item._charSet.add(ck);

      const existingSc = item._scenarioMap.get(chunk.scenarioId);
      if (existingSc) {
        existingSc.chunkCount += 1;
      } else {
        item._scenarioMap.set(chunk.scenarioId, {
          scenarioId: chunk.scenarioId,
          ...(chunk.ep ? { ep: chunk.ep } : {}),
          ...(chunk.epTitle ? { epTitle: chunk.epTitle } : {}),
          chunkCount: 1,
        });
      }
    }

    const catalog = [];
    for (const item of byStory.values()) {
      const scenarios = [...item._scenarioMap.values()];
      const storyChars = [...item._charSet];
      const hay = [
        item.story,
        item.storyId,
        item.unit || "",
        ...storyChars,
        ...scenarios.map((s) => `${s.scenarioId} ${s.epTitle || ""}`),
      ].join(" ");
      catalog.push({
        storyId: item.storyId,
        story: item.story,
        type: item.type,
        sourceKind: item.sourceKind,
        ...(item.unit ? { unit: item.unit } : {}),
        ...(item.eventNum !== undefined ? { eventNum: item.eventNum } : {}),
        ...(item.lang ? { lang: item.lang } : {}),
        chars: storyChars,
        scenarios,
        _sourceKinds: item._sourceKinds,
        _hayLower: hay.toLowerCase(),
        _hayTokens: new Set(tokenizeForLexical(hay)),
      });
    }
    catalog.sort((a, b) => {
      const recA = a.eventNum ?? 0;
      const recB = b.eventNum ?? 0;
      if (recB !== recA) return recB - recA;
      return String(a.storyId).localeCompare(String(b.storyId));
    });
    this._storyCatalogCache = catalog;
    return catalog;
  }

  /**
   * Drill-down API: list indexed official Our Notes stories / lore entries with optional filtering.
   */
  listAvailableStories(filter = {}) {
    const catalog = this._getStoryCatalog();
    const queryText = String(filter?.query || "").trim();
    const queryLower = queryText.toLowerCase();
    const queryTokens = queryText ? [...new Set(tokenizeForLexical(queryText))] : null;
    const filterUnit = filter?.unit || filter?.band
      ? resolveBandLabel(filter.unit || filter.band) || String(filter.unit || filter.band).trim()
      : "";
    const limit = typeof filter?.limit === "number" && filter.limit > 0 ? Math.floor(filter.limit) : 50;

    const results = [];
    for (const item of catalog) {
      if (filter?.sourceKind && !item._sourceKinds.has(filter.sourceKind)) continue;
      if (filterUnit && item.unit !== filterUnit) continue;

      if (queryText && queryTokens) {
        const hit = item._hayLower.includes(queryLower) ||
          queryTokens.some((t) => item._hayTokens.has(t));
        if (!hit) continue;
      }

      const { _sourceKinds: _sk, _hayLower: _hl, _hayTokens: _ht, ...summary } = item;
      results.push({
        ...summary,
        chars: [...summary.chars],
        scenarios: summary.scenarios.map((sc) => ({ ...sc })),
      });
      if (results.length >= limit) break;
    }

    return results;
  }

  /**
   * Structured retrieval entry point: standard adaptive retrieval + top-hit scenario context expansion
   * + relevant available story catalog summary for agent Phase-1 exploration.
   */
  async searchStructured(req = {}, options = {}) {
    const base = await this.retrieve(req);
    const radius = options.expandContextRadius ?? 1;
    const expandedContexts = [];
    const seenScenarios = new Set();

    const topScenarios = [
      ...(base.sections.canonPlot || []),
      ...(base.sections.dialogueVoice || []),
      ...(base.sections.directingPrecedents || []),
    ]
      .sort((a, b) => b.score - a.score)
      .slice(0, 3);

    for (const ex of topScenarios) {
      if (!ex.scenarioId || seenScenarios.has(ex.scenarioId)) continue;
      const midLine = Number.isFinite(ex.lineStart) && Number.isFinite(ex.lineEnd)
        ? Math.floor((ex.lineStart + ex.lineEnd) / 2)
        : undefined;
      const expanded = this.expandScenarioContext(ex.scenarioId, midLine, radius);
      if (expanded) {
        seenScenarios.add(ex.scenarioId);
        expandedContexts.push(expanded);
      }
    }

    const availableStories = options.includeAvailableStories === false
      ? []
      : this.listAvailableStories({
          query: [
            req.event,
            ...(req.cast || []).map((c) => (typeof c === "string" ? c : c?.name || c?.fullName || "")),
          ].filter(Boolean).join(" ") || req.prompt,
          limit: options.storyCatalogLimit ?? 20,
        });

    return {
      ...base,
      expandedContexts,
      availableStories,
    };
  }

  _buildScenarioMap(chunks) {
    const map = new Map();
    for (const c of chunks) {
      if (!c.scenarioId || c.type === "persona") continue;
      if (!map.has(c.scenarioId)) map.set(c.scenarioId, []);
      map.get(c.scenarioId).push(c);
    }
    for (const list of map.values()) {
      list.sort((a, b) => a.lineStart - b.lineStart);
    }
    return map;
  }

  _ensureStore(dims = 0) {
    const model = this.embeddingClient?.model || this.config.model || "qwen3-embedding-8b";
    const wantDims = dims || this.embeddingClient?.dimensions || this.config.dimensions || 0;
    if (!this._store) {
      this._store = new Sq8VectorStore({
        cacheDir: this.config.cacheDir || "",
        model,
        dims: wantDims,
        domain: this.domain,
        logger: this.logger,
      });
      this._store.load();
    } else if (wantDims > 0 && this._store.dims === 0) {
      this._store.dims = wantDims;
      this._store.load();
    }
    return this._store;
  }

  _tryLoadFullIndex(dims) {
    if (this._fullIndex) return this._fullIndex;
    if (!this.config.cacheDir) return null;
    const model = this.embeddingClient?.model || this.config.model || "qwen3-embedding-8b";
    const dir = path.join(this.config.cacheDir, cacheSubdirName({ domain: this.domain, model, dims }));
    const loaded = loadFullSq8Index(dir, { domain: this.domain, model, dims, corpusFingerprint: this.corpusFingerprint });
    if (loaded && loaded.count === this.chunks.length) {
      this._fullIndex = loaded;
      return loaded;
    }
    return null;
  }

  async _ensureEmbeddingsForIndices(indices, signal) {
    const store = this._ensureStore();
    const missing = [];
    for (const idx of indices) {
      const c = this.chunks[idx];
      if (!store.has(c.chunkHash)) missing.push(c);
    }
    if (missing.length) {
      const res = await this.embeddingClient.embed(missing.map((c) => c.text), { isQuery: false, signal });
      if (res.dims && !store.dims) {
        store.dims = res.dims;
        store.load();
      }
      store.putBatch(missing.map((c, i) => ({ chunkHash: c.chunkHash, vector: res.vectors[i] })));
      store.save();
    }
    if (indices.length === this.chunks.length && this.chunks.length <= SMALL_CORPUS_THRESHOLD &&
        this.config.cacheDir && store.dims > 0) {
      const dims = store.dims;
      const scales = new Float32Array(this.chunks.length);
      const data = new Int8Array(this.chunks.length * dims);
      let allPresent = true;
      for (let i = 0; i < this.chunks.length; i++) {
        const row = store.get(this.chunks[i].chunkHash);
        if (!row) { allPresent = false; break; }
        scales[i] = row.scale;
        data.set(row.q, i * dims);
      }
      if (allPresent) {
        const model = this.embeddingClient?.model || this.config.model || "qwen3-embedding-8b";
        const dir = path.join(this.config.cacheDir, cacheSubdirName({ domain: this.domain, model, dims }));
        saveFullSq8Index(dir, {
          domain: this.domain, model, dims, corpusFingerprint: this.corpusFingerprint,
          chunks: this.chunks, scales, data,
        });
        this._fullIndex = { count: this.chunks.length, dims, scales, data };
      }
    }
    return store;
  }

  _expandAdjacentNeighbors(items, { topScore, charBudget, highScore, mergeGap }) {
    if (!this.adaptive.expandAdjacentContext || !items.length) return { items, expandedCount: 0 };
    const existingIds = new Set(items.map((x) => x.chunk.id));
    let usedChars = items.reduce((sum, x) => sum + x.chunk.text.length, 0);
    const additions = [];
    const maxTargets = 2;
    let expandedTargets = 0;

    for (const item of items) {
      if (expandedTargets >= maxTargets) break;
      const c = item.chunk;
      if (!c.scenarioId || c.type === "persona") continue;
      if (item.score < highScore && item.score < topScore * 0.92) continue;
      const group = this._scenarioChunksMap.get(c.scenarioId);
      if (!group || group.length < 2) continue;
      const pos = group.findIndex((g) => g.id === c.id);
      if (pos < 0) continue;
      expandedTargets++;

      for (const neighborIdx of [pos - 1, pos + 1]) {
        if (neighborIdx < 0 || neighborIdx >= group.length) continue;
        const nb = group[neighborIdx];
        if (existingIds.has(nb.id)) continue;
        const gap = neighborIdx < pos ? c.lineStart - nb.lineEnd : nb.lineStart - c.lineEnd;
        if (gap > Math.max(mergeGap, WINDOW_LINES)) continue;
        if (usedChars + nb.text.length > charBudget + 400) continue;
        existingIds.add(nb.id);
        usedChars += nb.text.length;
        additions.push({ chunk: nb, score: item.score * 0.98, dense: item.dense, lex: item.lex, expanded: true });
      }
    }
    return {
      items: additions.length ? [...items, ...additions] : items,
      expandedCount: additions.length,
    };
  }

  _isChunkAllowedForStage(chunk, { stage, wantDirecting }) {
    if (chunk.sourceKind === "directing_precedent") {
      return wantDirecting;
    }
    if (isDirectingStage(stage) && wantDirecting && chunk.sourceKind === "dialogue_voice") {
      // Storyboard/directing stage focuses on directing precedents + worldview cues, not raw voice samples.
      return false;
    }
    return true;
  }

  async retrieve({
    prompt = "",
    stage = "dialogue",
    cast = [],
    event = "",
    outline = [],
    location = "",
    retrievalQueries = null,
    includeDirecting = undefined,
    maxCharBudget = undefined,
    signal = null,
  } = {}) {
    const startedAt = Date.now();
    const model = this.embeddingClient?.model || this.config.model || "qwen3-embedding-8b";
    const rerankModel = this.rerankClient?.model || this.config.rerank?.model || "qwen3-reranker-8b";
    const wantDirecting = includeDirecting !== undefined ? Boolean(includeDirecting) : isDirectingStage(stage);
    const empty = (mode, queries = [], rerankMode = "disabled", rerankLatencyMs = 0) => ({
      domain: this.domain,
      mode,
      model,
      rerankMode,
      rerankModel,
      rerankLatencyMs,
      expandedCount: 0,
      queries,
      candidateCount: 0,
      selectedCount: 0,
      totalChars: 0,
      charBudget: 0,
      topScore: 0,
      latencyMs: Date.now() - startedAt,
      sections: { canonPlot: [], dialogueVoice: [], worldviewLore: [], directingPrecedents: [] },
      promptBlock: "",
    });

    if (!this.enabled || !this.chunks.length) {
      return empty(this.enabled ? "lexical_fallback" : "disabled");
    }

    const throwIfAborted = (err) => {
      if (!signal?.aborted) return;
      if (err !== undefined) throw err;
      const reason = signal.reason;
      if (reason instanceof Error) throw reason;
      const abortErr = new Error(typeof reason === "string" && reason ? reason : "The operation was aborted");
      abortErr.name = "AbortError";
      throw abortErr;
    };
    throwIfAborted();

    const queries = buildRetrievalQueries({ prompt, event, location, cast, retrievalQueries, outline, stage });
    if (!queries.length) return empty("disabled");

    const allowedIndices = [];
    for (let i = 0; i < this.chunks.length; i++) {
      if (this._isChunkAllowedForStage(this.chunks[i], { stage, wantDirecting })) {
        allowedIndices.push(i);
      }
    }
    if (!allowedIndices.length) return empty("lexical_fallback", queries);

    const preparedCast = prepareCastMembers(cast);
    const lexScores = this.lexical.scoreAll(queries);
    const charScores = new Float32Array(this.chunks.length);
    const matchedCastCounts = new Uint8Array(this.chunks.length);
    for (const i of allowedIndices) {
      const aff = charAffinityPrecomputed(
        this.chunks[i],
        this._chunkHaystacks[i],
        this._chunkCharKeySets[i],
        preparedCast,
        stage,
      );
      charScores[i] = aff.charScore;
      matchedCastCounts[i] = aff.matchedCastCount;
    }

    // ---- Stage 1: Wide Multi-Channel Recall + RRF (k=60) ---------------------------------------------------
    let denseAvailable = false;
    const denseScores = new Float32Array(this.chunks.length);
    const denseRank = new Map();

    if (this.embeddingClient?.available) {
      try {
        const qRes = await this.embeddingClient.embed(queries, { isQuery: true, signal });
        throwIfAborted();
        const qVecs = qRes.vectors;
        const dims = qRes.dims;
        if (qVecs.length && dims > 0) {
          const full = this._tryLoadFullIndex(dims);
          let candidateIndices;
          if (full || this.chunks.length <= SMALL_CORPUS_THRESHOLD) {
            candidateIndices = allowedIndices;
          } else {
            // Preserve ALL already-cached chunk vectors + incrementally embed top-M uncached candidates.
            const store = this._ensureStore(dims);
            const cachedIndices = [];
            const uncachedScored = [];
            for (const i of allowedIndices) {
              if (store.has(this.chunks[i].chunkHash)) {
                cachedIndices.push(i);
              } else {
                const preScore = 0.78 * lexScores[i] + 0.16 * charScores[i] + 0.06 * this._recencyFactors[i];
                if (preScore > 0) uncachedScored.push({ i, s: preScore });
              }
            }
            if (uncachedScored.length === 0) {
              candidateIndices = cachedIndices;
            } else {
              uncachedScored.sort((a, b) => b.s - a.s);
              const topUncached = uncachedScored.slice(0, LARGE_CORPUS_PREFILTER_M).map((x) => x.i);
              candidateIndices = [...cachedIndices, ...topUncached];
            }
          }

          if (candidateIndices.length > 0) {
            const store = full ? null : await this._ensureEmbeddingsForIndices(candidateIndices, signal);
            throwIfAborted();
            denseAvailable = true;
            const denseList = [];
            for (const idx of candidateIndices) {
              const chunk = this.chunks[idx];
              let maxCos = -1;
              let sumCos = 0;
              let validCos = 0;
              for (const qv of qVecs) {
                const cos = full
                  ? dotSq8(qv, full.scales[idx], full.data, idx * dims, dims)
                  : store.dot(chunk.chunkHash, qv);
                if (cos === null) continue;
                if (cos > maxCos) maxCos = cos;
                sumCos += cos;
                validCos++;
              }
              const sDense = validCos ? clamp(0.75 * maxCos + 0.25 * (sumCos / validCos), 0, 1) : 0;
              denseScores[idx] = sDense;
              if (sDense > 0) denseList.push({ idx, s: sDense });
            }
            denseList.sort((a, b) => b.s - a.s);
            for (let r = 0; r < Math.min(STAGE1_CHANNEL_TOP_K, denseList.length); r++) {
              denseRank.set(denseList[r].idx, r + 1);
            }
          }
        }
      } catch (e) {
        throwIfAborted(e);
        if (e instanceof Error && e.name === "AbortError") throw e;
        if (!this.fallbackLexical) throw e;
        this.logger?.warn?.(`RAG embedding failed (${e.message}); falling back to lexical retrieval`);
      }
    }

    if (!denseAvailable && !this.fallbackLexical) return empty("disabled", queries);

    const lexList = [];
    const charList = [];
    for (const i of allowedIndices) {
      if (lexScores[i] > 0) lexList.push({ idx: i, s: lexScores[i] });
      if (charScores[i] > 0) charList.push({ idx: i, s: charScores[i] });
    }
    lexList.sort((a, b) => b.s - a.s);
    charList.sort((a, b) => b.s - a.s);

    const lexRank = new Map();
    for (let r = 0; r < Math.min(STAGE1_CHANNEL_TOP_K, lexList.length); r++) lexRank.set(lexList[r].idx, r + 1);
    const charRank = new Map();
    for (let r = 0; r < Math.min(STAGE1_CHANNEL_TOP_K, charList.length); r++) charRank.set(charList[r].idx, r + 1);

    const poolIndices = new Set([...denseRank.keys(), ...lexRank.keys()]);
    if (poolIndices.size < this.candidatePool) {
      for (const idx of charRank.keys()) {
        if (lexScores[idx] > 0 || denseScores[idx] > 0) poolIndices.add(idx);
      }
    }

    const rrfCandidates = [];
    for (const idx of poolIndices) {
      const rDense = denseRank.get(idx);
      const rLex = lexRank.get(idx);
      const rChar = charRank.get(idx);
      const baseRrf = denseAvailable
        ? (rDense ? 1.0 / (RRF_K + rDense) : 0) + (rLex ? 0.75 / (RRF_K + rLex) : 0) + (rChar ? 0.40 / (RRF_K + rChar) : 0)
        : (rLex ? 1.0 / (RRF_K + rLex) : 0) + (rChar ? 0.45 / (RRF_K + rChar) : 0);
      const rrf = baseRrf + 0.002 * this._recencyFactors[idx];
      rrfCandidates.push({
        idx,
        chunk: this.chunks[idx],
        rrf,
        dense: denseScores[idx],
        lex: lexScores[idx],
        charScore: charScores[idx],
      });
    }
    rrfCandidates.sort((a, b) => b.rrf - a.rrf);

    // Reserve minority pool slots by sourceKind so canon_story cannot crowd out dialogue_voice / worldview_lore before rerank.
    const stage2Set = new Set();
    const reserveForKind = (kind, limit) => {
      let count = 0;
      for (const cand of rrfCandidates) {
        if (count >= limit) break;
        if (cand.chunk.sourceKind !== kind) continue;
        if (cand.lex <= 0 && cand.dense <= 0 && cand.charScore < 0.12) continue;
        stage2Set.add(cand);
        count += 1;
      }
    };
    const reserveCap = Math.max(1, Math.min(4, Math.floor(this.candidatePool / 6)));
    if (wantDirecting && isDirectingStage(stage)) {
      reserveForKind("directing_precedent", Math.min(8, Math.floor(this.candidatePool / 3)));
      reserveForKind("worldview_lore", reserveCap);
    } else {
      reserveForKind("dialogue_voice", reserveCap);
      reserveForKind("worldview_lore", reserveCap);
    }
    for (const cand of rrfCandidates) {
      if (stage2Set.size >= this.candidatePool) break;
      stage2Set.add(cand);
    }
    const stage2Pool = [...stage2Set];

    // ---- Stage 2: Cross-Encoder Reranking & Calibrated Fusion ---------------------------------------------
    let rerankMode = this.rerankClient?.enabled ? "fallback" : "disabled";
    let rerankLatencyMs = 0;
    const rerankScoreByPoolIdx = new Map();

    if (this.rerankClient?.available && stage2Pool.length) {
      try {
        const primaryQuery = buildPrimaryRerankQuery({ prompt, event, cast, location });
        const rrRes = await this.rerankClient.rerank({
          query: primaryQuery,
          documents: stage2Pool.map((item) => item.chunk.text),
          topN: stage2Pool.length,
          signal,
        });
        throwIfAborted();
        rerankLatencyMs = rrRes.latencyMs || 0;
        if (rrRes.results.length) {
          rerankMode = "reranked";
          for (const row of rrRes.results) {
            if (row.index >= 0 && row.index < stage2Pool.length) {
              rerankScoreByPoolIdx.set(row.index, row.score);
            }
          }
        }
      } catch (e) {
        throwIfAborted(e);
        if (e instanceof Error && e.name === "AbortError") throw e;
        rerankMode = "fallback";
        this.logger?.warn?.(`RAG rerank failed (${e.message}); falling back to Stage-1 fusion`);
      }
    }

    const mode = denseAvailable ? "hybrid" : "lexical_fallback";
    const ad = this.adaptive;
    const effectiveMinScore = (mode === "hybrid" || rerankMode === "reranked")
      ? ad.minScore
      : Math.min(ad.minScore, 0.35);
    const castHintCount = preparedCast.length;

    const scored = [];
    for (let poolIdx = 0; poolIdx < stage2Pool.length; poolIdx++) {
      const item = stage2Pool[poolIdx];
      const sRerank = rerankScoreByPoolIdx.get(poolIdx);
      let baseScore;
      if (rerankMode === "reranked" && sRerank !== undefined) {
        baseScore = denseAvailable
          ? 0.65 * sRerank + 0.20 * item.dense + 0.10 * item.lex + 0.05 * item.charScore
          : 0.72 * sRerank + 0.20 * item.lex + 0.08 * item.charScore;
      } else {
        baseScore = denseAvailable
          ? 0.72 * item.dense + 0.20 * item.lex + 0.08 * item.charScore
          : 0.85 * item.lex + 0.15 * item.charScore;
      }
      // Strictly gate on unweighted base relevance so unrelated queries never leak false positives.
      if (baseScore < effectiveMinScore) continue;
      const recencyBoost = item.chunk.sourceKind === "worldview_lore" ? 0 : 0.04 * this._recencyFactors[item.idx];
      const cooccur = castHintCount >= 2 && matchedCastCounts[item.idx] >= 2
        ? (matchedCastCounts[item.idx] >= 3 ? 0.08 : 0.05)
        : 0;
      const finalScore = Math.min(1.2, baseScore + recencyBoost + cooccur);
      scored.push({
        chunk: item.chunk,
        score: finalScore,
        dense: item.dense,
        lex: item.lex,
        charScore: item.charScore,
        ...(sRerank !== undefined ? { rerankScore: sRerank } : {}),
        ...(recencyBoost > 0 ? { recencyBoost } : {}),
      });
    }

    // ---- Stage 3: Per-Kind Adaptive Cutoff + ±1 Context Expansion + Balanced Section Quotas ---------------
    if (!scored.length) {
      return { ...empty(mode, queries, rerankMode, rerankLatencyMs), candidateCount: stage2Pool.length };
    }
    scored.sort((a, b) => b.score - a.score);

    const topScore = scored[0].score;
    const alpha = clamp((topScore - effectiveMinScore) / Math.max(0.05, ad.highScore - effectiveMinScore), 0, 1);
    const nHigh = scored.filter((item) => item.score >= ad.highScore).length;
    const effectiveMaxBudget = Math.min(
      ad.maxCharBudget,
      Number.isFinite(Number(maxCharBudget)) && Number(maxCharBudget) > 0 ? Number(maxCharBudget) : ad.maxCharBudget,
    );
    let charBudget = clamp(
      Math.round(ad.softCharBudget * (0.45 + 0.55 * alpha) + Math.min(nHigh, 6) * 450),
      Math.min(600, effectiveMaxBudget),
      effectiveMaxBudget,
    );
    if (stage === "cast") charBudget = Math.min(charBudget, 1500);

    // Per-sourceKind adaptive cutoff so high-scoring plot hits don't cut off voice/lore/directing facets.
    const cut = [];
    for (const kind of ["canon_story", "dialogue_voice", "worldview_lore", "directing_precedent"]) {
      const group = scored.filter((item) => item.chunk.sourceKind === kind);
      if (!group.length) continue;
      const groupTop = group[0].score;
      for (let i = 0; i < group.length; i++) {
        const item = group[i];
        if (i > 0 && item.score < groupTop * ad.relativeDropRatio && i >= ad.minChunks) break;
        if (i >= 2 && item.score < ad.highScore && (group[i - 1].score - item.score) >= ad.elbowDropDelta &&
            i >= ad.minChunks) {
          break;
        }
        cut.push(item);
        if (i + 1 >= ad.maxChunks) break;
      }
    }
    cut.sort((a, b) => b.score - a.score);

    const { items: expandedItems, expandedCount } = this._expandAdjacentNeighbors(cut, {
      topScore, charBudget, highScore: ad.highScore, mergeGap: ad.mergeAdjacentGap,
    });
    const merged = mergeAdjacentChunks(expandedItems, ad.mergeAdjacentGap);

    const selected = [];
    const selectedIds = new Set();
    const perStory = new Map();
    let personaChunksCount = 0;
    const maxPersonaChunks = stage === "dialogue" ? 2 : 4;
    let totalChars = 0;

    const trySelect = (item) => {
      if (selected.length >= ad.maxChunks) return false;
      if (selectedIds.has(item.chunk.id)) return false;
      if (item.chunk.type === "persona" && personaChunksCount >= maxPersonaChunks) return false;
      const sid = item.chunk.storyId || item.chunk.scenarioId || item.chunk.id;
      const usedCount = perStory.get(sid) || 0;
      if (usedCount >= ad.maxPerStory) return false;
      if (selected.some((prev) => bigramJaccard(prev.chunk.text, item.chunk.text) > 0.75)) return false;
      const len = item.chunk.text.length;
      if (selected.length > 0 && totalChars + len > charBudget) return false;
      selected.push(item);
      selectedIds.add(item.chunk.id);
      perStory.set(sid, usedCount + 1);
      if (item.chunk.type === "persona") personaChunksCount++;
      totalChars += len;
      return true;
    };

    // Pass 1: Balanced per-section quotas so no single facet starves the others.
    const quotas = getSectionQuotas(stage, charBudget, ad.maxChunks, wantDirecting);
    for (const q of quotas) {
      let sectionChars = 0;
      let sectionCount = 0;
      const candidates = merged.filter((item) => item.chunk.sourceKind === q.kind);
      for (const item of candidates) {
        if (sectionCount >= q.maxSlots) break;
        const len = item.chunk.text.length;
        if (sectionCount > 0 && sectionChars + len > q.charCap) continue;
        if (trySelect(item)) {
          sectionChars += len;
          sectionCount += 1;
        }
      }
    }
    // Pass 2: Backfill remaining budget by global score.
    for (const item of merged) {
      if (selected.length >= ad.maxChunks) break;
      trySelect(item);
    }

    const toExcerpt = (item) => ({
      id: item.chunk.id,
      domain: this.domain,
      storyId: item.chunk.storyId,
      story: item.chunk.story,
      ...(item.chunk.ep ? { ep: item.chunk.ep } : {}),
      ...(item.chunk.epTitle ? { epTitle: item.chunk.epTitle } : {}),
      scenarioId: item.chunk.scenarioId,
      sourceKind: item.chunk.sourceKind,
      ...(item.chunk.unit ? { unit: item.chunk.unit } : {}),
      ...(item.chunk.lang ? { lang: item.chunk.lang } : {}),
      chars: item.chunk.chars,
      lineStart: item.chunk.lineStart,
      lineEnd: item.chunk.lineEnd,
      score: Math.round(item.score * 1000) / 1000,
      denseScore: Math.round((item.dense || 0) * 1000) / 1000,
      lexicalScore: Math.round((item.lex || 0) * 1000) / 1000,
      charScore: Math.round((item.charScore || 0) * 1000) / 1000,
      ...(item.rerankScore !== undefined ? { rerankScore: Math.round(item.rerankScore * 1000) / 1000 } : {}),
      ...(item.recencyBoost ? { recencyBoost: Math.round(item.recencyBoost * 1000) / 1000 } : {}),
      text: item.chunk.text,
      ...(item.chunk.jpText ? { jpText: item.chunk.jpText } : {}),
    });

    const sections = { canonPlot: [], dialogueVoice: [], worldviewLore: [], directingPrecedents: [] };
    for (const item of selected) {
      const ex = toExcerpt(item);
      if (ex.sourceKind === "directing_precedent") sections.directingPrecedents.push(ex);
      else if (ex.sourceKind === "worldview_lore") sections.worldviewLore.push(ex);
      else if (ex.sourceKind === "dialogue_voice") sections.dialogueVoice.push(ex);
      else sections.canonPlot.push(ex);
    }

    const promptBlock = formatPromptBlock(sections, { stage });
    return {
      domain: this.domain,
      mode,
      model,
      rerankMode,
      rerankModel,
      rerankLatencyMs,
      expandedCount,
      queries,
      candidateCount: stage2Pool.length,
      selectedCount: selected.length,
      totalChars,
      charBudget,
      topScore: Math.round(topScore * 1000) / 1000,
      latencyMs: Date.now() - startedAt,
      sections,
      promptBlock,
    };
  }

  /**
   * Convenience helper for storyboard / director agents to retrieve official staging, camera,
   * motion, expression, and BGM/SE precedents matching the scene & cast.
   */
  async retrieveDirectingPrecedents({ prompt = "", cast = [], location = "", tone = "", signal = null } = {}) {
    return this.retrieve({
      prompt,
      event: tone,
      stage: "storyboard",
      cast,
      location,
      includeDirecting: true,
      signal,
    });
  }
}

export const createCanonRetriever = ({
  config = {},
  personas = [],
  rootDir = "",
  siteDir = "",
  embeddingClient = null,
  rerankClient = null,
  logger = console,
} = {}) => {
  const ragCfg = config.llm?.rag || {};
  const chunks = ragCfg.enabled === false
    ? []
    : loadOurnotesCorpus({
        rootDir,
        siteDir,
        localDirs: ragCfg.localDirs || [],
        personas,
        useSiteStories: ragCfg.useSiteStories !== false,
        includePersonas: ragCfg.includePersonas !== false,
        includeDirecting: ragCfg.includeDirecting !== false,
        language: ragCfg.language || "zh-Hans",
        logger,
      });

  const allowPrivate = config.security?.allowPrivateServiceEndpoints === true;
  const client = embeddingClient || (ragCfg.enabled !== false
    ? new EmbeddingClient(ragCfg, {
        llmConfig: config.llm,
        apiKey: config.secrets?.ragApiKey || config.secrets?.llmApiKey || "",
        allowPrivate,
        logger,
      })
    : null);

  const reranker = rerankClient || (ragCfg.enabled !== false && ragCfg.rerank?.enabled !== false
    ? new RerankClient(ragCfg.rerank || {}, {
        ragConfig: ragCfg,
        llmConfig: config.llm,
        apiKey: config.secrets?.ragRerankApiKey || config.secrets?.ragApiKey || config.secrets?.llmApiKey || "",
        allowPrivate,
        logger,
      })
    : null);

  return new CanonRetriever({ config: ragCfg, chunks, embeddingClient: client, rerankClient: reranker, logger });
};
