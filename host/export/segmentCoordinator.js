// Rust-planned multi-segment render coordinator for Ournotes (ESM).
// Supports planning GOP-aligned segment ranges, baking story plans with static-frame spans,
// parallel worker dispatch (when a multi-worker pool is provided), and lossless ffconcat + BT.709 VUI muxing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  bakeStoryPlanRust,
  normalizeVideoCodec,
  planRustSegments,
  runRustConcatSegments,
} from "./rustExporter.js";

export const MIN_PARALLEL_SEGMENT_FRAMES = 300;

export const splitSegmentsFallback = (start, end, jobs, minSegmentFrames = MIN_PARALLEL_SEGMENT_FRAMES) => {
  const frames = Math.max(0, end - start);
  const minF = Math.max(1, minSegmentFrames);
  const n = Math.max(1, Math.min(jobs, Math.max(1, Math.floor(frames / minF))));
  const out = [];
  for (let i = 0; i < n; i++) {
    const s = start + Math.floor((frames * i) / n);
    const e = start + Math.floor((frames * (i + 1)) / n);
    out.push({ start: s, end: e });
  }
  return out;
};

export const splitRenderSegments = async (startFrame, endFrame, jobs = 1, fps = 30, minSegmentFrames = MIN_PARALLEL_SEGMENT_FRAMES) =>
  (await planRustSegments(startFrame, endFrame, jobs, fps, minSegmentFrames)) ??
  splitSegmentsFallback(startFrame, endFrame, jobs, minSegmentFrames);

export const concatRenderedSegments = async ({
  outputPath,
  fps = 30,
  codec = "h264",
  audioPath = undefined,
  audioBitrate = "192k",
  segments,
  ffmpegPath = undefined,
}) =>
  runRustConcatSegments({
    outputPath,
    fps,
    codec: normalizeVideoCodec(codec),
    audioPath,
    audioBitrate,
    segments,
    ffmpegPath,
  });

export class SegmentCoordinator {
  constructor(logger = console, pool = null) {
    this.logger = logger;
    this.pool = pool;
    this.jobs = new Map();
    this.subTaskToParent = new Map();
  }

  hasJob(taskId) {
    return this.jobs.has(taskId);
  }

  isSubTask(taskId) {
    return this.subTaskToParent.has(taskId);
  }

  async planStoryWithStaticSpans(input) {
    return bakeStoryPlanRust(input);
  }

  shouldUseParallelSegments(task) {
    const requestedJobs = Math.max(1, task?.videoConfig?.exportJobs ?? 1);
    if (requestedJobs <= 1) return false;
    if (!this.pool || this.pool.readyWorkerCount() < 2) return false;
    const snippets = task?.story?.snippets ?? task?.story?.beats ?? [];
    if (snippets.length < 4) return false;
    const fps = Math.max(1, Math.min(task?.videoConfig?.fps ?? 30, 30));
    const estimatedSec = snippets.reduce((sum, s) => {
      const delay = typeof s?.delay === "number" && Number.isFinite(s.delay) ? s.delay : 0;
      const text = s?.data?.content ?? s?.text ?? "";
      const textLen = typeof text === "string" ? text.length : 0;
      return sum + Math.max(delay, textLen > 0 ? Math.max(1.2, textLen * 0.08) : 0);
    }, 0);
    return estimatedSec * fps >= MIN_PARALLEL_SEGMENT_FRAMES * 2;
  }

  start(task) {
    void this.run(task);
  }

  async cancel(taskId) {
    const job = this.jobs.get(taskId);
    if (!job) return;
    job.cancelled = true;
    const subIds = Array.from(job.subTaskIds);
    if (this.pool) {
      await Promise.allSettled(subIds.map((subId) => this.pool.cancelSubTask(subId)));
    }
    for (const subId of subIds) this.subTaskToParent.delete(subId);
    this.jobs.delete(taskId);
    await fs.promises.rm(job.sharedDir, { recursive: true, force: true }).catch(() => {});
  }

  async cancelAll() {
    await Promise.allSettled(Array.from(this.jobs.keys()).map((id) => this.cancel(id)));
  }

  async _dispatchTracked(job, subTask) {
    if (job.cancelled) return { taskId: subTask.taskId, success: false, error: "Export cancelled by user" };
    job.subTaskIds.add(subTask.taskId);
    this.subTaskToParent.set(subTask.taskId, job.taskId);
    try {
      return await this.pool.dispatchSubTask(subTask);
    } finally {
      job.subTaskIds.delete(subTask.taskId);
      this.subTaskToParent.delete(subTask.taskId);
    }
  }

  async run(task) {
    if (!this.pool) throw new Error("SegmentCoordinator requires a pool adapter to execute tasks");
    const wallStart = Date.now();
    const sharedDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "ournotes-segs-"));
    const job = { taskId: task.taskId, sharedDir, subTaskIds: new Set(), cancelled: false };
    this.jobs.set(task.taskId, job);

    try {
      const remainingTimeout = () => Math.max(30_000, (task.addedAt ?? Date.now()) + (task.timeoutMs ?? 600_000) - Date.now());
      const prepTask = {
        ...task,
        taskId: `${task.taskId}__prep`,
        addedAt: Date.now(),
        timeoutMs: remainingTimeout(),
        videoConfig: { ...task.videoConfig, segmentPrepareOnly: true, segmentSharedDir: sharedDir },
      };
      const prepRes = await this._dispatchTracked(job, prepTask);
      if (job.cancelled) return;
      if (!prepRes?.success || !prepRes?.prepared) {
        throw new Error(prepRes?.error || "Segment prepare phase failed");
      }

      const prepared = prepRes.prepared;
      const totalFrames = Math.max(1, prepared.totalFrames);
      const encodeFps = Math.max(1, prepared.encodeFps || 30);
      const requestedJobs = Math.max(1, task.videoConfig?.exportJobs ?? 1);
      const effectiveJobs = Math.max(1, Math.min(requestedJobs, this.pool.readyWorkerCount()));
      const planned = await splitRenderSegments(0, totalFrames, effectiveJobs, encodeFps);
      const segments = planned.filter((s) => s.end > s.start);
      if (!segments.length) throw new Error(`Segment planner produced 0 valid segments for ${totalFrames} frames`);

      this.logger.info?.(`[SegmentCoordinator] Task ${task.taskId}: totalFrames=${totalFrames}@${encodeFps}fps -> ${segments.length} segments`);

      const runSegment = async (seg, idx, attempt) => {
        const segOutPath = path.join(sharedDir, `seg-${idx}-try${attempt}.mp4`);
        const segTask = {
          ...task,
          taskId: `${task.taskId}__seg${idx}_a${attempt}`,
          addedAt: Date.now(),
          timeoutMs: remainingTimeout(),
          videoConfig: {
            ...task.videoConfig,
            segmentSharedDir: sharedDir,
            segmentRange: {
              index: idx,
              count: segments.length,
              startFrame: seg.start,
              endFrame: seg.end,
              totalFrames,
              encodeFps,
              outputPath: segOutPath,
              precomputedTts: prepared.ttsWavs,
            },
          },
        };
        const res = await this._dispatchTracked(job, segTask);
        if (job.cancelled) throw new Error("Export cancelled by user");
        if (!res?.success || !res?.videoPath) throw new Error(res?.error || `Segment ${idx} failed`);
        return { result: res, videoPath: res.videoPath, frames: seg.end - seg.start };
      };

      const segOutputs = await Promise.all(
        segments.map(async (seg, idx) => {
          try {
            return await runSegment(seg, idx, 0);
          } catch (firstErr) {
            if (job.cancelled) throw firstErr;
            this.logger.warn?.(`[SegmentCoordinator] Segment ${idx} failed on first attempt, retrying:`, firstErr);
            return runSegment(seg, idx, 1);
          }
        }),
      );
      if (job.cancelled) return;

      const detectedCodec = normalizeVideoCodec(segOutputs[0]?.result?.segmentCodec ?? task.videoConfig?.codec);
      const concatRes = await runRustConcatSegments({
        outputPath: task.outputPath,
        fps: encodeFps,
        codec: detectedCodec,
        audioPath: prepared.audioFilePath,
        audioBitrate: task.videoConfig?.audioBitrate || "192k",
        segments: segOutputs.map((s) => ({ videoPath: s.videoPath, frameCount: s.frames })),
      });
      if (job.cancelled) {
        await fs.promises.rm(task.outputPath, { force: true }).catch(() => {});
        return;
      }

      const wallMs = Date.now() - wallStart;
      const videoDurationMs = Math.round((totalFrames / encodeFps) * 1000);
      this.jobs.delete(task.taskId);
      this.pool.onTaskComplete(task.taskId, {
        taskId: task.taskId,
        success: true,
        videoPath: task.outputPath,
        duration: videoDurationMs / 1000,
        frameCount: totalFrames,
        outputSize: concatRes.fileSize,
        timings: { wallMs, frames: totalFrames, videoDurationMs },
      });
    } catch (error) {
      const wasCancelled = job.cancelled;
      this.jobs.delete(task.taskId);
      if (!wasCancelled) {
        this.pool.onTaskComplete(task.taskId, {
          taskId: task.taskId,
          success: false,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    } finally {
      await fs.promises.rm(sharedDir, { recursive: true, force: true }).catch(() => {});
    }
  }
}
