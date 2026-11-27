// Rebuilds the story's audio track from the render page's event log: every play/stop of a cue is placed on the game
// timeline and mixed into one 48 kHz stereo WAV. The visual pass never plays audio, so this is deterministic too.
import fs from "node:fs";
import path from "node:path";
import { decodePcm, writeWav } from "./ffmpeg.js";
import { isRustExporterAvailable, mixRecordingEventsRust } from "../export/rustExporter.js";

const rateOf = (event) => (Number.isFinite(event.speed) && event.speed > 0 ? event.speed : 1);

const categoryNameOf = (event) => {
  const cats = (event.cueCategories || []).map((c) => String(c));
  if (cats.includes("Bgm")) return "Bgm";
  if (cats.includes("Se")) return "Se";
  if (cats.includes("Voice")) return "Voice";
  return event.category === 0 ? "Bgm" : event.category === 1 ? "Se" : "Voice";
};

const busGain = (event, { bgmEnabled = true, bgmVolume = 0.7 } = {}) => {
  if (categoryNameOf(event) !== "Bgm") return 1;
  if (bgmEnabled === false) return 0;
  const vol = Number(bgmVolume);
  return Number.isFinite(vol) ? Math.max(0, Math.min(1, vol)) : 0.7;
}; // the game's default BGM bus is 0.7

const stopEndAt = (e) => e.t + (e.fadeOut ? Math.max(0, Number(e.dur) || 0) : 0) - Math.max(0, Number(e.offsetSeconds) || 0);

// the stop event that ends play `id`, if any (picks the earliest effective cutoff when both fade and hard stop exist)
const stopOf = (events, id, from) => {
  let best = null;
  for (const e of events) {
    if (e.type !== "stop" || e.id !== id || e.t < from) continue;
    if (!best || stopEndAt(e) < stopEndAt(best)) best = e;
  }
  return best;
};

const endOf = (events, id, from) => {
  let best = null;
  for (const e of events) {
    if (e.type !== "end" || e.id !== id || e.t < from) continue;
    if (!best || e.t < best.t) best = e;
  }
  return best;
};

const loopPoints = (cue, duration) => {
  if (cue.loopStart == null || cue.loopEnd == null) return { start: 0, end: duration };
  const sr = Number(cue.sampleRate) || 48000;
  const start = Number(cue.loopStart) / sr, end = Number(cue.loopEnd) / sr;
  return end > start && start >= 0 ? { start, end: Math.min(end, duration) } : { start: 0, end: duration };
};

const mapLimit = async (items, limit, fn, signal) => {
  if (!items.length) return [];
  let next = 0;
  const count = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: count }, async () => {
    for (;;) {
      if (signal?.aborted) throw signal.reason || new Error("aborted");
      const idx = next++;
      if (idx >= items.length) return;
      await fn(items[idx]);
    }
  }));
};

export const mixAudio = async ({ report, cuesDir, predecoded = null, sampleRate = 48000,
                                 bgmEnabled = true, bgmVolume = 0.7,
                                 useRustExporter = true, signal = null, logger = console }) => {
  const events = report.events || [];
  const plays = events.filter((e) => e.type === "play");
  if (!plays.length) return null;
  if (signal?.aborted) throw signal.reason || new Error("aborted");

  const resolvedBgmEnabled = bgmEnabled !== false;
  const resolvedBgmVolume = Number.isFinite(Number(bgmVolume))
    ? Math.max(0, Math.min(1, Number(bgmVolume)))
    : 0.7;

  const fps = report.fps || 30;
  const duration = Math.max(0.1, (report.frames || 1) / fps);
  const outWavFile = path.join(cuesDir, "..", "audio.wav");

  if (useRustExporter !== false && isRustExporterAvailable()) {
    const canUseRust = plays.every((p) => {
      const cue = report.cues?.[String(p.soundId)];
      if (!cue) return false;
      if (cue.hostFile && fs.existsSync(cue.hostFile)) return true;
      if (cue.file && fs.existsSync(path.join(cuesDir, cue.file))) return true;
      return false;
    });
    if (canUseRust) {
      try {
        const res = await mixRecordingEventsRust({
          report,
          cuesDir,
          sampleRate,
          bgmEnabled: resolvedBgmEnabled,
          bgmVolume: resolvedBgmVolume,
          outWavPath: outWavFile,
        });
        if (signal?.aborted) throw signal.reason || new Error("aborted");
        if (!res || !res.mixedCount) return null;
        return {
          file: res.wavPath || outWavFile,
          sampleRate: res.sampleRate || sampleRate,
          channels: 2,
          samples: Math.round((res.duration || duration) * (res.sampleRate || sampleRate)),
          duration: res.duration || duration,
          mixed: res.mixedCount,
          backend: res.backend,
        };
      } catch (e) {
        if (signal?.aborted) throw signal.reason || e;
        logger.warn?.(`audio: rust mixer failed (${e.message}), falling back to JS mixer`);
      }
    }
  }

  const total = Math.ceil(duration * sampleRate);
  const out = new Float32Array(total * 2);
  const decoded = new Map();

  const load = async (soundId) => {
    const key = String(soundId);
    if (decoded.has(key)) return decoded.get(key);
    const cue = report.cues?.[key];
    if (!cue) { decoded.set(key, null); return null; }
    if (predecoded && predecoded.has(key)) {
      try {
        const pcm = await predecoded.get(key);
        const val = pcm ? { ...pcm, cue } : null;
        decoded.set(key, val);
        return val;
      } catch (e) {
        logger.warn?.(`audio: cannot decode ${cue.file}: ${e.message}`);
        decoded.set(key, null);
        return null;
      }
    }
    const file = cue.hostFile && fs.existsSync(cue.hostFile) ? cue.hostFile : path.join(cuesDir, cue.file);
    if (!fs.existsSync(file)) { decoded.set(key, null); return null; }
    try {
      const pcm = await decodePcm(file, { sampleRate, signal });
      const val = { ...pcm, cue };
      decoded.set(key, val);
      return val;
    } catch (e) {
      if (signal?.aborted) throw signal.reason || e;
      logger.warn?.(`audio: cannot decode ${cue.file}: ${e.message}`);
      decoded.set(key, null);
      return null;
    }
  };

  // Decode unique cue waveforms upfront with bounded concurrency (4) instead of serially inside the mix loop.
  const uniqueIds = [...new Set(plays.map((p) => String(p.soundId)))];
  await mapLimit(uniqueIds, 4, (id) => load(id), signal);

  let mixed = 0;
  for (const play of plays) {
    if (signal?.aborted) throw signal.reason || new Error("aborted");
    const src = await load(play.soundId);
    if (!src) continue;
    const cueDuration = src.frames / sampleRate;
    const speed = rateOf(play);
    const rawT = Number(play.t) || 0;
    const playT = Math.max(0, rawT);
    const offsetSec = Math.max(0, Number(play.offsetSeconds) || 0) + (rawT < 0 ? -rawT : 0);
    const startSec = Math.max(0, Number(play.startSec) || 0) + offsetSec * speed;
    const stop = stopOf(events, play.id, play.t);
    const endEv = !stop && play.loop ? endOf(events, play.id, play.t) : null;
    const catName = categoryNameOf(play);
    const volEvents = events.filter((e) => e.type === "volume" && e.category === catName).sort((a, b) => a.t - b.t);
    let vi = -1;
    let catVol = 1;
    while (vi + 1 < volEvents.length && volEvents[vi + 1].t <= playT) {
      vi++;
      catVol = Number.isFinite(Number(volEvents[vi].volume)) ? Math.max(0, Number(volEvents[vi].volume)) : 1;
    }
    const startFrame = Math.round(playT * sampleRate);
    if (startFrame >= total) continue;
    const rawVol = play.volume === undefined || play.volume === null || play.volume === "" ? 1 : Number(play.volume);
    const gain = (Number.isFinite(rawVol) ? Math.max(0, rawVol) : 1) * busGain(play, {
      bgmEnabled: resolvedBgmEnabled,
      bgmVolume: resolvedBgmVolume,
    });
    if (gain <= 0) continue;
    const fadeIn = play.isAutoCrossFade || play.forceFadeIn ? Math.max(0, Number(play.crossFade) || 0) : 0;
    const stopOffset = stop ? Math.max(0, Number(stop.offsetSeconds) || 0) : 0;
    const fadeOut = stop && stop.fadeOut ? Math.max(0, Number(stop.dur) || 0) : 0;
    const stopAt = stop ? Math.max(0, stop.t + fadeOut - stopOffset) : null;
    let endSec;
    if (stopAt != null) endSec = stopAt;
    else if (endEv) endSec = Math.max(0, endEv.t - Math.max(0, Number(endEv.offsetSeconds) || 0));
    else if (play.loop) endSec = duration;
    else endSec = Math.min(duration, playT + Math.max(0, cueDuration - startSec) / speed);
    endSec = Math.min(duration, endSec);
    const endFrame = Math.min(total, Math.round(endSec * sampleRate));
    const loop = cueOfLoop(src.cue, cueDuration);
    let wrote = false;
    for (let i = 0; startFrame + i < endFrame; i++) {
      const t = playT + i / sampleRate;
      while (vi + 1 < volEvents.length && volEvents[vi + 1].t <= t) {
        vi++;
        catVol = Number.isFinite(Number(volEvents[vi].volume)) ? Math.max(0, Number(volEvents[vi].volume)) : 1;
      }
      let pos = startSec + (i / sampleRate) * speed;
      if (play.loop) {
        if (pos >= loop.end) {
          const span = loop.end - loop.start;
          if (span <= 0) break;
          pos = loop.start + ((pos - loop.start) % span);
        }
      } else if (pos >= cueDuration) break;
      let g = gain * catVol;
      const elapsed = (t - playT) + offsetSec;
      if (fadeIn > 0 && elapsed < fadeIn) g *= elapsed / fadeIn;
      if (fadeOut > 0 && stop) {
        const left = stopAt - t;
        if (left <= 0) break;
        if (left < fadeOut) g *= left / fadeOut;
      }
      if (g <= 0) continue;
      const si = Math.min(src.frames - 1, Math.max(0, Math.round(pos * sampleRate)));
      const oi = (startFrame + i) * 2;
      out[oi] += src.samples[si * 2] * g;
      out[oi + 1] += src.samples[si * 2 + 1] * g;
      wrote = true;
    }
    if (wrote) mixed++;
  }
  if (!mixed) return null;
  // clamp (hard limit, the game's mixer does not clip the buses together either)
  for (let i = 0; i < out.length; i++) out[i] = out[i] > 1 ? 1 : out[i] < -1 ? -1 : out[i];
  const file = path.join(cuesDir, "..", "audio.wav");
  const wav = writeWav(file, 2, sampleRate, out);
  return { file, ...wav, duration, mixed };
};

const cueOfLoop = (cue, duration) => loopPoints(cue, duration);
