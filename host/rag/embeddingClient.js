// Configurable OpenAI-compatible `/embeddings` client (defaults to `qwen3-embedding-8b`).
// Inherits `llm.baseUrl` and `llm.apiKeyEnv` when `llm.rag.baseUrl` / `llm.rag.apiKeyEnv` are empty.
// Auto-applies the BanG Dream! Our Notes query instruct prefix for Qwen3-Embedding models on queries only
// (documents are always embedded raw). Includes L2 normalization, batching, retry, and an LRU query cache.
import { assertServiceHttpUrl } from "../net/urlGuard.js";
import { l2Normalize } from "./vectorIndex.js";

export const OURNOTES_EMBED_QUERY_INSTRUCT =
  "Given a BanG Dream! Our Notes story writing prompt or scene query, retrieve relevant official " +
  "BanG Dream! Our Notes story scenes, character dialogues, and band/worldview details";

export const isQwen3EmbeddingModel = (model) => /qwen3.*embed/i.test(String(model || ""));

const sleep = (ms, signal) => new Promise((resolve, reject) => {
  if (signal?.aborted) return reject(signal.reason || new Error("aborted"));
  const t = setTimeout(resolve, ms);
  signal?.addEventListener("abort", () => { clearTimeout(t); reject(signal.reason || new Error("aborted")); }, { once: true });
});

export class EmbeddingError extends Error {
  constructor(message, { status = null, retryable = false } = {}) {
    super(message);
    this.name = "EmbeddingError";
    this.code = "embedding";
    this.status = status;
    this.retryable = retryable;
  }
}

export class EmbeddingClient {
  constructor(ragConfig = {}, { llmConfig = {}, apiKey = "", allowPrivate = true, logger = console } = {}) {
    this.config = ragConfig || {};
    this.enabled = this.config.enabled !== false;
    this.base = String(this.config.baseUrl || llmConfig?.baseUrl || "").trim().replace(/\/+$/, "");
    if (this.base && this.enabled) {
      assertServiceHttpUrl(this.base, { allowPrivate, what: "llm.rag.baseUrl" });
    }
    this.apiKey = String(apiKey || "");
    this.model = String(this.config.model || "qwen3-embedding-8b").trim() || "qwen3-embedding-8b";
    const dims = Number(this.config.dimensions || 0);
    this.dimensions = Number.isInteger(dims) && dims > 0 ? dims : 0;
    const explicitInstruct = String(this.config.queryInstruct ?? "").trim();
    // Auto-select Ournotes domain instruct for Qwen3-Embedding models when queryInstruct is unset;
    // non-Qwen3 models (such as bge-m3) keep queryInstruct empty unless explicitly configured.
    this.queryInstruct = explicitInstruct || (isQwen3EmbeddingModel(this.model) ? OURNOTES_EMBED_QUERY_INSTRUCT : "");
    this.timeoutMs = Math.max(1000, Number(this.config.timeoutMs || 30000));
    this.batchSize = Math.max(1, Math.min(256, Math.round(Number(this.config.batchSize || 32))));
    this.retries = Math.max(0, Math.min(3, Math.round(Number(this.config.retries ?? 1))));
    this.logger = logger;
    this._queryCache = new Map();
    this._queryCacheMax = 128;
  }

  get available() {
    return Boolean(this.enabled && this.base && this.model);
  }

  formatInput(text, { isQuery = false } = {}) {
    const clean = String(text ?? "").trim();
    if (isQuery && this.queryInstruct && clean && !/^Instruct:/i.test(clean)) {
      return `Instruct: ${this.queryInstruct}\nQuery: ${clean}`;
    }
    return clean;
  }

  _cacheKey(text, isQuery) {
    return `${this.model}|${this.dimensions}|${isQuery ? this.queryInstruct : ""}|${text}`;
  }

  _lruGet(key) {
    if (!this._queryCache.has(key)) return null;
    const val = this._queryCache.get(key);
    this._queryCache.delete(key);
    this._queryCache.set(key, val);
    return val;
  }

  _lruSet(key, vec) {
    if (this._queryCache.has(key)) this._queryCache.delete(key);
    this._queryCache.set(key, vec);
    while (this._queryCache.size > this._queryCacheMax) {
      const oldest = this._queryCache.keys().next().value;
      this._queryCache.delete(oldest);
    }
  }

  async embed(texts, { isQuery = false, signal = null } = {}) {
    if (!this.available) {
      throw new EmbeddingError("Embedding client is not configured (llm.rag.enabled / baseUrl / model)");
    }
    const list = Array.isArray(texts) ? texts : [texts];
    if (!list.length) return { vectors: [], dims: this.dimensions, usage: null };

    const out = new Array(list.length);
    const missing = [];
    for (let i = 0; i < list.length; i++) {
      const formatted = this.formatInput(list[i], { isQuery });
      if (isQuery) {
        const hit = this._lruGet(this._cacheKey(formatted, true));
        if (hit) {
          out[i] = hit;
          continue;
        }
      }
      missing.push({ index: i, text: formatted });
    }

    let dims = this.dimensions;
    let totalTokens = 0;
    for (let start = 0; start < missing.length; start += this.batchSize) {
      const slice = missing.slice(start, start + this.batchSize);
      const batchTexts = slice.map((item) => item.text || " ");
      const res = await this._postWithRetry(batchTexts, signal);
      if (res.usage?.total_tokens) totalTokens += res.usage.total_tokens;
      for (let j = 0; j < slice.length; j++) {
        const vec = l2Normalize(res.vectors[j]);
        if (!dims) dims = vec.length;
        const target = slice[j];
        out[target.index] = vec;
        if (isQuery) this._lruSet(this._cacheKey(target.text, true), vec);
      }
    }

    if (!dims && out[0]) dims = out[0].length;
    return {
      vectors: out,
      dims,
      usage: totalTokens ? { total_tokens: totalTokens } : null,
    };
  }

  async _postWithRetry(inputs, signal) {
    let lastError;
    for (let attempt = 0; attempt <= this.retries; attempt++) {
      try {
        return await this._postOnce(inputs, signal);
      } catch (e) {
        lastError = e;
        if (signal?.aborted) throw signal.reason || e;
        if (!e?.retryable || attempt === this.retries) throw e;
        this.logger?.warn?.(`embedding attempt ${attempt + 1} failed (${e.message}); retrying`);
        await sleep(300 * 2 ** attempt, signal);
      }
    }
    throw lastError;
  }

  async _postOnce(inputs, signal) {
    const controller = new AbortController();
    const onAbort = () => controller.abort(signal.reason || new Error("aborted"));
    if (signal) {
      if (signal.aborted) throw signal.reason || new Error("aborted");
      signal.addEventListener("abort", onAbort, { once: true });
    }
    const timer = setTimeout(
      () => controller.abort(new EmbeddingError(`embedding timed out after ${Math.round(this.timeoutMs / 1000)}s`, { retryable: true })),
      this.timeoutMs,
    );
    const headers = { "content-type": "application/json", accept: "application/json" };
    if (this.apiKey) headers.authorization = `Bearer ${this.apiKey}`;

    const payload = {
      model: this.model,
      input: inputs,
      encoding_format: "float",
    };
    if (this.dimensions > 0) payload.dimensions = this.dimensions;

    let response;
    let rawText;
    try {
      response = await fetch(`${this.base}/embeddings`, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      rawText = await response.text();
    } catch (e) {
      if (controller.signal.aborted) throw controller.signal.reason || e;
      throw new EmbeddingError(`embedding connection failed: ${e.message}`, { retryable: true });
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
    }

    if (!response.ok) {
      const retryable = response.status === 408 || response.status === 429 || response.status >= 500;
      throw new EmbeddingError(`embedding HTTP ${response.status}: ${rawText.slice(0, 300)}`, {
        status: response.status,
        retryable,
      });
    }

    let parsed;
    try {
      parsed = JSON.parse(rawText);
    } catch (e) {
      throw new EmbeddingError(`embedding response was not JSON: ${e.message}`, { retryable: true });
    }

    const rows = Array.isArray(parsed?.data) ? parsed.data : null;
    if (!rows || rows.length !== inputs.length) {
      throw new EmbeddingError(`embedding returned ${rows ? rows.length : 0} vector(s) for ${inputs.length} input(s)`, {
        retryable: false,
      });
    }
    const sorted = [...rows].sort((a, b) => Number(a?.index ?? 0) - Number(b?.index ?? 0));
    const vectors = sorted.map((row, idx) => {
      if (!Array.isArray(row?.embedding) || !row.embedding.length) {
        throw new EmbeddingError(`embedding row ${idx} missing numeric vector`, { retryable: false });
      }
      return Float32Array.from(row.embedding);
    });
    return { vectors, usage: parsed?.usage || null };
  }
}
