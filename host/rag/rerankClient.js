// Configurable cross-encoder `/rerank` client (defaults to `qwen3-reranker-8b`).
// Inherits `llm.rag.baseUrl` -> `llm.baseUrl` and `llm.rag.apiKeyEnv` -> `llm.apiKeyEnv`.
// Supports multi-provider response formats, automatic HTTP 400/422 `instruction`-fallback retry,
// and probability/logit sigmoid score calibration.
import { assertServiceHttpUrl } from "../net/urlGuard.js";

export const OURNOTES_RERANK_INSTRUCTION =
  "Given a BanG Dream! Our Notes story prompt, judge how relevant each official " +
  "BanG Dream! Our Notes dialogue or lore passage is for canon plot continuity, character voice, and band relationships.";

const clamp = (v, min, max) => Math.max(min, Math.min(max, v));

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason || new Error("aborted"));
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason || new Error("aborted")); }, { once: true });
});

export class RerankError extends Error {
  constructor(message, { status = null, retryable = false } = {}) {
    super(message);
    this.name = "RerankError";
    this.code = "rerank";
    this.status = status;
    this.retryable = retryable;
  }
}

/**
 * Calibrate raw reranker scores to [0, 1]:
 * - If all finite scores already lie in [0, 1] (probability-calibrated APIs), clamp directly.
 * - If any score is < 0 or > 1 (raw cross-encoder logits), apply logistic sigmoid 1 / (1 + exp(-x)).
 */
export const calibrateRerankScores = (rows) => {
  if (!Array.isArray(rows) || !rows.length) return [];
  const hasRawLogit = rows.some((r) => Number.isFinite(r.rawScore) && (r.rawScore < 0 || r.rawScore > 1));
  return rows.map((r) => {
    const raw = Number(r.rawScore);
    if (!Number.isFinite(raw)) return { ...r, score: 0 };
    const score = hasRawLogit
      ? 1 / (1 + Math.exp(-clamp(raw, -40, 40)))
      : clamp(raw, 0, 1);
    return { ...r, score };
  });
};

export const parseRerankResponse = (json) => {
  const list = Array.isArray(json?.results)
    ? json.results
    : Array.isArray(json?.data)
      ? json.data
      : Array.isArray(json?.output?.results)
        ? json.output.results
        : null;
  if (!list) return null;
  const rows = [];
  for (let i = 0; i < list.length; i++) {
    const row = list[i];
    if (!row || typeof row !== "object") continue;
    const index = Number(row.index ?? i);
    const rawScore = Number(row.relevance_score ?? row.score ?? row.logit);
    if (!Number.isInteger(index) || index < 0 || !Number.isFinite(rawScore)) continue;
    rows.push({ index, rawScore });
  }
  return calibrateRerankScores(rows);
};

export class RerankClient {
  constructor(rerankConfig = {}, { ragConfig = {}, llmConfig = {}, apiKey = "", allowPrivate = true, logger = console } = {}) {
    this.config = rerankConfig || {};
    this.enabled = this.config.enabled !== false && ragConfig?.enabled !== false;
    this.base = String(this.config.baseUrl || ragConfig?.baseUrl || llmConfig?.baseUrl || "").trim().replace(/\/+$/, "");
    this.endpointPath = String(this.config.endpointPath || "/rerank").trim() || "/rerank";
    this.url = this.base ? `${this.base}/${this.endpointPath.replace(/^\/+/, "")}` : "";
    if (this.url && this.enabled) {
      assertServiceHttpUrl(this.url, { allowPrivate, what: "llm.rag.rerank.baseUrl" });
    }
    this.apiKey = String(apiKey || "");
    this.model = String(this.config.model || "qwen3-reranker-8b").trim() || "qwen3-reranker-8b";
    this.candidatePool = Math.max(4, Math.min(128, Math.round(Number(this.config.candidatePool || 32))));
    this.topN = Math.max(1, Math.min(this.candidatePool, Math.round(Number(this.config.topN || this.candidatePool))));
    this.timeoutMs = Math.max(1000, Number(this.config.timeoutMs || 30000));
    this.retries = Math.max(0, Math.min(3, Math.round(Number(this.config.retries ?? 1))));
    this.instruction = String(this.config.instruction || "").trim() || OURNOTES_RERANK_INSTRUCTION;
    this.logger = logger;
  }

  get available() {
    return Boolean(this.enabled && this.url && this.model);
  }

  async rerank({ query, documents, topN = null, signal = null } = {}) {
    const startedAt = Date.now();
    if (!this.available) {
      throw new RerankError("Rerank client is not configured (llm.rag.rerank.enabled / baseUrl / model)");
    }
    const cleanQuery = String(query ?? "").trim();
    const docs = Array.isArray(documents) ? documents.map((d) => String(d ?? "")) : [];
    if (!cleanQuery || !docs.length) {
      return { results: [], latencyMs: Date.now() - startedAt, model: this.model };
    }
    const effectiveTopN = Math.max(1, Math.min(docs.length, Number(topN || this.topN || docs.length)));
    const payload = {
      model: this.model,
      query: cleanQuery,
      documents: docs,
      top_n: effectiveTopN,
      return_documents: false,
      instruction: this.instruction,
    };

    try {
      const results = await this._postWithRetry(payload, signal);
      return { results, latencyMs: Date.now() - startedAt, model: this.model };
    } catch (e) {
      // If provider rejects the `instruction` field with HTTP 400/422, retry once without `instruction`
      // by prepending `Instruct: <instruction>\nQuery: <query>` directly into `query`.
      if (e instanceof RerankError && (e.status === 400 || e.status === 422) && payload.instruction) {
        this.logger?.info?.(`rerank HTTP ${e.status} with instruction field; retrying with inline Instruct query`);
        const fallbackPayload = {
          model: this.model,
          query: /^Instruct:/i.test(cleanQuery)
            ? cleanQuery
            : `Instruct: ${this.instruction}\nQuery: ${cleanQuery}`,
          documents: docs,
          top_n: effectiveTopN,
          return_documents: false,
        };
        const results = await this._postWithRetry(fallbackPayload, signal);
        return { results, latencyMs: Date.now() - startedAt, model: this.model };
      }
      throw e;
    }
  }

  async _postWithRetry(payload, signal) {
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        return await this._postOnce(payload, signal);
      } catch (e) {
        lastError = e;
        if (signal?.aborted) throw signal.reason || e;
        if (!e?.retryable || attempt === this.retries) throw e;
        this.logger?.warn?.(`rerank attempt ${attempt + 1} failed (${e.message}); retrying`);
        await sleep(300 * 2 ** attempt, signal);
      }
    }
    throw lastError;
  }

  async _postOnce(payload, signal) {
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason || new Error("aborted"));
    if (signal) {
      if (signal.aborted) throw signal.reason || new Error("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(
      () => controller.abort(new RerankError(`rerank timed out after ${Math.round(this.timeoutMs / 1000)}s`, { retryable: true })),
      this.timeoutMs,
    );
    const headers = { "content-type": "application/json", accept: "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    let response;
    let rawText;
    try {
      response = await fetch(this.url, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      rawText = await response.text();
    } catch (e) {
      if (controller.signal.aborted) throw controller.signal.reason || e;
      throw new RerankError(`rerank connection failed: ${e.message}`, { retryable: true });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    }

    if (!response.ok) {
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw new RerankError(`rerank HTTP ${response.status}: ${rawText.slice(0, 300)}`, {
        status: response.status,
        retryable,
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (e) {
      throw new RerankError(`rerank response was not JSON: ${e.message}`, { retryable: true });
    }

    const results = parseRerankResponse(parsed);
    if (!results) {
      throw new RerankError("rerank response missing results/data array", { retryable: false });
    }
    return results;
  }
}
