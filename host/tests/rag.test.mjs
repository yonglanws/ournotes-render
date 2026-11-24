import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { test } from "node:test";
import { loadConfig } from "../config.js";
import { EmbeddingClient, OURNOTES_EMBED_QUERY_INSTRUCT } from "../rag/embeddingClient.js";
import { RerankClient, calibrateRerankScores } from "../rag/rerankClient.js";
import {
  RAG_DOMAIN, SQ8_MAGIC, SQ8_QUANT_TYPE, SQ8_VERSION, Sq8VectorStore, cacheSubdirName,
  decodeSq8Binary, dotSq8, encodeSq8Binary, l2Normalize,
} from "../rag/vectorIndex.js";
import {
  chunkEpisodeJson, chunkPersonaMarkdown, loadJsonlCorpusFile, loadOurnotesCorpus,
} from "../rag/storyCorpus.js";
import { CanonRetriever } from "../rag/retriever.js";
import { quietLogger, tmpDir } from "./helpers.mjs";

test("llm.rag config defaults to qwen3-embedding-8b + qwen3-reranker-8b, inherits llm secrets, and clamps adaptive parameters", () => {
  const dir = tmpDir();
  const cfgFile = path.join(dir, "config.yaml");
  fs.writeFileSync(cfgFile, [
    "llm:",
    "  baseUrl: https://api.example.com/v1",
    "  apiKeyEnv: TEST_LLM_KEY",
    "  rag:",
    "    adaptive:",
    "      minScore: 0.45",
    "      maxPerStory: 3",
  ].join("\n"));
  const saved = process.env.TEST_LLM_KEY;
  process.env.TEST_LLM_KEY = "sk-inherited";
  try {
    const cfg = loadConfig({ file: cfgFile, logger: quietLogger() });
    assert.equal(cfg.llm.rag.enabled, true);
    assert.equal(cfg.llm.rag.model, "qwen3-embedding-8b");
    assert.equal(cfg.llm.rag.dimensions, 0);
    assert.equal(cfg.llm.rag.queryInstruct, "");
    assert.equal(cfg.llm.rag.rerank.enabled, true);
    assert.equal(cfg.llm.rag.rerank.model, "qwen3-reranker-8b");
    assert.equal(cfg.llm.rag.rerank.endpointPath, "/rerank");
    assert.equal(cfg.llm.rag.rerank.candidatePool, 32);
    assert.equal(cfg.llm.rag.adaptive.expandAdjacentContext, true);
    assert.equal(cfg.secrets.ragApiKey, "sk-inherited");
    assert.equal(cfg.secrets.ragRerankApiKey, "sk-inherited");
    assert.equal(cfg.llm.rag.adaptive.minScore, 0.45);
    assert.equal(cfg.llm.rag.adaptive.maxPerStory, 3);
    assert.ok(cfg.llm.rag.cacheDir.endsWith(path.join("cache", "rag")));
  } finally {
    if (saved === undefined) delete process.env.TEST_LLM_KEY;
    else process.env.TEST_LLM_KEY = saved;
  }
});

test("sq8_sym binary codec round-trips ONV1 vectors and Sq8VectorStore isolates caches by domain", () => {
  const v0 = l2Normalize([1, 0, 0, 0]);
  const v1 = l2Normalize([0.6, 0.8, 0, 0]);
  const buf = encodeSq8Binary([v0, v1], 4);
  const decoded = decodeSq8Binary(buf);
  assert.equal(buf.toString("ascii", 0, 4), SQ8_MAGIC);
  assert.equal(decoded.version, SQ8_VERSION);
  assert.equal(decoded.quantType, SQ8_QUANT_TYPE);
  assert.equal(decoded.count, 2);
  assert.equal(decoded.dims, 4);
  assert.ok(Math.abs(dotSq8(v0, decoded.scales[0], decoded.data, 0, 4) - 1.0) < 0.02);
  assert.ok(Math.abs(dotSq8(v0, decoded.scales[1], decoded.data, 4, 4) - 0.6) < 0.02);

  const cacheDir = tmpDir();
  const storeA = new Sq8VectorStore({ cacheDir, model: "qwen3-embedding-8b", dims: 4, logger: quietLogger() });
  assert.ok(storeA.dir.endsWith(cacheSubdirName({ domain: RAG_DOMAIN, model: "qwen3-embedding-8b", dims: 4 })));
  assert.equal(storeA.putBatch([{ chunkHash: "h1", vector: v0 }, { chunkHash: "h2", vector: v1 }]), 2);
  assert.equal(storeA.save(), true);

  const storeB = new Sq8VectorStore({ cacheDir, model: "qwen3-embedding-8b", dims: 4, logger: quietLogger() });
  assert.equal(storeB.load(), true);
  assert.equal(storeB.size, 2);
  assert.ok(Math.abs(storeB.dot("h2", v0) - 0.6) < 0.02);

  // Foreign-domain cache metadata is rejected.
  const indexFile = path.join(storeA.dir, "embed-cache.index.json");
  const tampered = JSON.parse(fs.readFileSync(indexFile, "utf8"));
  tampered.domain = "pjsk";
  fs.writeFileSync(indexFile, JSON.stringify(tampered));
  const storeC = new Sq8VectorStore({ cacheDir, model: "qwen3-embedding-8b", dims: 4, logger: quietLogger() });
  assert.equal(storeC.load(), false, "non-ournotes cache domain must be rejected");
});

test("EmbeddingClient auto-applies Ournotes Instruct on queries for qwen3-embedding-8b, embeds docs raw, and omits dimensions=0", async () => {
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url: String(url), body });
    return new Response(JSON.stringify({
      data: body.input.map((_, index) => ({ index, embedding: [3, 4, 0, 0] })),
      usage: { total_tokens: 10 },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const client = new EmbeddingClient(
      { enabled: true, model: "qwen3-embedding-8b", dimensions: 0 },
      { llmConfig: { baseUrl: "http://127.0.0.1:8000/v1" }, apiKey: "k-test", logger: quietLogger() },
    );
    const qRes = await client.embed(["雨天的练习室"], { isQuery: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:8000/v1/embeddings");
    assert.equal(calls[0].body.model, "qwen3-embedding-8b");
    assert.equal(calls[0].body.input[0], `Instruct: ${OURNOTES_EMBED_QUERY_INSTRUCT}\nQuery: 雨天的练习室`);
    assert.equal("dimensions" in calls[0].body, false, "dimensions omitted when 0");
    assert.ok(Math.abs(qRes.vectors[0][0] - 0.6) < 1e-5);

    // Documents are embedded raw (no Instruct prefix).
    await client.embed(["高松灯: 今天的排练。"], { isQuery: false });
    assert.equal(calls.length, 2);
    assert.equal(calls[1].body.input[0], "高松灯: 今天的排练。");

    // Second identical query hits LRU cache.
    await client.embed(["雨天的练习室"], { isQuery: true });
    assert.equal(calls.length, 2);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("RerankClient supports logit calibration, multi-provider parsing, and HTTP 400/422 instruction-fallback retry", async () => {
  // Logit calibration via sigmoid vs probability passthrough
  const probs = calibrateRerankScores([{ index: 0, rawScore: 0.82 }, { index: 1, rawScore: 0.15 }]);
  assert.equal(probs[0].score, 0.82);
  const logits = calibrateRerankScores([{ index: 0, rawScore: 2.5 }, { index: 1, rawScore: -2.5 }]);
  assert.ok(logits[0].score > 0.9 && logits[0].score < 1.0);
  assert.ok(logits[1].score > 0.0 && logits[1].score < 0.1);

  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url: String(url), body });
    if (calls.length === 1) {
      return new Response('{"error":"unknown field instruction"}', { status: 422 });
    }
    return new Response(JSON.stringify({
      output: { results: [{ index: 1, logit: 3.0 }, { index: 0, logit: -1.0 }] },
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    const client = new RerankClient(
      { enabled: true, model: "qwen3-reranker-8b" },
      { llmConfig: { baseUrl: "http://127.0.0.1:8000/v1" }, logger: quietLogger() },
    );
    const res = await client.rerank({ query: "雨夜排练", documents: ["doc0", "doc1"] });
    assert.equal(calls.length, 2, "retried once without instruction field on HTTP 422");
    assert.equal(calls[0].url, "http://127.0.0.1:8000/v1/rerank");
    assert.ok("instruction" in calls[0].body);
    assert.equal("instruction" in calls[1].body, false);
    assert.match(calls[1].body.query, /^Instruct:/);
    assert.equal(res.results.length, 2);
    assert.equal(res.results[0].index, 1);
    assert.ok(res.results[0].score > 0.9, "logit 3.0 calibrated via sigmoid > 0.9");
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("storyCorpus resolves localized object titles, site manifests, and strictly rejects foreign-domain PJSK files", () => {
  const dir = tmpDir();
  // 1. Site manifest -> assets/<hash>.json with localized object title (must NOT produce "[object Object]")
  const storiesDir = path.join(dir, "stories");
  const assetsDir = path.join(dir, "assets");
  fs.mkdirSync(storiesDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });
  fs.writeFileSync(path.join(storiesDir, "1001.json"), JSON.stringify({
    advId: 1001,
    title: { simplifiedChinese: "雨后的练习室", japanese: "雨上がりのスタジオ" },
    files: { "episode.json": { asset: "assets/ep_1001.json" } },
  }));
  fs.writeFileSync(path.join(assetsDir, "ep_1001.json"), JSON.stringify({
    commands: [
      { cmd: "Talk", TargetName: "高松灯", AdvTextID: "t1" },
      { cmd: "Talk", TargetName: "千早爱音", AdvTextID: "t2" },
    ],
    text: {
      t1: { simplifiedChinese: "今天也在练习室呢。", japanese: "今日もスタジオだね。" },
      t2: { simplifiedChinese: "嗯，开始吧！", japanese: "うん、始めよう！" },
    },
  }));

  // 2. Foreign-domain PJSK schema & domain:'pjsk' JSONL must be strictly rejected
  const foreignDir = path.join(dir, "extra");
  fs.mkdirSync(foreignDir, { recursive: true });
  fs.writeFileSync(path.join(foreignDir, "pjsk_event.json"), JSON.stringify({
    Snippets: [{ Action: 1, ReferenceIndex: 0 }],
    TalkData: [{ WindowDisplayName: "瑞希", Body: "不该进入 Ournotes 语料" }],
  }));
  const foreignBr = path.join(foreignDir, "mixed.jsonl.br");
  const lines = [
    JSON.stringify({ id: "bad1", domain: "pjsk", text: "PJSK foreign chunk" }),
    JSON.stringify({ id: "ok1", domain: "ournotes", storyId: "s1", story: "MyGO 日常", chars: ["灯"], text: "[MyGO 日常 | 灯]\n灯: ……嗯。" }),
  ].join("\n") + "\n";
  fs.writeFileSync(foreignBr, zlib.brotliCompressSync(Buffer.from(lines, "utf8")));

  const loaded = loadOurnotesCorpus({
    siteDir: dir,
    localDirs: [foreignDir],
    personas: [{ name: "高松灯", prompt: "## 习惯\n喜欢收集石头。" }],
    useSiteStories: true,
    includePersonas: true,
    logger: quietLogger(),
  });
  assert.ok(loaded.every((c) => c.domain === RAG_DOMAIN));
  assert.ok(!loaded.some((c) => c.text.includes("[object Object]")), "localized object title must never stringify to [object Object]");
  assert.ok(loaded.some((c) => c.story === "雨后的练习室"), "site manifest resolved asset and localized title");
  assert.ok(!loaded.some((c) => c.text.includes("PJSK foreign chunk") || c.text.includes("不该进入")), "foreign PJSK records rejected");
  assert.ok(loaded.some((c) => c.id === "ok1"), "valid ournotes jsonl.br record loaded");

  // Direct chunkEpisodeJson / chunkPersonaMarkdown / loadJsonlCorpusFile checks
  assert.equal(chunkEpisodeJson({ Snippets: [], TalkData: [] }).length, 0);
  assert.equal(chunkPersonaMarkdown({ name: "灯", prompt: "## 性格\n认真。" })[0].domain, RAG_DOMAIN);
  assert.equal(loadJsonlCorpusFile(foreignBr).length, 1);
});

test("CanonRetriever runs two-stage RRF + rerank fusion, +/-1 adjacent context expansion, and graceful rerank fallback", async () => {
  // 3 consecutive chunks from the same scenario: middle chunk (sc1:6-13) is the direct query hit;
  // ±1 adjacent expansion should pull preceding (0-7) and following (12-19) chunks and merge cleanly!
  const chunks = [
    {
      id: "sc1:0-7", domain: RAG_DOMAIN, chunkHash: "h_c0", sourceKind: "dialogue_voice",
      storyId: "story_ring", story: "RiNG 的雨夜", scenarioId: "sc_ring", type: "episode",
      chars: ["高松灯", "千早爱音"], lineStart: 0, lineEnd: 7,
      text: "[RiNG 的雨夜 | 高松灯, 千早爱音]\n高松灯: 外面开始下雨了。\n千早爱音: 刚才明明还是晴天呢。",
    },
    {
      id: "sc1:6-13", domain: RAG_DOMAIN, chunkHash: "h_c1", sourceKind: "dialogue_voice",
      storyId: "story_ring", story: "RiNG 的雨夜", scenarioId: "sc_ring", type: "episode",
      chars: ["高松灯", "千早爱音"], lineStart: 6, lineEnd: 13,
      text: "[RiNG 的雨夜 | 高松灯, 千早爱音]\n千早爱音: 刚才明明还是晴天呢。\n高松灯: 今天的吉他和弦还是有点跟不上。\n千早爱音: 没关系，我们再把副歌练一遍吧。",
    },
    {
      id: "sc1:12-19", domain: RAG_DOMAIN, chunkHash: "h_c2", sourceKind: "dialogue_voice",
      storyId: "story_ring", story: "RiNG 的雨夜", scenarioId: "sc_ring", type: "episode",
      chars: ["高松灯", "千早爱音"], lineStart: 12, lineEnd: 19,
      text: "[RiNG 的雨夜 | 高松灯, 千早爱音]\n千早爱音: 没关系，我们再把副歌练一遍吧。\n高松灯: ……嗯，谢谢爱音。",
    },
  ];

  const fakeEmbed = {
    available: true,
    model: "qwen3-embedding-8b",
    dimensions: 4,
    async embed(texts) {
      return {
        dims: 4,
        vectors: texts.map((t) => {
          if (/吉他和弦|副歌/.test(t)) return l2Normalize([0.98, 0.15, 0, 0]);
          return l2Normalize([0.2, 0.9, 0.1, 0]);
        }),
      };
    },
  };
  const fakeRerank = {
    available: true,
    enabled: true,
    model: "qwen3-reranker-8b",
    topN: 32,
    async rerank({ documents }) {
      return {
        model: "qwen3-reranker-8b",
        latencyMs: 12,
        results: documents.map((d, index) => ({
          index,
          rawScore: /吉他和弦/.test(d) ? 0.94 : 0.25,
          score: /吉他和弦/.test(d) ? 0.94 : 0.25,
        })),
      };
    },
  };

  const retriever = new CanonRetriever({
    config: { enabled: true, model: "qwen3-embedding-8b", cacheDir: tmpDir(), fallbackLexical: true },
    chunks,
    embeddingClient: fakeEmbed,
    rerankClient: fakeRerank,
    logger: quietLogger(),
  });

  const hit = await retriever.retrieve({
    prompt: "在 RiNG 练习吉他和弦和副歌",
    stage: "dialogue",
    cast: [{ name: "高松灯" }, { name: "千早爱音" }],
  });
  assert.equal(hit.domain, RAG_DOMAIN);
  assert.equal(hit.mode, "hybrid");
  assert.equal(hit.rerankMode, "reranked");
  assert.equal(hit.rerankModel, "qwen3-reranker-8b");
  assert.ok(hit.expandedCount >= 1, "±1 adjacent context expansion pulled neighbor chunks");
  assert.equal(hit.sections.dialogueVoice.length, 1, "expanded neighbors merged into one continuous scene");
  assert.match(hit.sections.dialogueVoice[0].text, /外面开始下雨了/);
  assert.match(hit.sections.dialogueVoice[0].text, /谢谢爱音/);
  assert.equal(hit.sections.dialogueVoice[0].text.split("再把副歌练一遍吧").length - 1, 1, "overlap line deduplicated");

  // Graceful fallback when reranker fails
  const failingRerank = {
    available: true, enabled: true, model: "qwen3-reranker-8b",
    async rerank() { throw new Error("rerank 503"); },
  };
  const fallbackRetriever = new CanonRetriever({
    config: { enabled: true, model: "qwen3-embedding-8b", fallbackLexical: true },
    chunks,
    embeddingClient: fakeEmbed,
    rerankClient: failingRerank,
    logger: quietLogger(),
  });
  const fb = await fallbackRetriever.retrieve({
    prompt: "在 RiNG 练习吉他和弦和副歌",
    stage: "dialogue",
    cast: [{ name: "高松灯" }, { name: "千早爱音" }],
  });
  assert.equal(fb.mode, "hybrid");
  assert.equal(fb.rerankMode, "fallback");
  assert.ok(fb.selectedCount >= 1);
});
