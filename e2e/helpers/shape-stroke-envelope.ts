import { drawShape, setShapeCtx, shape, shapeGeometryBounds, type ShapeToolArgs } from '../../src/tools/shape.ts';

const shapeStrokeCases: { name: string; args: Partial<ShapeToolArgs> }[] = [
  { name: 'fractional butt line', args: { figure: 'line', lineCap: 'butt', lineWidth: 0.5 } },
  { name: 'dashed round line', args: { figure: 'line', lineCap: 'round', lineDash: [7, 3], lineWidth: 7.5 } },
  { name: 'square-cap diagonal', args: { figure: 'line', lineCap: 'square', lineWidth: 20 } },
  { name: 'rounded filled rectangle', args: { figure: 'rectangle', cornerRadius: 19, hasFill: true } },
  { name: 'ellipse', args: { figure: 'oval', hasFill: true } },
  { name: 'miter triangle', args: { figure: 'triangle', lineWidth: 12 } },
  { name: 'miter polygon', args: { figure: 'polygon', sides: 7, lineWidth: 12 } },
  { name: 'acute miter star', args: { figure: 'star', sides: 5, starRatio: 18, lineWidth: 12 } },
];

/** Bounded processor-only diagnostic; no app store, document or gesture is mounted. */
export function probeShapeStrokeEnvelope() {
  const geometry = { start: { x: 32.25, y: 46.75 }, end: { x: -13.5, y: 9.25 } };
  const origin = -100;
  const size = 240;
  const results = [];
  for (const { name, args: overrides } of shapeStrokeCases) {
    for (const scale of [1, 2]) {
      const args: ShapeToolArgs = {
        toolName: 'shape',
        figure: 'line',
        alpha: 0.65,
        color: '#b02040',
        backgroundColor: '#3080c0',
        lineWidth: 7.5,
        ...overrides,
        ...geometry,
      };
      const bounds = shapeGeometryBounds(geometry, args.lineWidth, args);
      const ref = new OffscreenCanvas(size * scale, size * scale);
      try {
        const refCtx = ref.getContext('2d')!;
        refCtx.setTransform(scale, 0, 0, scale, -origin * scale, -origin * scale);
        setShapeCtx(refCtx, args);
        drawShape(refCtx, args);
        const [bitmap] = shape({ size: bounds, backingScale: scale })({
          ...args,
          start: { x: geometry.start.x - bounds.x, y: geometry.start.y - bounds.y },
          end: { x: geometry.end.x - bounds.x, y: geometry.end.y - bounds.y },
        });
        if (!(bitmap instanceof OffscreenCanvas)) throw new Error('shape processor must return a canvas');
        // The processor's canvas size with the original coordinates, so only one of the two can differ from each side.
        const translated = new OffscreenCanvas(bitmap.width, bitmap.height);
        try {
          const translatedCtx = translated.getContext('2d')!;
          translatedCtx.setTransform(scale, 0, 0, scale, -bounds.x * scale, -bounds.y * scale);
          setShapeCtx(translatedCtx, args);
          drawShape(translatedCtx, args);
          const moved = translatedCtx.getImageData(0, 0, translated.width, translated.height).data;
          // localDrift: rebasing the coordinates. cropDrift: the smaller canvas.
          let localDrift = 0;
          let cropDrift = 0;
          const refData = refCtx.getImageData(0, 0, ref.width, ref.height).data;
          const actual = bitmap.getContext('2d')!.getImageData(0, 0, bitmap.width, bitmap.height).data;
          const left = (bounds.x - origin) * scale;
          const top = (bounds.y - origin) * scale;
          let referenceInk = 0;
          let outsideInk = 0;
          let edgeInk = 0;
          let mismatchedBytes = 0;
          // What kind of difference the bytes are: coverage appearing or vanishing, against a shade of the same edge.
          let supportLost = 0;
          let supportGained = 0;
          let maxChannelDelta = 0;
          // Colour values are unreliable where a pixel is nearly transparent; opacity says how visible a change is.
          let maxAlphaDelta = 0;
          for (let y = 0; y < ref.height; y++) {
            for (let x = 0; x < ref.width; x++) {
              const refIndex = (y * ref.width + x) * 4;
              const ink = refData[refIndex + 3] !== 0;
              if (ink) {
                referenceInk++;
                if (x === 0 || y === 0 || x === ref.width - 1 || y === ref.height - 1) edgeInk++;
              }
              if (x < left || x >= left + bitmap.width || y < top || y >= top + bitmap.height) {
                if (ink) outsideInk++;
                continue;
              }
              const actualIndex = ((y - top) * bitmap.width + x - left) * 4;
              if (ink && actual[actualIndex + 3] === 0) supportLost++;
              if (!ink && actual[actualIndex + 3] !== 0) supportGained++;
              maxAlphaDelta = Math.max(maxAlphaDelta, Math.abs(actual[actualIndex + 3] - refData[refIndex + 3]));
              for (let channel = 0; channel < 4; channel++) {
                const delta = Math.abs(actual[actualIndex + channel] - refData[refIndex + channel]);
                if (delta) mismatchedBytes++;
                maxChannelDelta = Math.max(maxChannelDelta, delta);
                const movedByte = moved[actualIndex + channel];
                if (actual[actualIndex + channel] !== movedByte) localDrift++;
                if (refData[refIndex + channel] !== movedByte) cropDrift++;
              }
            }
          }
          results.push({
            name,
            scale,
            referenceInk,
            outsideInk,
            edgeInk,
            mismatchedBytes,
            supportLost,
            supportGained,
            maxChannelDelta,
            maxAlphaDelta,
            localDrift,
            cropDrift,
            fitsReference:
              left >= 0 && top >= 0 && left + bitmap.width <= ref.width && top + bitmap.height <= ref.height,
            correctSize: bitmap.width === bounds.width * scale && bitmap.height === bounds.height * scale,
          });
        } finally {
          translated.width = translated.height = 0;
          bitmap.width = bitmap.height = 0;
        }
      } finally {
        ref.width = ref.height = 0;
      }
    }
  }
  return results;
}
