// Rawvideo/I420 single-frame & batch buffer pooling + coalesced static-frame repeat controller.
// Shared between the browser render page (Rust WS rawvideo pipe, HTTP rawvideo pipe, WebCodecs I420 pool)
// and Node.js unit tests.
import { fastBufferEquals } from "./gpuYuv420.js";

export const RAW_CHUNK_TARGET_BYTES = 8 * 1024 * 1024;
export const RAW_MAX_BATCH_FRAMES = 4;
export const RAW_MAX_IN_FLIGHT_SENDS = 2;
export const RAW_REPEAT_FLUSH_THRESHOLD = 60;

export const computeRawBatchFrames = (
  frameBytes,
  { targetBytes = RAW_CHUNK_TARGET_BYTES, maxBatchFrames = RAW_MAX_BATCH_FRAMES } = {},
) => {
  if (!Number.isInteger(frameBytes) || frameBytes <= 0) {
    throw new RangeError(`invalid raw frameByteLength: ${frameBytes}`);
  }
  return Math.max(1, Math.min(maxBatchFrames, Math.floor(targetBytes / frameBytes)));
};

export class RawFrameBufferPool {
  constructor({
    frameBytes,
    batchFrames = computeRawBatchFrames(frameBytes),
    headerBytes = 0,
    maxSinglePoolSize = Math.max(4, batchFrames + 3),
    maxBatchPoolSize = RAW_MAX_IN_FLIGHT_SENDS + 1,
  }) {
    if (!Number.isInteger(frameBytes) || frameBytes <= 0) {
      throw new RangeError(`invalid frameBytes: ${frameBytes}`);
    }
    this.frameBytes = frameBytes;
    this.batchFrames = Math.max(1, Math.floor(batchFrames));
    this.headerBytes = Math.max(0, Math.floor(headerBytes));
    this.maxSinglePoolSize = Math.max(1, Math.floor(maxSinglePoolSize));
    this.maxBatchPoolSize = Math.max(1, Math.floor(maxBatchPoolSize));
    this.singlePool = [];
    this.batchPool = [];
    this.disposed = false;
  }

  acquireSingle() {
    const pooled = this.singlePool.pop();
    if (pooled && pooled.byteLength === this.frameBytes) return pooled;
    return new Uint8Array(this.frameBytes);
  }

  releaseSingle(buf) {
    if (
      !this.disposed &&
      buf instanceof Uint8Array &&
      buf.byteLength === this.frameBytes &&
      this.singlePool.length < this.maxSinglePoolSize
    ) {
      this.singlePool.push(buf);
    }
  }

  acquireBatch(minPayloadBytes) {
    const totalMin = this.headerBytes + Math.max(this.frameBytes, minPayloadBytes);
    const targetBytes = Math.max(totalMin, this.headerBytes + this.batchFrames * this.frameBytes);
    const pooled = this.batchPool.pop();
    if (pooled && pooled.byteLength >= totalMin) return pooled;
    return new Uint8Array(targetBytes);
  }

  releaseBatch(buf) {
    if (
      !this.disposed &&
      buf instanceof Uint8Array &&
      this.batchPool.length < this.maxBatchPoolSize
    ) {
      this.batchPool.push(buf);
    }
  }

  dispose() {
    this.disposed = true;
    this.singlePool.length = 0;
    this.batchPool.length = 0;
  }
}

export class RawFramePipeSender {
  constructor({
    frameBytes,
    headerBytes = 0,
    batchFrames = computeRawBatchFrames(frameBytes),
    maxInFlight = 1,
    repeatFlushThreshold = RAW_REPEAT_FLUSH_THRESHOLD,
    deduplicate = true,
    writeHeader = null,
    sendBatch,
    sendRepeat,
  }) {
    if (typeof sendBatch !== "function") throw new TypeError("sendBatch callback is required");
    if (typeof sendRepeat !== "function") throw new TypeError("sendRepeat callback is required");
    this.frameBytes = frameBytes;
    this.headerBytes = Math.max(0, Math.floor(headerBytes));
    this.batchFrames = Math.max(1, Math.floor(batchFrames));
    this.maxInFlight = Math.max(1, Math.floor(maxInFlight));
    this.repeatFlushThreshold = Math.max(1, Math.floor(repeatFlushThreshold));
    this.deduplicate = Boolean(deduplicate);
    this.writeHeader = writeHeader;
    this.sendBatch = sendBatch;
    this.sendRepeat = sendRepeat;

    this.pool = new RawFrameBufferPool({
      frameBytes: this.frameBytes,
      batchFrames: this.batchFrames,
      headerBytes: this.headerBytes,
      maxSinglePoolSize: Math.max(4, this.batchFrames + 3),
      maxBatchPoolSize: this.maxInFlight + 1,
    });
    this.pendingFrames = [];
    this.inFlightSends = new Set();
    this.pipelineError = null;
    this.lastFrame = null;
    this.lastFrameInPending = false;
    this.pendingRepeatCount = 0;
    this.frameCount = 0;
    this.repeatedFrameCount = 0;
    this.disposed = false;
  }

  get canRepeatLastFrame() {
    return Boolean(!this.disposed && this.lastFrame && this.frameCount > 0);
  }

  acquireSingle() {
    return this.pool.acquireSingle();
  }

  async flushPendingFrames() {
    if (this.pipelineError) throw this.pipelineError;
    if (this.disposed || this.pendingFrames.length === 0) return;

    while (this.inFlightSends.size >= this.maxInFlight) {
      await Promise.race(this.inFlightSends);
      if (this.pipelineError) throw this.pipelineError;
      if (this.disposed) return;
    }
    if (this.disposed || this.pendingFrames.length === 0) return;

    const frames = this.pendingFrames;
    this.pendingFrames = [];
    const totalBytes = frames.length * this.frameBytes;
    const batchBuf = this.pool.acquireBatch(totalBytes);
    if (typeof this.writeHeader === "function") {
      this.writeHeader(batchBuf, frames.length, totalBytes);
    }
    for (let i = 0; i < frames.length; i++) {
      const f = frames[i];
      batchBuf.set(f, this.headerBytes + i * this.frameBytes);
      if (f === this.lastFrame) {
        this.lastFrameInPending = false;
      } else {
        this.pool.releaseSingle(f);
      }
    }
    const packetLen = this.headerBytes + totalBytes;
    const payload = packetLen === batchBuf.byteLength ? batchBuf : batchBuf.subarray(0, packetLen);

    const sendTask = Promise.resolve()
      .then(() => this.sendBatch(payload, frames.length))
      .catch((error) => {
        this.pipelineError ??= error instanceof Error ? error : new Error(String(error));
      })
      .finally(() => {
        this.pool.releaseBatch(batchBuf);
        this.inFlightSends.delete(sendTask);
      });
    this.inFlightSends.add(sendTask);
  }

  async flushPendingRepeats() {
    if (this.disposed || this.pendingRepeatCount <= 0) return;
    if (this.pipelineError) throw this.pipelineError;
    await this.flushPendingFrames();
    if (this.inFlightSends.size > 0) {
      await Promise.all([...this.inFlightSends]);
    }
    if (this.pipelineError) throw this.pipelineError;
    if (this.disposed || this.pendingRepeatCount <= 0) return;
    const count = this.pendingRepeatCount;
    this.pendingRepeatCount = 0;
    try {
      await this.sendRepeat(count);
    } catch (error) {
      this.pipelineError ??= error instanceof Error ? error : new Error(String(error));
      throw this.pipelineError;
    }
  }

  /**
   * Pushes one rendered I420 frame buffer (acquired via `acquireSingle()`).
   * Returns `true` if the frame was deduplicated into a coalesced repeat, `false` otherwise.
   */
  async pushFrame(frame) {
    if (this.disposed) return false;
    if (this.pipelineError) throw this.pipelineError;
    if (!(frame instanceof Uint8Array) || frame.byteLength !== this.frameBytes) {
      throw new RangeError(`expected ${this.frameBytes}-byte frame, got ${frame?.byteLength}`);
    }

    if (this.deduplicate && this.lastFrame && fastBufferEquals(frame, this.lastFrame)) {
      this.pool.releaseSingle(frame);
      if (this.pendingFrames.length > 0) {
        await this.flushPendingFrames();
        if (this.disposed) return false;
      }
      this.pendingRepeatCount += 1;
      this.frameCount += 1;
      this.repeatedFrameCount += 1;
      if (this.pendingRepeatCount >= this.repeatFlushThreshold) {
        await this.flushPendingRepeats();
      }
      return true;
    }

    if (this.pendingRepeatCount > 0) {
      await this.flushPendingRepeats();
      if (this.disposed) return false;
    }
    if (this.lastFrame && !this.lastFrameInPending) {
      this.pool.releaseSingle(this.lastFrame);
    }
    this.lastFrame = frame;
    this.lastFrameInPending = true;
    this.pendingFrames.push(frame);
    this.frameCount += 1;
    if (this.pendingFrames.length >= this.batchFrames) {
      await this.flushPendingFrames();
    }
    return false;
  }

  async repeatLastFrame(count = 1) {
    if (!this.canRepeatLastFrame) return false;
    const repeat = Math.max(0, Math.floor(count));
    if (repeat === 0) return true;
    if (this.pipelineError) throw this.pipelineError;
    if (this.pendingFrames.length > 0) {
      await this.flushPendingFrames();
      if (this.disposed) return false;
    }
    this.pendingRepeatCount += repeat;
    this.frameCount += repeat;
    this.repeatedFrameCount += repeat;
    if (this.pendingRepeatCount >= this.repeatFlushThreshold) {
      await this.flushPendingRepeats();
    }
    return true;
  }

  async finish() {
    try {
      await this.flushPendingFrames();
      if (this.inFlightSends.size > 0) {
        await Promise.all([...this.inFlightSends]);
      }
      if (this.pendingRepeatCount > 0) {
        await this.flushPendingRepeats();
      }
      if (this.pipelineError) throw this.pipelineError;
    } finally {
      this.lastFrame = null;
      this.lastFrameInPending = false;
      this.pendingFrames.length = 0;
      this.pool.dispose();
    }
  }

  async dispose() {
    this.disposed = true;
    this.pendingRepeatCount = 0;
    this.lastFrame = null;
    this.lastFrameInPending = false;
    this.pendingFrames.length = 0;
    this.pool.dispose();
    if (this.inFlightSends.size > 0) {
      await Promise.allSettled([...this.inFlightSends]);
    }
  }
}
