/**
 * Reading a `.cube` file safely, and giving its LUT an identity (PH-05, PEWORK-93: the pure
 * part). No canvas, no history, no UI; nothing calls this yet.
 *
 * WHY THIS EXISTS. `parseCubeLut` takes text that is already decoded. For a file picked by a user
 * that means the whole file has been read into a string, split into one string per line, and only
 * then asked how big the lattice is. A hostile or mislabelled file (a 2-point LUT that is 200 MB,
 * a file of NUL bytes, UTF-16 text) costs its full size before any bound applies. `readCubeFile`
 * applies every bound it can to the BYTES, before decoding, and only then hands text to the
 * validated parser, whose math is untouched.
 *
 * What is checked before any decode:
 *  - empty, or longer than `maxBytes` (default `MAX_CUBE_FILE_BYTES`);
 *  - a NUL byte or a UTF-16 byte order mark (not a `.cube` text file);
 *  - `LUT_3D_SIZE` declared in the first `HEADER_SCAN_BYTES` bytes (a possibly cut-off last line of
 *    that window is ignored, so a size is never misread from half a number) and inside
 *    `MIN_LUT3D_SIZE..MAX_LUT3D_SIZE`; `LUT_1D_SIZE` is refused here;
 *  - the byte length is plausible for the lattice that was declared: at least `size^3` rows of the
 *    shortest possible row, at most the header allowance plus `size^3` rows of `MAX_ROW_BYTES`.
 *    A file that claims 17 points and is 60 MB is refused without being decoded.
 * Then the text is decoded as strict UTF-8 (a UTF-8 byte order mark is dropped) and parsed. Header
 * comments longer than `HEADER_SCAN_BYTES`, or more than that much comment text anywhere, are
 * refused; real files carry a line or two.
 *
 * IDENTITY. `lutContentId` is `sha256:` + SHA-256 of a canonical byte form: the magic "PHLT", a
 * u16 schema version, a u16 lattice size, the six domain numbers as little-endian doubles, then the
 * `size^3 * 3` table values as little-endian float32, red varying fastest. It describes the LUT's
 * NUMBERS only. The title, comments, line endings and how a number was written ("0.5", "5e-1") do
 * not change it, and -0 is the same as 0; one differing float32 changes it, as does any change of
 * size, domain or channel order. How a LUT is applied (transfer function, alpha, 8-bit rounding)
 * is a property of the operation that uses it, not of the LUT, and is not part of this id. The
 * magic differs from the raster tile content ids, so the two cannot collide.
 */
import { CubeLutParseError, type Lut3D, MAX_LUT3D_SIZE, MIN_LUT3D_SIZE, parseCubeLut } from './lut3d';
import { Sha256, toHex } from './sha256';

export type CubeFileErrorCode = 'empty' | 'too-large' | 'not-text' | 'no-size' | 'bad-size' | 'size-mismatch';

/** A file refused before it was parsed. Problems inside the text are `CubeLutParseError`. */
export class CubeFileError extends Error {
  readonly code: CubeFileErrorCode;
  constructor(code: CubeFileErrorCode, message: string) {
    super(message);
    this.name = 'CubeFileError';
    this.code = code;
  }
}

/** Largest file read at all: 100 MiB, about the text of one 129-point LUT at 48 bytes a row. */
export const MAX_CUBE_FILE_BYTES = 100 * 1024 * 1024;
/** The declared size must appear in this many leading bytes, and this much is allowed for header text. */
export const HEADER_SCAN_BYTES = 64 * 1024;
/** A data row longer than this is not a plausible `.cube` row (three 17-digit numbers and a CRLF fit). */
export const MAX_ROW_BYTES = 80;
/** The shortest possible data row, "0 0 0" and one separator. */
const MIN_ROW_BYTES = 6;

export type CubeFileLimits = Readonly<{ maxBytes?: number }>;

export type CubeFile = Readonly<{ lut: Lut3D; id: string }>;

const hasUtf16Bom = (bytes: Uint8Array): boolean =>
  bytes.length >= 2 && ((bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff));

/**
 * The lattice size the file declares in its leading bytes, validated. Throws a `CubeFileError`, except
 * that `LUT_1D_SIZE` raises the parser's own `CubeLutParseError`, exactly as `parseCubeLut` would.
 */
function declaredSize(bytes: Uint8Array): number {
  const windowEnd = Math.min(bytes.length, HEADER_SCAN_BYTES);
  const truncated = bytes.length > HEADER_SCAN_BYTES;
  const lines = new TextDecoder().decode(bytes.subarray(0, windowEnd)).split(/\r\n|\r|\n/);
  // The last line of a cut-off window may be half a line, and half a number is a wrong number. It is
  // whole only if the byte just past the window ends it.
  const lineEndsAtWindow = truncated && (bytes[windowEnd] === 0x0a || bytes[windowEnd] === 0x0d);
  if (truncated && !lineEndsAtWindow) lines.pop();
  for (const raw of lines) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const tokens = line.split(/\s+/);
    const keyword = tokens[0]!.toUpperCase();
    if (keyword === 'LUT_1D_SIZE') throw new CubeLutParseError('1D LUTs are not supported');
    if (keyword === 'LUT_3D_SIZE') {
      const size = Number(tokens[1]);
      if (!Number.isInteger(size) || size < MIN_LUT3D_SIZE || size > MAX_LUT3D_SIZE) {
        throw new CubeFileError(
          'bad-size',
          `LUT_3D_SIZE must be an integer from ${MIN_LUT3D_SIZE} to ${MAX_LUT3D_SIZE}`
        );
      }
      return size;
    }
    if (/^[-+.\d]/.test(keyword)) break; // data rows with no size before them
  }
  throw new CubeFileError('no-size', `no LUT_3D_SIZE in the first ${HEADER_SCAN_BYTES} bytes`);
}

/**
 * Reads a `.cube` file's bytes into a LUT and its content id. Throws `CubeFileError` for a file
 * refused before parsing and `CubeLutParseError` for text the parser rejects. Pass a smaller
 * `maxBytes` to tighten the cap; it cannot be raised above `MAX_CUBE_FILE_BYTES`.
 */
export function readCubeFile(bytes: Uint8Array, limits: CubeFileLimits = {}): CubeFile {
  const maxBytes = Math.min(limits.maxBytes ?? MAX_CUBE_FILE_BYTES, MAX_CUBE_FILE_BYTES);
  if (bytes.length === 0) throw new CubeFileError('empty', 'the file is empty');
  if (bytes.length > maxBytes) {
    throw new CubeFileError('too-large', `${bytes.length} bytes is over the ${maxBytes} byte limit`);
  }
  if (hasUtf16Bom(bytes) || bytes.indexOf(0) !== -1) {
    throw new CubeFileError(
      'not-text',
      'the file has a NUL byte or a UTF-16 byte order mark, so it is not a .cube text file'
    );
  }

  const size = declaredSize(bytes);
  const rows = size * size * size;
  const least = rows * MIN_ROW_BYTES - 1;
  const most = Math.min(HEADER_SCAN_BYTES + rows * MAX_ROW_BYTES, MAX_CUBE_FILE_BYTES);
  if (bytes.length < least) {
    throw new CubeFileError(
      'size-mismatch',
      `${bytes.length} bytes cannot hold the ${rows} rows of a ${size}-point LUT`
    );
  }
  if (bytes.length > most) {
    throw new CubeFileError(
      'size-mismatch',
      `${bytes.length} bytes is too long for a ${size}-point LUT (at most ${most})`
    );
  }

  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    throw new CubeFileError('not-text', 'the file is not valid UTF-8');
  }
  const lut = parseCubeLut(text);
  return { lut, id: lutContentId(lut) };
}

const CHUNK_FLOATS = 16384;

/**
 * The domain is two tuples of exactly three finite numbers with max above min on every channel, the
 * contract `parseCubeLut` enforces. It is checked tuple by tuple BEFORE the six numbers are laid out in
 * the header: flattened, a min of two and a max of four numbers would hash as a legal domain. A domain whose
 * max - min overflows to Infinity is accepted, as `parseCubeLut` accepts it. Returns the six validated
 * numbers (min then max), read once by index, so the header hashes exactly what was checked.
 */
function assertDomainTuples(domainMin: unknown, domainMax: unknown): number[] {
  const copy = (tuple: unknown): number[] | null => {
    if (tuple === null || typeof tuple !== 'object' || (tuple as { length?: unknown }).length !== 3) return null;
    // Indexed, not iterated: a hole in a sparse array is a missing number, not an undefined one to skip.
    // Each index is read exactly once, into the copy that is then validated and hashed.
    const out: unknown[] = [];
    for (let i = 0; i < 3; i++) out.push((tuple as ArrayLike<unknown>)[i]);
    // Number.isFinite does not coerce, so a string, null or hole is refused with NaN and Infinity.
    return out.every((value) => Number.isFinite(value)) ? (out as number[]) : null;
  };
  const min = copy(domainMin);
  const max = copy(domainMax);
  if (min === null || max === null) {
    throw new RangeError('LUT domain must be two tuples of exactly three finite numbers');
  }
  const values = [...min, ...max];
  for (let axis = 0; axis < 3; axis++) {
    if (!(values[3 + axis]! > values[axis]!)) {
      throw new RangeError('LUT domain max must be greater than min on every channel');
    }
  }
  return values;
}

/** `sha256:` + SHA-256 of the canonical byte form described at the top of this file. */
export function lutContentId(lut: Lut3D): string {
  const { size, domainMin, domainMax, data } = lut;
  if (!Number.isInteger(size) || size < MIN_LUT3D_SIZE || size > MAX_LUT3D_SIZE) {
    throw new RangeError(`LUT size must be an integer from ${MIN_LUT3D_SIZE} to ${MAX_LUT3D_SIZE}`);
  }
  if (data.length !== size * size * size * 3) throw new RangeError('LUT data length does not match its size');
  const domain = assertDomainTuples(domainMin, domainMax);

  const header = new Uint8Array(56);
  const view = new DataView(header.buffer);
  header.set([0x50, 0x48, 0x4c, 0x54], 0); // "PHLT"
  view.setUint16(4, 1, true);
  view.setUint16(6, size, true);
  domain.forEach((value, i) => {
    view.setFloat64(8 + i * 8, value === 0 ? 0 : value, true); // -0 is 0
  });

  const hasher = new Sha256().update(header);
  const chunk = new Uint8Array(CHUNK_FLOATS * 4);
  const chunkView = new DataView(chunk.buffer);
  for (let start = 0; start < data.length; start += CHUNK_FLOATS) {
    const count = Math.min(CHUNK_FLOATS, data.length - start);
    for (let i = 0; i < count; i++) {
      const value = data[start + i]!;
      if (!Number.isFinite(value)) throw new RangeError('LUT data must be finite');
      chunkView.setFloat32(i * 4, value === 0 ? 0 : value, true);
    }
    hasher.update(chunk.subarray(0, count * 4));
  }
  return `sha256:${toHex(hasher.digest())}`;
}
