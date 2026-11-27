import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import zlib from "node:zlib";
import { configureFfmpeg, openVideoPipe } from "../render/ffmpeg.js";
import { GpuYuv420Converter } from "../render/gpuYuv420.js";
import { createPageServer } from "../render/pageServer.js";
import {
  computeRawBatchFrames,
  RAW_CHUNK_TARGET_BYTES,
  RawFrameBufferPool,
  RawFramePipeSender,
} from "../render/rawFramePool.js";
import { createPipeSession } from "../render/renderer.js";
import {
  isRustExporterAvailable,
  resetRustExporterCache,
  resolveRustExporterBinary,
  RustFramesPipeSession,
} from "../export/rustExporter.js";
import {
  clearEnsuredDirCache,
  fileExistsNonEmptyAsync,
  writeAtomicAsync,
  writeFileFastAsync,
} from "../story/fsAsync.js";
import { writeAsset, writeAssetAsync } from "../tools/site-story.mjs";

const makeTmpDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), prefix));

// ============================================================================
// 1. RawFrameBufferPool & RawFramePipeSender + GpuYuv420Converter reuse
// ============================================================================

test("computeRawBatchFrames caps chunk bytes <= 8 MiB and max 4 frames", () => {
  // 1300x600 YUV420p = 1,170,000 B -> 4 frames (4.46 MiB)
  assert.equal(computeRawBatchFrames((1300 * 600 * 3) / 2), 4);
  // 1920x886 YUV420p = 2,551,680 B -> 3 frames (7.30 MiB)
  assert.equal(computeRawBatchFrames((1920 * 886 * 3) / 2), 3);
  // 1920x1080 YUV420p = 3,110,400 B -> 2 frames (5.93 MiB)
  assert.equal(computeRawBatchFrames((1920 * 1080 * 3) / 2), 2);
  // Oversized frame > 8 MiB -> clamped to 1
  assert.equal(computeRawBatchFrames(RAW_CHUNK_TARGET_BYTES + 1024), 1);
  assert.throws(() => computeRawBatchFrames(0), RangeError);
  assert.throws(() => computeRawBatchFrames(-16), RangeError);
});

test("RawFramePipeSender reuses single/batch buffers, deduplicates, and coalesces repeats in exact order", async () => {
  const frameBytes = (1920 * 1080 * 3) / 2; // 3,110,400 B -> batchFrames = 2
  const events = [];
  const batchBuffers = new Set();
  const singleBuffers = new Set();
  const batchByteLengths = [];

  const sender = new RawFramePipeSender({
    frameBytes,
    headerBytes: 16,
    maxInFlight: 2,
    repeatFlushThreshold: 4,
    writeHeader(pkt, frameCount) {
      const dv = new DataView(pkt.buffer, pkt.byteOffset, 16);
      dv.setUint32(0, 2, true);
      pkt[4] = 2;
      pkt[5] = 2;
      dv.setBigUint64(8, BigInt(frameCount), true);
    },
    async sendBatch(payload, count) {
      await new Promise((r) => setTimeout(r, 1));
      batchBuffers.add(payload.buffer);
      batchByteLengths.push(payload.byteLength - 16);
      const tags = [];
      for (let i = 0; i < count; i++) {
        tags.push(payload[16 + i * frameBytes]);
      }
      events.push({ type: "batch", tags });
    },
    async sendRepeat(count) {
      events.push({ type: "repeat", count });
    },
  });

  assert.equal(sender.batchFrames, 2);
  assert.equal(sender.canRepeatLastFrame, false);
  assert.equal(await sender.repeatLastFrame(2), false);

  const pushTag = async (tag) => {
    const buf = sender.acquireSingle();
    singleBuffers.add(buf.buffer);
    buf.fill(tag);
    return sender.pushFrame(buf);
  };

  // Push 8 distinct frames [1..8]
  for (let tag = 1; tag <= 8; tag++) {
    assert.equal(await pushTag(tag), false);
  }
  assert.equal(sender.canRepeatLastFrame, true);

  // Push 5 identical frames matching 8 -> flushes 4 at threshold, keeps 1 pending
  for (let i = 0; i < 5; i++) {
    assert.equal(await pushTag(8), true);
  }

  // Push distinct frame 9 -> flushes remaining repeat(1) first, then queues 9
  assert.equal(await pushTag(9), false);

  // Explicit static repeats (0 is no-op, then 2)
  assert.equal(await sender.repeatLastFrame(0), true);
  assert.equal(await sender.repeatLastFrame(2), true);

  await sender.finish();

  assert.equal(sender.frameCount, 16);
  assert.equal(sender.repeatedFrameCount, 7);
  assert.ok(batchByteLengths.every((len) => len <= RAW_CHUNK_TARGET_BYTES));
  // Bounded pool reuse: far fewer unique ArrayBuffers than total frames/batches
  assert.ok(batchBuffers.size <= 3, `expected <= 3 batch ArrayBuffers, got ${batchBuffers.size}`);
  assert.ok(singleBuffers.size <= 6, `expected <= 6 single ArrayBuffers, got ${singleBuffers.size}`);

  const timeline = [];
  for (const ev of events) {
    if (ev.type === "batch") timeline.push(...ev.tags);
    else timeline.push(`repeat:${ev.count}`);
  }
  assert.deepEqual(timeline, [1, 2, 3, 4, 5, 6, 7, 8, "repeat:4", "repeat:1", 9, "repeat:2"]);
});

test("RawFramePipeSender propagates async sendBatch errors on finish", async () => {
  const frameBytes = 24;
  const sender = new RawFramePipeSender({
    frameBytes,
    batchFrames: 1,
    sendBatch: async () => {
      throw new Error("simulated transport drop");
    },
    sendRepeat: async () => {},
  });
  const buf = sender.acquireSingle();
  buf.fill(0x55);
  await sender.pushFrame(buf);
  await assert.rejects(() => sender.finish(), /simulated transport drop/);
  assert.equal(sender.pool.disposed, true);
});

test("RawFramePipeSender dispose during in-flight flush/repeat never emits empty batch or repeat(0), and sendRepeat errors are sticky", async () => {
  // 1) Dispose while flushPendingFrames is blocked on maxInFlight
  {
    let releaseFirst;
    const firstGate = new Promise((r) => { releaseFirst = r; });
    const calls = [];
    const sender = new RawFramePipeSender({
      frameBytes: 24,
      batchFrames: 1,
      maxInFlight: 1,
      deduplicate: false,
      async sendBatch(payload, count) {
        calls.push({ type: "batch", count, len: payload.byteLength });
        if (calls.length === 1) await firstGate;
      },
      async sendRepeat(count) {
        calls.push({ type: "repeat", count });
      },
    });
    const f1 = sender.acquireSingle();
    f1.fill(1);
    await sender.pushFrame(f1);
    const f2 = sender.acquireSingle();
    f2.fill(2);
    const p2 = sender.pushFrame(f2);
    const disposeP = sender.dispose();
    releaseFirst();
    await Promise.all([p2, disposeP]);
    assert.deepEqual(calls, [{ type: "batch", count: 1, len: 24 }]);
  }

  // 2) Dispose while flushPendingRepeats is awaiting inFlightSends
  {
    let releaseFirst;
    const firstGate = new Promise((r) => { releaseFirst = r; });
    const calls = [];
    const sender = new RawFramePipeSender({
      frameBytes: 24,
      batchFrames: 1,
      maxInFlight: 1,
      repeatFlushThreshold: 1,
      async sendBatch(_payload, count) {
        calls.push({ type: "batch", count });
        if (calls.length === 1) await firstGate;
      },
      async sendRepeat(count) {
        calls.push({ type: "repeat", count });
      },
    });
    const f1 = sender.acquireSingle();
    f1.fill(7);
    await sender.pushFrame(f1);
    const repP = sender.repeatLastFrame(2);
    const disposeP = sender.dispose();
    releaseFirst();
    await Promise.all([repP, disposeP]);
    assert.deepEqual(calls, [{ type: "batch", count: 1 }]);
  }

  // 3) sendRepeat error sets sticky pipelineError and still disposes pool on finish()
  {
    const sender = new RawFramePipeSender({
      frameBytes: 24,
      batchFrames: 1,
      maxInFlight: 1,
      repeatFlushThreshold: 2,
      async sendBatch() {},
      async sendRepeat() {
        throw new Error("repeat transport boom");
      },
    });
    const f1 = sender.acquireSingle();
    f1.fill(3);
    await sender.pushFrame(f1);
    await assert.rejects(() => sender.repeatLastFrame(2), /repeat transport boom/);
    assert.match(sender.pipelineError?.message || "", /repeat transport boom/);
    await assert.rejects(() => sender.finish(), /repeat transport boom/);
    assert.equal(sender.pool.disposed, true);
  }
});

test("GpuYuv420Converter.enqueueAsync does not render after concurrent dispose during fence wait", async () => {
  const conv = Object.create(GpuYuv420Converter.prototype);
  conv.i420Size = 24;
  conv.pboCount = 2;
  conv.disposed = false;
  conv.nextPbo = 0;
  conv.pbos = ["p0", "p1"];
  conv.pending = [
    { pbo: "p0", sync: "s0", meta: 0 },
    { pbo: "p1", sync: "s1", meta: 1 },
  ];
  let releaseFence;
  conv._waitFence = () => new Promise((r) => { releaseFence = () => r(false); });
  let renderCalled = false;
  conv._renderSourceToPbo = () => { renderCalled = true; };
  conv.gl = {
    deleteSync() {}, deleteBuffer() {}, deleteFramebuffer() {},
    deleteTexture() {}, deleteVertexArray() {}, deleteProgram() {},
    fenceSync() {}, flush() {},
  };

  const p = conv.enqueueAsync({}, 2, null);
  conv.dispose();
  releaseFence();
  const res = await p;
  assert.equal(res, null);
  assert.equal(renderCalled, false);
});

test("GpuYuv420Converter._readSlot and drainAllAsync reuse caller-provided Uint8Array buffers", async () => {
  const fakeConv = Object.create(GpuYuv420Converter.prototype);
  fakeConv.i420Size = 24;
  fakeConv.disposed = false;
  fakeConv.pending = [
    { pbo: "pbo-0", sync: "s0", meta: 10 },
    { pbo: "pbo-1", sync: "s1", meta: 11 },
  ];
  let readIdx = 0;
  fakeConv.gl = {
    PIXEL_PACK_BUFFER: 1,
    bindBuffer() {},
    getBufferSubData(_target, _offset, out) {
      out.fill(++readIdx);
    },
  };
  fakeConv._waitFence = async () => true;

  assert.equal(fakeConv.frameByteLength, 24);
  const pool = new RawFrameBufferPool({ frameBytes: 24, batchFrames: 2 });
  const preallocated = pool.acquireSingle();
  pool.releaseSingle(preallocated);

  const drained = await fakeConv.drainAllAsync(() => pool.acquireSingle());
  assert.equal(drained.length, 2);
  assert.equal(drained[0].meta, 10);
  assert.equal(drained[0].data, preallocated, "first drained slot must reuse pooled Uint8Array");
  assert.equal(drained[0].data[0], 1);
  assert.equal(drained[1].data[0], 2);
});

// ============================================================================
// 2. pageServer /rawframe + /frame-repeat + createPipeSession
// ============================================================================

test("pageServer /rawframe + /frame-repeat validates input and repeats only the last single frame", async (t) => {
  const outDir = makeTmpDir("ournotes-raw-http-");
  t.after(() => fs.rmSync(outDir, { recursive: true, force: true }));

  const frameBytes = (4 * 4 * 3) / 2; // 24 bytes
  const writtenFrames = [];
  let openedFormat = null;

  const pipeSession = createPipeSession({
    pipeVideoFile: path.join(outDir, "pipe.mp4"),
    fps: 30,
    width: 4,
    height: 4,
    config: { useRustExporter: false },
    openPipe: async (opts) => {
      openedFormat = opts.format;
      return {
        encoder: "mock-raw",
        async writeFrame(buf) {
          for (let off = 0; off < buf.length; off += frameBytes) {
            writtenFrames.push(buf[off]);
          }
        },
        async finish() {
          return { ok: true, frames: writtenFrames.length };
        },
        abort() {},
      };
    },
  });

  const srv = await createPageServer({
    site: "",
    core: "",
    outputDir: outDir,
    useRustExporter: false,
  });
  t.after(() => srv.close());

  const job = srv.createJob(
    { jobId: "raw-test-1", width: 4, height: 4, fps: 30 },
    {
      onFrame: (n, buf) => pipeSession.onFrame(n, buf),
      onRawFrame: (buf, count) => pipeSession.onRawFrame(buf, count),
      onRepeatFrame: (count) => pipeSession.onRepeatFrame(count),
    },
  );

  // Repeat before any frame -> 400
  const earlyRes = await fetch(`${srv.url}/job/${job.id}/frame-repeat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ count: 2 }),
  });
  assert.equal(earlyRes.status, 400);

  // Invalid counts -> 400
  for (const bad of [-1, 3601, 1.5, "two"]) {
    const res = await fetch(`${srv.url}/job/${job.id}/frame-repeat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ count: bad }),
    });
    assert.equal(res.status, 400, `count=${String(bad)} must return 400`);
  }

  // Misaligned raw chunk -> 400
  const badChunk = await fetch(`${srv.url}/job/${job.id}/rawframe`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: Buffer.alloc(frameBytes + 1),
  });
  assert.equal(badChunk.status, 400);

  // Valid 2-frame batch: frame A (0x11) + frame B (0x22)
  const batch = Buffer.alloc(frameBytes * 2);
  batch.fill(0x11, 0, frameBytes);
  batch.fill(0x22, frameBytes, frameBytes * 2);
  const chunkRes = await fetch(`${srv.url}/job/${job.id}/rawframe`, {
    method: "POST",
    headers: { "content-type": "application/octet-stream" },
    body: batch,
  });
  assert.equal(chunkRes.status, 200);

  // Repeat 0 -> 200 no-op
  const zeroRes = await fetch(`${srv.url}/job/${job.id}/frame-repeat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ count: 0 }),
  });
  assert.equal(zeroRes.status, 200);
  assert.deepEqual(await zeroRes.json(), { ok: true, repeated: 0 });

  // Repeat 3 -> must repeat ONLY frame B (0x22)
  const repRes = await fetch(`${srv.url}/job/${job.id}/frame-repeat`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ count: 3 }),
  });
  assert.equal(repRes.status, 200);
  assert.deepEqual(await repRes.json(), { ok: true, repeated: 3 });

  await pipeSession.finish();
  assert.equal(openedFormat, "yuv420p");
  assert.equal(job.frames, 5);
  assert.deepEqual(writtenFrames, [0x11, 0x22, 0x22, 0x22, 0x22]);
});

// ============================================================================
// 3. RustFramesPipeSession multi-frame YUV420p batch + repeatLastFrame
// ============================================================================

test("RustFramesPipeSession writes multi-frame YUV420p batch and repeats only last frame", {
  skip: !isRustExporterAvailable(true),
}, async (t) => {
  configureFfmpeg();
  const dir = makeTmpDir("ournotes-rs-yuv-batch-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const width = 64;
  const height = 64;
  const frameBytes = (width * height * 3) / 2;
  const outMp4 = path.join(dir, "batch-repeat.mp4");

  const pipe = RustFramesPipeSession.create({
    outputPath: outMp4,
    width,
    height,
    fps: 30,
    inputFormat: "yuv420p",
    codec: "h264",
    encoder: "libx264",
    crf: 23,
    preset: "ultrafast",
    dedup: false,
  });

  // Send a 2-frame batch even with dedup:false, then repeatLastFrame(3) -> total 5 frames
  const batch = Buffer.alloc(frameBytes * 2, 128);
  batch.fill(40, 0, width * height);
  batch.fill(200, frameBytes, frameBytes + width * height);
  await pipe.write(batch, 2);
  await pipe.repeatLastFrame(3);
  const res = await pipe.finish();

  assert.equal(res.ok, true);
  assert.equal(res.frames, 5);
  assert.equal(res.dedupedFrames, 3);
  assert.ok(fs.existsSync(outMp4) && fs.statSync(outMp4).size > 200);
});

test("openVideoPipe(format=yuv420p) and Rust CLI fallback decode exact multi-frame batch + repeat sequence", async (t) => {
  const ff = configureFfmpeg();
  const dir = makeTmpDir("ournotes-raw-ffmpeg-cli-");
  t.after(() => {
    delete process.env.OURNOTES_USE_RUST_NAPI;
    resetRustExporterCache();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const width = 64;
  const height = 64;
  const frameBytes = (width * height * 3) / 2;
  const batch = Buffer.alloc(frameBytes * 2, 128);
  batch.fill(40, 0, width * height);
  batch.fill(200, frameBytes, frameBytes + width * height);

  // 1) Real FFmpeg rawvideo yuv420p pipe
  const ffOut = path.join(dir, "ffmpeg-raw.mp4");
  const ffPipe = await openVideoPipe({
    output: ffOut,
    fps: 30,
    width,
    height,
    format: "yuv420p",
    config: { encoder: "libx264", crf: 23, preset: "ultrafast", codec: "h264" },
  });
  await ffPipe.writeFrame(batch);
  for (let i = 0; i < 3; i++) await ffPipe.writeFrame(batch.subarray(frameBytes));
  await ffPipe.finish();
  const ffDecoded = execFileSync(ff, [
    "-hide_banner", "-loglevel", "error", "-i", ffOut, "-f", "rawvideo", "-pix_fmt", "yuv420p", "-",
  ]);
  assert.equal(ffDecoded.length, frameBytes * 5);
  assert.ok(Math.abs(ffDecoded[0] - 40) <= 3);
  for (let f = 1; f < 5; f++) {
    assert.ok(Math.abs(ffDecoded[f * frameBytes] - 200) <= 3, `frame ${f} luma mismatch`);
  }

  // 2) Real Rust CLI fallback (OURNOTES_USE_RUST_NAPI=0)
  if (resolveRustExporterBinary()) {
    process.env.OURNOTES_USE_RUST_NAPI = "0";
    resetRustExporterCache();
    const cliOut = path.join(dir, "rust-cli-batch.mp4");
    const cliPipe = RustFramesPipeSession.create({
      outputPath: cliOut,
      width,
      height,
      fps: 30,
      inputFormat: "yuv420p",
      codec: "h264",
      encoder: "libx264",
      crf: 23,
      preset: "ultrafast",
      dedup: false,
    });
    await cliPipe.write(batch, 2);
    await cliPipe.repeatLastFrame(3);
    const cliRes = await cliPipe.finish();
    assert.equal(cliRes.encoder, "cli");
    assert.equal(cliRes.frames, 5);
    const cliDecoded = execFileSync(ff, [
      "-hide_banner", "-loglevel", "error", "-i", cliOut, "-f", "rawvideo", "-pix_fmt", "yuv420p", "-",
    ]);
    assert.equal(cliDecoded.length, frameBytes * 5);
    assert.ok(Math.abs(cliDecoded[0] - 40) <= 3);
    for (let f = 1; f < 5; f++) {
      assert.ok(Math.abs(cliDecoded[f * frameBytes] - 200) <= 3, `cli frame ${f} luma mismatch`);
    }
  }

  // 3) createPipeSession MJPEG out-of-order frame 1 + onRepeatFrame rejects with 400
  const mjpegSession = createPipeSession({
    pipeVideoFile: path.join(dir, "mjpeg.mp4"),
    fps: 30,
    width: 64,
    height: 64,
    config: { useRustExporter: false },
    openPipe: async () => ({
      encoder: "mock-mjpeg",
      async writeFrame() {},
      async repeatLastFrame() { throw new Error("should not reach underlying repeat"); },
      async finish() { return { ok: true }; },
      abort() {},
    }),
  });
  await mjpegSession.onFrame(1, Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
  await assert.rejects(
    () => mjpegSession.onRepeatFrame(1),
    (err) => err?.statusCode === 400 && /before any frame/i.test(err?.message || ""),
  );
  mjpegSession.abort();
});

// ============================================================================
// 4. Non-blocking async atomic & fast asset cache writes (fsAsync + writeAssetAsync)
// ============================================================================

test("writeFileFastAsync & writeAtomicAsync cache dirs, recover from ENOENT, and leave no temp files", async (t) => {
  clearEnsuredDirCache();
  const dir = makeTmpDir("ournotes-fs-async-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const nested = path.join(dir, "sub", "clips");
  await Promise.all(
    Array.from({ length: 24 }, (_, i) =>
      writeFileFastAsync(path.join(nested, `clip_${i}.json`), JSON.stringify({ i })),
    ),
  );
  assert.equal(fs.readdirSync(nested).length, 24);
  assert.equal(JSON.parse(fs.readFileSync(path.join(nested, "clip_23.json"), "utf8")).i, 23);

  // External directory removal -> ENOENT recovery recreates cleanly
  fs.rmSync(nested, { recursive: true, force: true });
  await writeFileFastAsync(path.join(nested, "recovered.json"), '{"ok":true}');
  assert.equal(fs.readFileSync(path.join(nested, "recovered.json"), "utf8"), '{"ok":true}');

  // writeAtomicAsync + ENOENT recovery + no lingering .tmp-* files
  const atomicDir = path.join(dir, "atomic", "nested");
  const atomicFile = path.join(atomicDir, "manifest.json");
  await writeAtomicAsync(atomicFile, '{"v":1}');
  await writeAtomicAsync(atomicFile, '{"v":2}');
  assert.equal(fs.readFileSync(atomicFile, "utf8"), '{"v":2}');

  fs.rmSync(atomicDir, { recursive: true, force: true });
  await writeAtomicAsync(atomicFile, '{"v":3}');
  assert.equal(fs.readFileSync(atomicFile, "utf8"), '{"v":3}');
  assert.deepEqual(fs.readdirSync(atomicDir), ["manifest.json"]);

  // fileExistsNonEmptyAsync rejects missing & 0-byte files
  const emptyFile = path.join(dir, "empty.bin");
  fs.writeFileSync(emptyFile, Buffer.alloc(0));
  assert.equal(await fileExistsNonEmptyAsync(path.join(dir, "missing.bin")), false);
  assert.equal(await fileExistsNonEmptyAsync(emptyFile), false);
  assert.equal(await fileExistsNonEmptyAsync(atomicFile), true);
});

test("writeAssetAsync matches writeAsset SHA-256 layout and skips redundant rewrites", async (t) => {
  const siteA = makeTmpDir("ournotes-asset-sync-");
  const siteB = makeTmpDir("ournotes-asset-async-");
  t.after(() => {
    fs.rmSync(siteA, { recursive: true, force: true });
    fs.rmSync(siteB, { recursive: true, force: true });
  });

  const payload = Buffer.from(JSON.stringify({ hello: "ournotes", count: 42 }), "utf8");
  const syncEntry = writeAsset(siteA, payload, "json");
  const asyncEntry = await writeAssetAsync(siteB, payload, "json");
  const asyncEntry2 = await writeAssetAsync(siteB, payload, "json");

  assert.equal(asyncEntry.asset, syncEntry.asset);
  assert.equal(asyncEntry.size, payload.length);
  assert.equal(asyncEntry2.asset, asyncEntry.asset);

  const gzBytes = fs.readFileSync(path.join(siteB, asyncEntry.asset));
  assert.deepEqual(zlib.gunzipSync(gzBytes), payload);
  // Ensure no leftover .tmp files in assets/
  const files = fs.readdirSync(path.join(siteB, "assets"));
  assert.equal(files.length, 1);
  assert.ok(!files[0].includes(".tmp-"));
});
