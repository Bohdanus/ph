# PH-04: numerical contracts and fixture ledger

Reference contracts for raster and colour work. The code is `src/engine/contracts/color.ts`
and `src/engine/contracts/raster.ts`; this file records the decisions and what is still
open. It marks no algorithm implemented.

## Decisions

- **Meaning and storage are separate.** A `ColorDescriptor` says what numbers mean (primaries,
  transfer, premultiplication, zero-alpha policy). A `RasterDescriptor` says how they are held.
- **Working RGB is finite and unbounded in sign and magnitude; alpha is in [0, 1].** This is what
  `isValidWorkingSample` checks.
- **Legacy canvas bytes are display-encoded.** `assertTransferMatches` refuses to hand them to
  code that needs linear light; conversion must be explicit.
- **Unknown descriptor versions are rejected,** never read as version 1.
- **Assertion validates in place; parsing takes ownership.** `assertColorDescriptor` and
  `assertRasterDescriptor` narrow the caller's own object and copy nothing, so it can still
  change afterwards. `parseColorDescriptor` and `parseRasterDescriptor` return a deep-frozen copy
  of the known fields (nested `color` included) that later changes to the input cannot reach.
- **Exact storage and tolerance-based colour maths are different claims.** `roundTripsExactly`
  is for the first. Its half/single-float rows are checked exhaustively in the tests and the other
  rows are asserted by hand: 8-bit codes survive half
  float, 16-bit codes do not, so an identity uint16 ramp cannot rely on RGBA16F alone.

## Existing helpers and their input domains

Documented so a signed-content caller does not assume more than the helper promises.

| Helper                           | Domain it clips to                                                            |
| -------------------------------- | ----------------------------------------------------------------------------- |
| `src/util/lut3d.ts`              | lattice input clamped to [0, 1]; Float32 storage rejects overflow (PEWORK-81) |
| `src/util/pchip-curve.ts`        | knots clamped to [0, 1]; shaper covers a fixed stop range                     |
| `src/util/develop-color.ts`      | temperature clamped to its limits; matrices act on finite RGB                 |
| `src/util/highlight-recovery.ts` | confidence clamped to [0, 1]; non-finite samples count as 0                   |
| `src/util/lens-geometry.ts`      | resample clamps to the range of the four nearest texels                       |
| `src/util/tile-codec.ts`         | NaN to 0 and infinities to the largest finite half on canonicalise            |

Changing a clipping or negative-value policy inside any of these can change historical
rendering and needs PH-02 versioning first.

## LUT file import (PEWORK-93, the pure part)

`src/util/lut-import.ts` reads a `.cube` file from bytes before any text exists. It refuses an
empty file, one over a byte cap (100 MiB, lowerable per call, never raisable), NUL bytes, UTF-16
marks and invalid UTF-8, and it checks the byte length against the lattice the file declares in its
first 64 KiB (at least `6 * size^3 - 1` bytes, at most 64 KiB plus 80 bytes a row), all before the
whole file is decoded or split into lines. Only then does the unchanged `parseCubeLut` see text.
`lutContentId` names a LUT by its numbers alone (`sha256:` over `PHLT`, version, size, the domain as
doubles, the table as little-endian float32, with -0 as 0), so a title, comments, line endings or
number spelling do not change it and any changed number does.

Nothing calls it yet. Not done: transfer function, alpha and 8-bit policy for applying a LUT
(properties of the operation, not the LUT), a replay record that stores the id, the file picker,
Cancel and stale-result handling, undo/redo and export tests. Those need the history and replay
owner (PEWORK-89 part B) and a decision on where LUT content is kept so a replay can find it.

## Corrected obligations for future algorithms

Each stays a separate ticket until its quality oracle exists: noise-transform scaling, a
consistent weighted Poisson operator, full halo dependencies, anisotropic sampling footprint,
and non-exact half-float reconstruction.

## Not done

- No Float64-versus-Float32 policy table beyond the round-trip rule above.
- The portable reference pack named on the ticket is not in this repository; nothing here
  depends on it.
