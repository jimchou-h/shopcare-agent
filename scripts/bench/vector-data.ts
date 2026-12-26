import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat } from 'node:fs/promises';
import { endianness } from 'node:os';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export const VECTOR_DATA_VERSION = 1;
const ROW_BYTES_PER_COMPONENT = Float32Array.BYTES_PER_ELEMENT;
const ROW_ID_WIDTH = 7;
const CHUNK_BYTES = 4 * 1024 * 1024;
const CHUNK_COMPONENTS = CHUNK_BYTES / ROW_BYTES_PER_COMPONENT;
const LITTLE_ENDIAN = endianness() === 'LE';

const GROUP_SEEDS = {
  readiness: 0x908d6719,
  first: 0x27d4eb2f,
  warmup: 0x165667b1,
  tuning: 0x85ebca77,
  holdout: 0xc2b2ae3d
} as const;

export type VectorQueryGroup = keyof typeof GROUP_SEEDS;

export interface VectorRow {
  readonly id: string;
  readonly vector: Float32Array;
}

export interface VectorDataOptions {
  readonly size: number;
  readonly dimension: number;
  readonly seed: number;
}

export interface VectorData extends VectorDataOptions {
  readonly fingerprint: string;
  /** 行连续排列。返回的向量和视图均只能读取，否则将不再符合对应指纹。 */
  readonly values: Float32Array;
  rowId(index: number): string;
  rowVector(index: number): Float32Array;
  hasRowId(id: string): boolean;
  rows(): Iterable<VectorRow>;
  queries(group: VectorQueryGroup, count: number): VectorRow[];
}

/** v1 固定整数生成器。在 JavaScript 的 32 位运算中保留跨运行的种子语义。 */
function signedRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);
    return ((value ^ (value >>> 14)) >>> 0) / 0x80000000 - 1;
  };
}

function validateOptions({ size, dimension, seed }: VectorDataOptions): void {
  if (!Number.isInteger(size) || size < 6 || size > 1_000_000) {
    throw new Error('vector_data_size: expected 6 through 1000000 rows');
  }
  if (!Number.isInteger(dimension) || dimension < 3 || dimension > 1024) {
    throw new Error('vector_data_dimension: expected 3 through 1024 components');
  }
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new Error('vector_data_seed: expected an unsigned 32-bit seed');
  }
}

function centersFor({ size, dimension, seed }: VectorDataOptions): Float64Array[] {
  const random = signedRandom(seed ^ 0x9e3779b9);
  const count = Math.max(1, Math.min(256, Math.ceil(Math.sqrt(size))));
  return Array.from({ length: count }, () => {
    const center = new Float64Array(dimension);
    // 其余各维承载簇信号，第一维为并列夹具预留独立方向。
    for (let component = 1; component < dimension; component += 1) {
      center[component] = random();
    }
    return center;
  });
}

function normalizedInto(source: Float64Array, target: Float32Array, offset = 0): void {
  let normSquared = 0;
  for (const value of source) normSquared += value * value;
  if (!Number.isFinite(normSquared) || normSquared === 0) {
    throw new Error('vector_data_norm: vector must have a finite positive norm');
  }
  const norm = Math.sqrt(normSquared);
  for (let component = 0; component < source.length; component += 1) {
    target[offset + component] = source[component]! / norm;
  }
}

function perturb(center: Float64Array, random: () => number, spread: number, target: Float64Array): void {
  target[0] = 0;
  for (let component = 1; component < center.length; component += 1) {
    target[component] = center[component]! + spread * random();
  }
}

function rowIdFor(index: number): string {
  return `vec-${String(index).padStart(ROW_ID_WIDTH, '0')}`;
}

export function isVectorRowId(id: string, size: number): boolean {
  if (id.length !== 4 + ROW_ID_WIDTH || !id.startsWith('vec-')) return false;
  const position = Number(id.slice(4));
  return Number.isInteger(position) && position >= 0 && position < size && rowIdFor(position) === id;
}

/** 将规范的 Float32 LE 序列化交给文件、实际 SDK 消费检查与精确参考。 */
export function vectorBytes(vector: Float32Array): Buffer {
  const view = Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);
  return LITTLE_ENDIAN ? view : Buffer.from(view).swap32();
}

function* binaryChunks(values: Float32Array): Iterable<Buffer> {
  for (let offset = 0; offset < values.length; offset += CHUNK_COMPONENTS) {
    yield vectorBytes(values.subarray(offset, offset + CHUNK_COMPONENTS));
  }
}

function fingerprintValues(values: Float32Array): string {
  const hash = createHash('sha256');
  for (const bytes of binaryChunks(values)) hash.update(bytes);
  return hash.digest('hex');
}

function validateStoredVectors(values: Float32Array, dimension: number): void {
  for (let start = 0; start < values.length; start += dimension) {
    let normSquared = 0;
    for (let component = start; component < start + dimension; component += 1) {
      const value = values[component]!;
      normSquared += value * value;
    }
    if (!Number.isFinite(normSquared) || normSquared === 0) {
      throw new Error('vector_data_norm: file has an invalid vector');
    }
  }
}

export function fingerprintQueries(queries: readonly VectorRow[]): string {
  const hash = createHash('sha256');
  for (const query of queries) {
    hash.update(query.id).update('\0').update(vectorBytes(query.vector));
  }
  return hash.digest('hex');
}

/** 可按冻结计划单独再生成某组；执行器只在锁定候选后请求 holdout。 */
export function generateVectorQueries(options: VectorDataOptions, group: VectorQueryGroup, count: number): VectorRow[] {
  validateOptions(options);
  if (!Object.hasOwn(GROUP_SEEDS, group) || !Number.isInteger(count) || count < 0 || count > 1_000_000) {
    throw new Error('vector_query_plan: invalid query group or count');
  }
  const centers = centersFor(options);
  const random = signedRandom(options.seed ^ GROUP_SEEDS[group]);
  const scratch = new Float64Array(options.dimension);
  return Array.from({ length: count }, (_unused, position) => {
    const vector = new Float32Array(options.dimension);
    if (position === 0) {
      scratch[0] = 1;
      scratch[1] = 0;
      for (let component = 2; component < scratch.length; component += 1) {
        scratch[component] = 0.001 * random();
      }
    } else {
      const centerIndex = Math.floor(((random() + 1) / 2) * centers.length);
      const spread = 0.2 + (random() + 1) * 0.32;
      perturb(centers[centerIndex]!, random, spread, scratch);
    }
    normalizedInto(scratch, vector);
    return { id: `${group}-${String(position).padStart(ROW_ID_WIDTH, '0')}`, vector };
  });
}

function wrapData(options: VectorDataOptions, values: Float32Array, fingerprint: string): VectorData {
  const { size, dimension, seed } = options;
  function checkedOffset(index: number): number {
    if (!Number.isInteger(index) || index < 0 || index >= size) {
      throw new RangeError('vector_data_row: index is outside the corpus');
    }
    return index * dimension;
  }
  function rowVector(index: number): Float32Array {
    const offset = checkedOffset(index);
    return values.subarray(offset, offset + dimension);
  }
  return {
    size,
    dimension,
    seed,
    values,
    fingerprint,
    rowId(index) {
      checkedOffset(index);
      return rowIdFor(index);
    },
    rowVector,
    hasRowId: (id) => isVectorRowId(id, size),
    * rows() {
      for (let index = 0; index < size; index += 1) {
        yield { id: rowIdFor(index), vector: rowVector(index) };
      }
    },
    queries: (group, count) => generateVectorQueries(options, group, count)
  };
}

/** 冻结 v1 数据流：聚类、三档扰动及六条互不重复的显式第五名并列夹具。 */
export function createVectorData(options: VectorDataOptions): VectorData {
  validateOptions(options);
  const { size, dimension, seed } = options;
  const values = new Float32Array(size * dimension);
  const scratch = new Float64Array(dimension);
  const slopes = [0.1, 0.2, 0.3, 0.4, 0.5, -0.5];
  for (const [index, slope] of slopes.entries()) {
    scratch[0] = 1;
    scratch[1] = slope;
    normalizedInto(scratch, values, index * dimension);
  }
  const centers = centersFor(options);
  const random = signedRandom(seed ^ 0x94d049bb);
  for (let index = slopes.length; index < size; index += 1) {
    const band = index % 11;
    let spread = 0.42;
    if (band < 2) {
      spread = 0.06;
    } else if (band < 7) {
      spread = 0.23;
    }
    perturb(centers[(index - slopes.length) % centers.length]!, random, spread, scratch);
    normalizedInto(scratch, values, index * dimension);
  }
  return wrapData(options, values, fingerprintValues(values));
}

/** 向全新文件顺序写入原始向量，避免额外分配一个完整语料副本。 */
export async function writeVectorData(path: string, data: VectorData): Promise<void> {
  if (fingerprintValues(data.values) !== data.fingerprint) {
    throw new Error('vector_data_fingerprint: vectors changed before write');
  }
  await pipeline(Readable.from(binaryChunks(data.values)), createWriteStream(path, { flags: 'wx' }));
}

/** 读回固定条数、Float32 字节和摘要。稳定 ID 可由计划中的行范围独立恢复。 */
export async function readVectorData(path: string, expected: VectorDataOptions & { readonly fingerprint: string }): Promise<VectorData> {
  validateOptions(expected);
  const expectedBytes = expected.size * expected.dimension * ROW_BYTES_PER_COMPONENT;
  if ((await stat(path)).size !== expectedBytes) throw new Error('vector_data_size: file byte length differs from plan');
  const values = new Float32Array(expected.size * expected.dimension);
  const storage = Buffer.from(values.buffer);
  const hash = createHash('sha256');
  let written = 0;
  for await (const bytes of createReadStream(path, { highWaterMark: CHUNK_BYTES })) {
    if (!Buffer.isBuffer(bytes) || written + bytes.length > expectedBytes) {
      throw new Error('vector_data_size: file grew while reading');
    }
    hash.update(bytes);
    written += bytes.copy(storage, written);
  }
  if (written !== expectedBytes) throw new Error('vector_data_size: file changed while reading');
  const fingerprint = hash.digest('hex');
  if (fingerprint !== expected.fingerprint) throw new Error('vector_data_fingerprint: file differs from plan');
  if (!LITTLE_ENDIAN) storage.swap32();
  validateStoredVectors(values, expected.dimension);
  return wrapData(expected, values, fingerprint);
}
