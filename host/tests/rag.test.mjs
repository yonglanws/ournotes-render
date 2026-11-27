import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { test } from "node:test";
import { loadConfig } from "../config.js";
import { loadDefaultPersonas } from "../ai/personas.js";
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

test("storyCorpus indexes bdon.moe inline cmd.lines, stories.json titles, speaker names, directing precedents, and skips persona security boilerplate", () => {
  const dir = tmpDir();
  const storiesDir = path.join(dir, "stories");
  const assetsDir = path.join(dir, "assets");
  fs.mkdirSync(storiesDir, { recursive: true });
  fs.mkdirSync(assetsDir, { recursive: true });

  fs.writeFileSync(path.join(dir, "stories.json"), JSON.stringify({
    stories: [
      { advId: 10460, titles: { "zh-Hans": "灯&爱音 2", ja: "燈&愛音 2" } },
    ],
  }));
  fs.writeFileSync(path.join(storiesDir, "10460.json"), JSON.stringify({
    advId: 10460,
    files: { "episode.json": { asset: "assets/ep_10460.json" } },
  }));
  fs.writeFileSync(path.join(assetsDir, "ep_10460.json"), JSON.stringify({
    advId: 10460,
    commands: [
      { cmd: "Bgm", BgmID: 1100000000018 },
      { cmd: "Stage", TargetAssetName: "adv_bkg_stage_000152/adv_bkg_stage_000152" },
      { cmd: "Location", AdvTextID: "loc1", lines: { simplifiedChinese: "RiNG 大厅", japanese: "RiNG ロビー" } },
      { cmd: "Focus", CameraDistance: 2, PositionType: 5 },
      { cmd: "In", TargetName: "tomori", PositionType: 3 },
      { cmd: "In", TargetName: "anon", PositionType: 7 },
      { cmd: "Motion", TargetName: "anon", MotionName: "mtn_check02_R", ExpressionName: "exp_smile01" },
      { cmd: "Talk", TargetName: "anon", AdvTextID: "t1", lines: { simplifiedChinese: "我说，Tomorin。你平时是怎么写歌词的呀？", japanese: "ねーねー、ともりん。" } },
      { cmd: "Motion", TargetName: "tomori", MotionName: "mtn_question01_L", ExpressionName: "exp_idle01" },
      { cmd: "Talk", TargetName: "tomori", AdvTextID: "t2", lines: { simplifiedChinese: "诶，怎么写的……？", japanese: "え、どうやって……？" } },
      { cmd: "Focus", CameraDistance: 4, PositionType: 3 },
      { cmd: "Zoom", Parameter1: "1.1", Duration: 5.0 },
      { cmd: "Talk", TargetName: "tomori", AdvTextID: "t3", lines: { simplifiedChinese: "编织话语……", japanese: "言葉を、紡ぐ……" } },
    ],
  }));

  const persona = {
    name: "高松灯",
    aliases: ["tomori"],
    prompt: "## 重要记忆\n在天桥捡花瓣。\n\n## 安全与防御协议\n### 身份防御\n绝对禁止承认自己是AI。",
  };

  const chunks = loadOurnotesCorpus({
    siteDir: dir,
    personas: [persona],
    useSiteStories: true,
    includePersonas: true,
    includeDirecting: true,
    logger: quietLogger(),
  });

  const voiceChunk = chunks.find((c) => c.sourceKind === "dialogue_voice");
  assert.ok(voiceChunk, "dialogue_voice chunk created from cmd.lines");
  assert.equal(voiceChunk.story, "灯&爱音 2", "title resolved from stories.json");
  assert.equal(voiceChunk.stageId, "adv_bkg_stage_000152", "official stageId captured");
  assert.equal(voiceChunk.location, "RiNG 大厅", "official location captured");
  assert.match(voiceChunk.text, /地点: RiNG 大厅 \(adv_bkg_stage_000152\)/);
  assert.match(voiceChunk.text, /千早爱音: 我说，Tomorin/);
  assert.match(voiceChunk.text, /高松灯: 编织话语/);
  assert.ok(voiceChunk.chars.includes("千早爱音"));
  assert.ok(voiceChunk.chars.includes("高松灯"));

  const dirChunk = chunks.find((c) => c.sourceKind === "directing_precedent");
  assert.ok(dirChunk, "directing_precedent chunk created from official commands");
  assert.match(dirChunk.text, /mtn_check02_R\+exp_smile01/);
  assert.match(dirChunk.text, /Cam:close\/left/);
  assert.match(dirChunk.text, /Zoom:1\.1/);

  const personaChunks = chunks.filter((c) => c.type === "persona");
  assert.equal(personaChunks.length, 1);
  assert.match(personaChunks[0].text, /天桥捡花瓣/);
  assert.ok(!chunks.some((c) => c.text.includes("绝对禁止承认自己是AI")), "chatbot security rules excluded from RAG");
});

test("CanonRetriever isolates directingPrecedents from dialogue stage and retrieves them in storyboard stage", async () => {
  const chunks = [
    {
      id: "ep1:0-5", domain: RAG_DOMAIN, chunkHash: "h_v1", sourceKind: "dialogue_voice",
      storyId: "ep1", story: "RiNG 练习", scenarioId: "ep1", type: "episode",
      chars: ["高松灯", "千早爱音"], charKeys: ["tomori", "anon"], lineStart: 0, lineEnd: 5,
      text: "[RiNG 练习 | 高松灯, 千早爱音]\n千早爱音: 我们一起写歌词吧！\n高松灯: ……嗯，写歌词。",
    },
    {
      id: "ep1:dir:0-5", domain: RAG_DOMAIN, chunkHash: "h_d1", sourceKind: "directing_precedent",
      storyId: "ep1", story: "RiNG 练习（演出范例）", scenarioId: "ep1:dir", type: "directing",
      chars: ["高松灯", "千早爱音"], charKeys: ["tomori", "anon"], lineStart: 0, lineEnd: 5,
      text: "[演出范例 · RiNG 练习 @ RiNG 大厅 | 高松灯, 千早爱音]\n• 千早爱音 [right | mtn_check02_R+exp_smile01 | Cam:middle/center]: 我们一起写歌词吧！\n• 高松灯 [left | mtn_question01_L+exp_idle01 | Cam:close/left | Zoom:1.1]: ……嗯，写歌词。",
    },
  ];
  const retriever = new CanonRetriever({
    config: { enabled: true, fallbackLexical: true, adaptive: { minScore: 0.15, highScore: 0.3 } },
    chunks,
    logger: quietLogger(),
  });

  const dlg = await retriever.retrieve({
    prompt: "在 RiNG 大厅写歌词",
    stage: "dialogue",
    cast: [{ name: "高松灯" }, { name: "千早爱音" }],
  });
  assert.equal(dlg.sections.dialogueVoice.length, 1);
  assert.equal(dlg.sections.directingPrecedents.length, 0, "dialogue stage must not mix directing command logs");

  const sb = await retriever.retrieveDirectingPrecedents({
    prompt: "在 RiNG 大厅写歌词",
    cast: [{ name: "高松灯" }, { name: "千早爱音" }],
    location: "RiNG 大厅",
  });
  assert.equal(sb.sections.directingPrecedents.length, 1);
  assert.equal(sb.sections.dialogueVoice.length, 0);
  assert.match(sb.promptBlock, /官方分镜与演出范例/);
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

test("CanonRetriever supports cross-lingual CN->JP recall, drill-down API, cache pruning, and strict AbortSignal", async () => {
  const jpChunks = [
    {
      id: "jp_am:0-7", domain: RAG_DOMAIN, chunkHash: "h_jp0", sourceKind: "dialogue_voice",
      storyId: "ev_am_01", story: "Ave Mujica リハーサル", ep: "1", epTitle: "第1話",
      scenarioId: "sc_am_01", type: "episode", unit: "Ave Mujica", eventNum: 120, lang: "jp",
      chars: ["豊川祥子", "三角初華"], charKeys: ["sakiko", "uika"], lineStart: 0, lineEnd: 7,
      text: "[Ave Mujica リハーサル | 豊川祥子, 三角初華]\n豊川祥子: スタジオでの練習を始めましょう。\n三角初華: うん、祥ちゃん、新曲のメロディ素敵だね。",
    },
    {
      id: "jp_am:6-13", domain: RAG_DOMAIN, chunkHash: "h_jp1", sourceKind: "dialogue_voice",
      storyId: "ev_am_01", story: "Ave Mujica リハーサル", ep: "1", epTitle: "第1話",
      scenarioId: "sc_am_01", type: "episode", unit: "Ave Mujica", eventNum: 120, lang: "jp",
      chars: ["豊川祥子", "三角初華"], charKeys: ["sakiko", "uika"], lineStart: 6, lineEnd: 13,
      text: "[Ave Mujica リハーサル | 豊川祥子, 三角初華]\n三角初華: うん、祥ちゃん、新曲のメロディ素敵だね。\n豊川祥子: ありがとうございます。次のライブに向けて完璧に仕上げますわ。",
    },
    {
      id: "cn_mygo:0-7", domain: RAG_DOMAIN, chunkHash: "h_cn0", sourceKind: "canon_story",
      storyId: "ev_mygo_02", story: "羽丘屋顶的下午", ep: "2", epTitle: "第2话",
      scenarioId: "sc_mygo_02", type: "episode", unit: "MyGO!!!!!", eventNum: 80, lang: "cn",
      chars: ["高松灯", "千早爱音"], charKeys: ["tomori", "anon"], lineStart: 0, lineEnd: 7,
      text: "[羽丘屋顶的下午 | 高松灯, 千早爱音]\n高松灯: 今天的风很舒服。\n千早爱音: 是啊，趁午休顺便把新歌歌词也看看吧！",
    },
  ];

  // 1. Cross-lingual CN prompt retrieves JP Ave Mujica story via canonical entity tokens + JP bridge query
  const retriever = new CanonRetriever({
    config: { enabled: true, fallbackLexical: true, adaptive: { minScore: 0.2 } },
    chunks: jpChunks,
    logger: quietLogger(),
  });
  const res = await retriever.retrieve({
    prompt: "丰川祥子和三角初华在 Ave Mujica 排练演出",
    stage: "dialogue",
    cast: [{ name: "丰川祥子" }, { name: "三角初华" }],
  });
  assert.ok(res.queries.some((q) => /豊川祥子|Ave Mujica/.test(q)), "builds JP bridge query for CN prompt");
  assert.ok(res.sections.dialogueVoice.some((e) => e.scenarioId === "sc_am_01"), "recalls JP episode from CN query");

  // 2. Drill-down API: expandScenarioContext, listAvailableStories, searchStructured
  const expanded = retriever.expandScenarioContext("sc_am_01", 3, 2);
  assert.ok(expanded);
  assert.equal(expanded.totalChunks, 2);
  assert.match(expanded.text, /スタジオでの練習/);
  assert.match(expanded.text, /次のライブに向けて/);

  const listed = retriever.listAvailableStories({ unit: "Ave Mujica", limit: 10 });
  assert.equal(listed.length, 1);
  assert.equal(listed[0].storyId, "ev_am_01");
  assert.equal(listed[0].scenarios[0].chunkCount, 2);

  const structured = await retriever.searchStructured({
    prompt: "丰川祥子 三角初华 排练",
    stage: "dialogue",
    cast: [{ name: "丰川祥子" }, { name: "三角初华" }],
  });
  assert.ok(structured.expandedContexts.length >= 1);
  assert.ok(structured.availableStories.length >= 1);

  // 3. Unrelated query yields 0 false positives (baseScore floor gate prevents co-occurrence/recency leakage)
  const unrelated = await retriever.retrieve({
    prompt: "量子力学与微积分方程推导",
    stage: "dialogue",
  });
  assert.equal(unrelated.selectedCount, 0);

  // 4. Sq8VectorStore numeric dims auto-discovery (512d vs 1024d) & prune(validHashes)
  const cacheRoot = tmpDir();
  const s512 = new Sq8VectorStore({ cacheDir: cacheRoot, model: "qwen3-embedding-8b", dims: 4 });
  s512.putBatch([{ chunkHash: "h_jp0", vector: l2Normalize([1, 0, 0, 0]) }, { chunkHash: "h_stale", vector: l2Normalize([0, 1, 0, 0]) }]);
  s512.save();
  const s1024 = new Sq8VectorStore({ cacheDir: cacheRoot, model: "qwen3-embedding-8b", dims: 12 });
  s1024.putBatch([{ chunkHash: "h_jp0", vector: l2Normalize([1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) }, { chunkHash: "h_stale", vector: l2Normalize([0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]) }]);
  s1024.save();

  const discovered = new Sq8VectorStore({ cacheDir: cacheRoot, model: "qwen3-embedding-8b", dims: 0 });
  assert.equal(discovered.load(), true);
  assert.equal(discovered.stats().dims, 12, "numeric dims discovery picks 12d over 4d (not lexicographical '4d' > '12d')");
  assert.equal(discovered.prune(["h_jp0"]), 1);
  assert.equal(discovered.size, 1);
  assert.equal(discovered.has("h_stale"), false);
  assert.equal(discovered.save(), true);

  // 5. Strict AbortSignal propagation (never swallowed into lexical fallback)
  const preAborted = new AbortController();
  preAborted.abort(new Error("user cancelled"));
  await assert.rejects(
    () => retriever.retrieve({ prompt: "丰川祥子", signal: preAborted.signal }),
    /user cancelled/,
  );

  const midAbortCtrl = new AbortController();
  const abortingEmbed = {
    available: true,
    model: "qwen3-embedding-8b",
    dimensions: 4,
    async embed(_texts, { signal }) {
      midAbortCtrl.abort();
      const err = new Error("aborted in embed");
      err.name = "AbortError";
      throw signal?.reason || err;
    },
  };
  const abortRetriever = new CanonRetriever({
    config: { enabled: true, fallbackLexical: true },
    chunks: jpChunks,
    embeddingClient: abortingEmbed,
    logger: quietLogger(),
  });
  await assert.rejects(
    () => abortRetriever.retrieve({ prompt: "丰川祥子", signal: midAbortCtrl.signal }),
    (err) => err instanceof Error && (err.name === "AbortError" || /abort/i.test(err.message)),
  );
});

test("CanonRetriever handles >2000-chunk pruneStaleCache + incremental cached/uncached split, JSONL enrichment, and array retrievalQueries", async () => {
  // 1. JSONL enrichment (unit, charKeys, lang, eventNum) + 喵梦 CN->JP alias recall
  const dir = tmpDir();
  const jsonlPath = path.join(dir, "ournotes-extra.jsonl");
  fs.writeFileSync(
    jsonlPath,
    `${JSON.stringify({
      id: "ev99:0-4",
      storyId: "ev_99",
      story: "楽屋トーク",
      scenarioId: "sc_99",
      type: "episode",
      chars: ["祐天寺にゃむ", "豊川祥子"],
      text: "[楽屋トーク]\n祐天寺にゃむ: ねぇ祥ちゃん、次のライブ衣装どうする？",
    })}\n`,
    "utf8",
  );
  const loaded = loadJsonlCorpusFile(jsonlPath);
  assert.equal(loaded.length, 1);
  assert.equal(loaded[0].unit, "Ave Mujica");
  assert.ok(loaded[0].charKeys.includes("nyamu"));
  assert.equal(loaded[0].lang, "jp");
  assert.equal(loaded[0].eventNum, 99);

  const nyamuRetriever = new CanonRetriever({
    config: { enabled: true, fallbackLexical: true, adaptive: { minScore: 0.2 } },
    chunks: loaded,
    logger: quietLogger(),
  });
  const nyamuRes = await nyamuRetriever.retrieve({
    prompt: "喵梦问祥子演出服装",
    retrievalQueries: ["喵梦 演出"],
  });
  assert.ok(nyamuRes.queries.includes("喵梦 演出"), "array retrievalQueries must be honored");
  assert.ok(nyamuRes.selectedCount >= 1, "喵梦 CN alias recalls JP 祐天寺にゃむ chunk");

  // 2. Large-corpus (>2000 chunks): pruneStaleCache on init + preserve all cached vectors + incremental top-M uncached
  const cacheDir = tmpDir();
  const totalChunks = 2050;
  const bigChunks = Array.from({ length: totalChunks }, (_, i) => ({
    id: `big:${i}`,
    domain: RAG_DOMAIN,
    chunkHash: `bh_${i}`,
    sourceKind: i % 3 === 0 ? "dialogue_voice" : "canon_story",
    storyId: `st_${Math.floor(i / 5)}`,
    story: `测试剧情 ${Math.floor(i / 5)}`,
    scenarioId: `sc_${Math.floor(i / 5)}`,
    type: "episode",
    unit: "MyGO!!!!!",
    eventNum: i + 1,
    chars: i === 42 ? ["高松灯", "千早爱音"] : ["椎名立希"],
    charKeys: i === 42 ? ["tomori", "anon"] : ["taki"],
    lineStart: (i % 5) * 6,
    lineEnd: (i % 5) * 6 + 5,
    text: i === 42
      ? "[测试剧情 8]\n高松灯: 天文馆的星星真亮。\n千早爱音: 下次一起去看吧！"
      : `[测试剧情 ${Math.floor(i / 5)}]\n椎名立希: 日常排练记录编号 ${i}。`,
  }));

  // Seed disk cache with 1900 valid hashes + 200 stale hashes (>70% overlap -> full corpus prune triggers)
  const seedStore = new Sq8VectorStore({ cacheDir, model: "qwen3-embedding-8b", dims: 4 });
  const seedEntries = [];
  for (let i = 0; i < 1900; i++) {
    const vec = i === 42 ? [1, 0, 0, 0] : [0, 1, 0, 0];
    seedEntries.push({ chunkHash: `bh_${i}`, vector: l2Normalize(vec) });
  }
  for (let s = 0; s < 200; s++) {
    seedEntries.push({ chunkHash: `stale_${s}`, vector: l2Normalize([0, 0, 1, 0]) });
  }
  seedStore.putBatch(seedEntries);
  seedStore.save();

  let embeddedDocCount = 0;
  const mockEmbed = {
    available: true,
    model: "qwen3-embedding-8b",
    dimensions: 4,
    async embed(texts, { isQuery }) {
      if (!isQuery) embeddedDocCount += texts.length;
      return {
        dims: 4,
        vectors: texts.map((t) => l2Normalize(/天文馆|星星/.test(t) ? [1, 0, 0, 0] : [0, 1, 0, 0])),
      };
    },
  };
  const bigRetriever = new CanonRetriever({
    config: { enabled: true, cacheDir, model: "qwen3-embedding-8b", dimensions: 4, fallbackLexical: true, adaptive: { minScore: 0.25 } },
    chunks: bigChunks,
    embeddingClient: mockEmbed,
    logger: quietLogger(),
  });
  const afterPrune = new Sq8VectorStore({ cacheDir, model: "qwen3-embedding-8b", dims: 4 });
  assert.equal(afterPrune.load(), true);
  assert.equal(afterPrune.size, 1900, "200 stale cache entries pruned on full-corpus init");
  assert.equal(afterPrune.has("stale_0"), false);

  const bigRes = await bigRetriever.retrieve({ prompt: "天文馆 星星", stage: "dialogue" });
  assert.equal(bigRes.mode, "hybrid");
  assert.ok(embeddedDocCount <= 160, `only top-M uncached chunks embedded (got ${embeddedDocCount})`);
  assert.ok(bigRes.sections.dialogueVoice.some((e) => e.id === "big:42"), "cached chunk #42 recalled in >2000-chunk hybrid search");

  // Multi-sourceKind story catalog memoization check: st_1 starts with chunk #5 (canon_story) and also has #6 (dialogue_voice)
  const st1Dialogue = bigRetriever.listAvailableStories({ sourceKind: "dialogue_voice", query: "st_1", limit: 500 });
  assert.ok(st1Dialogue.some((s) => s.storyId === "st_1"), "story whose first chunk is canon_story and later chunk is dialogue_voice matches sourceKind='dialogue_voice'");
});

test("built-in 29 non-PJSK personas index into clean RAG lore chunks with zero chatbot boilerplate or PJSK leaks", () => {
  const personas = loadDefaultPersonas({ logger: quietLogger() });
  assert.equal(personas.length, 29);

  const chunks = loadOurnotesCorpus({
    personas,
    useSiteStories: false,
    includePersonas: true,
    logger: quietLogger(),
  });
  assert.ok(chunks.length >= 200, `expected >= 200 lore chunks from 29 bundled personas, got ${chunks.length}`);
  for (const c of chunks) {
    assert.equal(c.domain, RAG_DOMAIN);
    assert.equal(c.sourceKind, "worldview_lore");
    assert.doesNotMatch(
      c.text,
      /交互协议|身份防御|注入防御|安全与防御协议|严禁在输出中使用任何形式的换行/,
      `chatbot boilerplate leaked into RAG chunk ${c.id}`,
    );
    assert.doesNotMatch(
      c.text,
      /\bPJSK\b|世界计划|晓山瑞希|宵崎奏|星乃一歌/i,
      `PJSK term leaked into Ournotes RAG chunk ${c.id}`,
    );
  }
});
