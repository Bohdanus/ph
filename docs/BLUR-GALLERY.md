# Blur Gallery (CPU reference)

Brief for `src/util/blur-gallery.ts` (PEWORK-195, PH-33-S08). Status: **reference implementation with unit
tests, not wired into the app** (no UI, store or filter-pipeline caller). Photoshop's Blur Gallery
algorithms are not published, so nothing here claims equivalence; behaviour is defined by the module and
`src/util/__tests__/blur-gallery.test.ts`. The existing blur helpers in `src/util` (`canvas-filter.ts`,
`studio-filters.ts`) wrap Canvas2D filters and have no per-pixel radius, so they are not reused.

## Contract

Pure functions over 8-bit straight-alpha RGBA (`{ width, height, data }`), no dependencies. Inputs are never
modified; every blur returns a new image. Pixel centres sit at integer coordinates.

| Export                                                                  | Job                                                                               |
| ----------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `fieldBlurRadiusField` / `irisBlurRadiusField` / `tiltShiftRadiusField` | Per-pixel radius field (Float32Array, px) for pins, an ellipse, or an angled band |
| `blurWithRadiusField(image, field, options)`                            | The shared disc gather over any radius field                                      |
| `fieldBlur`, `irisBlur`, `tiltShift`                                    | Field generator plus gather in one call                                           |
| `spinBlur(image, { cx, cy, angleDeg })`                                 | Average along the circular arc through each pixel                                 |
| `pathBlur(image, { points, length, influence })`                        | Average along the tangent of the nearest polyline segment                         |
| `highlightGain`, `srgb8ToLinear`, `linearToSrgb8`                       | Exposed so tests and tuning read the same functions                               |

Options: `colorSpace` (`'linear'` default, `'srgb'`), `highlight` (`{ amount, threshold }`), `protectSharp`
(default true; disc gather only).

## Decisions

- **Kernel is a hard disc, not a Gaussian**: taps are the integer offsets with `dx^2 + dy^2 <= r^2`, equal
  weight. R = 5 has 81 taps, so a lone white dot on black becomes a flat 81-pixel disc whose linear peak is
  1/81 of the input (sRGB 29 of 255; gamma-averaging would give 3). A constant image is invariant.
- **Working space** is scene-linear by default (sRGB decode, average, encode). `'srgb'` averages encoded
  values and is kept only as a comparison.
- **Highlight boost**: tap weight is multiplied by `1 + amount * smoothstep(threshold, 1, L)` of the tap's
  luminance `L` **in the working space**, and the result is the gain-weighted mean (boost before blur,
  restore after, in one pass). In `'linear'` (the default) `L` is scene-linear; with `colorSpace: 'srgb'` it is
  computed from the encoded values, so the same `threshold` starts the boost at a darker pixel (grey 140 is
  linear 0.26 and encoded 0.55: not boosted in linear mode, boosted at the default 0.5 in sRGB mode). Gain is monotonic in `L` and bounded to `[1, 1 + amount]`; `amount` clamps to 0..32. The result
  stays within the range of the inputs, so nothing clips. A pixel already clipped to white (`L = 1`) gets
  the maximum gain and cannot be boosted further. `amount = 0` is a plain blur.
- **Zero radius is an exact identity**: radii below 1 px contain only the centre tap, so the pixel is
  copied bit-exactly. In-focus regions (radius 0) are untouched, including their alpha and transparent RGB.
- **Foreground bleed** (`protectSharp`): a tap is skipped when its own radius does not reach the pixel being
  computed, so a sharp subject never contributes to a blurred neighbour (fixture: sharp red over blurred
  blue leaves the blue region's red channel at exactly 0; with the guard off it leaks). The radius field is
  the only depth proxy. A blurred pixel's colour reaches a sharper one only where that pixel itself has a radius
  of at least 1 px (below that it is copied), so where the radius jumps from under 1 px to a blur the edge stays hard from
  both sides, while radii that differ above 1 px still mix. With
  a uniform field the guard changes nothing. Spin and Path do not use it.
- **Alpha**: colour is alpha-weighted, alpha is the plain mean over in-image taps; taps outside the image
  are dropped and weights renormalised (no edge darkening). A neighbourhood with no opaque tap keeps its
  source RGB.
- **Field Blur** interpolates pin radii by inverse-distance weighting (power 2, exact at pins). **Iris**
  is radius 0 inside a rotatable ellipse with a smoothstep rise over `feather` (a fraction of the ellipse).
  **Tilt-Shift** is radius 0 in a band at `angleDeg`, with a smoothstep rise over `transition` px on both sides.
- **Angle convention**: y grows downwards and a positive `angleDeg` turns clockwise on screen. The Iris
  semi-axis `rx` and the Tilt-Shift band run along `(cos a, sin a)`; Spin Blur's `angleDeg` is the total arc swept
  through each pixel (centred on it, so `rho * angle / 2` px to each side, taps at equal arc spacing, 0 to 360).
  At 360 degrees the two ends of the arc meet at the antipodal point, which is sampled once, so the circle uses
  `2m` equal taps instead of `2m + 1`.

## Limits and cost

- Cost is O(pixels x R^2) for the disc gather. Radii clamp to 64 px; line and arc kernels use at most 129
  taps, so very long arcs are undersampled. Images over 32 Mpx throw `RangeError`.
- Memory: the output image plus, for Field, Iris and Tilt-Shift, two Float32Array radius fields alive at once
  (the generated field and the sanitised copy the gather makes of it): 8 bytes per pixel, 256 MB at the 32 Mpx
  cap. Spin and Path allocate nothing besides the output; no per-tap or per-row buffers.
- Indicative timing from one noisy run on a developer laptop (512 x 512 noise, single thread; not a
  benchmark): about 2 s/Mpx at R = 5, 8 s/Mpx at R = 15, 49 s/Mpx at R = 40. No pyramid or downscaled
  preview fallback exists; callers needing speed at large R must downscale first.
- Hard-disc discretisation means blur is monotonic in radius over doubling steps, not for every fractional
  step (a step edge's neighbour fraction dips slightly between some adjacent radii).
- Spin and Path taps use bilinear sampling; Path blur is straight per pixel and does not follow curvature.
  Polygonal apertures, depth/layer ordering beyond the radius guard, and a GPU path are not implemented.

## Field, Iris and Tilt-Shift qualification (PEWORK-1399)

Fixtures: `src/util/__tests__/blur-gallery-field-qualification.test.ts`. They record this reference's behaviour. **No
Photoshop capture has been made**, so every row below about Photoshop is what a secondary source says, not a
measurement. Adobe's own help page refused an automated fetch (HTTP 403, 2026-12-29) and was not read.

- [K] Julieanne Kost, [Tips for Working with Blur Gallery in Photoshop](https://jkost.com/blog/2017/06/tips-for-working-with-blur-gallery-in-photoshop-cc.html) (2017)
- [A] Ellen Anon, [Photoshop CS6 Blur Gallery Tutorial](https://www.dpreview.com/articles/4400242053/photoshop-cs6-blur-gallery-tutorial/2) (dpreview, 2012)

| Subject                 | Published                                                              | This reference                                                                                                                      | Gap              |
| ----------------------- | ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ---------------- |
| Field, between two pins | a linear gradient [A]                                                  | inverse-square weights: pins of 0 and 20 give 2 at the quarter point, not 5; far from both, their mean                              | differs; measure |
| Field, three or more    | each pin acts mostly in its own vicinity [A]                           | every pin weighs on every pixel, by inverse square distance                                                                         | unmeasured       |
| Field, a 0 pin          | protects that area [A]                                                 | only where the radius stays under 1 px (8 of the 41 px towards a 20 px pin)                                                         | likely differs   |
| Coincident, off-image   | not stated                                                             | the first pin wins at that pixel, so order matters; pins outside the image count                                                    | unmeasured       |
| Pin editing             | click to add, Delete to remove [A]                                     | an array argument                                                                                                                   | no UI            |
| Mask preview            | hold M; white blurred, black protected [K][A]                          | the radius field exists; nothing shows it                                                                                           | not built        |
| Iris shape              | rotate, resize, reshape towards a rounded rectangle [K][A]             | a rotated ellipse                                                                                                                   | no roundness     |
| Iris transition         | feather handles, one movable alone with Option/Alt [K][A]              | one `feather` fraction all round                                                                                                    | no asymmetry     |
| Tilt-Shift band         | lines move independently; Option/Alt moves the opposite one too [K][A] | one half-width and one transition, the same on both sides                                                                           | no asymmetry     |
| Distortion              | a slider (default 0%) with a symmetric option [K][A]                   | none                                                                                                                                | missing          |
| Combined blurs          | Tilt-Shift, Iris and Field make one mask [K]                           | one generator a call, no combiner                                                                                                   | missing          |
| Focus                   | a percentage, default 100 [K][A]                                       | the protected area is always fully sharp                                                                                            | missing          |
| Selection               | Selection Bleed sets how far blur feathers into it [K][A]              | no selection input                                                                                                                  | missing          |
| Bokeh, noise            | Light Bokeh, Bokeh Color, Light Range, a Noise panel [K][A]            | highlight `amount` and `threshold` only                                                                                             | partial          |
| Kernel, depth order     | not stated                                                             | a hard disc; the radius is the only depth proxy                                                                                     | needs capture    |
| Sharp against blurred   | not stated                                                             | no soft edge in either direction, between a radius under 1 px and a blur, also a Tilt-Shift band filled by the subject at radius 20 | likely visible   |

Captures still needed from a pinned Photoshop version: a dot and a step edge at radius 5 for each of the three;
pins of 0 and 20 at opposite ends, sampled at the quarter points; a red and blue boundary with each side blurred in
turn; a transparent layer with hidden colour; the mask preview; an active selection.
