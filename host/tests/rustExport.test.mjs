import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";

import { BrowserPool } from "../../scripts/lib/story-author/chrome.js";
import { loadConfig } from "../config.js";

import {
  analyzeStaticSpansRust,
  bakeStoryPlanRust,
  computeLipSync,
  getRustBridgeServerInfo,
  getRustExporterInfo,
  isRustExporterAvailable,
  mixAudioPlan,
  mixRecordingEventsRust,
  normalizeVideoCodec,
  planRustSegments,
  probeRustHardwareEncoders,
  resetRustExporterCache,
  runRustConcatSegments,
  runRustMixWav,
  runRustRemux,
  RustFramesPipeSession,
  startRustBridgeServer,
  stopRustBridgeServer,
} from "../export/rustExporter.js";
import { concatRenderedSegments, SegmentCoordinator, splitRenderSegments } from "../export/segmentCoordinator.js";
import { mixAudio } from "../render/audioMix.js";
import { buildBt709BsfArgs, configureFfmpeg, probeWav, resolveEncoders, resetEncoderProbeCache, writeWav } from "../render/ffmpeg.js";
import { fastBufferEquals, fastYield, GpuYuv420Converter } from "../render/gpuYuv420.js";
import { StreamingMp4Muxer } from "../render/mp4Muxer.js";
import { createPageServer } from "../render/pageServer.js";

const makeSineStereo = (sampleRate, seconds, freqHz, amplitude = 0.5) => {
  const frames = Math.round(sampleRate * seconds);
  const samples = new Float32Array(frames * 2);
  for (let i = 0; i < frames; i++) {
    const v = Math.sin((2 * Math.PI * freqHz * i) / sampleRate) * amplitude;
    samples[i * 2] = v;
    samples[i * 2 + 1] = v;
  }
  return samples;
};

const makeSolidRgba = (width, height, r, g, b) => {
  const buf = Buffer.allocUnsafe(width * height * 4);
  for (let i = 0; i < buf.length; i += 4) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = 255;
  }
  return buf;
};

const makeSolidI420 = (width, height, yVal = 64, uVal = 128, vVal = 128) => {
  const ySize = width * height;
  const uvSize = (width >> 1) * (height >> 1);
  const buf = Buffer.allocUnsafe(ySize + uvSize * 2);
  buf.fill(yVal, 0, ySize);
  buf.fill(uVal, ySize, ySize + uvSize);
  buf.fill(vVal, ySize + uvSize);
  return buf;
};

const buildWsFrame = (streamId, kind, flags, offsetOrCount, payload = null) => {
  const payLen = payload ? payload.length : 0;
  const pkt = Buffer.allocUnsafe(16 + payLen);
  pkt.writeUInt32LE(streamId >>> 0, 0);
  pkt[4] = kind & 0xff;
  pkt[5] = flags & 0xff;
  pkt.writeUInt16LE(0, 6);
  pkt.writeBigUInt64LE(BigInt(offsetOrCount), 8);
  if (payload && payLen > 0) Buffer.from(payload).copy(pkt, 16);
  return pkt;
};

const openWsAndSend = (wsUrl) => new Promise((resolve, reject) => {
  const ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";
  const pending = [];
  let opened = false;
  ws.addEventListener("open", () => {
    opened = true;
    resolve({
      ws,
      cmd(obj) {
        return new Promise((res, rej) => {
          pending.push({ res, rej });
          ws.send(JSON.stringify(obj));
        });
      },
      close() {
        try { ws.close(); } catch { /* ignore */ }
      },
    });
  });
  ws.addEventListener("message", (ev) => {
    const msg = JSON.parse(String(ev.data));
    const p = pending.shift();
    if (!p) return;
    if (msg.ok === false) p.rej(new Error(msg.error || "bridge error"));
    else p.res(msg);
  });
  ws.addEventListener("error", (err) => {
    try { ws.close(); } catch { /* ignore */ }
    const p = pending.shift();
    const e = err?.error || new Error("ws error");
    if (p) p.rej(e);
    else if (!opened) reject(e);
  });
});

let tmpRoot = "";
let ffmpegBin = "";

before(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ournotes-rust-export-"));
  ffmpegBin = configureFfmpeg();
});

after(() => {
  try { stopRustBridgeServer(); } catch { /* ignore */ }
  delete process.env.OURNOTES_USE_RUST_NAPI;
  delete process.env.OURNOTES_USE_RUST_EXPORTER;
  resetRustExporterCache();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("rust-export native engine", () => {
  test("discovers built NAPI addon and CLI binary", async () => {
    resetRustExporterCache();
    assert.equal(isRustExporterAvailable(), true);
    const info = await getRustExporterInfo();
    assert.equal(info.available, true);
    assert.equal(info.enabled, true);
    assert.equal(info.mode, "napi");
    assert.ok(fs.existsSync(info.napiPath), `missing napi binary at ${info.napiPath}`);
    assert.ok(fs.existsSync(info.binaryPath), `missing cli binary at ${info.binaryPath}`);
  });

  test("codec normalization, BT.709 BSF args, and HEVC resolver work", async () => {
    assert.equal(normalizeVideoCodec("h264"), "h264");
    assert.equal(normalizeVideoCodec("H.265"), "hevc");
    assert.equal(normalizeVideoCodec("hevc"), "hevc");
    assert.deepEqual(buildBt709BsfArgs("h264"), [
      "-bsf:v",
      "h264_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0",
    ]);
    assert.deepEqual(buildBt709BsfArgs("hevc"), [
      "-bsf:v",
      "hevc_metadata=colour_primaries=1:transfer_characteristics=1:matrix_coefficients=1:video_full_range_flag=0",
    ]);

    resetEncoderProbeCache();
    const hevcList = await resolveEncoders({ encoder: "libx265", videoCodec: "hevc", crf: 22, preset: "fast" });
    assert.equal(hevcList[0].codec, "libx265");
    assert.ok(hevcList[0].args.includes("-tag:v"));
    assert.ok(hevcList[0].args.includes("hvc1"));

    const hwProbe = await probeRustHardwareEncoders("h264", ffmpegBin);
    assert.ok(Array.isArray(hwProbe));
    for (const item of hwProbe) {
      assert.ok(typeof item.encoder === "string");
      assert.ok(typeof item.backend === "string");
    }
  });

  test("GPU YUV420 dimension guard matches Ournotes 1300x600 & 1920x886 viewports", async () => {
    assert.equal(GpuYuv420Converter.isSupportedDimensions(1300, 600), true);
    assert.equal(GpuYuv420Converter.isSupportedDimensions(1920, 886), true);
    assert.equal(GpuYuv420Converter.isSupportedDimensions(1301, 600), false);
    assert.equal(GpuYuv420Converter.isSupportedDimensions(1300, 601), false);

    const a = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const b = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const c = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 0]);
    assert.equal(fastBufferEquals(a, b), true);
    assert.equal(fastBufferEquals(a, c), false);
    await fastYield();
  });

  test("StreamingMp4Muxer emits valid avc1/avcC and hvc1/hvcC boxes", () => {
    const hevcMuxer = new StreamingMp4Muxer({ width: 1300, height: 600, fps: 30, codec: "hevc" });
    const hdr = Buffer.from(hevcMuxer.headerBytes());
    assert.equal(hdr.subarray(4, 8).toString("latin1"), "ftyp");
    assert.ok(hdr.includes(Buffer.from("hvc1", "latin1")));

    hevcMuxer.addSample({
      data: Uint8Array.from([0, 0, 0, 4, 0x26, 0x01, 0xaf, 0x00]),
      isKey: true,
      decoderConfig: {
        description: Uint8Array.from([1, 1, 0x60, 0, 0, 0, 0xb0, 0, 0, 0, 0, 0, 0x5d, 0xf0, 0, 0xfc]),
        colorSpace: { primaries: "bt709", transfer: "bt709", matrix: "bt709", fullRange: false },
      },
    });
    const fin = hevcMuxer.finish();
    const moov = Buffer.from(fin.moov);
    assert.ok(moov.includes(Buffer.from("hvc1", "latin1")));
    assert.ok(moov.includes(Buffer.from("hvcC", "latin1")));
    assert.ok(moov.includes(Buffer.from("colr", "latin1")));
  });

  test("bakeStoryPlanRust, analyzeStaticSpansRust & SegmentCoordinator plan accurately", async () => {
    const baked = await bakeStoryPlanRust({
      snippets: [
        { type: "Talk", delay: 0, data: { speakers: ["Tomori"], content: "Hello world!" } },
        { type: "Layout", delay: 1.5, data: {} },
      ],
      timeline: [
        { snippetIndex: 0, startTimeMs: 0, durationMs: 2500, endTimeMs: 2500 },
        { snippetIndex: 1, startTimeMs: 2500, durationMs: 1500, endTimeMs: 4000 },
      ],
      options: { exportFps: 30 },
    });
    assert.ok(baked && baked.totalFrames > 0 && Array.isArray(baked.entries));
    assert.ok(Array.isArray(baked.staticSpans));

    const staticSpans = await analyzeStaticSpansRust(baked);
    assert.ok(Array.isArray(staticSpans));

    const segPlan = await planRustSegments(0, 360, 3, 30, 60);
    assert.equal(segPlan.length, 3);
    assert.equal(segPlan.reduce((s, x) => s + (x.end - x.start), 0), 360);

    const split = await splitRenderSegments(0, 360, 3, 30, 60);
    assert.equal(split.length, 3);

    const coord = new SegmentCoordinator();
    assert.equal(coord.hasJob("missing"), false);
  });

  test("mixRecordingEventsRust matches JS mixAudio fallback on loop, fadeOut, and bus gain", async () => {
    const cuesDir = path.join(tmpRoot, "audio-parity", "cues");
    fs.mkdirSync(cuesDir, { recursive: true });
    writeWav(path.join(cuesDir, "1.wav"), 2, 48000, makeSineStereo(48000, 1.0, 440, 0.4));
    writeWav(path.join(cuesDir, "2.wav"), 2, 48000, makeSineStereo(48000, 0.4, 880, 0.5));

    const report = {
      frames: 45,
      fps: 30,
      cues: {
        1: { file: "1.wav", sampleRate: 48000, samples: 48000, loopStart: 0, loopEnd: 48000 },
        2: { file: "2.wav", sampleRate: 48000, samples: 19200 },
      },
      events: [
        { type: "play", id: 1, soundId: 1, t: 0, volume: 0.8, category: 0, loop: true },
        { type: "volume", category: "Bgm", t: 0.5, volume: 0.5 },
        { type: "play", id: 2, soundId: 2, t: 0.25, volume: 0.9, category: 2, loop: false },
        { type: "stop", id: 2, t: 0.65, fadeOut: true, dur: 0.1 },
      ],
    };

    // 1) Rust NAPI path
    const rsOut = await mixAudio({ report, cuesDir, sampleRate: 48000 });
    assert.ok(rsOut && fs.existsSync(rsOut.file));
    assert.equal(rsOut.mixed, 2);
    assert.equal(rsOut.backend, "napi");
    const rsWav = fs.readFileSync(rsOut.file);

    // 2) Explicit CLI path (no NAPI)
    const cliWavPath = path.join(tmpRoot, "audio-parity", "cli-audio.wav");
    process.env.OURNOTES_USE_RUST_NAPI = "0";
    resetRustExporterCache();
    const cliRes = await mixRecordingEventsRust({ report, cuesDir, sampleRate: 48000, outWavPath: cliWavPath });
    assert.equal(cliRes.backend, "cli");
    const cliWav = fs.readFileSync(cliWavPath);
    delete process.env.OURNOTES_USE_RUST_NAPI;
    resetRustExporterCache();

    // 3) Pure JS fallback path
    process.env.OURNOTES_USE_RUST_EXPORTER = "0";
    resetRustExporterCache();
    const jsDir = path.join(tmpRoot, "audio-parity-js", "cues");
    fs.mkdirSync(jsDir, { recursive: true });
    fs.copyFileSync(path.join(cuesDir, "1.wav"), path.join(jsDir, "1.wav"));
    fs.copyFileSync(path.join(cuesDir, "2.wav"), path.join(jsDir, "2.wav"));
    const jsOut = await mixAudio({ report, cuesDir: jsDir, sampleRate: 48000 });
    delete process.env.OURNOTES_USE_RUST_EXPORTER;
    resetRustExporterCache();

    assert.ok(jsOut && fs.existsSync(jsOut.file));
    assert.equal(jsOut.mixed, 2);
    assert.equal(jsOut.backend, undefined);
    const jsWav = fs.readFileSync(jsOut.file);

    // Rust NAPI and Rust CLI must be byte-for-byte identical, and match JS PCM closely.
    assert.equal(rsWav.equals(cliWav), true);
    const rsSamples = new Int16Array(rsWav.buffer, rsWav.byteOffset + 44, (rsWav.length - 44) / 2);
    const jsSamples = new Int16Array(jsWav.buffer, jsWav.byteOffset + 44, (jsWav.length - 44) / 2);
    assert.equal(rsSamples.length, jsSamples.length);
    let maxDiff = 0;
    for (let i = 0; i < rsSamples.length; i++) {
      const d = Math.abs(rsSamples[i] - jsSamples[i]);
      if (d > maxDiff) maxDiff = d;
    }
    assert.ok(maxDiff <= 3, `expected <=3 int16 rounding diff between Rust and JS mix, got ${maxDiff}`);
  });

  test("mixAudioPlan computes CRI ducking, tweens, and voice lipsync envelopes", async () => {
    const dir = path.join(tmpRoot, "audio-plan");
    fs.mkdirSync(dir, { recursive: true });
    const bgmFile = path.join(dir, "bgm.wav");
    const seFile = path.join(dir, "se.wav");
    const voiceFile = path.join(dir, "voice.wav");
    const outWav = path.join(dir, "plan.wav");
    writeWav(bgmFile, 2, 48000, makeSineStereo(48000, 1.0, 220, 0.5));
    writeWav(seFile, 2, 48000, makeSineStereo(48000, 0.3, 660, 0.4));
    writeWav(voiceFile, 2, 48000, makeSineStereo(48000, 0.5, 440, 0.8));

    const res = await mixAudioPlan({
      durationMs: 1200,
      outputPath: outWav,
      outputFormat: "wav",
      bgm: {
        enabled: true,
        volume: 0.8,
        globalPath: bgmFile,
        cues: [{ timeMs: 0, fadeMs: 20, path: bgmFile, volume: 0.8 }],
        volumeTweens: [
          { timeMs: 0, volume: 0.8, durationMs: 0 },
          { timeMs: 600, volume: 0.5, durationMs: 250 },
        ],
      },
      se: {
        cues: [{ timeMs: 100, path: seFile, volume: 0.6 }],
      },
      voices: [
        { path: voiceFile, startMs: 300, snippetIndex: 0, computeLipSync: true },
      ],
    });
    assert.equal(res.ok, true);
    assert.ok(fs.existsSync(outWav));
    assert.ok(res.lipSyncs?.length === 1);
    assert.ok(res.lipSyncs[0].values.length > 5);

    const lip = await computeLipSync({ path: voiceFile });
    assert.ok(lip.values.length > 10);

    const legacyOut = path.join(dir, "legacy-mix.wav");
    const legacy = await runRustMixWav({
      durationMs: 500,
      outputPath: legacyOut,
      tracks: [{ path: bgmFile, startMs: 0, endMs: 500, volume: 0.7, looping: false }],
    });
    assert.equal(legacy.ok, true);
    assert.ok(fs.existsSync(legacy.outputPath));
    assert.equal(probeWav(legacy.outputPath).sampleRate, 48000);
  });

  test("RustFramesPipeSession + runRustRemux + runRustConcatSegments produce valid MP4s", async () => {
    const dir = path.join(tmpRoot, "pipe-remux");
    fs.mkdirSync(dir, { recursive: true });
    const rawSeg1 = path.join(dir, "seg1.mp4");
    const rawSeg2 = path.join(dir, "seg2.mp4");
    const audioWav = path.join(dir, "mix.wav");
    const remuxedOut = path.join(dir, "remuxed.mp4");
    const concatOut = path.join(dir, "concat.mp4");

    writeWav(audioWav, 2, 48000, makeSineStereo(48000, 0.5, 523.25, 0.4));

    // Pipe RGBA frames with identical-frame dedup and explicit repeatLastFrame.
    const w = 128;
    const h = 72;
    const pipe = RustFramesPipeSession.create({
      ffmpegPath: ffmpegBin,
      outputPath: rawSeg1,
      width: w,
      height: h,
      fps: 30,
      inputFormat: "rgba",
      codec: "h264",
      encoder: "libx264",
      crf: 22,
      preset: "ultrafast",
      dedup: true,
    });
    const frameA = makeSolidRgba(w, h, 40, 120, 220);
    const frameB = makeSolidRgba(w, h, 200, 80, 60);
    await pipe.write(frameA, undefined, { dedup: true });
    await pipe.write(frameA, undefined, { dedup: true }); // deduped!
    await pipe.repeatLastFrame(2);
    await pipe.write(frameB, undefined, { dedup: true });
    const pipeRes = await pipe.finish();
    assert.equal(pipeRes.frames, 5);
    assert.ok(pipeRes.dedupedFrames >= 1, `expected dedupedFrames >= 1, got ${pipeRes.dedupedFrames}`);
    assert.ok(fs.statSync(rawSeg1).size > 500);

    // BT.709 VUI stream-copy remux with WAV audio + faststart.
    const remuxRes = await runRustRemux({
      ffmpegPath: ffmpegBin,
      videoPath: rawSeg1,
      audioPath: audioWav,
      outputPath: remuxedOut,
      codec: "h264",
      fps: 30,
      injectBt709Vui: true,
      requiresColorConversion: false,
    });
    assert.ok(fs.existsSync(remuxedOut));
    assert.ok(remuxRes.fileSize > 500);
    const mp4Bytes = fs.readFileSync(remuxedOut);
    assert.ok(mp4Bytes.includes(Buffer.from("ftyp", "latin1")));
    assert.ok(mp4Bytes.includes(Buffer.from("moov", "latin1")));
    assert.ok(mp4Bytes.indexOf("moov") < mp4Bytes.indexOf("mdat"));

    fs.copyFileSync(rawSeg1, rawSeg2);
    const concatRes = await runRustConcatSegments({
      ffmpegPath: ffmpegBin,
      outputPath: concatOut,
      fps: 30,
      codec: "h264",
      audioPath: audioWav,
      segments: [
        { videoPath: rawSeg1, frameCount: 5 },
        { videoPath: rawSeg2, frameCount: 5 },
      ],
    });
    assert.ok(fs.existsSync(concatRes.outputPath));
    assert.ok(concatRes.fileSize > 500);

    const coordOut = path.join(dir, "coord-concat.mp4");
    const coordConcat = await concatRenderedSegments({
      ffmpegPath: ffmpegBin,
      outputPath: coordOut,
      fps: 30,
      codec: "h264",
      audioPath: audioWav,
      segments: [{ videoPath: rawSeg1, frameCount: 5 }],
    });
    assert.ok(fs.existsSync(coordConcat.outputPath));
  });

  test("Rust binary WS bridge enforces auth/roots and streams open-file + open-pipe", async () => {
    const bridgeDir = path.join(tmpRoot, "bridge");
    fs.mkdirSync(bridgeDir, { recursive: true });
    const outsideDir = path.join(tmpRoot, "outside");
    fs.mkdirSync(outsideDir, { recursive: true });

    const info = startRustBridgeServer({
      allowedOutputDirs: [bridgeDir],
      bridgeToken: "secret-bridge-tok",
      ffmpegPath: ffmpegBin,
    });
    assert.equal(info.running, true);
    assert.ok(info.wsUrl.includes("secret-bridge-tok"));
    assert.equal(getRustBridgeServerInfo().port, info.port);

    // 1) Wrong token must fail handshake.
    const badUrl = info.wsUrl.replace("secret-bridge-tok", "wrong-tok");
    await assert.rejects(() => openWsAndSend(badUrl));

    // 2) Valid token: test path-traversal block + WRITE_FILE_AT seek + PIPE_FRAME / REPEAT_FRAME.
    const client = await openWsAndSend(info.wsUrl);
    try {
      await assert.rejects(
        () => client.cmd({ op: "open-file", streamId: 9, path: path.join(outsideDir, "evil.mp4"), truncate: true }),
        /outside|allowed/i
      );

      const fileTarget = path.join(bridgeDir, "streamed.bin");
      await client.cmd({ op: "open-file", streamId: 1, path: fileTarget, truncate: true });
      client.ws.send(buildWsFrame(1, 1, 0, 0n, Buffer.from("HEADER__")));
      client.ws.send(buildWsFrame(1, 1, 0, 0xffff_ffff_ffff_ffffn, Buffer.from("TAIL")));
      client.ws.send(buildWsFrame(1, 1, 0, 6n, Buffer.from("!!")));
      const closedFile = await client.cmd({ op: "close", streamId: 1 });
      assert.equal(closedFile.fileSize, 12);
      assert.equal(fs.readFileSync(fileTarget, "utf8"), "HEADER!!TAIL");

      // Stream raw yuv420p frames over WS binary PIPE_FRAME + REPEAT_FRAME.
      const wsMp4 = path.join(bridgeDir, "ws-pipe.mp4");
      await client.cmd({
        op: "open-pipe",
        streamId: 2,
        outputPath: wsMp4,
        width: 128,
        height: 72,
        fps: 30,
        format: "yuv420p",
        codec: "h264",
        encoder: "libx264",
        crf: 23,
        preset: "ultrafast",
        faststart: true,
        dedup: true,
      });
      const yuv1 = makeSolidI420(128, 72, 70, 110, 150);
      const yuv2 = makeSolidI420(128, 72, 180, 128, 128);
      client.ws.send(buildWsFrame(2, 2, 2, 1n, yuv1));
      client.ws.send(buildWsFrame(2, 3, 0, 2n)); // repeat frame * 2 (zero payload)
      client.ws.send(buildWsFrame(2, 2, 2, 1n, yuv2));
      const pipeClosed = await client.cmd({ op: "close", streamId: 2 });
      assert.equal(pipeClosed.op, "closed");
      assert.equal(pipeClosed.frames, 4);
      assert.ok(pipeClosed.dedupedFrames >= 2);
      assert.ok(fs.statSync(wsMp4).size > 500);
    } finally {
      client.close();
      stopRustBridgeServer();
    }

    // 3) pageServer /bridge/binary-stream-endpoint exposure & clean shutdown.
    const srvOut = path.join(tmpRoot, "srv-out");
    fs.mkdirSync(srvOut, { recursive: true });
    const pageServer = await createPageServer({ core: "", outputDir: srvOut });
    try {
      const ep = await new Promise((resolve, reject) => {
        http.get(`${pageServer.url}/bridge/binary-stream-endpoint`, (res) => {
          let body = "";
          res.on("data", (d) => { body += d.toString(); });
          res.on("end", () => resolve(JSON.parse(body)));
        }).on("error", reject);
      });
      assert.equal(ep.ok, true);
      assert.equal(ep.backend, "rust");
      assert.ok(ep.wsUrl.startsWith("ws://127.0.0.1:"));
    } finally {
      await pageServer.close();
    }
    assert.equal(getRustBridgeServerInfo(), null);
  });

  test("mixAudio handles real RecordingAudio report payloads and respects useRustExporter=false", async () => {
    const dir = path.join(tmpRoot, "real-report-mix");
    const cuesDir = path.join(dir, "cues");
    fs.mkdirSync(cuesDir, { recursive: true });
    const bgmHost = path.join(dir, "host-bgm.wav");
    writeWav(bgmHost, 2, 48000, makeSineStereo(48000, 1.0, 330, 0.3));
    writeWav(path.join(cuesDir, "202.wav"), 2, 48000, makeSineStereo(48000, 0.5, 550, 0.4));

    const realReport = {
      frames: 60,
      fps: 30,
      width: 1300,
      height: 600,
      ended: true,
      storySeconds: 2.367,
      videoStart: 0.367,
      cues: {
        101: { file: "101.bin", hostFile: bgmHost, sampleRate: 48000, samples: 48000, loopStart: null, loopEnd: null },
        202: { file: "202.wav", sampleRate: 48000, samples: 24000, channels: 2 },
        999: { file: "unused.wav", sampleRate: 48000, samples: 0, loopStart: null, loopEnd: null },
      },
      events: [
        { type: "volume", t: 0, storyT: 0, category: "Bgm", volume: 0.7 },
        {
          type: "play",
          t: 0,
          storyT: 0,
          offsetSeconds: 0.367,
          id: 1,
          soundId: 101,
          startSec: 0,
          loop: true,
          speed: 1,
          crossFade: 0.3,
          isAutoCrossFade: true,
          forceFadeIn: false,
          volume: 1,
          category: 0,
          sheet: "bgm",
          cue: "bgm_001",
          cueCategories: ["Bgm"],
          sampleRate: 48000,
          samples: 48000,
          channels: 2,
        },
        {
          type: "play",
          t: 0.2,
          storyT: 0.567,
          id: 2,
          soundId: 202,
          startSec: 0,
          loop: false,
          speed: 1,
          crossFade: 0,
          isAutoCrossFade: false,
          forceFadeIn: false,
          volume: 0.9,
          category: 2,
          cueCategories: ["Voice"],
        },
        { type: "end", t: 0.7, storyT: 1.067, id: 2, soundId: 202 },
        { type: "stop", t: 1.5, storyT: 1.867, id: 1, soundId: 101, fadeOut: true, dur: 0.3 },
      ],
    };

    const rsMix = await mixAudio({ report: realReport, cuesDir, sampleRate: 48000 });
    assert.ok(rsMix && fs.existsSync(rsMix.file));
    assert.equal(rsMix.backend, "napi");
    assert.equal(rsMix.mixed, 2);

    const jsMix = await mixAudio({
      report: realReport,
      cuesDir,
      sampleRate: 48000,
      useRustExporter: false,
    });
    assert.ok(jsMix && fs.existsSync(jsMix.file));
    assert.equal(jsMix.backend, undefined);
    assert.equal(jsMix.mixed, 2);

    const srvDisabledOut = path.join(dir, "srv-disabled");
    fs.mkdirSync(srvDisabledOut, { recursive: true });
    const pageServer = await createPageServer({ core: "", outputDir: srvDisabledOut, useRustExporter: false });
    try {
      const ep = await new Promise((resolve, reject) => {
        http.get(`${pageServer.url}/bridge/binary-stream-endpoint`, (res) => {
          let body = "";
          res.on("data", (d) => { body += d.toString(); });
          res.on("end", () => resolve(JSON.parse(body)));
        }).on("error", reject);
      });
      assert.equal(ep.ok, false);
      assert.equal(ep.backend, "http");
    } finally {
      await pageServer.close();
    }
  });

  test("preserves top-vs-bottom pixel orientation across RustFramesPipeSession and Chrome GpuYuv420Converter", async () => {
    const dir = path.join(tmpRoot, "orientation-check");
    fs.mkdirSync(dir, { recursive: true });
    const w = 128;
    const h = 64;

    const decodeTopBottomRgb = (mp4Path) => {
      const rgb = execFileSync(ffmpegBin, [
        "-nostdin", "-hide_banner", "-loglevel", "error",
        "-i", mp4Path, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgb24", "-",
      ], { maxBuffer: 4 * 1024 * 1024, windowsHide: true });
      const topIdx = (Math.floor(h / 4) * w + Math.floor(w / 2)) * 3;
      const botIdx = (Math.floor((h * 3) / 4) * w + Math.floor(w / 2)) * 3;
      return {
        top: [rgb[topIdx], rgb[topIdx + 1], rgb[topIdx + 2]],
        bot: [rgb[botIdx], rgb[botIdx + 1], rgb[botIdx + 2]],
      };
    };

    // 1) RustFramesPipeSession RGBA top=red / bottom=blue -> MP4 -> decoded RGB24
    const rgbaSplit = Buffer.allocUnsafe(w * h * 4);
    for (let y = 0; y < h; y++) {
      const isTop = y < h / 2;
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        rgbaSplit[i] = isTop ? 255 : 0;
        rgbaSplit[i + 1] = 0;
        rgbaSplit[i + 2] = isTop ? 0 : 255;
        rgbaSplit[i + 3] = 255;
      }
    }
    const rgbaMp4 = path.join(dir, "rgba-split.mp4");
    const rgbaPipe = RustFramesPipeSession.create({
      ffmpegPath: ffmpegBin,
      outputPath: rgbaMp4,
      width: w,
      height: h,
      fps: 30,
      inputFormat: "rgba",
      codec: "h264",
      encoder: "libx264",
      crf: 18,
      preset: "ultrafast",
      dedup: false,
    });
    await rgbaPipe.write(rgbaSplit);
    await rgbaPipe.finish();
    const rgbaPx = decodeTopBottomRgb(rgbaMp4);
    assert.ok(rgbaPx.top[0] > 200 && rgbaPx.top[2] < 40, `RGBA top should be red, got ${rgbaPx.top}`);
    assert.ok(rgbaPx.bot[2] > 200 && rgbaPx.bot[0] < 40, `RGBA bottom should be blue, got ${rgbaPx.bot}`);

    // 2) Real Chrome WebGL2 & Canvas2D GpuYuv420Converter -> I420 -> RustFramesPipeSession -> MP4 -> decoded RGB24
    const cfg = loadConfig();
    const pageServer = await createPageServer({ core: "", outputDir: dir });
    const pool = new BrowserPool({ headless: true });
    try {
      const browser = await pool.acquire({
        executable: cfg.render.chrome || undefined,
        gpu: !!cfg.render.gpu,
        extraArgs: cfg.render.chromeArgs || [],
        width: 320,
        height: 240,
      });
      await browser.navigate(`${pageServer.url}/page.html?job=none`);
      const samples = await browser.evaluate(`(${(async (cw, ch) => {
        const { GpuYuv420Converter } = await import("/host/render/gpuYuv420.js");
        const convertCanvas = async (useWebGL) => {
          const canvas = document.createElement("canvas");
          canvas.width = cw;
          canvas.height = ch;
          if (useWebGL) {
            const gl = canvas.getContext("webgl2");
            gl.enable(gl.SCISSOR_TEST);
            gl.scissor(0, ch / 2, cw, ch / 2);
            gl.clearColor(1, 0, 0, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
            gl.scissor(0, 0, cw, ch / 2);
            gl.clearColor(0, 0, 1, 1);
            gl.clear(gl.COLOR_BUFFER_BIT);
          } else {
            const ctx = canvas.getContext("2d");
            ctx.fillStyle = "#ff0000";
            ctx.fillRect(0, 0, cw, ch / 2);
            ctx.fillStyle = "#0000ff";
            ctx.fillRect(0, ch / 2, cw, ch / 2);
          }
          const conv = GpuYuv420Converter.tryCreate(cw, ch);
          await conv.enqueueAsync(canvas, 0);
          const [{ data }] = await conv.drainAllAsync();
          conv.dispose();
          return Array.from(data);
        };
        return {
          canvas2d: await convertCanvas(false),
          webgl2: await convertCanvas(true),
        };
      }).toString()})(${w}, ${h})`);

      for (const kind of ["canvas2d", "webgl2"]) {
        const gpuMp4 = path.join(dir, `gpu-${kind}.mp4`);
        const yuvPipe = RustFramesPipeSession.create({
          ffmpegPath: ffmpegBin,
          outputPath: gpuMp4,
          width: w,
          height: h,
          fps: 30,
          inputFormat: "yuv420p",
          codec: "h264",
          encoder: "libx264",
          crf: 18,
          preset: "ultrafast",
          dedup: false,
        });
        await yuvPipe.write(Buffer.from(samples[kind]));
        await yuvPipe.finish();
        const px = decodeTopBottomRgb(gpuMp4);
        assert.ok(px.top[0] > 200 && px.top[2] < 40, `${kind} top pixel should be red, got ${px.top}`);
        assert.ok(px.bot[2] > 200 && px.bot[0] < 40, `${kind} bottom pixel should be blue, got ${px.bot}`);
      }
    } finally {
      await pool.close();
      await pageServer.close();
    }
  });

  test("RustFramesPipeSession.abort cleans up partial/output without deadlocking and GpuYuv420Converter._waitFence bounds WAIT_FAILED", async () => {
    const dir = path.join(tmpRoot, "abort-safety");
    fs.mkdirSync(dir, { recursive: true });
    const abortedOut = path.join(dir, "aborted.mp4");
    const w = 128;
    const h = 72;
    const pipe = RustFramesPipeSession.create({
      ffmpegPath: ffmpegBin,
      outputPath: abortedOut,
      width: w,
      height: h,
      fps: 30,
      inputFormat: "rgba",
      codec: "h264",
      encoder: "libx264",
      crf: 22,
      preset: "ultrafast",
      dedup: false,
    });
    await pipe.write(makeSolidRgba(w, h, 30, 60, 90));
    const started = Date.now();
    pipe.abort();
    assert.ok(Date.now() - started < 2000, "abort_pipe_session returns promptly");
    assert.equal(fs.existsSync(abortedOut), false, "aborted session does not leave final mp4");

    // Concurrent backpressure stress: queue multiple RGBA frames and immediately abort while writes are in flight
    const stressOut = path.join(dir, "aborted-stress.mp4");
    const stressPipe = RustFramesPipeSession.create({
      ffmpegPath: ffmpegBin,
      outputPath: stressOut,
      width: 256,
      height: 144,
      fps: 30,
      inputFormat: "rgba",
      codec: "h264",
      encoder: "libx264",
      crf: 22,
      preset: "veryfast",
      dedup: false,
    });
    const frameBuf = makeSolidRgba(256, 144, 80, 120, 200);
    const writes = Array.from({ length: 10 }, () => stressPipe.write(frameBuf).catch(() => {}));
    const abortStart = Date.now();
    await stressPipe.abort();
    assert.ok(Date.now() - abortStart < 2000, "concurrent abort_pipe_session must not deadlock under backpressure");
    await Promise.allSettled(writes);
    assert.equal(fs.existsSync(stressOut), false, "aborted stress session does not leave final mp4");

    // Verify GpuYuv420Converter._waitFence handles WAIT_FAILED without hanging and deletes sync
    let deleted = false;
    const mockGl = {
      ALREADY_SIGNALED: 1,
      CONDITION_SATISFIED: 2,
      WAIT_FAILED: 3,
      clientWaitSync: () => 3,
      flush: () => {},
      deleteSync: () => { deleted = true; },
    };
    const fakeConv = Object.create(GpuYuv420Converter.prototype);
    fakeConv.gl = mockGl;
    fakeConv.disposed = false;
    fakeConv._lastSyncWarnAtMs = -Infinity;
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (msg) => warnings.push(String(msg));
    try {
      const ok = await fakeConv._waitFence({ id: 1 });
      assert.equal(ok, true);
      assert.equal(deleted, true);
      assert.equal(warnings.length, 1);
      assert.match(warnings[0], /WAIT_FAILED/);
    } finally {
      console.warn = origWarn;
    }
  });
});
