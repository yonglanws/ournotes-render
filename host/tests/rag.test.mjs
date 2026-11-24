import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { test } from "node:test";
import { loadConfig } from "../config.js";
import { EmbeddingClient } from "../rag/embeddingClient.js";
import {
  SQ8_MAGIC, SQ8_QUANT_TYPE, SQ8_VERSION, Sq8VectorStore, decodeSq8Binary, dotSq8, encodeSq8Binary, l2Normalize,
} from "../rag/vectorIndex.js";
import {
  chunkEpisodeJson, chunkPersonaMarkdown, loadJsonlCorpusFile, loadOurnotesCorpus,
} from "../rag/storyCorpus.js";
import { CanonRetriever } from "../rag/retriever.js";
import { quietLogger, tmpDir } from "./helpers.mjs";

test("llm.rag config defaults to bge-m3, inherits llm secrets, and clamps adaptive parameters", () => {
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
    assert.equal(cfg.llm.rag.model, "bge-m3");
    assert.equal(cfg.llm.rag.queryInstruct, "");
    assert.equal(cfg.llm.rag.baseUrl, "");
    assert.equal(cfg.secrets.ragApiKey, "sk-inherited");
    assert.equal(cfg.llm.rag.adaptive.minScore, 0.45);
    assert.equal(cfg.llm.rag.adaptive.maxPerStory, 3);
    assert.ok(cfg.llm.rag.cacheDir.endsWith(path.join("cache", "rag")));
  } finally {
    if (saved === undefined) delete process.env.TEST_LLM_KEY;
    else process.env.TEST_LLM_KEY = saved;
  }
});

test("sq8_sym binary codec round-trips PJSK v1 vectors and Sq8VectorStore caches incrementally by chunkHash", () => {
  const v0 = l2Normalize([1, 0, 0, 0]);
  const v1 = l2Normalize([0.6, 0.8, 0, 0]);
  const buf = encodeSq8Binary([v0, v1], 4);
  const decoded = decodeSq8Binary(buf);
  assert.equal(buf.toString("ascii", 0, 4), SQ8_MAGIC);
  assert.equal(decoded.version, SQ8_VERSION);
  assert.equal(decoded.quantType, SQ8_QUANT_TYPE);
  assert.equal(decoded.count, 2);
  assert.equal(decoded.dims, 4);
  const dot00 = dotSq8(v0, decoded.scales[0], decoded.data, 0, 4);
  const dot01 = dotSq8(v0, decoded.scales[1], decoded.data, 4, 4);
  assert.ok(Math.abs(dot00 - 1.0) < 0.02, `expected ~1.0, got ${dot00}`);
  assert.ok(Math.abs(dot01 - 0.6) < 0.02, `expected ~0.6, got ${dot01}`);

  const cacheDir = tmpDir();
  const storeA = new Sq8VectorStore({ cacheDir, model: "bge-m3", dims: 4, logger: quietLogger() });
  assert.equal(storeA.putBatch([{ chunkHash: "h1", vector: v0 }, { chunkHash: "h2", vector: v1 }]), 2);
  assert.equal(storeA.save(), true);

  const storeB = new Sq8VectorStore({ cacheDir, model: "bge-m3", dims: 4, logger: quietLogger() });
  assert.equal(storeB.load(), true);
  assert.equal(storeB.size, 2);
  assert.ok(Math.abs(storeB.dot("h2", v0) - 0.6) < 0.02);
});

test("EmbeddingClient inherits llm.baseUrl, omits queryInstruct for bge-m3, and uses LRU query cache", async () => {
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
      { enabled: true, model: "bge-m3", queryInstruct: "" },
      { llmConfig: { baseUrl: "http://127.0.0.1:8000/v1" }, apiKey: "k-test", logger: quietLogger() },
    );
    const first = await client.embed(["雨天的练习室"], { isQuery: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, "http://127.0.0.1:8000/v1/embeddings");
    assert.equal(calls[0].body.model, "bge-m3");
    assert.deepEqual(calls[0].body.input, ["雨天的练习室"], "bge-m3 sends raw query without Instruct prefix");
    assert.equal("dimensions" in calls[0].body, false, "dimensions omitted when 0");
    assert.ok(Math.abs(first.vectors[0][0] - 0.6) < 1e-5, "vector is L2-normalized");

    // Second identical query hits in-memory LRU cache without another HTTP call.
    await client.embed(["雨天的练习室"], { isQuery: true });
    assert.equal(calls.length, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test("storyCorpus loads episode.json windows, persona markdown sections, and .jsonl.br files", () => {
  const dir = tmpDir();
  const ep = {
    commands: [
      { cmd: "Location", AdvTextID: "loc1" },
      ...Array.from({ length: 10 }, (_, i) => ({
        cmd: "Talk",
        TargetName: i % 2 ? "千早爱音" : "高松灯",
        AdvTextID: `t${i}`,
      })),
    ],
    text: {
      loc1: { simplifiedChinese: "RiNG 练习室", japanese: "RiNG スタジオ" },
      ...Object.fromEntries(Array.from({ length: 10 }, (_, i) => [
        `t${i}`,
        { simplifiedChinese: `第${i + 1}句排练对话内容。`, japanese: `${i + 1}番目の練習セリフ。` },
      ])),
    },
  };
  const epChunks = chunkEpisodeJson(ep, { storyId: "ep1", story: "雨夜排练", scenarioId: "sc1" });
  assert.equal(epChunks.length, 2, "10 lines with window 8 / stride 6 produces 2 overlapping chunks");
  assert.equal(epChunks[0].lineStart, 0);
  assert.equal(epChunks[0].lineEnd, 7);
  assert.equal(epChunks[1].lineStart, 6);
  assert.equal(epChunks[1].lineEnd, 9);
  assert.equal(epChunks[0].sourceKind, "dialogue_voice");
  assert.ok(epChunks[0].jpText.includes("練習セリフ"), "preserves parallel JP text for translator");

  const personaChunks = chunkPersonaMarkdown({
    name: "高松灯",
    aliases: ["灯", "tomori"],
    prompt: "## 性格\n内向但认真，喜欢收集创可贴和奇特的石头。\n\n## 乐队\nMyGO!!!!! 的主唱兼作词。",
  });
  assert.equal(personaChunks.length, 2);
  assert.equal(personaChunks[0].sourceKind, "worldview_lore");

  const brFile = path.join(dir, "sample.jsonl.br");
  const jsonl = `${JSON.stringify({ id: "c1", storyId: "s1", story: "测试剧情", chars: ["灯"], text: "[测试剧情 | 灯]\n灯: ……嗯。" })}\n`;
  fs.writeFileSync(brFile, zlib.brotliCompressSync(Buffer.from(jsonl, "utf8")));
  const brChunks = loadJsonlCorpusFile(brFile);
  assert.equal(brChunks.length, 1);
  assert.equal(brChunks[0].story, "测试剧情");

  const loaded = loadOurnotesCorpus({
    localDirs: [dir],
    personas: [{ name: "高松灯", prompt: "## 习惯\n说话轻柔，经常停顿。" }],
    useSiteStories: false,
    includePersonas: true,
    logger: quietLogger(),
  });
  assert.equal(loaded.length, 2);
});

test("CanonRetriever supports hybrid scoring, adjacent scene merging, adaptive 0-hit cutoff, and lexical fallback", async () => {
  const chunks = [
    {
      id: "sc1:0-7", chunkHash: "h_a1", sourceKind: "dialogue_voice",
      storyId: "story_rain", story: "雨夜排练", scenarioId: "sc_rain", type: "episode",
      chars: ["高松灯", "千早爱音"], lineStart: 0, lineEnd: 7,
      text: "[雨夜排练 | 高松灯, 千早爱音]\n高松灯: 今天的吉他和弦还是有点跟不上。\n千早爱音: 没关系，我们再把副歌练一遍吧。",
      jpText: "[雨夜排练 | 高松灯, 千早爱音]\n高松灯: 今日のコード、まだ少し遅れちゃう。\n千早爱音: 大丈夫、サビだけもう一回やろう。",
    },
    {
      id: "sc1:6-11", chunkHash: "h_a2", sourceKind: "dialogue_voice",
      storyId: "story_rain", story: "雨夜排练", scenarioId: "sc_rain", type: "episode",
      chars: ["高松灯", "千早爱音"], lineStart: 6, lineEnd: 11,
      text: "[雨夜排练 | 高松灯, 千早爱音]\n千早爱音: 没关系，我们再把副歌练一遍吧。\n高松灯: ……嗯，谢谢爱音。",
      jpText: "[雨夜排练 | 高松灯, 千早爱音]\n千早爱音: 大丈夫、サビだけもう一回やろう。\n高松灯: ……うん、ありがとう愛音ちゃん。",
    },
    {
      id: "lore:1", chunkHash: "h_b1", sourceKind: "worldview_lore",
      storyId: "persona:灯", story: "高松灯（习惯）", scenarioId: "persona:灯", type: "persona",
      chars: ["高松灯"], lineStart: 0, lineEnd: 0,
      text: "[高松灯 · 习惯]\n喜欢在笔记本里写歌词，经常收集奇特的小石头和创可贴。",
    },
  ];

  // Fake embedding client returning deterministic semantic vectors
  const fakeEmbed = {
    available: true,
    model: "bge-m3",
    dimensions: 4,
    async embed(texts) {
      return {
        dims: 4,
        vectors: texts.map((t) => {
          if (/排练|吉他|副歌|雨夜/.test(t)) return l2Normalize([0.95, 0.25, 0.1, 0]);
          if (/石头|笔记本|歌词/.test(t)) return l2Normalize([0.2, 0.95, 0.1, 0]);
          return l2Normalize([0, 0, 0.05, 0.99]);
        }),
      };
    },
  };

  const cacheDir = tmpDir();
  const retriever = new CanonRetriever({
    config: { enabled: true, model: "bge-m3", cacheDir, fallbackLexical: true },
    chunks,
    embeddingClient: fakeEmbed,
    logger: quietLogger(),
  });

  // 1. Hybrid hit merges adjacent sc_rain windows and deduplicates overlap line
  const hit = await retriever.retrieve({
    prompt: "雨夜在练习室排练吉他副歌",
    stage: "dialogue",
    cast: [{ name: "高松灯" }, { name: "千早爱音" }],
  });
  assert.equal(hit.mode, "hybrid");
  assert.equal(hit.sections.dialogueVoice.length, 1, "adjacent chunks from sc_rain merge into one continuous scene");
  assert.match(hit.sections.dialogueVoice[0].text, /谢谢爱音/);
  assert.equal(
    hit.sections.dialogueVoice[0].text.split("再把副歌练一遍吧").length - 1,
    1,
    "stride-overlap duplicate line is removed on merge",
  );
  assert.match(hit.promptBlock, /严禁照抄原句或复述原剧情/);

  // 2. Unrelated query clears nothing -> adaptive 0-char return (no noise!)
  const miss = await retriever.retrieve({
    prompt: "火星殖民地机甲维修手册",
    stage: "dialogue",
    cast: [],
  });
  assert.equal(miss.selectedCount, 0);
  assert.equal(miss.promptBlock, "");

  // 3. Failing embedding client gracefully falls back to lexical BM25 retrieval
  const failingEmbed = {
    available: true,
    model: "bge-m3",
    async embed() { throw new Error("ECONNREFUSED"); },
  };
  const lexRetriever = new CanonRetriever({
    config: { enabled: true, model: "bge-m3", fallbackLexical: true },
    chunks,
    embeddingClient: failingEmbed,
    logger: quietLogger(),
  });
  const lexRes = await lexRetriever.retrieve({
    prompt: "高松灯收集小石头和创可贴的笔记本歌词",
    stage: "cast",
    cast: [{ name: "高松灯" }],
  });
  assert.equal(lexRes.mode, "lexical_fallback");
  assert.ok(lexRes.selectedCount >= 1);
  assert.ok(lexRes.totalChars <= 1500, "Pass A cast retrieval stays <= 1500 chars");
});
