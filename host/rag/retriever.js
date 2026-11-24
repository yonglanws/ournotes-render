// Adaptive Multi-Facet Canon Retriever for BanG Dream! Our Notes (`domain: "ournotes"`):
//   - Stage 1: Wide multi-channel recall (BM25+CJK+phrase top-64, cast/affinity boost, dense SQ8 top-64 / prefilter 160)
//              fused via Reciprocal Rank Fusion (RRF k=60) -> top `candidatePool` (default 32)
//   - Stage 2: `qwen3-reranker-8b` cross-encoder reranking & calibrated score fusion (graceful fallback on error)
//   - Stage 3: Adaptive variable-volume cutoff + ±1 adjacent-chunk context expansion + overlap-deduplicated merging
//   - Strict Ournotes-only domain isolation across chunks and disk caches
import path from "node:path";
import { normName } from "../tts/voices.js";
import { EmbeddingClient } from "./embeddingClient.js";
import { RerankClient } from "./rerankClient.js";
import { WINDOW_LINES, computeCorpusFingerprint, loadOurnotesCorpus } from "./storyCorpus.js";
import {
  RAG_DOMAIN, Sq8VectorStore, cacheSubdirName, dotSq8, loadFullSq8Index, saveFullSq8Index,
} from "./vectorIndex.js";

export const SMALL_CORPUS_THRESHOLD = 2000;
export const LARGE_CORPUS_PREFILTER_M = 160;
const STAGE1_CHANNEL_TOP_K = 64;
const RRF_K = 60;

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));
const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af]/u;

/**
 * Tokenize multilingual CJK + ASCII text into CJK character bigrams and lowercase ASCII word tokens.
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
      const toks = tokenizeForLexical(chunks[i].text);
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
    const phrases = queries.map((q) => String(q || "").trim().toLowerCase()).filter((q) => q.length >= 3);

    for (let i = 0; i < this.docCount; i++) {
      const tf = this.docTfs[i];
      const dl = this.docLengths[i] || 1;
      let bm25 = 0;
      for (const tok of qTokens) {
        const f = tf.get(tok);
        if (!f) continue;
        const df = this.df.get(tok) || 0;
        const idf = Math.log(1 + (this.docCount - df + 0.5) / (df + 0.5));
        bm25 += idf * ((f * (k1 + 1)) / (f + k1 * (1 - b + b * (dl / this.avgdl))));
      }
      if (bm25 > 0) {
        let norm = bm25 / (bm25 + 2.5);
        const lowerText = this.chunks[i].text.toLowerCase();
        if (phrases.some((p) => lowerText.includes(p))) norm = Math.min(1, norm + 0.08);
        scores[i] = norm;
      }
    }
    return scores;
  }
}

const buildCastNameSet = (cast) => {
  const out = new Set();
  for (const c of cast || []) {
    if (!c) continue;
    const list = typeof c === "string" ? [c] : [c.name, c.fullName, ...(Array.isArray(c.aliases) ? c.aliases : [])];
    for (const raw of list) {
      const n = normName(raw);
      if (n) out.add(n);
    }
  }
  return out;
};

const charAffinityScore = (chunk, castNames, stage) => {
  let score = 0;
  if (castNames.size && Array.isArray(chunk.chars) && chunk.chars.length) {
    let matches = 0;
    for (const c of chunk.chars) {
      const cn = normName(c);
      if (!cn) continue;
      for (const target of castNames) {
        if (cn === target || (cn.length >= 2 && target.length >= 2 && (cn.includes(target) || target.includes(cn)))) {
          matches++;
          break;
        }
      }
    }
    if (matches >= 2) score += 0.08;
    else if (matches === 1) score += 0.04;
  }
  if (stage === "cast" && (chunk.sourceKind === "canon_story" || chunk.sourceKind === "worldview_lore")) {
    score += 0.05;
  } else if (stage === "dialogue" && chunk.sourceKind === "dialogue_voice") {
    score += 0.05;
  }
  return Math.min(0.15, score);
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
        cur.chunk.lineEnd = Math.max(cur.chunk.lineEnd, next.chunk.lineEnd);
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
  if (sections.canonPlot.length) {
    parts.push(
      "### 相关官方剧情与事件参考\n" +
      sections.canonPlot.map((x) => x.text).join("\n\n"),
    );
  }
  if (sections.dialogueVoice.length && stage !== "cast") {
    parts.push(
      "### 角色口吻与互动对白样本\n" +
      sections.dialogueVoice.map((x) => x.text).join("\n\n"),
    );
  }
  if (sections.worldviewLore.length) {
    parts.push(
      "### 世界观与角色补充设定\n" +
      sections.worldviewLore.map((x) => x.text).join("\n\n"),
    );
  }
  if (!parts.length) return "";
  const header = "## 官方剧情与设定参考（仅作事实、关系与口吻参考，严禁照抄原句或复述原剧情）";
  return `${header}\n${parts.join("\n\n")}`;
};

export const buildRetrievalQueries = ({ prompt = "", event = "", location = "", cast = [], retrievalQueries = null, outline = [] } = {}) => {
  const queries = [];
  const add = (q) => {
    const s = String(q || "").replace(/\s+/g, " ").trim();
    if (s && !queries.includes(s)) queries.push(s);
  };
  if (retrievalQueries && typeof retrievalQueries === "object") {
    add(retrievalQueries.plot);
    add(retrievalQueries.voice);
    add(retrievalQueries.worldview);
  }
  const plotQuery = [prompt, event].filter(Boolean).join(" ").trim();
  add(plotQuery);
  const castNames = (cast || []).map((c) => (typeof c === "string" ? c : c?.name || c?.fullName || "")).filter(Boolean);
  if (castNames.length || location) {
    add([castNames.join(" "), location, Array.isArray(outline) && outline[0] ? outline[0] : ""].filter(Boolean).join(" "));
  }
  return queries.slice(0, 4);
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
  constructor({ config = {}, chunks = [], embeddingClient = null, rerankClient = null, logger = console } = {}) {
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
    this._store = null;
    this._fullIndex = null;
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

  async retrieve({
    prompt = "",
    stage = "dialogue",
    cast = [],
    event = "",
    outline = [],
    location = "",
    retrievalQueries = null,
    signal = null,
  } = {}) {
    const startedAt = Date.now();
    const model = this.embeddingClient?.model || this.config.model || "qwen3-embedding-8b";
    const rerankModel = this.rerankClient?.model || this.config.rerank?.model || "qwen3-reranker-8b";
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
      sections: { canonPlot: [], dialogueVoice: [], worldviewLore: [] },
      promptBlock: "",
    });

    if (!this.enabled || !this.chunks.length) {
      return empty(this.enabled ? "lexical_fallback" : "disabled");
    }

    const queries = buildRetrievalQueries({ prompt, event, location, cast, retrievalQueries, outline });
    if (!queries.length) return empty("disabled");

    const castNames = buildCastNameSet(cast);
    const lexScores = this.lexical.scoreAll(queries);
    const charScores = new Float32Array(this.chunks.length);
    for (let i = 0; i < this.chunks.length; i++) {
      charScores[i] = charAffinityScore(this.chunks[i], castNames, stage);
    }

    // ---- Stage 1: Wide Multi-Channel Recall + RRF (k=60) ---------------------------------------------------
    let denseAvailable = false;
    const denseScores = new Float32Array(this.chunks.length);
    const denseRank = new Map();

    if (this.embeddingClient?.available) {
      try {
        const qRes = await this.embeddingClient.embed(queries, { isQuery: true, signal });
        const qVecs = qRes.vectors;
        const dims = qRes.dims;
        if (qVecs.length && dims > 0) {
          const full = this._tryLoadFullIndex(dims);
          let candidateIndices;
          if (full || this.chunks.length <= SMALL_CORPUS_THRESHOLD) {
            candidateIndices = Array.from({ length: this.chunks.length }, (_, i) => i);
          } else {
            const pre = [];
            for (let i = 0; i < this.chunks.length; i++) {
              const s = 0.85 * lexScores[i] + 0.15 * charScores[i];
              if (s > 0) pre.push({ i, s });
            }
            pre.sort((a, b) => b.s - a.s);
            candidateIndices = pre.slice(0, LARGE_CORPUS_PREFILTER_M).map((x) => x.i);
          }

          const store = full ? null : await this._ensureEmbeddingsForIndices(candidateIndices, signal);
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
      } catch (e) {
        if (signal?.aborted) throw signal.reason || e;
        if (!this.fallbackLexical) throw e;
        this.logger?.warn?.(`RAG embedding failed (${e.message}); falling back to lexical retrieval`);
      }
    }

    if (!denseAvailable && !this.fallbackLexical) return empty("disabled", queries);

    const lexList = [];
    const charList = [];
    for (let i = 0; i < this.chunks.length; i++) {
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
    // Rescue cast-specific chunks if lexical/dense pool is sparse.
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
      const rrf = denseAvailable
        ? (rDense ? 1.0 / (RRF_K + rDense) : 0) + (rLex ? 0.75 / (RRF_K + rLex) : 0) + (rChar ? 0.35 / (RRF_K + rChar) : 0)
        : (rLex ? 1.0 / (RRF_K + rLex) : 0) + (rChar ? 0.45 / (RRF_K + rChar) : 0);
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
    const stage2Pool = rrfCandidates.slice(0, this.candidatePool);

    // ---- Stage 2: Cross-Encoder Reranking (`qwen3-reranker-8b`) & Calibrated Fusion ------------------------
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
        if (signal?.aborted) throw signal.reason || e;
        rerankMode = "fallback";
        this.logger?.warn?.(`RAG rerank failed (${e.message}); falling back to Stage-1 fusion`);
      }
    }

    const mode = denseAvailable ? "hybrid" : "lexical_fallback";
    const scored = stage2Pool.map((item, poolIdx) => {
      const sRerank = rerankScoreByPoolIdx.get(poolIdx);
      let fused;
      if (rerankMode === "reranked" && sRerank !== undefined) {
        fused = denseAvailable
          ? 0.65 * sRerank + 0.20 * item.dense + 0.10 * item.lex + 0.05 * item.charScore
          : 0.72 * sRerank + 0.20 * item.lex + 0.08 * item.charScore;
      } else {
        fused = denseAvailable
          ? 0.72 * item.dense + 0.20 * item.lex + 0.08 * item.charScore
          : 0.85 * item.lex + 0.15 * item.charScore;
      }
      return { chunk: item.chunk, score: fused, dense: item.dense, lex: item.lex };
    });

    // ---- Stage 3: Adaptive Variable-Volume Cutoff + ±1 Context Expansion + Merging -------------------------
    const ad = this.adaptive;
    const effectiveMinScore = (mode === "hybrid" || rerankMode === "reranked")
      ? ad.minScore
      : Math.min(ad.minScore, 0.35);
    const aboveFloor = scored.filter((item) => item.score >= effectiveMinScore);
    if (!aboveFloor.length) {
      return { ...empty(mode, queries, rerankMode, rerankLatencyMs), candidateCount: scored.length };
    }
    aboveFloor.sort((a, b) => b.score - a.score);

    const topScore = aboveFloor[0].score;
    const alpha = clamp((topScore - effectiveMinScore) / Math.max(0.05, ad.highScore - effectiveMinScore), 0, 1);
    const nHigh = aboveFloor.filter((item) => item.score >= ad.highScore).length;
    let charBudget = clamp(
      Math.round(ad.softCharBudget * (0.45 + 0.55 * alpha) + Math.min(nHigh, 6) * 450),
      600,
      ad.maxCharBudget,
    );
    if (stage === "cast") charBudget = Math.min(charBudget, 1500);

    const cut = [];
    for (let i = 0; i < aboveFloor.length; i++) {
      const item = aboveFloor[i];
      if (i > 0 && item.score < topScore * ad.relativeDropRatio && cut.length >= ad.minChunks) break;
      if (i >= 2 && item.score < ad.highScore && (aboveFloor[i - 1].score - item.score) >= ad.elbowDropDelta &&
          cut.length >= ad.minChunks) {
        break;
      }
      cut.push(item);
      if (cut.length >= ad.maxChunks * 2) break;
    }

    const { items: expandedItems, expandedCount } = this._expandAdjacentNeighbors(cut, {
      topScore, charBudget, highScore: ad.highScore, mergeGap: ad.mergeAdjacentGap,
    });
    const merged = mergeAdjacentChunks(expandedItems, ad.mergeAdjacentGap);

    const selected = [];
    const perStory = new Map();
    let totalChars = 0;
    for (const item of merged) {
      if (selected.length >= ad.maxChunks) break;
      const sid = item.chunk.storyId || item.chunk.scenarioId || item.chunk.id;
      const usedCount = perStory.get(sid) || 0;
      if (usedCount >= ad.maxPerStory) continue;
      if (selected.some((prev) => bigramJaccard(prev.chunk.text, item.chunk.text) > 0.75)) continue;
      const len = item.chunk.text.length;
      if (selected.length > 0 && totalChars + len > charBudget) continue;
      selected.push(item);
      perStory.set(sid, usedCount + 1);
      totalChars += len;
    }

    const toExcerpt = (item) => ({
      id: item.chunk.id,
      domain: this.domain,
      storyId: item.chunk.storyId,
      story: item.chunk.story,
      sourceKind: item.chunk.sourceKind,
      chars: item.chunk.chars,
      score: Math.round(item.score * 1000) / 1000,
      text: item.chunk.text,
      ...(item.chunk.jpText ? { jpText: item.chunk.jpText } : {}),
    });

    const sections = { canonPlot: [], dialogueVoice: [], worldviewLore: [] };
    for (const item of selected) {
      const ex = toExcerpt(item);
      if (ex.sourceKind === "worldview_lore") sections.worldviewLore.push(ex);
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
      candidateCount: scored.length,
      selectedCount: selected.length,
      totalChars,
      charBudget,
      topScore: Math.round(topScore * 1000) / 1000,
      latencyMs: Date.now() - startedAt,
      sections,
      promptBlock,
    };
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
