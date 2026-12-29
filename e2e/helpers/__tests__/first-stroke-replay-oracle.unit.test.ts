import { describe, expect, it } from 'vitest';
import {
  assertFirstAcceptedReplayExact,
  assertOnlyRoundStrokeChanged,
  firstAcceptedReplayDifference,
  firstDifferenceOutsideRoundStroke,
} from '../first-stroke-replay-oracle';

describe('first accepted stroke replay oracle', () => {
  it('accepts a byte-identical replay', () => {
    const accepted = Uint8Array.from({ length: 64 }, (_, byte) => byte * 3);

    expect(firstAcceptedReplayDifference(accepted, new Uint8Array(accepted))).toBeNull();
    expect(() => assertFirstAcceptedReplayExact(accepted, new Uint8Array(accepted), 'redo')).not.toThrow();
  });

  it('rejects a visibly wrong multi-pixel brush-core replay without a tolerance', () => {
    const accepted = Uint8Array.from({ length: 64 }, (_, byte) => byte * 3);
    const replayed = new Uint8Array(accepted);
    for (const pixel of [5, 9, 13]) replayed[pixel * 4 + 1] = replayed[pixel * 4 + 1]! ^ 0xff;

    expect(firstAcceptedReplayDifference(accepted, replayed)).toEqual({
      byte: 21,
      pixel: 5,
      channel: 1,
      accepted: accepted[21],
      replayed: replayed[21],
    });
    expect(() => assertFirstAcceptedReplayExact(accepted, replayed, 'intentional wrong replay')).toThrow(
      /pixel 5, channel 1/
    );
  });

  it('rejects a different raster length', () => {
    const accepted = Uint8Array.from([1, 2, 3, 4]);

    expect(firstAcceptedReplayDifference(accepted, Uint8Array.from([1, 2, 3]))).toEqual({
      byte: 3,
      pixel: 0,
      channel: 3,
      accepted: 4,
      replayed: undefined,
    });
  });

  it('allows only pixels within a round stroke, not square corners or a row beyond brush reach', () => {
    const width = 480;
    const height = 480;
    const source = new Uint8Array(width * height * 4);
    const stroke = { width, height, fromX: 60, fromY: 120, toX: 420, toY: 120, lineWidth: 10 };
    const onStroke = source.slice();
    onStroke[(120 * width + 240) * 4] = 1;
    expect(firstDifferenceOutsideRoundStroke(source, onStroke, stroke)).toBeNull();

    const outsideAtRow128 = source.slice();
    outsideAtRow128[(128 * width + 240) * 4] = 1;
    expect(firstDifferenceOutsideRoundStroke(source, outsideAtRow128, stroke)).toMatchObject({
      pixel: 128 * width + 240,
      channel: 0,
      accepted: 0,
      replayed: 1,
    });

    const squareEndpointCorner = source.slice();
    squareEndpointCorner[(112 * width + 55) * 4] = 1;
    expect(() => assertOnlyRoundStrokeChanged(source, squareEndpointCorner, stroke, 'stroke footprint')).toThrow(
      /unexpected change outside the round stroke/
    );
  });

  it('refuses mismatched raster dimensions and invalid brush geometry', () => {
    const stroke = { width: 3, height: 2, fromX: 0, fromY: 0, toX: 2, toY: 0, lineWidth: 1 };
    expect(() => firstDifferenceOutsideRoundStroke(new Uint8Array(24), new Uint8Array(20), stroke)).toThrow(
      /RGBA byte lengths must match/
    );
    expect(() => firstDifferenceOutsideRoundStroke(new Uint8Array(20), new Uint8Array(20), stroke)).toThrow(
      /RGBA byte lengths must match/
    );
    expect(() =>
      firstDifferenceOutsideRoundStroke(new Uint8Array(24), new Uint8Array(24), { ...stroke, lineWidth: 0 })
    ).toThrow(/positive integer dimensions/);
  });
});
