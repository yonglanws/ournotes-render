// Zero-dependency Our Notes `sq8_sym` binary vector codec and domain-isolated incremental `chunkHash` disk cache.
//
// Binary format (`vectors.sq8.bin` & `embed-cache.sq8.bin`):
//   Header (16 bytes LE):
//     0..4   ASCII "ONV1" (Our Notes Vector v1)
//     4..6   uint16 version = 1
//     6..8   uint16 quant_type = 2 (`sq8_sym`)
//     8..12  uint32 count (N)
//     12..16 uint32 dims  (D)
//   Scales (N * 4 bytes LE): float32 scale per row (`max_abs / 127.0`)
//   Matrix (N * D bytes):    int8 row-major quantized values in [-127, 127]
import fs from "node:fs";
import path from "node:path";

export const RAG_DOMAIN = "ournotes";
export const SQ8_MAGIC = "ONV1";
export const SQ8_VERSION = 1;
export const SQ8_QUANT_TYPE = 2;
const HEADER_BYTES = 16;

export const modelSlugOf = (model) =>
  String(model || "qwen3-embedding-8b").trim().toLowerCase().replace(/[^a-z0-9._-]+/g, "_").replace(/^_+|_+$/g, "") || "qwen3-embedding-8b";

export const cacheSubdirName = ({ domain = RAG_DOMAIN, model = "qwen3-embedding-8b", dims = 0 } = {}) => {
  const dom = String(domain || RAG_DOMAIN).trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "") || RAG_DOMAIN;
  const slug = modelSlugOf(model);
  return dims > 0 ? `${dom}-${slug}-${dims}d` : `${dom}-${slug}`;
};

export const l2Normalize = (vec) => {
  const out = vec instanceof Float32Array ? new Float32Array(vec.length) : Float32Array.from(vec);
  let sumSq = 0;
  for (let i = 0; i < out.length; i++) {
    const v = Number(vec[i]) || 0;
    out[i] = v;
    sumSq += v * v;
  }
  const norm = Math.sqrt(sumSq);
  if (norm > 1e-12) {
    const inv = 1 / norm;
    for (let i = 0; i < out.length; i++) out[i] *= inv;
  }
  return out;
};

export const quantizeSq8 = (vec) => {
  const dims = vec.length;
  let maxAbs = 0;
  for (let i = 0; i < dims; i++) {
    const a = Math.abs(vec[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 1e-12 ? maxAbs / 127.0 : 1.0;
  const inv = 1.0 / scale;
  const q = new Int8Array(dims);
  for (let i = 0; i < dims; i++) {
    const r = Math.round(vec[i] * inv);
    q[i] = r > 127 ? 127 : r < -127 ? -127 : r;
  }
  return { scale, q };
};

export const dotSq8 = (queryF32, scale, dataInt8, rowOffset, dims) => {
  let acc = 0;
  for (let i = 0; i < dims; i++) {
    acc += queryF32[i] * dataInt8[rowOffset + i];
  }
  return acc * scale;
};

export const encodeSq8Binary = (vectors, dims) => {
  const count = vectors.length;
  const d = dims || (count ? vectors[0].length : 0);
  const scalesBytes = count * 4;
  const dataBytes = count * d;
  const buf = Buffer.allocUnsafe(HEADER_BYTES + scalesBytes + dataBytes);

  buf.write(SQ8_MAGIC, 0, 4, "ascii");
  buf.writeUInt16LE(SQ8_VERSION, 4);
  buf.writeUInt16LE(SQ8_QUANT_TYPE, 6);
  buf.writeUInt32LE(count, 8);
  buf.writeUInt32LE(d, 12);

  let dataPos = HEADER_BYTES + scalesBytes;
  for (let i = 0; i < count; i++) {
    const { scale, q } = quantizeSq8(vectors[i]);
    buf.writeFloatLE(scale, HEADER_BYTES + i * 4);
    for (let j = 0; j < d; j++) {
      buf.writeInt8(q[j], dataPos + j);
    }
    dataPos += d;
  }
  return buf;
};

export const encodeSq8Rows = ({ scales, data, count, dims }) => {
  const scalesBytes = count * 4;
  const dataBytes = count * dims;
  const buf = Buffer.allocUnsafe(HEADER_BYTES + scalesBytes + dataBytes);
  buf.write(SQ8_MAGIC, 0, 4, "ascii");
  buf.writeUInt16LE(SQ8_VERSION, 4);
  buf.writeUInt16LE(SQ8_QUANT_TYPE, 6);
  buf.writeUInt32LE(count, 8);
  buf.writeUInt32LE(dims, 12);

  for (let i = 0; i < count; i++) {
    buf.writeFloatLE(scales[i], HEADER_BYTES + i * 4);
  }
  const src = new Uint8Array(data.buffer, data.byteOffset, dataBytes);
  buf.set(src, HEADER_BYTES + scalesBytes);
  return buf;
};

export const decodeSq8Binary = (buf) => {
  if (!Buffer.isBuffer(buf) || buf.length < HEADER_BYTES) {
    throw new Error("sq8 binary too short");
  }
  const magic = buf.toString("ascii", 0, 4);
  if (magic !== SQ8_MAGIC) throw new Error(`invalid sq8 magic: ${magic}`);
  const version = buf.readUInt16LE(4);
  const quantType = buf.readUInt16LE(6);
  if (version !== SQ8_VERSION || quantType !== SQ8_QUANT_TYPE) {
    throw new Error(`unsupported sq8 header: version=${version}, quantType=${quantType}`);
  }
  const count = buf.readUInt32LE(8);
  const dims = buf.readUInt32LE(12);
  const expectedBytes = HEADER_BYTES + count * 4 + count * dims;
  if (buf.length < expectedBytes) {
    throw new Error(`truncated sq8 binary: got ${buf.length} bytes, expected ${expectedBytes}`);
  }

  const scales = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    scales[i] = buf.readFloatLE(HEADER_BYTES + i * 4);
  }
  const dataOffset = HEADER_BYTES + count * 4;
  const data = new Int8Array(count * dims);
  for (let i = 0; i < data.length; i++) {
    data[i] = buf.readInt8(dataOffset + i);
  }
  return { version, quantType, count, dims, scales, data };
};

const atomicWriteFile = (filePath, content) => {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, content);
  fs.renameSync(tmp, filePath);
};

// Incremental `chunkHash`-keyed SQ8 disk cache isolated by `<domain>-<modelSlug>-<dims>d/`.
export class Sq8VectorStore {
  constructor({ cacheDir, model = "qwen3-embedding-8b", dims = 0, domain = RAG_DOMAIN, logger = console } = {}) {
    this.cacheDir = String(cacheDir || "");
    this.model = String(model || "qwen3-embedding-8b");
    this.dims = Number(dims || 0);
    this.domain = String(domain || RAG_DOMAIN);
    this.logger = logger;
    this._hashes = [];
    this._hashToRow = new Map();
    this._scales = [];
    this._rows = [];
    this._dirty = false;
  }

  get dir() {
    if (!this.cacheDir) return "";
    if (this.dims > 0) {
      return path.join(this.cacheDir, cacheSubdirName({ domain: this.domain, model: this.model, dims: this.dims }));
    }
    const baseSlug = cacheSubdirName({ domain: this.domain, model: this.model, dims: 0 });
    if (fs.existsSync(this.cacheDir)) {
      try {
        const prefix = `${baseSlug}-`;
        const candidates = fs
          .readdirSync(this.cacheDir)
          .map((name) => {
            if (!name.startsWith(prefix)) return null;
            const m = /^(\d+)d$/.exec(name.slice(prefix.length));
            return m ? { name, dims: Number(m[1]) } : null;
          })
          .filter(Boolean)
          .sort((a, b) => a.dims - b.dims);
        if (candidates.length > 0) {
          return path.join(this.cacheDir, candidates[candidates.length - 1].name);
        }
      } catch { /* ignore unreadable cache root */ }
    }
    return path.join(this.cacheDir, baseSlug);
  }

  get size() {
    return this._hashes.length;
  }

  stats() {
    return {
      size: this._hashes.length,
      dims: this.dims,
      model: this.model,
      domain: this.domain,
      dir: this.dir,
    };
  }

  prune(validHashes) {
    if (this._hashes.length === 0) return 0;
    const validSet = validHashes instanceof Set ? validHashes : new Set(validHashes || []);
    let staleCount = 0;
    for (const h of this._hashes) {
      if (!validSet.has(h)) staleCount += 1;
    }
    if (staleCount === 0) return 0;

    const nextHashes = [];
    const nextMap = new Map();
    const nextScales = [];
    const nextRows = [];
    for (let i = 0; i < this._hashes.length; i++) {
      const h = this._hashes[i];
      if (!validSet.has(h)) continue;
      const row = this._rows[i];
      if (!row) continue;
      nextMap.set(h, nextHashes.length);
      nextHashes.push(h);
      nextScales.push(this._scales[i]);
      nextRows.push(row);
    }
    this._hashes = nextHashes;
    this._hashToRow = nextMap;
    this._scales = nextScales;
    this._rows = nextRows;
    this._dirty = true;
    return staleCount;
  }

  has(chunkHash) {
    return this._hashToRow.has(chunkHash);
  }

  get(chunkHash) {
    const idx = this._hashToRow.get(chunkHash);
    if (idx === undefined) return null;
    return { scale: this._scales[idx], q: this._rows[idx], dims: this.dims };
  }

  dot(chunkHash, queryF32) {
    const row = this.get(chunkHash);
    if (!row || row.dims !== queryF32.length) return null;
    return dotSq8(queryF32, row.scale, row.q, 0, row.dims);
  }

  putBatch(entries) {
    let added = 0;
    for (const entry of entries || []) {
      if (!entry || !entry.chunkHash || !entry.vector?.length) continue;
      if (this._hashToRow.has(entry.chunkHash)) continue;
      if (!this.dims) this.dims = entry.vector.length;
      if (entry.vector.length !== this.dims) continue;
      const { scale, q } = quantizeSq8(entry.vector);
      const rowIdx = this._hashes.length;
      this._hashes.push(entry.chunkHash);
      this._hashToRow.set(entry.chunkHash, rowIdx);
      this._scales.push(scale);
      this._rows.push(q);
      this._dirty = true;
      added++;
    }
    return added;
  }

  load() {
    if (!this.dir) return false;
    const indexFile = path.join(this.dir, "embed-cache.index.json");
    const binFile = path.join(this.dir, "embed-cache.sq8.bin");
    if (!fs.existsSync(indexFile) || !fs.existsSync(binFile)) return false;
    try {
      const meta = JSON.parse(fs.readFileSync(indexFile, "utf8"));
      if (meta.domain && meta.domain !== this.domain) return false;
      if (meta.model !== this.model || !Array.isArray(meta.hashes)) return false;
      const decoded = decodeSq8Binary(fs.readFileSync(binFile));
      if (decoded.count !== meta.hashes.length) return false;
      if (this.dims > 0 && decoded.dims !== this.dims) return false;
      this.dims = decoded.dims;
      this._hashes = [];
      this._hashToRow = new Map();
      this._scales = [];
      this._rows = [];
      for (let i = 0; i < decoded.count; i++) {
        const hash = String(meta.hashes[i] || "");
        if (!hash || this._hashToRow.has(hash)) continue;
        this._hashToRow.set(hash, this._hashes.length);
        this._hashes.push(hash);
        this._scales.push(decoded.scales[i]);
        this._rows.push(decoded.data.slice(i * decoded.dims, (i + 1) * decoded.dims));
      }
      this._dirty = false;
      return true;
    } catch (e) {
      this.logger?.warn?.(`RAG sq8 cache load failed (${e.message}); rebuilding incrementally`);
      return false;
    }
  }

  save() {
    if (!this._dirty || !this.dir || !this.dims) return false;
    if (this._hashes.length === 0 && !fs.existsSync(this.dir)) return false;
    const count = this._hashes.length;
    const flat = new Int8Array(count * this.dims);
    for (let i = 0; i < count; i++) {
      flat.set(this._rows[i], i * this.dims);
    }
    const bin = encodeSq8Rows({
      scales: Float32Array.from(this._scales),
      data: flat,
      count,
      dims: this.dims,
    });
    const meta = {
      schemaVersion: 1,
      domain: this.domain,
      model: this.model,
      dims: this.dims,
      quant: "sq8_sym",
      chunkCount: count,
      updatedAt: new Date().toISOString(),
      hashes: this._hashes,
    };
    atomicWriteFile(path.join(this.dir, "embed-cache.sq8.bin"), bin);
    atomicWriteFile(path.join(this.dir, "embed-cache.index.json"), JSON.stringify(meta));
    this._dirty = false;
    return true;
  }
}

export const saveFullSq8Index = (dir, { domain = RAG_DOMAIN, model, dims, corpusFingerprint = "", chunks, scales, data }) => {
  const count = chunks.length;
  const bin = encodeSq8Rows({ scales, data, count, dims });
  const jsonl = chunks.map((c) => JSON.stringify(c)).join("\n") + (chunks.length ? "\n" : "");
  const meta = {
    schemaVersion: 1,
    domain,
    model,
    dims,
    quant: "sq8_sym",
    chunkCount: count,
    corpusFingerprint,
    updatedAt: new Date().toISOString(),
  };
  atomicWriteFile(path.join(dir, "vectors.sq8.bin"), bin);
  atomicWriteFile(path.join(dir, "chunks.jsonl"), jsonl);
  atomicWriteFile(path.join(dir, "index.meta.json"), JSON.stringify(meta, null, 2));
};

export const loadFullSq8Index = (dir, { domain = RAG_DOMAIN, model, dims = 0, corpusFingerprint = "" } = {}) => {
  const metaFile = path.join(dir, "index.meta.json");
  const binFile = path.join(dir, "vectors.sq8.bin");
  if (!fs.existsSync(metaFile) || !fs.existsSync(binFile)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaFile, "utf8"));
    if (meta.domain && meta.domain !== domain) return null;
    if (meta.model !== model) return null;
    if (dims > 0 && meta.dims !== dims) return null;
    if (corpusFingerprint && meta.corpusFingerprint && meta.corpusFingerprint !== corpusFingerprint) return null;
    const decoded = decodeSq8Binary(fs.readFileSync(binFile));
    if (decoded.count !== meta.chunkCount) return null;
    return { meta, ...decoded };
  } catch {
    return null;
  }
};
