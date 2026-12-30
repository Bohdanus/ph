# Compositor specification errata (PEWORK-208)

This is the pre-implementation PH-36-S01 review of the original
**text 13.txt, sections 2, 3 and 9** (compositor/export specification, 8 December 2026,
source identified in King PEWORK-208). The baseline is public main
`e7b807763d511d04e928848936e716cc226c714e`. The PEWORK-159
[registry](../../src/util/blend-mode-registry.ts) fixes 27 layer-mode identities and
standard colour functions. It is an input to this errata, not evidence that an advanced mode
is admitted. PEWORK-1208's separate crosswalk owns renderer-capability/PSD vocabulary.

The [fixture data](../../src/util/__tests__/compositor-errata.vectors.json) has three kinds
of evidence: literal W3C reference results, computations of the proposal's equations, and
pending native acquisition. All numbers are normalized straight colour components unless
identified as premultiplied. The standard vectors are within [0, 1] in one declared
transfer domain. They make no claim about HDR, Adobe colour management or native Fill physics.

Run the fixture and the existing registry test from a task worktree:

```sh
npx vitest run src/util/__tests__/compositor-errata.test.ts src/util/__tests__/blend-mode-registry.test.ts
```

## Mathematical dispositions

| Finding                     | Evidence and correction                                                                                                                                                                                                                                                                                                                                             | Disposition / consumer                                                                                                                                                                                                         |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1. Dodge/Burn endpoints     | At Full Fill, proposal Dodge(0,1)=1 and Burn(1,0)=0. [W3C Dodge and Burn](https://www.w3.org/TR/2024/CRD-compositing-1-20240321/#blendingcolordodge) give 0 and 1 respectively. The epsilon shortcuts also turn near-endpoint Dodge(0.000001,0.999995)=0.2 into 1 and Burn(0.999999,0.000005)=0.8 into 0.                                                           | Standard registry already uses the specified endpoint order. Keep it for SDR standard blending. PE118 must qualify separate Fill and HDR paths before admission.                                                               |
| 2. Hard Mix full Fill       | The actual numerator at f=1 is b+2s−1. With the proposal's epsilon denominator, values just above zero ramp rather than step: b=.50005, s=.25 produces .5. The prose threshold b+s≥1 instead predicts 0.                                                                                                                                                            | Both candidate rules remain hypotheses. PE118 needs native full-Fill results to choose the boundary and rounding.                                                                                                              |
| 3. Hard Mix zero Fill       | Substituting f=0 reduces the expression to clamp(b−.5); b=.2/.5/.8 gives 0/0/.3. The four-Fill fixture rows reproduce the defect.                                                                                                                                                                                                                                   | Reject this proposal as an implementation oracle. PE118 needs measured intermediate and zero-Fill behavior; retain the registry's null formula.                                                                                |
| 4. Component luma           | [W3C nonseparable modes](https://www.w3.org/TR/2024/CRD-compositing-1-20240321/#blendingnonseparable) use coefficients (.3,.59,.11). For b=(.3,.4,.6), Lum=.392; s=(.65,.45,.25) gives .488. Rec.709 gives .39318 and .47808 respectively, while Rec.601 gives .3929 and .487. Colour, Hue, Saturation and Luminosity vectors exercise all three channels.          | Keep W3C weights for existing standard registry; native matching and any proposed Oklch/HDR variant need independent qualification under PE118/159.                                                                            |
| 5. Composition and contrast | With t=.3, ab=.5, b=.2, s=.8 and Multiply=.16, the premultiplied output is .214 and alpha .65. The two forms of [W3C source-over plus blending](https://www.w3.org/TR/2024/CRD-compositing-1-20240321/#generalformula) agree in this same domain. Overlay/Hard Light role reversal and Soft Light both polynomial and square-root branches have literal goldens.    | Standard math verified. Preserve existing legacy encoded Canvas behavior. PE118/627 still need actual domain, conversion and replay parity before new renderer admission.                                                      |
| 6. Extended sRGB transfer   | At positive toe .0031308, the linear side evaluates to .040449936 and the power-side limit is .04044990748269014; their difference is about 2.85e-8. Slopes 12.92 and 12.703077419335063 differ by about 1.68%. At 1, the value and derivative match the extended tangent (slope .4395833333333333). The odd extension mirrors these properties at negative values. | Correct the C1 claim to tangent-matched at ±1 only. Rounded constants are not even strictly continuous at the toe. Keep existing color policy. PE120/627 must account for the difference and explicitly qualify any extension. |
| 7. Difference and TSL       | The proposed acceptance equates 100% Opacity/40% Fill and 40% Opacity/100% Fill for every standard mode. Opaque b=.6 s=.8 gives .44 using conventional post-blend coverage .4, while the proposed TSL-off intrinsic formula gives .28 at Fill .4.                                                                                                                   | Qualify TSL (Transparency Shapes Layer) explicitly. Do not treat either result as native. The list also needs native evidence for Pin Light vs Difference; PE118/159 retain existing classification during research.           |
| 8. Mode count               | Section 2's numeric list is 0–27 inclusive, with 0 for group Pass Through and 27 layer modes. Registry contains 27 distinct layer modes; group isolation is separate in topology.                                                                                                                                                                                   | Keep existing registry and topology identity. PE159/1208 cover exact ID and PSD mapping.                                                                                                                                       |
| 9. Layer-node fields        | See field mapping below. Existing v1/v1.1 topology deliberately records only a qualified subset.                                                                                                                                                                                                                                                                    | PE114/118/120/123/627 gate each missing capability; PE104's additive bands do not by themselves admit a topology node.                                                                                                         |

The full-Fill equations above are math controls from the proposal and standard, not Photoshop
goldens. The original proposal also describes source-neutralization at Fill 0 generally,
but a channel-level identity is insufficient on a partially transparent backdrop. For an
ordinary raster with ab=.5, as=.5, b=.4, s=.8, and a hypothetical intrinsic B=b, the
proposed outer t=.5 gives premultiplied .4 and alpha .75; the original is .2 and .5.
Against transparent black, the same source contributes .4 and alpha .5. The omitted Fill
factor changes geometry/alpha even if the intrinsic colour equation is neutral. The seven
other proposed Special 8 formulas can be neutral in the opaque SDR case, but that does not
prove neutral compositing. PE118/123 should define the Fill-0 raster case independently of
style, clipping and knockout behavior. The proposed HDR Burn formula also returns 1 for
b=2 at f=0, despite its HDR preservation claim. These are additional algebraic controls
in the fixture, independent of any deployed defect.

## Node contract mapping

See [topology types](../../src/engine/compositor/topology/types.ts),
[ADR 0006](../adr/0006-layer-topology-and-isolated-groups.md) and
[ADR 0007](../adr/0007-clipping-and-pass-through.md).

| Original section 2 fields                         | Current recording boundary / next owner                                                                                                                                                                                                                                 |
| ------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| layerId, kind raster/group, visibility, children  | PE114 records leaf/group with stable IDs, parent and order; leaf content references size and revision. Adjustment kind is PE117; frequency-band group is PE104 + a new topology integration decision under PE114; smart-filter host is PE1331/1332 + PE114 integration. |
| opacity, fillOpacity, blendMode                   | PE114 v1 records opacity and fill (group fill must be 1); v1 evaluator draws source-over only. PE118 and PE1208 own advanced admission. Existing flat/durable Canvas paths multiply opacity by fill. Separate source-neutralization remains unadmitted.                 |
| blendColorSpace                                   | PE118/627 and PE94 domain policy. No new topology transfer flag or implicit encoded-to-linear conversion.                                                                                                                                                               |
| clippedToBelow                                    | PE116 v1.1 clipping.                                                                                                                                                                                                                                                    |
| knockout, blendTransparencyShapesLayer            | PE123 and PE118, respectively. Neither is represented in v1/v1.1.                                                                                                                                                                                                       |
| rasterMaskLayerId, vectorMaskLayerId, maskDensity | PE114/94 existing revisioned mask reference and soft-mask integration; PE103/1329 own selection/mask editing and vector-mask lifecycle. Density and independently linked raster/vector identities need a versioned owner decision.                                      |
| blendIf                                           | PE120 requires verified split/unsplit ramp and domain behavior.                                                                                                                                                                                                         |

Do not add unsupported fields to the schema, reinterpret persisted modes or enable delayed
features solely because their enum/registry entries exist. Allocation and topology qualification
remain with PE627, and admission for other layer types or styles belongs to their existing
contracts.

## Native acquisition (pending)

Record the exact Photoshop build, OS, RGB color settings (including Blend RGB Colors Using
Gamma), document profile, bit depth and layer/export settings. Use a single 8-bit RGB document
with an assigned sRGB profile and two ordinary, fully opaque raster layers. Build two rows
of uniform grayscale swatches using the listed integer pairs in `nativeCapture.hardMixGray8BitPairs`.
The first value in each pair is the lower layer and the second is the upper layer. Use
wide rectangles (e.g. 16 × 16) with no antialiasing and sample their centers. Export an
untouched lower-layer control and verify decoded values under the same lossless PNG export.
Retain input swatches, layer settings and every output separately.

- Hard Mix: run the fill percentages in the fixture at Opacity 100%; run Opacity at the
  same values with Fill 100%; start each capture from unchanged layers. Store measured
  RGBA/bit depth for each swatch. Repeat around the threshold with +1/−1 source code
  values. The native gray 8-bit codes intentionally approximate the mathematical floats;
  compare against the **actual normalized code values**, never substitute exact decimal
  inputs or mistake different quantization for an equation error. For the proposed 1e-4
  transition width, 8-bit code spacing is too coarse. Repeat in 16-bit RGB with source
  near .25 and sweep backdrop around .5 in single decoded-code steps spanning both sides
  of b+2s=1 and b+2s=1.0001. Record the actual quantization and decoded values. If the
  build cannot resolve the width, the step-versus-ramp distinction remains unqualified.
- Dodge/Burn: include 0/255 and 255/0, and near-extreme pairs, with Opacity fixed at 100%;
  repeat in qualified 16-bit RGB to distinguish narrow endpoint bands. Record emitted
  decoded code values rather than assuming a float mapping from the displayed Adobe
  percentages. Include 16-bit control exports. Capture Fill and Opacity independently.
- For Difference, Pin Light, and the other candidate special modes, repeat the Fill/Opacity
  matrix with TSL on and off if available. Include asymmetric RGB, a 50%-covered backdrop,
  a translucent source, and transparent backdrop; disable layer effects, clipping and
  knockout for the base-raster comparison. Test those additional capabilities separately.
- For nonseparable modes use the asymmetric RGB vectors, quantized at the captured bit
  depth, and a clipping case such as source saturated red and a high-luminance neutral
  backdrop. Preserve its RGB triple, not only a brightness similarity measure. Keep
  Soft Light and role-swapped Overlay/Hard Light controls with the same profile.
- For each export store the measured RGBA, the actual input decoded values and the
  complete profile/bit-depth/TSL/Fill/Opacity settings. A separate HDR and transfer-domain
  capture is required before admitting extended values. Missing or unsupported native
  settings must be recorded; an arithmetic fixture cannot substitute for them.

No native measurements are available in this checkout or in the PE159 evidence.
The reference capture is intentionally pending; the mathematical errata can be reviewed
and shared now without activating any renderer or changing previously recorded operations.
