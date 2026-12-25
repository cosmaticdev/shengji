/**
 * Minimal NPZ (numpy zip archive) reader for Shengji-Bot model files.
 *
 * NPZ files are zip archives of .npy members. numpy's savez_compressed uses
 * deflate; browsers and Node >= 18 provide DecompressionStream("deflate-raw"),
 * so no dependency is needed. Supported member dtypes: <f2 (float16), <f4
 * (float32), |u1 (uint8) and <U<n> (UCS-4 strings, used for the meta member).
 */

export interface NpzTensor {
  data: Float32Array;
  shape: number[];
}

export interface NpzModel {
  /** Parsed JSON metadata (name, tier, goal, worlds, width, depth, format, dims). */
  meta: Record<string, unknown>;
  /** All non-meta members, converted to float32. */
  tensors: Record<string, NpzTensor>;
}

interface ZipEntry {
  name: string;
  method: number;
  compressedSize: number;
  localHeaderOffset: number;
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  const min = Math.max(0, bytes.length - 22 - 65535);
  for (let i = bytes.length - 22; i >= min; i--) {
    if (
      bytes[i] === 0x50 &&
      bytes[i + 1] === 0x4b &&
      bytes[i + 2] === 0x05 &&
      bytes[i + 3] === 0x06
    ) {
      return i;
    }
  }
  throw new Error("not a zip archive (end of central directory not found)");
}

function readZipEntries(bytes: Uint8Array): ZipEntry[] {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEndOfCentralDirectory(bytes);
  const count = dv.getUint16(eocd + 10, true);
  let offset = dv.getUint32(eocd + 16, true);
  const decoder = new TextDecoder();
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i++) {
    if (dv.getUint32(offset, true) !== 0x02014b50) {
      throw new Error("bad zip central directory header");
    }
    const method = dv.getUint16(offset + 10, true);
    const compressedSize = dv.getUint32(offset + 20, true);
    const nameLen = dv.getUint16(offset + 28, true);
    const extraLen = dv.getUint16(offset + 30, true);
    const commentLen = dv.getUint16(offset + 32, true);
    const localHeaderOffset = dv.getUint32(offset + 42, true);
    const name = decoder.decode(
      bytes.subarray(offset + 46, offset + 46 + nameLen),
    );
    entries.push({ name, method, compressedSize, localHeaderOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

async function inflateRaw(data: Uint8Array): Promise<Uint8Array> {
  if (typeof DecompressionStream === "undefined") {
    throw new Error("DecompressionStream is not available in this environment");
  }
  const stream = new Blob([data as BlobPart])
    .stream()
    .pipeThrough(new DecompressionStream("deflate-raw"));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

async function extractEntry(
  bytes: Uint8Array,
  entry: ZipEntry,
): Promise<Uint8Array> {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const off = entry.localHeaderOffset;
  if (dv.getUint32(off, true) !== 0x04034b50) {
    throw new Error("bad zip local file header");
  }
  const nameLen = dv.getUint16(off + 26, true);
  const extraLen = dv.getUint16(off + 28, true);
  const start = off + 30 + nameLen + extraLen;
  const compressed = bytes.subarray(start, start + entry.compressedSize);
  if (entry.method === 0) return compressed;
  if (entry.method === 8) return inflateRaw(compressed);
  throw new Error(`unsupported zip compression method ${entry.method}`);
}

/** Decodes one IEEE-754 half-precision float. */
function halfToFloat(h: number): number {
  const sign = h & 0x8000 ? -1 : 1;
  const exp = (h & 0x7c00) >> 10;
  const frac = h & 0x03ff;
  if (exp === 0) return sign * Math.pow(2, -14) * (frac / 1024);
  if (exp === 0x1f) return frac ? NaN : sign * Infinity;
  return sign * Math.pow(2, exp - 15) * (1 + frac / 1024);
}

interface NpyHeader {
  descr: string;
  fortranOrder: boolean;
  shape: number[];
  dataOffset: number;
}

function parseNpyHeader(bytes: Uint8Array): NpyHeader {
  if (
    bytes.length < 10 ||
    bytes[0] !== 0x93 ||
    bytes[1] !== 0x4e ||
    bytes[2] !== 0x55 ||
    bytes[3] !== 0x4d ||
    bytes[4] !== 0x50 ||
    bytes[5] !== 0x59
  ) {
    throw new Error("not an npy member (bad magic)");
  }
  const major = bytes[6];
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let headerLen: number;
  let offset: number;
  if (major === 1) {
    headerLen = dv.getUint16(8, true);
    offset = 10;
  } else {
    headerLen = dv.getUint32(8, true);
    offset = 12;
  }
  const header = new TextDecoder().decode(
    bytes.subarray(offset, offset + headerLen),
  );
  const descr = /['"]descr['"]\s*:\s*['"]([^'"]+)['"]/.exec(header)?.[1];
  const fortran =
    /['"]fortran_order['"]\s*:\s*(True|False)/.exec(header)?.[1] === "True";
  const shapeMatch = /['"]shape['"]\s*:\s*\(([^)]*)\)/.exec(header);
  if (!descr || !shapeMatch) throw new Error("bad npy header");
  const shape = shapeMatch[1]
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .map((s) => parseInt(s, 10));
  return {
    descr,
    fortranOrder: fortran,
    shape,
    dataOffset: offset + headerLen,
  };
}

function product(shape: number[]): number {
  return shape.reduce((a, b) => a * b, 1);
}

function parseNpyTensor(bytes: Uint8Array): NpzTensor {
  const header = parseNpyHeader(bytes);
  if (header.fortranOrder)
    throw new Error("fortran-order npy members are not supported");
  const count = product(header.shape);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const out = new Float32Array(count);
  const base = header.dataOffset;
  if (header.descr === "<f2") {
    for (let i = 0; i < count; i++)
      out[i] = halfToFloat(dv.getUint16(base + i * 2, true));
  } else if (
    header.descr === "<f4" ||
    header.descr === "=f4" ||
    header.descr === "<f8"
  ) {
    const size = header.descr === "<f8" ? 8 : 4;
    for (let i = 0; i < count; i++) {
      out[i] =
        size === 8
          ? dv.getFloat64(base + i * 8, true)
          : dv.getFloat32(base + i * 4, true);
    }
  } else if (header.descr === "|u1" || header.descr === "u1") {
    for (let i = 0; i < count; i++) out[i] = bytes[base + i];
  } else {
    throw new Error(`unsupported npy dtype ${header.descr}`);
  }
  return { data: out, shape: header.shape };
}

/** Decodes a <U<n> (UCS-4) npy member into a JS string. */
function parseNpyString(bytes: Uint8Array): string {
  const header = parseNpyHeader(bytes);
  const m = /^[<|]U(\d+)$/.exec(header.descr);
  if (!m) {
    throw new Error(`expected a unicode npy member, got ${header.descr}`);
  }
  // Each element holds <n> UCS-4 code points; a 0-d array has one element.
  const count = product(header.shape) * parseInt(m[1], 10);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let out = "";
  for (let i = 0; i < count; i++) {
    out += String.fromCodePoint(dv.getUint32(header.dataOffset + i * 4, true));
  }
  return out.replace(/\0+$/, "");
}

/**
 * Parses a Shengji-Bot .npz model file. The `meta` member (a JSON string) is
 * parsed into `meta`; every other member is converted to float32 tensors.
 */
export async function parseNpz(bytes: Uint8Array): Promise<NpzModel> {
  const entries = readZipEntries(bytes);
  const tensors: Record<string, NpzTensor> = {};
  let meta: Record<string, unknown> | null = null;
  for (const entry of entries) {
    const name = entry.name.replace(/\.npy$/, "");
    const data = await extractEntry(bytes, entry);
    if (name === "meta") {
      meta = JSON.parse(parseNpyString(data)) as Record<string, unknown>;
    } else {
      tensors[name] = parseNpyTensor(data);
    }
  }
  if (meta === null) throw new Error("npz file has no meta member");
  return { meta, tensors };
}
