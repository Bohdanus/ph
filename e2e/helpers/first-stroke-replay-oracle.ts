export type FirstDifference = Readonly<{
  byte: number;
  pixel: number;
  channel: number;
  accepted: number | undefined;
  replayed: number | undefined;
}>;

export type RoundStrokeFootprint = Readonly<{
  width: number;
  height: number;
  fromX: number;
  fromY: number;
  toX: number;
  toY: number;
  lineWidth: number;
}>;

/** Returns the first exact byte mismatch between the accepted canvas and a history replay. */
export function firstAcceptedReplayDifference(accepted: Uint8Array, replayed: Uint8Array): FirstDifference | null {
  const commonLength = Math.min(accepted.length, replayed.length);
  for (let byte = 0; byte < commonLength; byte += 1) {
    if (accepted[byte] !== replayed[byte]) {
      return {
        byte,
        pixel: Math.floor(byte / 4),
        channel: byte % 4,
        accepted: accepted[byte],
        replayed: replayed[byte],
      };
    }
  }
  if (accepted.length !== replayed.length) {
    return {
      byte: commonLength,
      pixel: Math.floor(commonLength / 4),
      channel: commonLength % 4,
      accepted: accepted[commonLength],
      replayed: replayed[commonLength],
    };
  }
  return null;
}

/**
 * Returns the first changed RGBA byte outside the conservative pixel coverage of a round-capped stroke.
 * Pixel centers within the brush radius plus half a pixel diagonal are included, covering antialiasing at
 * the round edge while excluding square-corner space around the stroke.
 */
export function firstDifferenceOutsideRoundStroke(
  source: Uint8Array,
  edited: Uint8Array,
  stroke: RoundStrokeFootprint
): FirstDifference | null {
  const expectedLength = stroke.width * stroke.height * 4;
  if (
    !Number.isInteger(stroke.width) ||
    !Number.isInteger(stroke.height) ||
    stroke.width <= 0 ||
    stroke.height <= 0 ||
    !Number.isFinite(stroke.fromX) ||
    !Number.isFinite(stroke.fromY) ||
    !Number.isFinite(stroke.toX) ||
    !Number.isFinite(stroke.toY) ||
    !Number.isFinite(stroke.lineWidth) ||
    stroke.lineWidth <= 0
  ) {
    throw new Error('round stroke footprint must have positive integer dimensions and finite coordinates and width');
  }
  if (source.length !== expectedLength || edited.length !== expectedLength) {
    throw new Error(
      `round stroke RGBA byte lengths must match ${stroke.width}x${stroke.height} (${expectedLength} bytes); ` +
        `received ${source.length}/${edited.length}`
    );
  }

  const deltaX = stroke.toX - stroke.fromX;
  const deltaY = stroke.toY - stroke.fromY;
  const segmentLengthSquared = deltaX * deltaX + deltaY * deltaY;
  const coveredRadius = stroke.lineWidth / 2 + Math.SQRT1_2;
  const coveredRadiusSquared = coveredRadius * coveredRadius;
  for (let y = 0; y < stroke.height; y += 1) {
    for (let x = 0; x < stroke.width; x += 1) {
      const pixelX = x + 0.5;
      const pixelY = y + 0.5;
      const projection =
        segmentLengthSquared === 0
          ? 0
          : Math.max(
              0,
              Math.min(1, ((pixelX - stroke.fromX) * deltaX + (pixelY - stroke.fromY) * deltaY) / segmentLengthSquared)
            );
      const nearestX = stroke.fromX + projection * deltaX;
      const nearestY = stroke.fromY + projection * deltaY;
      const distanceX = pixelX - nearestX;
      const distanceY = pixelY - nearestY;
      if (distanceX * distanceX + distanceY * distanceY <= coveredRadiusSquared) continue;

      const pixel = y * stroke.width + x;
      const firstByte = pixel * 4;
      for (let channel = 0; channel < 4; channel += 1) {
        const byte = firstByte + channel;
        if (source[byte] !== edited[byte]) {
          return {
            byte,
            pixel,
            channel,
            accepted: source[byte],
            replayed: edited[byte],
          };
        }
      }
    }
  }
  return null;
}

/** Fails with the first differing byte; a same-browser replay has no pixel tolerance. */
export function assertFirstAcceptedReplayExact(accepted: Uint8Array, replayed: Uint8Array, description: string): void {
  const difference = firstAcceptedReplayDifference(accepted, replayed);
  if (!difference) return;
  throw new Error(
    `${description}: accepted/replayed rasters differ at pixel ${difference.pixel}, channel ${difference.channel} ` +
      `(byte ${difference.byte}; accepted ${String(difference.accepted)}, replayed ${String(difference.replayed)}; ` +
      `lengths ${accepted.length}/${replayed.length})`
  );
}

/** Requires all changed bytes to remain inside the round brush's conservative pixel coverage. */
export function assertOnlyRoundStrokeChanged(
  source: Uint8Array,
  edited: Uint8Array,
  stroke: RoundStrokeFootprint,
  description: string
): void {
  const difference = firstDifferenceOutsideRoundStroke(source, edited, stroke);
  if (!difference) return;
  throw new Error(
    `${description}: unexpected change outside the round stroke at pixel ${difference.pixel}, channel ${difference.channel} ` +
      `(byte ${difference.byte}; source ${String(difference.accepted)}, edited ${String(difference.replayed)})`
  );
}
