// One complete job: AI script (or a supplied script) -> TTS -> compile/compose over the base site -> browser render ->
// audio mix -> MP4. Every stage reports progress through the queue task.
import fs from "node:fs";
import path from "node:path";
import { fontFamily } from "../scripts/lib/story-author/script.js";
import { generateScript, prepareScript } from "./ai/storyWriter.js";
import { ROOT } from "./config.js";
import { createCanonRetriever } from "./rag/retriever.js";
import { synthesizeStory, speakingLines } from "./tts/tts.js";
import { composeWithVoices } from "./render/compile.js";
import { buildSiteStory } from "./tools/site-story.mjs";

export class PipelineError extends Error {
  constructor(message, { status = 500, code = "job_failed", details = null } = {}) {
    super(message);
    this.name = "PipelineError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const parseJsonArg = (v) => {
  if (typeof v !== "string") return v;
  try { return JSON.parse(v); } catch { throw new PipelineError("script is not valid JSON", { status: 400, code: "bad_request" }); }
};

// A one-line story cannot be staged (two lines are the minimum for a
// speaker/listener exchange), so a cap below two is a request error instead of
// being silently promoted to two.
const maxLinesOf = (request, fallback) => {
  const raw = request.maxLines ?? fallback;
  if (raw == null) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 2) {
    throw new PipelineError("maxLines must be an integer of at least 2", { status: 400, code: "bad_request" });
  }
  return Math.min(300, value);
};

// `mode` / `history` / `pipeline` are the same request fields MySekaiStoryteller exposes. A chat reply is one short
// scene, so it always uses the single pass and never runs longer than 1.5 minutes; a story keeps the host default.
const modeOf = (request) => (request.mode === "chat" ? "chat" : "story");

const historyOf = (request) => {
  if (request.history == null) return undefined;
  if (!Array.isArray(request.history) ||
      request.history.some((item) => !item || typeof item !== "object" ||
        typeof item.role !== "string" || typeof item.content !== "string")) {
    throw new PipelineError("history must be an array of {role, content}", { status: 400, code: "bad_request" });
  }
  return request.history.slice(-12).map((item) => ({ role: item.role, content: item.content.slice(0, 2000) }));
};

const pipelineOf = (request) => {
  if (request.pipeline == null || request.pipeline === "") return undefined;
  if (request.pipeline !== "single" && request.pipeline !== "staged" &&
      request.pipeline !== "agent" && request.pipeline !== "hybrid") {
    throw new PipelineError('pipeline must be "single", "staged", "agent", or "hybrid"', { status: 400, code: "bad_request" });
  }
  return request.pipeline;
};

const maxToolTurnsOf = (request) => {
  const raw = request.maxToolTurns ?? request.agentMaxSteps;
  if (raw == null || raw === "") return undefined;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return undefined;
  return Math.max(1, Math.min(40, Math.round(n)));
};

const targetMinutesOf = (request, config, mode) => {
  const provided = request.targetMinutes != null ? Number(request.targetMinutes) : NaN;
  const value = Number.isFinite(provided) && provided > 0 ? provided : undefined;
  if (mode === "chat") {
    const fallback = Number(config.story?.targetMinutes);
    const base = value ?? (Number.isFinite(fallback) && fallback > 0 ? fallback : 1);
    return Math.min(1.5, Math.max(0.5, base));
  }
  if (request.targetMinutes == null) return undefined;
  return Math.max(0.5, Math.min(10, value ?? 3));
};

const createLinkedAbort = (parentSignal) => {
  const ac = new AbortController();
  if (!parentSignal) {
    return { signal: ac.signal, abort: (r) => ac.abort(r), cleanup: () => {} };
  }
  if (parentSignal.aborted) {
    ac.abort(parentSignal.reason || new Error("aborted"));
    return { signal: ac.signal, abort: (r) => ac.abort(r), cleanup: () => {} };
  }
  const onAbort = () => ac.abort(parentSignal.reason || new Error("aborted"));
  parentSignal.addEventListener("abort", onAbort, { once: true });
  return {
    signal: ac.signal,
    abort: (r) => ac.abort(r),
    cleanup: () => parentSignal.removeEventListener("abort", onAbort),
  };
};

export class Pipeline {
  constructor({ config, catalog, llm, tts, renderer, rag = null, logger }) {
    this.config = config;
    this.catalog = catalog;
    this.llm = llm;
    this.tts = tts;
    this.renderer = renderer;
    this.rag = rag;
    // The site is a shared directory: stories.json/site.json are read-modify-written by every site-format job.
    // Serialize that short step even when queue.concurrency > 1, so two renders cannot lose one story or pick the
    // same advId. TTS and rendering still overlap across jobs.
    this._siteWrite = Promise.resolve();
    this._ephemeralAdvSeq = 0;
    this.logger = logger;
  }

  _getRetriever() {
    if (this.rag) return this.rag;
    if (this.config?.llm?.rag?.enabled !== true) return null;
    try {
      this.rag = createCanonRetriever({
        config: this.config,
        personas: this.config.story?.personas || [],
        rootDir: ROOT,
        siteDir: this.catalog?.dir || this.config.paths?.siteFormat || this.config.paths?.site || "",
        logger: this.logger,
      });
    } catch (e) {
      this.logger?.warn?.(`RAG retriever init skipped (${e.message})`);
      return null;
    }
    return this.rag;
  }

  // One writer at a time for the shared site index. The chain keeps running after a failed job (its error still
  // reaches the caller); only the next writer waits for this one to settle.
  _startWarm({ site, siteEngine, signal }) {
    if (typeof this.renderer?.warm !== "function") return null;
    try {
      return this.renderer.warm({ site, siteEngine, signal });
    } catch (e) {
      this.logger.debug?.(`render warm skipped (${e.message})`);
      return null;
    }
  }

  async _synthesizeVoices({ script, catalog, req, signal, progress, pairwiseAddress = null, jpExemplars = null }) {
    const ttsConfig = { ...this.config.tts, enabled: this.config.tts.enabled && req.tts,
                        translateForTts: this.config.llm.translateForTts };
    const lines = speakingLines(script, catalog);
    progress("synthesizing", 0.25, "合成配音");
    let voices = new Map();
    if (ttsConfig.enabled && this.tts) {
      voices = await synthesizeStory({
        script, catalog, config: ttsConfig, client: this.tts.client, voiceBook: this.tts.voiceBook, llm: this.llm,
        personas: this.config.story?.personas,
        pairwiseAddress,
        jpExemplars,
        signal, logger: this.logger, onProgress: (p, message) => progress("synthesizing", 0.25 + p * 0.3, message),
      });
    } else if (ttsConfig.enabled) {
      this.logger.warn?.("TTS is enabled but not available; rendering without voices");
    }
    const voiceReport = voices.report || null;
    const ttsResult = {
      enabled: ttsConfig.enabled, lines: lines.length, voiced: voices.size,
      ...(voiceReport ? {
        voices: voiceReport.voices, fallbackLines: voiceReport.fallbackLines, silentLines: voiceReport.silentLines,
        failedLines: voiceReport.failedLines, nonJapaneseLines: voiceReport.nonJapaneseLines,
        fallbackSpeakers: voiceReport.fallbackSpeakers, silentSpeakers: voiceReport.silentSpeakers,
        failedSpeakers: voiceReport.failedSpeakers, nonJapaneseSpeakers: voiceReport.nonJapaneseSpeakers,
      } : {}),
    };
    return { voices, ttsResult, linesCount: lines.length };
  }

  _withSiteWrite(fn) {
    const run = this._siteWrite.then(fn, fn);
    this._siteWrite = run.catch(() => {});
    return run;
  }

  // The AI stage on its own: prompt -> validated ournotes.story-script/1 document, without TTS or rendering.
  async generateScriptOnly(request, { signal = null } = {}) {
    if (!this.catalog) throw new PipelineError("the site is not configured (paths.site / paths.siteFormat)", { status: 503, code: "site_missing" });
    if (!this.llm?.available) throw new PipelineError("LLM is not configured (llm.enabled / llm.model / llm key)",
      { status: 503, code: "llm_missing" });
    const base = String(request.base || "").trim();
    const mode = modeOf(request);
    const catalog = await this.catalog.catalog({ manifest: base });
    const req = {
      prompt: String(request.prompt || "").trim().slice(0, 4000),
      base,
      language: String(request.language || "").trim(),
      title: String(request.title || "").trim().slice(0, 64),
      mode,
      history: historyOf(request),
      pipeline: pipelineOf(request),
      ...(typeof request.directorReview === "boolean" ? { directorReview: request.directorReview } : {}),
      ...(maxToolTurnsOf(request) !== undefined ? { maxToolTurns: maxToolTurnsOf(request) } : {}),
      targetMinutes: targetMinutesOf(request, this.config, mode),
      maxLines: maxLinesOf(request, this.config.story?.maxLines),
    };
    if (!req.prompt) throw new PipelineError("prompt is required", { status: 400, code: "bad_request" });
    const out = await generateScript({ llm: this.llm, catalog, request: req, config: this.config, logger: this.logger,
      retriever: this._getRetriever(), signal });
    return { ok: true, script: out.doc, warnings: out.warnings || [], usage: out.usage || null,
      stages: out.stages ?? null, plan: out.plan ?? null, dialogue: out.dialogue ?? null,
      directorReview: out.directorReview ?? null, actingReport: out.actingReport ?? null,
      toolCalls: out.toolCalls ?? null, agentMode: out.agentMode ?? null, agentSteps: out.agentSteps ?? null };
  }

  // A site-format site (a downloaded bdon site) has no product story to compose over. The complete path is instead:
  // AI script -> TTS -> build a new story into the site with site-story -> render that manifest with the site engine.
  async _runSiteFormat(request, { signal, jobId, progress }) {
    const t0 = Date.now();
    const mode = modeOf(request);
    const req = {
      prompt: String(request.prompt || "").trim().slice(0, 4000),
      script: request.script ? parseJsonArg(request.script) : null,
      base: String(request.base || (request.script && request.script.base) || "").trim(),
      language: String(request.language || (request.script && request.script.language) || "").trim(),
      title: String(request.title || "").trim().slice(0, 64),
      mode,
      history: historyOf(request),
      pipeline: pipelineOf(request),
      ...(typeof request.directorReview === "boolean" ? { directorReview: request.directorReview } : {}),
      ...(maxToolTurnsOf(request) !== undefined ? { maxToolTurns: maxToolTurnsOf(request) } : {}),
      targetMinutes: targetMinutesOf(request, this.config, mode),
      maxLines: maxLinesOf(request, this.config.story?.maxLines),
      tts: request.tts !== false,
    };
    if (!req.prompt && !req.script) throw new PipelineError("prompt or script is required", { status: 400, code: "bad_request" });

    const catalog = await this.catalog.catalog({ manifest: req.base });
    const siteDir = this.catalog.dir || this.config.paths.siteFormat;
    progress("writing", 0.03, req.script ? "校验剧本" : "AI 编写剧本");
    let script, doc, warnings = [], pairwiseAddress = null, jpExemplars = null;
    let warm = null;
    try {
      if (req.script) {
        const prepared = prepareScript({ doc: req.script, catalog, request: req, config: this.config, logger: this.logger });
        if (prepared.errors?.length)
          throw new PipelineError("the script has errors", { status: 400, code: "invalid_script", details: prepared.errors });
        script = prepared.script;
        doc = prepared.doc;
        warnings = prepared.warnings || [];
        warm = this._startWarm({ site: siteDir, siteEngine: true, signal });
      } else {
        if (!this.llm?.available) throw new PipelineError("LLM is not configured (llm.enabled / llm.model / llm key)",
          { status: 503, code: "llm_missing" });
        warm = this._startWarm({ site: siteDir, siteEngine: true, signal });
        const out = await generateScript({ llm: this.llm, catalog, request: req, config: this.config, logger: this.logger,
          retriever: this._getRetriever(), signal, onProgress: (phase, p, message) => progress(phase, 0.03 + p * 0.2, message) });
        script = out.script;
        doc = out.doc;
        warnings = out.warnings || [];
        pairwiseAddress = out.plan?.pairwiseAddress || null;
        jpExemplars = (out.ragContext?.sections?.dialogueVoice || []).map((x) => x.jpText).filter(Boolean);
      }

      const prepAbort = createLinkedAbort(signal);
      let synthOut;
      try {
        const ttsPromise = this._synthesizeVoices({
          script, catalog, req, signal: prepAbort.signal, progress, pairwiseAddress, jpExemplars,
        }).catch((e) => {
          prepAbort.abort(e);
          throw e;
        });
        const matPromise = this.catalog.materializeAssets
          ? this.catalog.materializeAssets({
            script: doc || script,
            language: script.language || catalog.language,
            allowPrivateUrl: this.config.security?.allowPrivateServiceEndpoints === true,
            signal: prepAbort.signal,
            logger: this.logger,
          }).catch((e) => {
            prepAbort.abort(e);
            throw e;
          })
          : Promise.resolve(null);
        [synthOut] = await Promise.all([ttsPromise, matPromise]);
      } finally {
        prepAbort.cleanup();
      }
      const { voices, ttsResult, linesCount } = synthOut;

      progress("compiling", 0.57, "把剧本编译到站点");
      let advId = 0;
      const built = await this._withSiteWrite(async () => {
        // `catalog.bases()` is language-filtered and cached for the process lifetime, so it cannot be the only source
        // of used ids: a story written earlier by this process (or one in another language) would be overwritten.
        const used = new Set();
        try {
          for (const name of fs.readdirSync(path.join(siteDir, "stories"))) {
            if (name.endsWith(".json")) used.add(name.slice(0, -5));
          }
        } catch { /* no stories directory yet */ }
        try {
          const index = JSON.parse(fs.readFileSync(path.join(siteDir, "stories.json"), "utf8"));
          for (const entry of index.stories || []) {
            if (entry?.id != null) used.add(String(entry.id));
            const m = /^stories\/(.+)\.json$/.exec(String(entry?.manifest || ""));
            if (m) used.add(m[1]);
          }
        } catch { /* no index or a partial one */ }
        this._ephemeralAdvSeq = (this._ephemeralAdvSeq + 1) % 100000;
        advId = 900000 + ((Date.now() + this._ephemeralAdvSeq) % 100000);
        while (used.has(String(advId)) || fs.existsSync(path.join(siteDir, "stories", `${advId}.json`))) advId++;
        return buildSiteStory({
          site: siteDir,
          baseRel: catalog.manifest,
          script: doc || script,
          advId,
          language: script.language || catalog.language,
          title: script.title || req.title,
          voices,
          writeManifest: false,
          updateIndex: false,
        });
      });
      if (built.errors?.length)
        throw new PipelineError("the story could not be compiled onto the site", { status: 400, code: "invalid_script",
                                                                                      details: built.errors });
      warnings = [...warnings, ...(built.warnings || [])];

      const render = await this.renderer.render({
        story: { manifest: built.manifest, manifestPath: built.manifestPath, files: new Map(),
                 language: built.language, siteEngine: true, site: siteDir },
        jobId, signal, warm,
        onProgress: (phase, p, message) => progress(phase, 0.6 + p * 0.38, message),
      });
      if (!render.report.ended) this.logger.warn?.("the render stopped at video.maxDurationSec before the story ended");
      progress("writing_output", 0.99, "写入剧本与结果");
      const storyFile = path.join(this.config.paths.output, `${jobId}.story.json`);
      fs.writeFileSync(storyFile, JSON.stringify({
        format: script.format, script: doc, warnings, tts: ttsResult,
        site: { dir: siteDir, manifest: built.manifestPath, advId, language: built.language },
      }, null, 2));
      const stat = fs.statSync(render.output);
      return {
        success: true,
        videoPath: render.output,
        storyPath: storyFile,
        fileSize: stat.size,
        duration: Math.round(render.duration * 1000) / 1000,
        frameCount: render.report.frames,
        downloadUrl: `/api/v1/download/${path.basename(render.output)}`,
        storyDownloadUrl: `/api/v1/download/${path.basename(storyFile)}`,
        tts: ttsResult,
        warnings,
        timings: { totalMs: Date.now() - t0, renderMs: Math.round((render.report.seconds || 0) * 1000) },
        story: { title: script.title, language: built.language, lines: linesCount, cast: doc.cast },
      };
    } finally {
      await warm?.dispose().catch(() => {});
    }
  }

  async run(request, { signal, jobId, progress }) {
    const t0 = Date.now();
    if (!this.catalog) throw new PipelineError("the site is not configured (paths.site / paths.siteFormat)", { status: 503, code: "site_missing" });
    if (this.catalog.kind === "site-format")
      return this._runSiteFormat(request, { signal, jobId, progress });
    const mode = modeOf(request);
    const req = {
      prompt: String(request.prompt || "").trim().slice(0, 4000),
      script: request.script ? parseJsonArg(request.script) : null,
      base: String(request.base || (request.script && request.script.base) || "").trim(),
      language: String(request.language || (request.script && request.script.language) || "").trim(),
      title: String(request.title || "").trim().slice(0, 64),
      mode,
      history: historyOf(request),
      pipeline: pipelineOf(request),
      ...(typeof request.directorReview === "boolean" ? { directorReview: request.directorReview } : {}),
      ...(maxToolTurnsOf(request) !== undefined ? { maxToolTurns: maxToolTurnsOf(request) } : {}),
      targetMinutes: targetMinutesOf(request, this.config, mode),
      maxLines: maxLinesOf(request, this.config.story?.maxLines),
      tts: request.tts !== false,
    };
    if (!req.prompt && !req.script) throw new PipelineError("prompt or script is required", { status: 400, code: "bad_request" });

    const siteCatalog = await this.catalog.catalog({ manifest: req.base });
    const siteDir = this.catalog.dir || this.config.paths.site;
    progress("writing", 0.03, req.script ? "校验剧本" : "AI 编写剧本");
    let script, warnings = [], doc = null, diagnostics = null;
    let warm = null;
    try {
      if (req.script) {
        // a caller may cast any model of the site, not only the models preloaded for the AI prompt: load the actions of
        // the cast models it names so the checker validates their motion/expression names too
        let validationCatalog = siteCatalog;
        try {
          const cast = req.script.cast;
          const ids = Array.isArray(cast) ? cast.map((c) => c && c.model)
            : cast && typeof cast === "object" ? Object.values(cast).map((c) => (typeof c === "string" ? c : c && c.model))
              : [];
          const actions = await this.catalog.actionsFor(ids);
          if (actions.size) {
            validationCatalog = { ...siteCatalog, models: siteCatalog.models.map((m) => (actions.has(m.id)
              ? { ...m, ...actions.get(m.id), actionsKnown: true } : m)) };
          }
        } catch { /* the checker reports an unknown model */ }
        const prepared = prepareScript({ doc: req.script, catalog: validationCatalog, request: req, config: this.config,
          logger: this.logger });
        if (prepared.errors?.length)
          throw new PipelineError("the script has errors", { status: 400, code: "invalid_script", details: prepared.errors });
        script = prepared.script;
        doc = prepared.doc;
        warnings = prepared.warnings || [];
        warm = this._startWarm({ site: siteDir, siteEngine: false, signal });
      } else {
        if (!this.llm?.available) throw new PipelineError("LLM is not configured (llm.enabled / llm.model / llm key)",
          { status: 503, code: "llm_missing" });
        warm = this._startWarm({ site: siteDir, siteEngine: false, signal });
        const out = await generateScript({ llm: this.llm, catalog: siteCatalog, request: req, config: this.config, logger: this.logger,
          retriever: this._getRetriever(), signal, onProgress: (phase, p, message) => progress(phase, 0.03 + p * 0.2, message) });
        script = out.script;
        doc = out.doc;
        warnings = out.warnings || [];
        // Staged/single/hybrid AI diagnostics for run-to-run comparison; additive only.
        diagnostics = {
          stages: out.stages ?? null,
          plan: out.plan ?? null,
          dialogue: out.dialogue ?? null,
          usage: out.usage ?? null,
          ...(out.directorReview ? { directorReview: out.directorReview } : {}),
          ...(out.actingReport ? { actingReport: out.actingReport } : {}),
          ...(out.toolCalls ? { toolCalls: out.toolCalls } : {}),
          ...(out.agentMode ? { agentMode: out.agentMode } : {}),
          ...(out.agentSteps != null ? { agentSteps: out.agentSteps } : {}),
        };
      }

      // TTS: the backend's own stage. A missing voice or a failed line leaves that line silent unless tts.required.
      const { voices, ttsResult, linesCount } = await this._synthesizeVoices({
        script, catalog: siteCatalog, req, signal, progress,
      });

      progress("compiling", 0.57, "编译 Our Notes 剧情");
      const language = script.language || siteCatalog.language;
      const family = fontFamily(script.font, language);
      // compose from the raw document: the parsed view keeps cast as an array, while the format has a cast object
      const composed = await composeWithVoices({ catalog: this.catalog, script: doc, voices, language, font: family });
      if (composed.errors?.length)
        throw new PipelineError("the story could not be compiled", { status: 400, code: "invalid_script", details: composed.errors });
      warnings = [...warnings, ...(composed.warnings || [])];
      if (!doc) doc = script;
      const manifestPath = `stories/ournotes-${jobId.replace(/[^a-z0-9-]/gi, "").slice(0, 48)}.json`;

      const render = await this.renderer.render({
        story: { manifest: composed.manifest, manifestPath, files: composed.assets, language: composed.language, script },
        jobId, signal, warm,
        onProgress: (phase, p, message) => progress(phase, 0.6 + p * 0.38, message),
      });
      if (!render.report.ended) this.logger.warn?.("the render stopped at video.maxDurationSec before the story ended");
      progress("writing_output", 0.99, "写入剧本与结果");
      const storyFile = path.join(this.config.paths.output, `${jobId}.story.json`);
      fs.writeFileSync(storyFile, JSON.stringify({
        // the raw script document, so the file can be sent back to /api/v1/render unchanged
        format: script.format, script: doc, warnings,
        tts: ttsResult,
        ...(diagnostics ? { diagnostics } : {}),
      }, null, 2));
      const stat = fs.statSync(render.output);
      return {
        success: true,
        videoPath: render.output,
        storyPath: storyFile,
        fileSize: stat.size,
        duration: Math.round(render.duration * 1000) / 1000,
        frameCount: render.report.frames,
        downloadUrl: `/api/v1/download/${path.basename(render.output)}`,
        storyDownloadUrl: `/api/v1/download/${path.basename(storyFile)}`,
        tts: ttsResult,
        warnings,
        timings: { totalMs: Date.now() - t0, renderMs: Math.round((render.report.seconds || 0) * 1000) },
        story: { title: script.title, language: composed.language, lines: linesCount, cast: doc.cast },
        ...(diagnostics ? { diagnostics } : {}),
      };
    } finally {
      await warm?.dispose().catch(() => {});
    }
  }
}
