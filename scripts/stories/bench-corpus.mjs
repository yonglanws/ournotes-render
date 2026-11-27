// Curated 15-episode official bdon.moe benchmark corpus spanning all 5 non-PJSK bands
// (MyGO!!!!!, Ave Mujica, 梦限大, 茉团, 家团). Downloads renderable site bundles into
// cache/official-bench/site via host/tools/fetch-story.mjs and materializes clean decoded
// episode JSONs + index metadata under cache/official-bench/corpus for RAG & benchmarking.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { episodeText, episodeToLines, readEpisodeAsset, tailAttribution } from "./official-corpus.mjs";
import { summarize } from "./story-metrics.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

export const BENCH_STORIES = Object.freeze([
  // MyGO!!!!!
  { advId: 10459, band: "MyGO!!!!!", category: "linkstory", label: "mygo-tomori-anon-1" },
  { advId: 10474, band: "MyGO!!!!!", category: "linkstory", label: "mygo-anon-soyo-1" },
  { advId: 11201, band: "MyGO!!!!!", category: "birthday", label: "mygo-tomori-bday" },
  // Ave Mujica
  { advId: 10489, band: "Ave Mujica", category: "linkstory", label: "mujica-uika-mutsumi-1" },
  { advId: 10492, band: "Ave Mujica", category: "linkstory", label: "mujica-uika-umiri-1" },
  { advId: 10025, band: "Ave Mujica", category: "main", label: "mujica-main-06" },
  // 梦限大 (Mugendai Mewtype / Yumemita)
  { advId: 10520, band: "梦限大", category: "linkstory", label: "yumemita-arale-nonoka-2" },
  { advId: 10946, band: "梦限大", category: "event", label: "yumemita-event-06-01" },
  { advId: 10982, band: "梦限大", category: "event", label: "yumemita-event-10-01" },
  // 茉团 (Millsage)
  { advId: 10550, band: "茉团", category: "linkstory", label: "millsage-hotaru-natsume-2" },
  { advId: 11199, band: "茉团", category: "birthday", label: "millsage-houka-bday" },
  { advId: 10061, band: "茉团", category: "main", label: "millsage-main-02" },
  // 家团 (Kadan)
  { advId: 10579, band: "家团", category: "linkstory", label: "kadan-raika-miku-1" },
  { advId: 10965, band: "家团", category: "event", label: "kadan-event-08-02" },
  { advId: 11198, band: "家团", category: "birthday", label: "kadan-miku-bday" },
]);

export const defaultBenchDirs = (root = ROOT) => ({
  siteDir: path.join(root, "cache", "official-bench", "site"),
  corpusDir: path.join(root, "cache", "official-bench", "corpus"),
});

const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));

const siteEpisodeReady = (siteDir, advId) => {
  const manifestFile = path.join(siteDir, "stories", `${advId}.json`);
  if (!fs.existsSync(manifestFile)) return false;
  try {
    const manifest = readJson(manifestFile);
    const epRel = manifest?.files?.["episode.json"]?.asset;
    if (!epRel || !fs.existsSync(path.join(siteDir, ...epRel.split("/")))) return false;
    return Object.values(manifest.models || {}).every((mRel) => fs.existsSync(path.join(siteDir, ...String(mRel).split("/"))));
  } catch {
    return false;
  }
};

export const extractEpisodeMetadata = (episode, manifest, entry, language = "zh-Hans") => {
  const commands = Array.isArray(episode?.commands) ? episode.commands : [];
  const hist = {};
  const stages = [];
  const bgms = [];
  const ses = [];
  const locations = [];
  const speakers = new Set();
  for (const row of commands) {
    if (!row || typeof row !== "object") continue;
    hist[row.cmd] = (hist[row.cmd] || 0) + 1;
    if (row.cmd === "Stage" && row.TargetAssetName) {
      const stageId = String(row.TargetAssetName).split("/").pop();
      if (!stages.includes(stageId)) stages.push(stageId);
    } else if (row.cmd === "Location") {
      const textId = row.AdvTextID || (row.TargetTextIDs || [])[0];
      const text = episodeText(episode, { AdvTextID: textId, lines: row.lines }, language);
      if (text && !locations.includes(text)) locations.push(text);
    } else if (row.cmd === "Bgm" && row.BgmID) {
      const cue = episode.sounds?.[row.BgmID]?._cueName || String(row.BgmID);
      if (!bgms.includes(cue)) bgms.push(cue);
    } else if (row.cmd === "Se" && row.SeID) {
      const cue = episode.sounds?.[row.SeID]?._cueName || String(row.SeID);
      if (!ses.includes(cue)) ses.push(cue);
    } else if (row.cmd === "Talk" && row.TargetName) {
      const text = episodeText(episode, row, language);
      if (text) speakers.add(String(row.TargetName));
    }
  }
  const adapted = episodeToLines(episode, { id: String(entry.advId), language });
  const summary = summarize(adapted.lines);
  const tail = tailAttribution(episode, { id: String(entry.advId), language });
  const title = manifest?.story?.titles?.[language] || manifest?.story?.titles?.ja || String(entry.advId);
  return {
    advId: entry.advId,
    label: entry.label,
    band: entry.band,
    category: entry.category,
    title,
    titles: manifest?.story?.titles || {},
    models: Object.keys(manifest?.models || {}),
    speakers: [...speakers],
    stages,
    locations,
    bgms,
    ses,
    commandCount: commands.length,
    talkRows: adapted.talkRows,
    textLines: adapted.lines.length,
    charsTotal: adapted.lines.reduce((s, l) => s + l.chars, 0),
    summary,
    tail,
    commandHistogram: Object.fromEntries(Object.entries(hist).sort(([a], [b]) => a.localeCompare(b, "en"))),
    dialogue: adapted.lines.map((l, idx) => ({
      index: idx + 1,
      speaker: l.speaker,
      text: l.body,
      chars: l.chars,
      distance: l.distance,
      motions: l.motions,
      expressions: l.expressions,
      looks: l.looks + l.lookTargets,
      focus: l.focus,
      zoom: l.zoom,
      pedestal: l.pedestal,
      panV2: l.panV2,
      track: l.track,
      dof: l.dof,
      se: l.se,
      bgm: l.bgm,
      onStage: l.onStage,
    })),
  };
};

export const ensureBenchCorpus = ({
  stories = BENCH_STORIES,
  siteDir = defaultBenchDirs().siteDir,
  corpusDir = defaultBenchDirs().corpusDir,
  language = "zh-Hans",
  concurrency = 16,
  forceDownload = false,
  logger = console,
} = {}) => {
  fs.mkdirSync(siteDir, { recursive: true });
  fs.mkdirSync(corpusDir, { recursive: true });
  const fetchTool = path.join(ROOT, "host", "tools", "fetch-story.mjs");
  const indexEntries = [];

  for (const entry of stories) {
    const needFetch = forceDownload || !siteEpisodeReady(siteDir, entry.advId);
    if (needFetch) {
      logger.log(`[bench-corpus] fetching adv ${entry.advId} (${entry.band} / ${entry.label})...`);
      const args = [
        fetchTool,
        "--adv", String(entry.advId),
        "--lang", language,
        "--out", siteDir,
        "--concurrency", String(concurrency),
      ];
      if (forceDownload) args.push("--force");
      const res = spawnSync(process.execPath, args, { cwd: ROOT, stdio: "inherit" });
      if (res.status !== 0) {
        throw new Error(`fetch-story failed for adv ${entry.advId} (exit ${res.status})`);
      }
    } else {
      logger.log(`[bench-corpus] cached site episode ${entry.advId} (${entry.label})`);
    }

    const manifestFile = path.join(siteDir, "stories", `${entry.advId}.json`);
    const manifest = readJson(manifestFile);
    const epRel = manifest.files["episode.json"].asset;
    const episode = readEpisodeAsset(path.join(siteDir, ...epRel.split("/")));

    const outEpisode = path.join(corpusDir, `${entry.advId}.episode.json`);
    const outManifest = path.join(corpusDir, `${entry.advId}.manifest.json`);
    fs.writeFileSync(outEpisode, JSON.stringify(episode, null, 2));
    fs.writeFileSync(outManifest, JSON.stringify(manifest, null, 2));

    const meta = extractEpisodeMetadata(episode, manifest, entry, language);
    const outMeta = path.join(corpusDir, `${entry.advId}.meta.json`);
    fs.writeFileSync(outMeta, JSON.stringify(meta, null, 2));

    indexEntries.push({
      advId: meta.advId,
      label: meta.label,
      band: meta.band,
      category: meta.category,
      title: meta.title,
      models: meta.models,
      speakers: meta.speakers,
      stages: meta.stages,
      bgms: meta.bgms,
      commandCount: meta.commandCount,
      talkRows: meta.talkRows,
      textLines: meta.textLines,
      charsTotal: meta.charsTotal,
      episodeFile: `${entry.advId}.episode.json`,
      manifestFile: `${entry.advId}.manifest.json`,
      metaFile: `${entry.advId}.meta.json`,
    });
  }

  const index = {
    schema: "ournotes-official-bench-corpus/1",
    generatedAt: new Date().toISOString(),
    language,
    siteDir: path.relative(ROOT, siteDir).replaceAll("\\", "/"),
    corpusDir: path.relative(ROOT, corpusDir).replaceAll("\\", "/"),
    count: indexEntries.length,
    stories: indexEntries,
  };
  fs.writeFileSync(path.join(corpusDir, "index.json"), JSON.stringify(index, null, 2));
  return index;
};

const isCli = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isCli) {
  const args = process.argv.slice(2);
  const forceDownload = args.includes("--force");
  const idx = ensureBenchCorpus({ forceDownload });
  console.log(`\nCorpus ready: ${idx.count} official stories in ${idx.corpusDir} (site: ${idx.siteDir})`);
}
