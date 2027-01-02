# Fade arithmetic (PEWORK-249, slice 249a)

Status: the pure pixel function exists and is tested. Nothing calls it. This is the arithmetic behind
`Edit > Fade`, written so that the history owner, the dialog and Last Filter can import it later without
this slice having touched them.

Code: `src/filters/fade.ts`. Tests: `src/filters/__tests__/fade.test.ts`.

## The arithmetic

All pixel buffers are straight-alpha RGBA8 of one size.

- `P0`: the whole layer before the filter. `F`: the whole layer after it, no selection applied.
- `k`: optional per-pixel coverage (0..255) of the **original** apply; absent means 255 everywhere.
- `o`: opacity, an integer percent 0..100. `kf = floor((o * 255 + 50) / 100)`: 0, 64, 128, 191, 255 for
  0, 25, 50, 75, 100.

Per pixel:

1. `B`: each colour channel is the shared registry's per-channel function (`src/util/blend-mode-registry.ts`)
   of `(P0 / 255, F / 255)`, rounded to a byte (below). `B`'s alpha is `F`'s alpha.
2. `fadedFull = replaceByCoverage(P0, B, kf)`, the masked replacement of `filter-contract.ts`, with a constant `kf`.
3. `result = replaceByCoverage(P0, fadedFull, k)`; with no `k` that is `fadedFull`.

The function reads only its arguments, never mutates them, and uses `+ - * /`, comparisons and `Math.floor`
itself. The registry adds `Math.min`, `Math.max`, `Math.abs` and one `Math.sqrt` (Soft Light), all exact or
correctly rounded by IEEE 754. `FADE_ALGORITHM_VERSION` is 1; any change to the arithmetic bumps it.

So a pixel outside the selection is `P0`; partial coverage behaves as in the filter; `o = 0` is `P0` byte for
byte, hidden colour under transparent pixels included; and `o = 100` in Normal is `replaceByCoverage(P0, F, k)`,
the bytes the filter committed. The tests check all three on random buffers for every enabled mode and every
opacity, and the two-step composition against an independent BigInt transcription of the primitive.

### Rounding of B

`B` is the only new rounding. It is `floor(x * 255 + 0.5 + 1e-9)` on the registry's double result `x`, clamped
to 0..255. The `1e-9` matters: Color Burn, Color Dodge and Divide produce values that are exactly `k + 1/2`
(Divide of 7 by 70 is 25.5) and the registry's doubles land a hair below the half in 12 to 38 per cent of
those, so a bare `floor(x * 255 + 0.5)` rounds them down and would change with the order of operations in the
registry's formula. With the guard all 65 536 byte pairs of all 14 enabled modes equal an exact-rational
half-up reference in every channel (checked in the test). Doubles carry about `1e-13` of noise here, and no
value in that exhaustive check that is not a tie lies within `1e-9` below a half, so the guard moves only ties.

## Modes

`FADE_MODES` lists all 27 registry modes in the registry order. Enabled (14): Normal, Darken, Multiply, Color
Burn, Lighten, Screen, Color Dodge, Overlay, Soft Light, Hard Light, Difference, Exclusion, Subtract, Divide.
These are Normal plus the separable modes the registry has a formula for.

| Disabled                                                                  | Reason held in `disabledReason`                                           |
| ------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Dissolve                                                                  | needs a pixel position and a seed, which Fade does not have in this slice |
| Darker Color, Lighter Color                                               | non-separable, and the registry has not compared them with Photoshop      |
| Linear Burn, Linear Dodge, Vivid Light, Linear Light, Pin Light, Hard Mix | the registry defines no formula yet                                       |
| Hue, Saturation, Color, Luminosity                                        | non-separable; their luminosity weights are neither changed nor verified  |

`fadePixels` refuses a disabled mode with a `FadeError` (`disabled-mode`) whose message carries the reason.
Other codes: `bad-options`, `bad-opacity`, `unknown-mode`, `bad-pixels` (not a `Uint8ClampedArray`, or a length
not a multiple of 4), `size-mismatch`, `bad-coverage` (not a byte array with one byte per pixel).

## Not built

No dialog, no history entry or replay, no Last Filter, no menu item, no shortcut, no registry entry, no change
to `useHistory`, `useLayer`, the filter stack, the filter registry or the dialog hooks. The mode list has no
Adobe confirmation: which modes Photoshop's Fade offers, their order and their labels were not researched. There
is no pixel-count guard and no GPU form.

The steps run over bands of 16,384 pixels (PEWORK-2317). Besides the result there is one scratch band for `B`,
one band of the constant `kf`, and the bands that `replaceByCoverage` returns, made anew for each band, so no
array but the result grows with the image.

## Undecided

- **Transparent backdrop.** The registry's colour functions ignore alpha, so where `P0` is transparent its stored
  colour (often 0,0,0 from a canvas) is the backdrop: Multiply of a blur halo against a transparent pixel gives a
  black halo. The W3C-style alternative weights the blended colour by the backdrop alpha, `(1 - ab) * Cs + ab *
B(Cb, Cs)`, which keeps `F`'s colour over nothing. It is not applied; algorithm 1 pins the literal reading in a
  test, so changing it is a deliberate version bump.
- **Subtract and Divide** are enabled because they pass the registry's tests, but the registry says their
  formulas (and Divide's zero-divisor rule) were never compared with Photoshop.
- **Open errata.** A search of the repository for `PEWORK-208` found nothing, so no mode is disabled for it. If
  a mode has an erratum on the board, add it to `DISABLED_REASONS` in `fade.ts`.
- Whether a later history entry stores `FADE_ALGORITHM_VERSION` with the opacity, mode and mask is the history
  owner's call; this slice only makes the number available.
