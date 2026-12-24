import { Inflate } from 'pako';

const MAX_CHUNK_BYTES = 64 * 1024;

/**
 * Inflates one ZIP-compressed 8-bit PSD channel to its raw samples, one byte per pixel. The codec
 * inflates the whole stream whatever its size; this stops within one output chunk of the size the
 * channel's rectangle allows, and refuses a stream that does not fill it exactly.
 *
 * `predicted` marks ZIP with prediction, where each byte is the difference from the one before it in its row.
 */
export function inflatePsdChannel(stream: Uint8Array, width: number, height: number, predicted: boolean): Uint8Array {
  const samples = new Uint8Array(width * height);
  const inflater = new Inflate({ chunkSize: Math.max(1, Math.min(MAX_CHUNK_BYTES, samples.length)) });
  let written = 0;
  inflater.onData = (chunk) => {
    if (chunk.length > samples.length - written) throw new Error('PSD ZIP channel inflates past its declared size');
    samples.set(chunk as Uint8Array, written);
    written += chunk.length;
  };
  if (!inflater.push(stream, true) || inflater.err !== 0 || !inflater.ended) {
    throw new Error(`Invalid PSD ZIP channel data${inflater.msg ? `: ${inflater.msg}` : ''}`);
  }
  if (written !== samples.length) throw new Error('PSD ZIP channel does not fill its declared size');
  if (predicted) {
    for (let row = 0; row < samples.length; row += width) {
      for (let i = row + 1; i < row + width; i++) samples[i] += samples[i - 1];
    }
  }
  return samples;
}
