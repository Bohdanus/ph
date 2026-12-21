import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import gifenc from 'gifenc';

const { GIFEncoder } = gifenc;

const width = 64;
const height = 64;
const palette = [
  [0, 0, 0], // transparent index in frame one
  [255, 0, 0],
  [0, 0, 255],
  [0, 255, 0],
  [255, 255, 0],
  [0, 255, 255],
  [255, 0, 255],
];

const transparentFirstFramePixels = new Set(['5,7', '42,11', '23,51', '55,38']);
const firstFrame = new Uint8Array(width * height);
const secondFrame = new Uint8Array(width * height);
for (let y = 0; y < height; y += 1) {
  for (let x = 0; x < width; x += 1) {
    const offset = y * width + x;
    const quadrant = (x < width / 2 ? 0 : 1) + (y < height / 2 ? 0 : 2);
    firstFrame[offset] = transparentFirstFramePixels.has(`${x},${y}`) ? 0 : quadrant + 1;
    secondFrame[offset] = (Math.floor(x / 8) + Math.floor(y / 8)) % 2 === 0 ? 5 : 6;
  }
}

const encoder = GIFEncoder();
// Keep frame one visible long enough for a real app import to snapshot it before the
// deliberately different second frame. The editor's current HTMLImageElement import
// behavior is a static first-frame raster, not an animation timeline.
encoder.writeFrame(firstFrame, width, height, {
  palette,
  transparent: true,
  transparentIndex: 0,
  delay: 60_000,
  repeat: -1,
});
encoder.writeFrame(secondFrame, width, height, {
  delay: 100,
});
encoder.finish();

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = path.join(path.dirname(fileURLToPath(import.meta.url)), 'transparent-two-frame.gif');
  const bytes = encoder.bytes();
  await writeFile(target, bytes);
  process.stdout.write(`wrote ${target} (${bytes.length} bytes, ${width}x${height}, two frames)\n`);
}
