export type GifBlock =
  | { kind: 'graphic-control'; packed: number; delay: number; transparentIndex: number }
  | { kind: 'application'; label: string }
  | {
      kind: 'image';
      left: number;
      top: number;
      width: number;
      height: number;
      packed: number;
      codeSize: number;
      lzw: number[];
    }
  | { kind: 'unknown-extension'; label: number };

export type Gif = {
  signature: string;
  width: number;
  height: number;
  packed: number;
  backgroundIndex: number;
  aspectRatio: number;
  globalColorTable: number[][];
  blocks: GifBlock[];
  trailer: number;
};

function u16(bytes: Uint8Array, offset: number) {
  return bytes[offset] | (bytes[offset + 1] << 8);
}

/**
 * Minimal GIF89a reader. gifenc only encodes, so the only way to assert on the produced
 * bytes is to walk the container: header, logical screen descriptor, global colour table,
 * extension blocks, image descriptor and trailer.
 */
export function parseGif(bytes: Uint8Array): Gif {
  const signature = String.fromCharCode(...bytes.subarray(0, 6));
  const packed = bytes[10];
  const tableEntries = 2 ** ((packed & 0x07) + 1);
  const globalColorTable: number[][] = [];
  let cursor = 13;
  if (packed & 0x80) {
    for (let index = 0; index < tableEntries; index++) {
      globalColorTable.push([bytes[cursor], bytes[cursor + 1], bytes[cursor + 2]]);
      cursor += 3;
    }
  }

  const blocks: GifBlock[] = [];
  let trailer = -1;
  while (cursor < bytes.length) {
    const marker = bytes[cursor];
    if (marker === 0x3b) {
      trailer = marker;
      break;
    }
    if (marker === 0x21) {
      const label = bytes[cursor + 1];
      if (label === 0xf9) {
        blocks.push({
          kind: 'graphic-control',
          packed: bytes[cursor + 3],
          delay: u16(bytes, cursor + 4),
          transparentIndex: bytes[cursor + 6],
        });
        cursor += 8;
        continue;
      }
      if (label === 0xff) {
        blocks.push({ kind: 'application', label: String.fromCharCode(...bytes.subarray(cursor + 3, cursor + 14)) });
      } else {
        blocks.push({ kind: 'unknown-extension', label });
      }
      cursor += 2;
      while (bytes[cursor] !== 0) cursor += bytes[cursor] + 1;
      cursor += 1;
      continue;
    }
    if (marker === 0x2c) {
      const imagePacked = bytes[cursor + 9];
      let code = cursor + 10;
      if (imagePacked & 0x80) code += 3 * 2 ** ((imagePacked & 0x07) + 1);
      // The palette indexes themselves are LZW-compressed behind the initial code size
      // byte, so the sub-blocks are collected here and decoded by `decodeIndices`.
      const lzw: number[] = [];
      let scan = code + 1;
      while (bytes[scan] !== 0) {
        const size = bytes[scan];
        for (let offset = 1; offset <= size; offset += 1) lzw.push(bytes[scan + offset]);
        scan += size + 1;
      }
      blocks.push({
        kind: 'image',
        left: u16(bytes, cursor + 1),
        top: u16(bytes, cursor + 3),
        width: u16(bytes, cursor + 5),
        height: u16(bytes, cursor + 7),
        packed: imagePacked,
        codeSize: bytes[code],
        lzw,
      });
      cursor = scan + 1;
      continue;
    }
    throw new Error(`Unexpected GIF block marker 0x${marker.toString(16)} at ${cursor}`);
  }

  return {
    signature,
    width: u16(bytes, 6),
    height: u16(bytes, 8),
    packed,
    backgroundIndex: bytes[11],
    aspectRatio: bytes[12],
    globalColorTable,
    blocks,
    trailer,
  };
}

/**
 * GIF LZW decoder, matched to the encoder in `gifenc/src/lzwEncode.js`: codes are packed
 * least-significant-bit first, the dictionary starts with `1 << codeSize` literal entries
 * and grows by one entry per emitted code until it reaches the next code-width boundary.
 * Decoding is what makes the palette indices themselves assertable — the container alone
 * only proves which entry was *declared* transparent, not which one the pixels use.
 */
export function decodeIndices(image: Extract<GifBlock, { kind: 'image' }>): number[] {
  const minCodeSize = image.codeSize;
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  let codeSize = minCodeSize + 1;
  let next = clear + 2;
  let dictionary: (number[] | undefined)[] = [];
  const reset = () => {
    dictionary = new Array(clear + 2);
    for (let literal = 0; literal < clear; literal += 1) dictionary[literal] = [literal];
    codeSize = minCodeSize + 1;
    next = clear + 2;
  };
  reset();

  const indices: number[] = [];
  let previous: number[] | null = null;
  let bit = 0;
  for (;;) {
    let code = 0;
    for (let order = 0; order < codeSize; order += 1, bit += 1) {
      code |= (((image.lzw[bit >> 3] ?? 0) >> (bit & 7)) & 1) << order;
    }
    if (code === end) return indices;
    if (code === clear) {
      reset();
      previous = null;
      continue;
    }
    let entry = dictionary[code];
    if (!entry) {
      if (!previous || code !== next) throw new Error(`Unexpected LZW code ${code}`);
      entry = [...previous, previous[0]];
    }
    for (const value of entry) indices.push(value);
    if (previous) {
      dictionary[next] = [...previous, entry[0]];
      next += 1;
      if (next === 1 << codeSize && codeSize < 12) codeSize += 1;
    }
    previous = entry;
  }
}

export function graphicControl(gif: Gif) {
  return gif.blocks.find((block) => block.kind === 'graphic-control') as Extract<GifBlock, { kind: 'graphic-control' }>;
}

export function imageBlock(gif: Gif) {
  return gif.blocks.find((block) => block.kind === 'image') as Extract<GifBlock, { kind: 'image' }>;
}
