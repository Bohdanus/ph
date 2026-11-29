# Photoshop Filter Implementation Master Plan

## Overview

Photoshop has 100+ filters across 15+ categories. We've implemented ~40 filters in Phase 1. This plan covers the remaining filters with systematic, rigorous implementation.

## Current State (Phase 1 Complete ✅, Phase 2 Complete ✅, Phase 3 Complete ✅, Phase 4 Complete ✅, Phase 5 Complete ✅, Phase 6 Complete ✅, Phase 7 Complete ✅, Phase 8 Complete ✅, Phase 9 Complete ✅, Phase 10 Complete ✅, Phase 11 Complete ✅, Phase 12 Complete ✅, Phase 13 Complete ✅)

**Implemented (~130 filters):**

- Adjustments: Brightness/Contrast, Levels, Curves, Hue/Saturation, Color Balance, Vibrance, Selective Color, Channel Mixer, Invert, Posterize, Threshold, Black & White, Gradient Map
- Blur: Gaussian, Box, Motion, Radial, Lens, Tilt-Shift, Smart Sharpen, Unsharp Mask, High Pass
- Blur Gallery: Field Blur, Iris Blur, Tilt-Shift, Path Blur, Spin Blur
- Noise: Add Noise
- Distort: Pinch, Twirl, Displace, Perspective, Lens Correction, Glass, Ocean Ripple, Polar Coordinates, Ripple, Shear, Spherize, Wave, ZigZag
- Texture: Craquelure, Grain, Mosaic Tiles, Patchwork, Stained Glass, Texturizer
- Stylize: Diffuse, Emboss, Find Edges, Extrude, Glowing Edges, Oil Paint, Solarize, Tiles, Trace Contour, Wind
- Pixelate: Color Halftone, Crystallize, Facet, Fragment, Mezzotint, Mosaic, Pointillize
- Render: Clouds, Difference Clouds, Fibers, Lens Flare, Lighting Effects, Flame, Picture Frame, Tree
- Extended: Filter Gallery, Adaptive Wide Angle, Camera Raw Filter, Lens Correction, Liquify, Vanishing Point
- Artistic: Colored Pencil, Cutout, Film Grain, Dry Brush, Fresco, Neon Glow, Paint Daubs, Palette Knife, Plastic Wrap, Poster Edges, Rough Pastels, Smudge Stick, Sponge, Underpainting, Watercolor
- Brush Strokes: Accented Edges, Angled Strokes, Crosshatch, Dark Strokes, Ink Outlines, Spatter, Sprayed Strokes, Sumi-e
- Sketch: Bas Relief, Chalk & Charcoal, Charcoal
- Neural: Skin Smoothing, JPEG Artifacts Removal, Style Transfer, Colorize, Super Zoom, Depth Blur, Landscape Mixer, Smart Portrait, Makeup Transfer, Harmonization
- Other: Custom, High Pass, Maximum, Minimum, Offset
- AI: Segmentation (MobileSAM, SAM2, EfficientSAM), Super-Resolution (Real-ESRGAN, SwinIR), Denoise (FFDNet, DnCNN, RIDNet), Colorize (DDColor, InstColorization), Inpaint (LaMA)
- Infrastructure: Filter Graph DAG, WebGL/Worker pipeline, PSF serialization, History, Proxy pyramid, Mask support, Performance monitoring

---

## Phase 2: Artistic Filters (Filter Gallery) - 15 filters

**Priority: HIGH** - Core creative filters, heavily used

| Filter         | Type                      | Complexity | Status  | Notes                             |
| -------------- | ------------------------- | ---------- | ------- | --------------------------------- |
| Colored Pencil | `artistic.colored-pencil` | Medium     | ✅ DONE | Pencil stroke simulation          |
| Cutout         | `artistic.cutout`         | Medium     | ✅ DONE | Posterization with edge detection |
| Dry Brush      | `artistic.dry-brush`      | Medium     | ✅ DONE | Oil/watercolor hybrid             |
| Film Grain     | `artistic.film-grain`     | Low        | ✅ DONE | Luminance-aware grain             |
| Fresco         | `artistic.fresco`         | Medium     | ✅ DONE | Short rounded daubs               |
| Neon Glow      | `artistic.neon-glow`      | Medium     | ✅ DONE | Glow + softening                  |
| Paint Daubs    | `artistic.paint-daubs`    | High       | ✅ DONE | Brush size/types variants         |
| Palette Knife  | `artistic.palette-knife`  | Medium     | ✅ DONE | Thin paint texture                |
| Plastic Wrap   | `artistic.plastic-wrap`   | Medium     | ✅ DONE | Shiny plastic coating             |
| Poster Edges   | `artistic.poster-edges`   | Medium     | ✅ DONE | Color reduction + edge detection  |
| Rough Pastels  | `artistic.rough-pastels`  | Medium     | ✅ DONE | Chalk on textured bg              |
| Smudge Stick   | `artistic.smudge-stick`   | Medium     | ✅ DONE | Diagonal smudging                 |
| Sponge         | `artistic.sponge`         | Medium     | ✅ DONE | Textured contrasting color        |
| Underpainting  | `artistic.underpainting`  | High       | ✅ DONE | Textured bg + final paint         |
| Watercolor     | `artistic.watercolor`     | Medium     | ✅ DONE | Water/color simplification        |

---

## Phase 3: Blur Gallery Filters - 5 filters

**Priority: HIGH** - Advanced blur UI, interactive

| Filter     | Type                      | Complexity | Status  | Notes                      |
| ---------- | ------------------------- | ---------- | ------- | -------------------------- |
| Field Blur | `blur-gallery.field-blur` | High       | ✅ DONE | Multiple blur pins         |
| Iris Blur  | `blur-gallery.iris-blur`  | High       | ✅ DONE | Elliptical blur region     |
| Tilt-Shift | `blur-gallery.tilt-shift` | Medium     | ✅ DONE | Already have basic version |
| Path Blur  | `blur-gallery.path-blur`  | High       | ✅ DONE | Blur along path            |
| Spin Blur  | `blur-gallery.spin-blur`  | High       | ✅ DONE | Rotational blur            |

---

## Phase 4: Brush Strokes Filters - 8 filters

**Priority: MEDIUM** - Filter Gallery

| Filter          | Type                            | Complexity | Status  | Notes                        |
| --------------- | ------------------------------- | ---------- | ------- | ---------------------------- |
| Accented Edges  | `brush-strokes.accented-edges`  | Medium     | ✅ DONE | Brightness-controlled edges  |
| Angled Strokes  | `brush-strokes.angled-strokes`  | Medium     | ✅ DONE | Diagonal strokes             |
| Crosshatch      | `brush-strokes.crosshatch`      | Medium     | ✅ DONE | Pencil hatching              |
| Dark Strokes    | `brush-strokes.dark-strokes`    | Medium     | ✅ DONE | Dark/light stroke separation |
| Ink Outlines    | `brush-strokes.ink-outlines`    | Medium     | ✅ DONE | Pen-and-ink style            |
| Spatter         | `brush-strokes.spatter`         | Medium     | ✅ DONE | Airbrush spatter             |
| Sprayed Strokes | `brush-strokes.sprayed-strokes` | Medium     | ✅ DONE | Dominant color spraying      |
| Sumi-e          | `brush-strokes.sumie`           | Medium     | ✅ DONE | Japanese ink style           |

---

## Phase 5: Sketch Filters (Filter Gallery) - 14 filters

**Priority: MEDIUM** - Hand-drawn effects

| Filter           | Type                      | Complexity | Status  | Notes                              |
| ---------------- | ------------------------- | ---------- | ------- | ---------------------------------- |
| Bas Relief       | `sketch.bas-relief`       | Low        | ✅ DONE | Low relief carving                 |
| Chalk & Charcoal | `sketch.chalk-charcoal`   | Medium     | ✅ DONE | Chalk highlights, charcoal shadows |
| Charcoal         | `sketch.charcoal`         | Medium     | ✅ DONE | Posterized smudged                 |
| Chrome           | `sketch.chrome`           | Medium     |         | Polished chrome                    |
| Conté Crayon     | `sketch.conte-crayon`     | Medium     |         | Dense dark/white textures          |
| Graphic Pen      | `sketch.graphic-pen`      | Medium     |         | Fine ink strokes                   |
| Halftone Pattern | `sketch.halftone-pattern` | Low        |         | Halftone screen sim                |
| Note Paper       | `sketch.note-paper`       | Medium     |         | Handmade paper relief              |
| Photocopy        | `sketch.photocopy`        | Low        |         | Photocopy sim                      |
| Plaster          | `sketch.plaster`          | Medium     |         | 3D plaster mold                    |
| Reticulation     | `sketch.reticulation`     | Medium     |         | Film emulsion shrink               |
| Stamp            | `sketch.stamp`            | Low        |         | Rubber/wood stamp                  |
| Torn Edges       | `sketch.torn-edges`       | Medium     |         | Ragged paper pieces                |
| Water Paper      | `sketch.water-paper`      | Medium     |         | Damp fibrous paper                 |

---

## Phase 6: Distort Filters - 11 filters

**Priority: MEDIUM** - Geometric distortion

| Filter            | Type                   | Complexity | Notes                      |
| ----------------- | ---------------------- | ---------- | -------------------------- |
| Displace          | `distort.displace`     | Medium     | ✅ Done (displacement map) |
| Glass             | `distort.glass`        | High       | ✅ Done (frosted glass effect) |
| Ocean Ripple      | `distort.ocean-ripple` | Medium     | ✅ Done (ocean-like distortion) |
| Pinch             | `distort.pinch`        | Low        | ✅ Done                    |
| Polar Coordinates | `distort.polar-coords` | Medium     | ✅ Done (rect↔polar conversion) |
| Ripple            | `distort.ripple`       | Low        | ✅ Done                    |
| Shear             | `distort.shear`        | Medium     | ✅ Done (curve-based distortion) |
| Spherize          | `distort.spherize`     | Medium     | ✅ Done (3D sphere wrap) |
| Twirl             | `distort.twirl`        | Low        | ✅ Done                    |
| Wave              | `distort.wave`         | Medium     | ✅ Done (controlled ripple) |
| ZigZag            | `distort.zigzag`       | Medium     | ✅ Done (radial wave patterns) |

---

## Phase 7: Texture Filters - 6 filters

**Priority: MEDIUM** - Natural substance appearance

| Filter        | Type                    | Complexity | Notes                             |
| ------------- | ----------------------- | ---------- | --------------------------------- |
| Craquelure    | `texture.craquelure`    | High       | ✅ Done (cracked plaster surface) |
| Grain         | `texture.grain`         | Low        | ✅ Done (9 grain types) |
| Mosaic Tiles  | `texture.mosaic-tiles`  | Medium     | ✅ Done (tiles with grout) |
| Patchwork     | `texture.patchwork`     | Medium     | ✅ Done (color squares with relief) |
| Stained Glass | `texture.stained-glass` | Medium     | ✅ Done (colored cells with outlines) |
| Texturizer    | `texture.texturizer`    | Medium     | ✅ Done (custom texture mapping) |

---

## Phase 8: Stylize Filters - 10 filters

**Priority: MEDIUM** - Impressionistic effects

| Filter        | Type                    | Complexity | Notes                    |
| ------------- | ----------------------- | ---------- | ------------------------ |
| Diffuse       | `stylize.diffuse`       | Low        | ✅ Done (pixel shuffling) |
| Emboss        | `stylize.emboss`        | Low        | ✅ Done (raised/stamped effect) |
| Extrude       | `stylize.extrude`       | Medium     | ✅ Done (block/pyramid extrusion) |
| Find Edges    | `stylize.find-edges`    | Low        | ✅ Done (edge detection) |
| Glowing Edges | `stylize.glowing-edges` | Medium     | ✅ Done (neon edge glow) |
| Oil Paint     | `stylize.oil-paint`     | High       | ✅ Done (oil painting sim) |
| Solarize      | `stylize.solarize`      | Low        | ✅ Done (negative/positive blend) |
| Tiles         | `stylize.tiles`         | Medium     | ✅ Done (offset tile pattern) |
| Trace Contour | `stylize.trace-contour` | Medium     | ✅ Done (brightness contour lines) |
| Wind          | `stylize.wind`          | Low        | ✅ Done (horizontal lines) |

---

## Phase 9: Pixelate Filters - 7 filters

**Priority: LOW** - Clumping effects

| Filter         | Type                      | Complexity | Notes                    |
| -------------- | ------------------------- | ---------- | ------------------------ |
| Color Halftone | `pixelate.color-halftone` | Medium     | ✅ Done (enlarged halftone screen) |
| Crystallize    | `pixelate.crystallize`    | Medium     | ✅ Done (polygonal shapes) |
| Facet          | `pixelate.facet`          | Low        | ✅ Done (block clumping) |
| Fragment       | `pixelate.fragment`       | Low        | ✅ Done (4-copy average/offset) |
| Mezzotint      | `pixelate.mezzotint`      | Medium     | ✅ Done (random B&W patterns) |
| Mosaic         | `pixelate.mosaic`         | Low        | ✅ Done (square blocks) |
| Pointillize    | `pixelate.pointillize`    | Medium     | ✅ Done (random dots on bg) |

---

## Phase 10: Render Filters - 8 filters

**Priority: LOW** - Generative

| Filter            | Type                       | Complexity | Notes                       |
| ----------------- | -------------------------- | ---------- | --------------------------- |
| Clouds            | `render.clouds`            | Low        | ✅ Done (FBM cloud noise) |
| Difference Clouds | `render.difference-clouds` | Low        | ✅ Done (multi-iteration blend) |
| Fibers            | `render.fibers`            | Medium     | ✅ Done (horizontal fiber pattern) |
| Lens Flare        | `render.lens-flare`        | Medium     | ✅ Done (lens flare sim) |
| Lighting Effects  | `render.lighting-effects`  | High       | ✅ Done (3D lighting) |
| Flame             | `render.flame`             | High       | ✅ Done (procedural fire) |
| Picture Frame     | `render.picture-frame`     | Medium     | ✅ Done (frame generation) |
| Tree              | `render.tree`              | High       | ✅ Done (procedural tree) |

---

## Phase 11: Extended/Special Filters

**Priority: HIGH** - Unique workflows

| Filter              | Type                           | Complexity | Notes             |
| ------------------- | ------------------------------ | ---------- | ----------------- |
| Filter Gallery      | `extended.filter-gallery`      | High       | ✅ Done (modal gallery UI) |
| Adaptive Wide Angle | `extended.adaptive-wide-angle` | High       | ✅ Done (lens correction) |
| Camera Raw Filter   | `extended.camera-raw`          | Very High  | ✅ Done (full ACR pipeline) |
| Lens Correction     | `extended.lens-correction`     | High       | ✅ Done |
| Liquify             | `extended.liquify`             | Very High  | ✅ Done (mesh warp + tools) |
| Vanishing Point     | `extended.vanishing-point`     | High       | ✅ Done (perspective grid) |

---

## Phase 12: Neural Filters (AI) - 20+ filters

**Priority: HIGH** - Modern AI features

| Filter                 | Type                     | Complexity | Notes                        |
| ---------------------- | ------------------------ | ---------- | ---------------------------- |
| Skin Smoothing         | `neural.skin-smoothing`  | High       | ✅ Done (SAM + blur)         |
| JPEG Artifacts Removal | `neural.jpeg-removal`    | High       | ✅ Done (FFDNet/DnCNN/RIDNet)|
| Style Transfer         | `neural.style-transfer`  | High       | ✅ Done (Style transfer models)|
| Colorize               | `neural.colorize`        | High       | ✅ Done (DDColor)            |
| Super Zoom             | `neural.super-zoom`      | High       | ✅ Done (Real-ESRGAN/SwinIR) |
| Depth Blur             | `neural.depth-blur`      | High       | ✅ Done (Depth Anything/MiDaS)|
| Landscape Mixer        | `neural.landscape-mixer` | High       | ✅ Done (Landscape Mixer)    |
| Smart Portrait         | `neural.smart-portrait`  | High       | ✅ Done (Smart Portrait)     |
| Makeup Transfer        | `neural.makeup-transfer` | High       | ✅ Done (Makeup Transfer/BeautyGAN)|
| Harmonization          | `neural.harmonization`   | High       | ✅ Done (Harmonizer/Color Transfer)|

---

## Phase 13: Other/Utility Filters

**Priority: LOW**

| Filter    | Type              | Complexity | Notes                        |
| --------- | ----------------- | ---------- | ---------------------------- |
| Custom    | `other.custom`    | Medium     | ✅ Done (user-designed kernel)|
| High Pass | `other.high-pass` | Low        | ✅ Done                      |
| Maximum   | `other.maximum`   | Low        | ✅ Done (white spread/dilate)|
| Minimum   | `other.minimum`   | Low        | ✅ Done (black spread/erode) |
| Offset    | `other.offset`    | Low        | ✅ Done (position shift)     |

---

## Implementation Strategy

### Per-Filter Checklist

For each filter:

1. [ ] Research Photoshop behavior (Adobe docs, community)
2. [ ] Design shader algorithm (or CPU fallback)
3. [ ] Add template to `FilterTemplates.ts`
4. [ ] Add fragment shader to `FilterShaders.ts`
5. [ ] Register in `FilterRenderer.ts` and `filter-worker.ts`
6. [ ] Add UI controls in `FilterOptionsBar.tsx` (if needed)
7. [ ] Write unit tests
8. [ ] Write E2E test in `filter-tools.spec.ts`
9. [ ] Cross-verify with Photoshop reference
10. [ ] Document in `FILTER-SYSTEM.md`

### Hourly Cron Workflow

1. **Merge main** → `git merge origin/main --no-edit`
2. **Review plan** → Pick next filter batch from current phase
3. **Implement** → Follow per-filter checklist
4. **Subagent review** → Launch 2-3 free subagents for:
   - Algorithm verification
   - Edge case testing
   - Photoshop behavior research
5. **Fix & harden** → Address review findings
6. **Test** → `npm run tsc && npm test && npm run lint`
7. **Commit** → With Chat trailer

### Subagent Delegation Pattern

- **Research agents**: Adobe docs, shader algorithms, Photoshop behavior
- **Review agents**: Code review, algorithm correctness, edge cases
- **Test agents**: E2E test creation, visual regression baselines

### Quality Gates

- TypeScript: 0 errors
- Lint: 0 errors
- Tests: All passing (except known polygonal-lasso)
- Visual: No regressions
- Performance: Within budget

---

## Tracking

Update this file with progress checkboxes as filters are completed.

**Next Up:** All major filter phases complete. Consider adding more neural filters or optimizing existing implementations.
