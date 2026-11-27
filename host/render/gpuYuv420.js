/**
 * Browser-side GPU RGBA -> planar I420 (YUV420p) BT.709 converter using WebGL2
 * MRT / packed 4-bytes-per-pixel RGBA8UI/RGBA8 render target + 3-slot PBO ring
 * for non-blocking async readback.
 *
 * Adapted for Ournotes viewports (1300x600 standard, 1920x886 best):
 * requires `width % 4 === 0 && height % 2 === 0`.
 */

const PACKED_VERT = `#version 300 es
precision highp float;
layout(location = 0) in vec2 aPos;
out vec2 vUv;
void main() {
  vUv = aPos * 0.5 + 0.5;
  gl_Position = vec4(aPos, 0.0, 1.0);
}
`;

// Packs planar I420 (Y plane: width*height, U plane: width/2*height/2, V plane: width/2*height/2)
// into a packed RGBA8 texture of dimensions (width / 4) x (height * 3 / 2).
// Each texel writes 4 consecutive bytes of the planar I420 output buffer using BT.709 limited range.
const PACKED_FRAG = `#version 300 es
precision highp float;
precision highp int;

uniform sampler2D uSource;
uniform int uWidth;
uniform int uHeight;
uniform float uInvW;
uniform float uInvH;

in vec2 vUv;
out vec4 outColor;

float rgbToY709(vec3 rgb) {
  float y = 16.0 + 219.0 * (0.2126 * rgb.r + 0.7152 * rgb.g + 0.0722 * rgb.b);
  return clamp(y, 16.0, 235.0) / 255.0;
}

float rgbToU709(vec3 rgb) {
  float cb = 128.0 + 224.0 * (-0.1145721060573399 * rgb.r - 0.3854278939426601 * rgb.g + 0.5 * rgb.b);
  return clamp(cb, 16.0, 240.0) / 255.0;
}

float rgbToV709(vec3 rgb) {
  float cr = 128.0 + 224.0 * (0.5 * rgb.r - 0.4541529083058166 * rgb.g - 0.0458470916941834 * rgb.b);
  return clamp(cr, 16.0, 240.0) / 255.0;
}

vec3 sampleSource(int x, int y) {
  // With UNPACK_FLIP_Y_WEBGL = false, texSubImage2D(canvas) stores top canvas row at v = 0,
  // and FBO gl_FragCoord.y = 0 maps to I420 row py = 0 when read back via gl.readPixels.
  float u = (float(x) + 0.5) * uInvW;
  float v = (float(y) + 0.5) * uInvH;
  return texture(uSource, vec2(u, v)).rgb;
}

vec3 sampleChroma2x2(int bx, int by) {
  vec3 c00 = sampleSource(bx, by);
  vec3 c10 = sampleSource(bx + 1, by);
  vec3 c01 = sampleSource(bx, by + 1);
  vec3 c11 = sampleSource(bx + 1, by + 1);
  return 0.25 * (c00 + c10 + c01 + c11);
}

float evalPlaneByte(int byteOffset, int ySize, int uvSize, int halfW) {
  if (byteOffset < ySize) {
    int py = byteOffset / uWidth;
    int px = byteOffset - py * uWidth;
    return rgbToY709(sampleSource(px, py));
  }
  int uvOff = byteOffset - ySize;
  if (uvOff < uvSize) {
    int uy = uvOff / halfW;
    int ux = uvOff - uy * halfW;
    return rgbToU709(sampleChroma2x2(ux * 2, uy * 2));
  }
  int vOff = uvOff - uvSize;
  int vy = vOff / halfW;
  int vx = vOff - vy * halfW;
  return rgbToV709(sampleChroma2x2(vx * 2, vy * 2));
}

void main() {
  int packW = uWidth / 4;
  int ix = int(floor(gl_FragCoord.x));
  int iy = int(floor(gl_FragCoord.y));
  int base = (iy * packW + ix) * 4;
  int ySize = uWidth * uHeight;
  int halfW = uWidth / 2;
  int uvSize = halfW * (uHeight / 2);

  float b0 = evalPlaneByte(base, ySize, uvSize, halfW);
  float b1 = evalPlaneByte(base + 1, ySize, uvSize, halfW);
  float b2 = evalPlaneByte(base + 2, ySize, uvSize, halfW);
  float b3 = evalPlaneByte(base + 3, ySize, uvSize, halfW);
  outColor = vec4(b0, b1, b2, b3);
}
`;

let yieldChannel = null;
const yieldQueue = [];

/**
 * Yields to the browser microtask/macrotask loop without the ~4ms clamp of setTimeout(r, 0/2).
 * @returns {Promise<void>}
 */
export const fastYield = () => {
  if (typeof MessageChannel === "function") {
    if (!yieldChannel) {
      yieldChannel = new MessageChannel();
      yieldChannel.port1.onmessage = () => {
        const resolve = yieldQueue.shift();
        if (resolve) resolve();
      };
      yieldChannel.port1.unref?.();
      yieldChannel.port2.unref?.();
    }
    return new Promise((resolve) => {
      yieldQueue.push(resolve);
      yieldChannel.port2.postMessage(null);
    });
  }
  return new Promise((resolve) => setTimeout(resolve, 0));
};

/**
 * Fast 32-bit word comparison for pixel/I420 frame deduplication.
 * @param {Uint8Array} a
 * @param {Uint8Array|null|undefined} b
 * @returns {boolean}
 */
export const fastBufferEquals = (a, b) => {
  if (!a || !b || a.byteLength !== b.byteLength) return false;
  if (a === b) return true;
  const len = a.byteLength;
  const aligned = len & ~3;
  if (
    aligned > 0 &&
    (a.byteOffset & 3) === 0 &&
    (b.byteOffset & 3) === 0
  ) {
    const wa = new Uint32Array(a.buffer, a.byteOffset, aligned >> 2);
    const wb = new Uint32Array(b.buffer, b.byteOffset, aligned >> 2);
    for (let i = 0; i < wa.length; i++) {
      if (wa[i] !== wb[i]) return false;
    }
    for (let i = aligned; i < len; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  for (let i = 0; i < len; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
};

const compileShader = (gl, type, source) => {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("Failed to create WebGL2 shader");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(shader) || "unknown error";
    gl.deleteShader(shader);
    throw new Error(`Shader compile error: ${log}`);
  }
  return shader;
};

const createProgram = (gl, vsSrc, fsSrc) => {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vsSrc);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, fsSrc);
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error("Failed to create WebGL2 program");
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(prog) || "unknown error";
    gl.deleteProgram(prog);
    throw new Error(`Program link error: ${log}`);
  }
  return prog;
};

/**
 * WebGL2 PBO-pipelined RGBA -> BT.709 planar I420 converter.
 * Supports 3-slot async readback ring (`enqueueAsync` + `drainAllAsync`) as well as
 * synchronous single-frame readback (`convertSync`).
 */
export class GpuYuv420Converter {
  static isSupportedDimensions(width, height) {
    return (
      Number.isInteger(width) &&
      Number.isInteger(height) &&
      width > 0 &&
      height > 0 &&
      width % 4 === 0 &&
      height % 2 === 0
    );
  }

  /**
   * Creates a GPU converter or returns null when WebGL2 is unavailable or dimensions are incompatible.
   * @param {number} width
   * @param {number} height
   * @param {{ pboCount?: number }} [opts]
   */
  static tryCreate(width, height, opts = {}) {
    if (!GpuYuv420Converter.isSupportedDimensions(width, height)) return null;
    if (typeof document === "undefined") return null;
    const canvas = document.createElement("canvas");
    canvas.width = width / 4;
    canvas.height = (height * 3) / 2;
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: "high-performance",
    });
    if (!gl) return null;
    try {
      return new GpuYuv420Converter(gl, canvas, width, height, opts);
    } catch {
      return null;
    }
  }

  constructor(gl, canvas, width, height, { pboCount = 3 } = {}) {
    this.gl = gl;
    this.canvas = canvas;
    this.width = width;
    this.height = height;
    this.packW = width / 4;
    this.packH = (height * 3) / 2;
    this.i420Size = this.packW * this.packH * 4;
    this.pboCount = Math.max(2, Math.min(4, pboCount | 0));
    this.disposed = false;

    this.program = createProgram(gl, PACKED_VERT, PACKED_FRAG);
    this.uSource = gl.getUniformLocation(this.program, "uSource");
    this.uWidth = gl.getUniformLocation(this.program, "uWidth");
    this.uHeight = gl.getUniformLocation(this.program, "uHeight");
    this.uInvW = gl.getUniformLocation(this.program, "uInvW");
    this.uInvH = gl.getUniformLocation(this.program, "uInvH");

    this.vao = gl.createVertexArray();
    this.vbo = gl.createBuffer();
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.vbo);
    gl.bufferData(
      gl.ARRAY_BUFFER,
      new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]),
      gl.STATIC_DRAW
    );
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);

    this.srcTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    this.outTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this.outTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      this.packW,
      this.packH,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      null
    );

    this.fbo = gl.createFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, this.outTex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      throw new Error(`Incomplete framebuffer status: 0x${status.toString(16)}`);
    }

    this.pbos = [];
    for (let i = 0; i < this.pboCount; i++) {
      const pbo = gl.createBuffer();
      gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
      gl.bufferData(gl.PIXEL_PACK_BUFFER, this.i420Size, gl.STREAM_READ);
      this.pbos.push(pbo);
    }
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);

    this.pending = [];
    this.nextPbo = 0;
    this._lastSyncWarnAtMs = -Infinity;
  }

  _warnSyncIssue(reason) {
    const now = typeof performance !== "undefined" ? performance.now() : Date.now();
    if (now - this._lastSyncWarnAtMs < 5000) return;
    this._lastSyncWarnAtMs = now;
    console.warn(`[GpuYuv420Converter] ${reason}`);
  }

  _renderSourceToPbo(sourceCanvas, pbo) {
    const { gl } = this;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.srcTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, gl.RGBA, gl.UNSIGNED_BYTE, sourceCanvas);

    gl.bindFramebuffer(gl.FRAMEBUFFER, this.fbo);
    gl.viewport(0, 0, this.packW, this.packH);
    gl.useProgram(this.program);
    gl.uniform1i(this.uSource, 0);
    gl.uniform1i(this.uWidth, this.width);
    gl.uniform1i(this.uHeight, this.height);
    gl.uniform1f(this.uInvW, 1 / this.width);
    gl.uniform1f(this.uInvH, 1 / this.height);

    gl.bindVertexArray(this.vao);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.bindVertexArray(null);

    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    gl.readPixels(0, 0, this.packW, this.packH, gl.RGBA, gl.UNSIGNED_BYTE, 0);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  }

  async _waitFence(sync) {
    const { gl } = this;
    try {
      for (let i = 0; i < 1000 && !this.disposed; i++) {
        const res = gl.clientWaitSync(sync, 0, 0);
        if (res === gl.ALREADY_SIGNALED || res === gl.CONDITION_SATISFIED) {
          return true;
        }
        if (res === gl.WAIT_FAILED) {
          this._warnSyncIssue("clientWaitSync returned WAIT_FAILED; proceeding with PBO readback");
          return true;
        }
        gl.flush();
        await fastYield();
      }
      if (!this.disposed) {
        this._warnSyncIssue("waitFence timed out after 1000 yields; proceeding with PBO readback");
        return true;
      }
      return false;
    } finally {
      gl.deleteSync(sync);
    }
  }

  get frameByteLength() {
    return this.i420Size;
  }

  async _readSlot(slot, reuseBuffer = null) {
    const { gl } = this;
    const ok = await this._waitFence(slot.sync);
    if (!ok || this.disposed) return null;
    const out =
      reuseBuffer instanceof Uint8Array && reuseBuffer.byteLength === this.i420Size
        ? reuseBuffer
        : new Uint8Array(this.i420Size);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, slot.pbo);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    return { meta: slot.meta, data: out };
  }

  /**
   * Enqueues `sourceCanvas` into the PBO ring and returns an already-finished older slot
   * `{ meta, data }` when the ring is full, or `null` while priming.
   * @param {HTMLCanvasElement|OffscreenCanvas|ImageBitmap} sourceCanvas
   * @param {*} meta
   * @param {Uint8Array|null} [reuseBuffer]
   * @returns {Promise<{ meta: *, data: Uint8Array } | null>}
   */
  async enqueueAsync(sourceCanvas, meta, reuseBuffer = null) {
    if (this.disposed) return null;
    let completed = null;
    if (this.pending.length >= this.pboCount) {
      const oldest = this.pending.shift();
      completed = await this._readSlot(oldest, reuseBuffer);
      if (this.disposed) return null;
    }
    const pbo = this.pbos[this.nextPbo];
    this.nextPbo = (this.nextPbo + 1) % this.pboCount;
    this._renderSourceToPbo(sourceCanvas, pbo);
    const sync = this.gl.fenceSync(this.gl.SYNC_GPU_COMMANDS_COMPLETE, 0);
    this.gl.flush();
    this.pending.push({ pbo, sync, meta });
    return completed;
  }

  /**
   * Drains all remaining queued PBO slots in FIFO order.
   * @param {(() => Uint8Array)|null} [acquireBuffer]
   * @returns {Promise<Array<{ meta: *, data: Uint8Array }>>}
   */
  async drainAllAsync(acquireBuffer = null) {
    const out = [];
    while (this.pending.length > 0 && !this.disposed) {
      const slot = this.pending.shift();
      const reuse = typeof acquireBuffer === "function" ? acquireBuffer() : null;
      const read = await this._readSlot(slot, reuse);
      if (read) out.push(read);
    }
    return out;
  }

  /**
   * Converts one canvas synchronously into an I420 buffer (reusing `reuseBuffer` if sized).
   * @param {HTMLCanvasElement|OffscreenCanvas|ImageBitmap} sourceCanvas
   * @param {Uint8Array|null} [reuseBuffer]
   * @returns {Uint8Array}
   */
  convertSync(sourceCanvas, reuseBuffer = null) {
    if (this.disposed) throw new Error("GpuYuv420Converter disposed");
    const { gl } = this;
    const pbo = this.pbos[0];
    this._renderSourceToPbo(sourceCanvas, pbo);
    gl.finish();
    const out =
      reuseBuffer instanceof Uint8Array && reuseBuffer.byteLength === this.i420Size
        ? reuseBuffer
        : new Uint8Array(this.i420Size);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, pbo);
    gl.getBufferSubData(gl.PIXEL_PACK_BUFFER, 0, out);
    gl.bindBuffer(gl.PIXEL_PACK_BUFFER, null);
    return out;
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const { gl } = this;
    while (this.pending.length > 0) {
      const slot = this.pending.shift();
      try {
        gl.deleteSync(slot.sync);
      } catch { /* ignore GL teardown */ }
    }
    for (const pbo of this.pbos) {
      try {
        gl.deleteBuffer(pbo);
      } catch { /* ignore GL teardown */ }
    }
    this.pbos = [];
    for (const fn of [
      () => gl.deleteFramebuffer(this.fbo),
      () => gl.deleteTexture(this.srcTex),
      () => gl.deleteTexture(this.outTex),
      () => gl.deleteBuffer(this.vbo),
      () => gl.deleteVertexArray(this.vao),
      () => gl.deleteProgram(this.program),
    ]) {
      try {
        fn();
      } catch { /* ignore GL teardown */ }
    }
  }
}
