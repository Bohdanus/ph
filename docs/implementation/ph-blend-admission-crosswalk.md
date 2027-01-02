# Blend mode admission crosswalk

The [registry](../../src/util/blend-mode-registry.ts) defines stable IDs and formula metadata. The [legacy layer vocabulary](../../src/contexts/layer-types.ts) contains Canvas operations. The [topology vocabulary](../../src/engine/compositor/topology/types.ts) records the same operations in versions 1 and 1.1. A recorded mode is not necessarily executable.

The [reference evaluator](../../src/engine/compositor/topology/evaluate.ts) admits source-over for contributing nodes and refuses other recorded modes with unsupported-blend-mode. Hidden nodes can be skipped. A visible leaf is subject to blend admission even when its opacity is zero. Modes outside the vocabulary fail [validation](../../src/engine/compositor/topology/validate.ts). Version 1.1 adds clipping and pass-through group behavior without expanding pixel blends. Pass-through is a group behavior, and such groups record source-over for their own blend mode. It is absent from the pixel registry.

| Registry ID / label               | PSD key / name         | Canvas / legacy   | Topology v1 / v1.1 | Evaluator | Formula   | Fill     | Evidence              |
| --------------------------------- | ---------------------- | ----------------- | ------------------ | --------- | --------- | -------- | --------------------- |
| normal / Normal                   | `norm` / normal        | source-over / yes | yes                | yes       | available | standard | Canvas vocabulary     |
| dissolve / Dissolve               | `diss` / dissolve      | — / no            | no                 | no        | available | standard | Reference unverified  |
| darken / Darken                   | `dark` / darken        | darken / yes      | yes                | no        | available | standard | Canvas vocabulary     |
| multiply / Multiply               | `mul ` / multiply      | multiply / yes    | yes                | no        | available | standard | Canvas vocabulary     |
| color-burn / Color Burn           | `idiv` / color burn    | color-burn / yes  | yes                | no        | available | special  | Fill contract pending |
| linear-burn / Linear Burn         | `lbrn` / linear burn   | — / no            | no                 | no        | pending   | special  | Fill contract pending |
| darker-color / Darker Color       | `dkCl` / darker color  | — / no            | no                 | no        | available | standard | Reference unverified  |
| lighten / Lighten                 | `lite` / lighten       | lighten / yes     | yes                | no        | available | standard | Canvas vocabulary     |
| screen / Screen                   | `scrn` / screen        | screen / yes      | yes                | no        | available | standard | Canvas vocabulary     |
| color-dodge / Color Dodge         | `div ` / color dodge   | color-dodge / yes | yes                | no        | available | special  | Fill contract pending |
| linear-dodge / Linear Dodge (Add) | `lddg` / linear dodge  | — / no            | no                 | no        | pending   | special  | Fill contract pending |
| lighter-color / Lighter Color     | `lgCl` / lighter color | — / no            | no                 | no        | available | standard | Reference unverified  |
| overlay / Overlay                 | `over` / overlay       | overlay / yes     | yes                | no        | available | standard | Canvas vocabulary     |
| soft-light / Soft Light           | `sLit` / soft light    | soft-light / yes  | yes                | no        | available | standard | Canvas vocabulary     |
| hard-light / Hard Light           | `hLit` / hard light    | hard-light / yes  | yes                | no        | available | standard | Canvas vocabulary     |
| vivid-light / Vivid Light         | `vLit` / vivid light   | — / no            | no                 | no        | pending   | special  | Fill contract pending |
| linear-light / Linear Light       | `lLit` / linear light  | — / no            | no                 | no        | pending   | special  | Fill contract pending |
| pin-light / Pin Light             | `pLit` / pin light     | — / no            | no                 | no        | pending   | special  | Fill contract pending |
| hard-mix / Hard Mix               | `hMix` / hard mix      | — / no            | no                 | no        | pending   | special  | Fill contract pending |
| difference / Difference           | `diff` / difference    | difference / yes  | yes                | no        | available | standard | Canvas vocabulary     |
| exclusion / Exclusion             | `smud` / exclusion     | exclusion / yes   | yes                | no        | available | standard | Canvas vocabulary     |
| subtract / Subtract               | `fsub` / subtract      | — / no            | no                 | no        | available | standard | Reference unverified  |
| divide / Divide                   | `fdiv` / divide        | — / no            | no                 | no        | available | standard | Reference unverified  |
| hue / Hue                         | `hue ` / hue           | hue / yes         | yes                | no        | available | standard | Canvas vocabulary     |
| saturation / Saturation           | `sat ` / saturation    | saturation / yes  | yes                | no        | available | standard | Canvas vocabulary     |
| color / Color                     | `colr` / color         | color / yes       | yes                | no        | available | standard | Canvas vocabulary     |
| luminosity / Luminosity           | `lum ` / luminosity    | luminosity / yes  | yes                | no        | available | standard | Canvas vocabulary     |

## Evidence and integration

Normal maps to the Canvas operation source-over. The [PSD conversion](../../src/contexts/psd-utils.ts) imports through the legacy list, warns and uses source-over for unsupported input, and rejects unsupported export values. The [canvas renderer](../../src/contexts/layer-renderer.ts) and [durable compositor](../../src/contexts/durable-compositor.ts) assign the layer operation to globalCompositeOperation. Registry-only entries do not thereby become selectable, importable or renderable.

Formula availability describes a function in the registry. Canvas vocabulary evidence covers the existing operation mapping. PEWORK-159 formulas lack Photoshop reference comparison, and the registry explicitly leaves six Special 8 formulas pending. Color Burn and Color Dodge have functions and special Fill classification. The registry's formula alone does not establish special Fill parity. Keep unresolved reference behavior unadmitted until the owning work supplies evidence. PEWORK-208 owns mathematical errata. PEWORK-118, PEWORK-94 and PEWORK-627 should retain the versioned refusal boundary until an explicitly qualified evaluator and legacy parity tests exist.
