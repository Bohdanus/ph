# Filter System Architecture

## Overview

The filter system implements a Photoshop-compatible non-destructive smart filter architecture with:

- Filter Graph DAG (Directed Acyclic Graph) for flexible filter ordering
- WebGL/WebGPU shader pipeline for 60fps real-time preview
- OffscreenCanvas worker for background rendering
- ONNX Runtime Web integration for AI filters
- Proxy pyramid rendering for zoom-independent quality
- Filter mask support for selective application
- History integration for undo/redo
- PSF (Photoshop Smart Filter) serialization format

## Architecture

```
┌─────────────────────────────────────────────────────────────┐
│                    FilterPipeline                           │
│  ┌─────────────┐  ┌─────────────┐  ┌─────────────────────┐  │
│  │ FilterGraph │  │   Renderer  │  │  PerformanceMonitor │  │
│  │   (DAG)     │──│ (WebGL2/    │  │  (GPU timing,       │  │
│  │             │  │  Offscreen) │  │   memory budget)    │  │
│  └─────────────┘  └─────────────┘  └─────────────────────┘  │
│         │               │                     │             │
│         ▼               ▼                     ▼             │
│  ┌─────────────────────────────────────────────────────┐   │
│  │              FilterWorker (OffscreenCanvas)         │   │
│  │  ┌──────────┐  ┌──────────┐  ┌──────────────────┐  │   │
│  │  │  WebGL   │  │  AI/ONNX │  │  Texture Pool    │  │   │
│  │  │ Shaders  │  │  Models  │  │  (mipmaps, LRU)  │  │   │
│  │  └──────────┘  └──────────┘  └──────────────────┘  │   │
│  └─────────────────────────────────────────────────────┘   │
└─────────────────────────────────────────────────────────────┘
```

## Core Components

### FilterGraph (src/filters/graph/FilterGraph.ts)

- DAG-based filter graph with topological execution order
- Node/edge management with cycle detection
- Parameter validation and dirty tracking
- Input/output port system with typed connections

### FilterTemplates (src/filters/graph/FilterTemplates.ts)

Central registry of all available filters with:

- Filter type, label, category, icon
- Parameter specifications (sliders, checkboxes, selects, curves, gradients)
- Input/output port definitions
- Shader key mapping

### FilterRenderer (src/filters/webgl/FilterRenderer.ts)

- WebGL2 shader program management
- Texture pool with LRU eviction and mipmap support
- Uniform binding for all filter parameters
- Blend mode implementation (30+ modes)
- Curve/gradient texture uploads

### FilterPipeline (src/filters/webgl/FilterPipeline.ts)

- High-level orchestration of filter graph execution
- Mixed WebGL + AI filter execution
- Proxy level rendering for zoom independence
- Progress callbacks and performance monitoring

### FilterWorker (src/filters/transport/filter-worker.ts)

- OffscreenCanvas-based rendering in background thread
- Message protocol for async communication
- All shaders inlined for worker context
- AI filter execution via ONNX Runtime Web

## Filter Categories

## Filter Categories

### Adjustments

| Filter                      | Type                                   | Parameters                                         | Shader                |
| --------------------------- | -------------------------------------- | -------------------------------------------------- | --------------------- |
| Brightness/Contrast         | `adjustment.brightness-contrast`       | brightness [-100,100], contrast [-100,100], legacy | `brightness-contrast` |
| Brightness/Contrast (Basic) | `adjustment.brightness-contrast-basic` | brightness, contrast                               | `brightness-contrast` |
| Levels                      | `adjustment.levels`                    | input/output levels, gamma, channel                | `levels`              |
| Curves                      | `adjustment.curves`                    | RGB/R/G/B curves, channel                          | `curves`              |
| Hue/Saturation              | `adjustment.hue-saturation`            | hue, saturation, lightness, colorize, range        | `hue-saturation`      |
| Color Balance               | `adjustment.color-balance`             | shadows/midtones/highlights, preserve luminosity   | `color-balance`       |
| Vibrance                    | `adjustment.vibrance`                  | vibrance, saturation                               | `vibrance`            |
| Selective Color             | `adjustment.selective-color`           | method, color range, CMYK sliders                  | `selective-color`     |
| Channel Mixer               | `adjustment.channel-mixer`             | output channel, RGB sources, constants, monochrome | `channel-mixer`       |
| Invert                      | `adjustment.invert`                    | (none)                                             | `invert`              |
| Posterize                   | `adjustment.posterize`                 | levels [2,255]                                     | `posterize`           |
| Threshold                   | `adjustment.threshold`                 | threshold [0,255]                                  | `threshold`           |
| Black & White               | `adjustment.black-white`               | channel weights, tint                              | `black-white`         |
| Gradient Map                | `adjustment.gradient-map`              | gradient, dither, reverse                          | `gradient-map`        |

### Blur

| Filter        | Type                    | Parameters                                      | Shader          |
| ------------- | ----------------------- | ----------------------------------------------- | --------------- |
| Gaussian Blur | `blur.gaussian`         | radius, horizontal/vertical                     | `gaussian-blur` |
| Box Blur      | `blur.box`              | radius                                          | `box-blur`      |
| Motion Blur   | `blur.motion`           | angle, distance, samples                        | `motion-blur`   |
| Radial Blur   | `blur.radial`           | amount, method, quality                         | `radial-blur`   |
| Lens Blur     | `blur.lens`             | radius, brightness, threshold, blades, rotation | `lens-blur`     |
| Tilt-Shift    | `blur.tilt-shift`       | start/end points, blur radius, gradient         | `tilt-shift`    |
| Smart Sharpen | `sharpen.smart-sharpen` | amount, radius, reduce noise, remove            | `smart-sharpen` |
| Unsharp Mask  | `sharpen.unsharp-mask`  | amount, radius, threshold                       | `unsharp-mask`  |
| High Pass     | `sharpen.high-pass`     | (uses blurred texture)                          | `high-pass`     |

### Blur Gallery

| Filter       | Type                         | Parameters                                      | Shader         |
| ------------ | ---------------------------- | ----------------------------------------------- | -------------- |
| Field Blur   | `blur-gallery.field-blur`    | multiple pins with position/blur radius         | `field-blur`   |
| Iris Blur    | `blur-gallery.iris-blur`     | elliptical region, blur amount, transition      | `iris-blur`    |
| Tilt-Shift   | `blur-gallery.tilt-shift`    | gradient blur, start/end points                 | `tilt-shift`   |
| Path Blur    | `blur-gallery.path-blur`     | path points, blur amount, taper                 | `path-blur`    |
| Spin Blur    | `blur-gallery.spin-blur`     | center, angle, radius, strobe                   | `spin-blur`    |

### Noise

| Filter    | Type        | Parameters                          | Shader      |
| --------- | ----------- | ----------------------------------- | ----------- |
| Add Noise | `noise.add` | amount, distribution, monochromatic | `add-noise` |

### Distort

| Filter            | Type                        | Parameters                                                         | Shader             |
| ----------------- | --------------------------- | ------------------------------------------------------------------ | ------------------ |
| Pinch             | `distort.pinch`             | center, amount                                                     | `pinch`            |
| Twirl             | `distort.twirl`             | center, angle, radius                                              | `twirl`            |
| Ripple            | `distort.ripple`            | amount, size, wavelength                                           | `ripple`           |
| Displace          | `distort.displace`          | map, horizontal/vertical scale                                     | `displace`         |
| Perspective       | `distort.perspective`       | 3x3 matrix                                                         | `perspective`      |
| Lens Correction   | `distort.lens-correction`   | geometric, horizontal/vertical perspective, angle, scale, vignette | `lens-correction`  |
| Glass             | `distort.glass`             | distortion, smoothness, scaling                                    | `glass`            |
| Ocean Ripple      | `distort.ocean-ripple`      | ripple size, magnitude                                             | `ocean-ripple`     |
| Polar Coordinates | `distort.polar-coords`      | rect-to-polar / polar-to-rect                                      | `polar-coords`     |
| Shear             | `distort.shear`             | curve points                                                       | `shear`            |
| Spherize          | `distort.spherize`          | amount, mode (normal/horizontal/vertical)                          | `spherize`         |
| Wave              | `distort.wave`              | wavelength, amplitude, horizontal/vertical scale                   | `wave`             |
| ZigZag            | `distort.zigzag`            | amount, ridges, style                                              | `zigzag`           |

### Texture

| Filter        | Type                       | Parameters                                                | Shader            |
| ------------- | -------------------------- | --------------------------------------------------------- | ----------------- |
| Craquelure    | `texture.craquelure`       | crack spacing, depth, brightness                          | `craquelure`      |
| Grain         | `texture.grain`            | intensity, contrast, type (9 types)                       | `grain`           |
| Mosaic Tiles  | `texture.mosaic-tiles`     | tile size, grout width, light direction                   | `mosaic-tiles`    |
| Patchwork     | `texture.patchwork`        | square size, relief                                       | `patchwork`       |
| Stained Glass | `texture.stained-glass`    | cell size, border thickness, light intensity              | `stained-glass`   |
| Texturizer    | `texture.texturizer`       | texture (canvas/brick/burlap/sandstone), scaling, relief  | `texturizer`      |

### Stylize

| Filter         | Type                    | Parameters                                      | Shader            |
| -------------- | ----------------------- | ----------------------------------------------- | ----------------- |
| Diffuse        | `stylize.diffuse`       | mode (normal/dark/light/anisotropic)            | `diffuse`         |
| Emboss         | `stylize.emboss`        | angle, height, amount                           | `emboss`          |
| Find Edges     | `stylize.find-edges`    | (none)                                          | `find-edges`      |
| Extrude        | `stylize.extrude`       | type (blocks/pyramids), size, depth             | `extrude`         |
| Glowing Edges  | `stylize.glowing-edges` | edge width, brightness, smoothness              | `glowing-edges`   |
| Oil Paint      | `stylize.oil-paint`     | stylization, cleanliness, scale, bristle detail | `oil-paint`       |
| Solarize       | `stylize.solarize`      | (none)                                          | `solarize`        |
| Tiles          | `stylize.tiles`         | number of tiles, offset                         | `tiles`           |
| Trace Contour  | `stylize.trace-contour` | level, edge mode (lower/upper/center)           | `trace-contour`   |
| Wind           | `stylize.wind`          | method (wind/blast/stagger), direction          | `wind`            |

### Pixelate

| Filter           | Type                       | Parameters                          | Shader            |
| ---------------- | -------------------------- | ----------------------------------- | ----------------- |
| Color Halftone   | `pixelate.color-halftone`  | max radius, channel angles/sizes    | `color-halftone`  |
| Crystallize      | `pixelate.crystallize`     | cell size                           | `crystallize`     |
| Facet            | `pixelate.facet`           | (none)                              | `facet`           |
| Fragment         | `pixelate.fragment`        | (none)                              | `fragment`        |
| Mezzotint        | `pixelate.mezzotint`       | type, pattern                       | `mezzotint`       |
| Mosaic           | `pixelate.mosaic`          | cell size                           | `mosaic`          |
| Pointillize      | `pixelate.pointillize`     | cell size, background color         | `pointillize`     |

### Render

| Filter             | Type                       | Parameters                                      | Shader             |
| ------------------ | -------------------------- | ----------------------------------------------- | ------------------ |
| Clouds             | `render.clouds`            | seed, detail                                    | `clouds`           |
| Difference Clouds  | `render.difference-clouds` | iterations, scale                               | `difference-clouds`|
| Fibers             | `render.fibers`            | variance, strength                              | `fibers`           |
| Lens Flare         | `render.lens-flare`        | center, brightness, type                        | `lens-flare`       |
| Lighting Effects   | `render.lighting-effects`  | light type, properties, texture                 | `lighting-effects` |
| Flame              | `render.flame`             | flame type, complexity, turbulence              | `flame`            |
| Picture Frame      | `render.picture-frame`     | frame style, size, color, texture               | `picture-frame`    |
| Tree               | `render.tree`              | tree type, leaves, branches, light direction    | `tree`             |

### Extended / Special

| Filter               | Type                            | Parameters                                                                           | Shader                   |
| -------------------- | ------------------------------- | ------------------------------------------------------------------------------------ | ------------------------ |
| Filter Gallery       | `extended.filter-gallery`       | modal UI with multi-filter preview                                                   | `filter-gallery`         |
| Adaptive Wide Angle  | `extended.adaptive-wide-angle`  | focal length, crop, distortion, as-shot profile                                      | `adaptive-wide-angle`    |
| Camera Raw Filter    | `extended.camera-raw`           | exposure, contrast, highlights, shadows, whites, blacks, clarity, vibrance, temp/tint | `camera-raw`             |
| Lens Correction      | `extended.lens-correction`      | geometric distortion, perspective, vignette, auto-correction                         | `lens-correction`        |
| Liquify              | `extended.liquify`              | tool (warp/reconstruct/smooth/twirl/pucker/bloat/push), brush settings, mesh         | `liquify`                |
| Vanishing Point      | `extended.vanishing-point`      | grid size, plane count/angles, heal                                                  | `vanishing-point`        |

### Artistic (Filter Gallery)

| Filter          | Type                          | Parameters                                            | Shader               |
| --------------- | ----------------------------- | ----------------------------------------------------- | -------------------- |
| Colored Pencil  | `artistic.colored-pencil`     | pencil width, stroke pressure, paper brightness       | `colored-pencil`     |
| Cutout          | `artistic.cutout`             | levels, edge simplicity, edge fidelity                | `cutout`             |
| Dry Brush       | `artistic.dry-brush`          | brush size, detail, texture                           | `dry-brush`          |
| Film Grain      | `artistic.film-grain`         | grain, highlight area, intensity                      | `film-grain`         |
| Fresco          | `artistic.fresco`             | brush size, detail, texture                           | `fresco`             |
| Neon Glow       | `artistic.neon-glow`          | glow size, brightness, glow/foreground/background     | `neon-glow`          |
| Paint Daubs     | `artistic.paint-daubs`        | brush size, sharpness, brush type                     | `paint-daubs`        |
| Palette Knife   | `artistic.palette-knife`      | stroke size, detail, softness                         | `palette-knife`      |
| Plastic Wrap    | `artistic.plastic-wrap`       | highlight strength, detail, smoothness                | `plastic-wrap`       |
| Poster Edges    | `artistic.poster-edges`       | edge thickness, intensity, posterization              | `poster-edges`       |
| Rough Pastels   | `artistic.rough-pastels`      | stroke length, detail, texture                        | `rough-pastels`      |
| Smudge Stick    | `artistic.smudge-stick`       | stroke length, highlight area, intensity              | `smudge-stick`       |
| Sponge          | `artistic.sponge`             | brush size, definition, smoothness                    | `sponge`             |
| Underpainting   | `artistic.underpainting`      | brush size, texture coverage, texture, scaling, relief | `underpainting`     |
| Watercolor      | `artistic.watercolor`         | brush detail, shadow intensity, texture               | `watercolor`         |

### Brush Strokes (Filter Gallery)

| Filter           | Type                              | Parameters                          | Shader                |
| ---------------- | --------------------------------- | ----------------------------------- | --------------------- |
| Accented Edges   | `artistic.accented-edges`         | edge width, brightness, smoothness  | `accented-edges`      |
| Angled Strokes   | `artistic.angled-strokes`         | direction, stroke length, sharpness | `angled-strokes`      |
| Crosshatch       | `artistic.crosshatch`             | stroke length, sharpness, strength  | `crosshatch`          |
| Dark Strokes     | `artistic.dark-strokes`           | balance, black/white intensity      | `dark-strokes`        |
| Ink Outlines     | `artistic.ink-outlines`           | stroke length, detail               | `ink-outlines`        |
| Spatter          | `artistic.spatter`                | spray radius, smoothness            | `spatter`             |
| Sprayed Strokes  | `artistic.sprayed-strokes`        | stroke length, direction, detail    | `sprayed-strokes`     |
| Sumi-e           | `artistic.sumie`                  | stroke width, pressure, detail      | `sumie`               |

### Sketch (Filter Gallery)

| Filter           | Type                        | Parameters                          | Shader            |
| ---------------- | --------------------------- | ----------------------------------- | ----------------- |
| Bas Relief       | `sketch.bas-relief`         | detail, smoothness                  | `bas-relief`      |
| Chalk & Charcoal | `sketch.chalk-charcoal`     | chalk/charcoal area, stroke pressure | `chalk-charcoal`  |
| Charcoal         | `sketch.charcoal`           | charcoal/chalk area, stroke pressure | `charcoal`        |
| Chrome           | `sketch.chrome`             | detail, smoothness                  | `chrome`          |
| Conté Crayon     | `sketch.conte-crayon`       | detail, foreground/background       | `conte-crayon`    |
| Graphic Pen      | `sketch.graphic-pen`        | stroke length, detail, ink density  | `graphic-pen`     |
| Halftone Pattern | `sketch.halftone-pattern`   | size, contrast, pattern type        | `halftone-pattern`|
| Note Paper       | `sketch.note-paper`         | image balance, grain, relief        | `note-paper`      |
| Photocopy        | `sketch.photocopy`          | detail, darkness                    | `photocopy`       |
| Plaster          | `sketch.plaster`            | image balance, smoothness, light    | `plaster`         |
| Reticulation     | `sketch.reticulation`       | density, foreground/background      | `reticulation`    |
| Stamp            | `sketch.stamp`              | light/dark balance, smoothness      | `stamp`           |
| Torn Edges       | `sketch.torn-edges`         | image balance, smoothness, contrast | `torn-edges`      |
| Water Paper      | `sketch.water-paper`        | fiber length, brightness, contrast  | `water-paper`     |

### Other / Utility

| Filter    | Type                | Parameters                          | Shader        |
| --------- | ------------------- | ----------------------------------- | ------------- |
| Custom    | `other.custom`      | 3x3 kernel, scale, offset           | `custom`      |
| High Pass | `other.high-pass`   | (uses blurred texture)              | `high-pass`   |
| Maximum   | `other.maximum`     | radius, shape (square/circle/cross) | `maximum`     |
| Minimum   | `other.minimum`     | radius, shape (square/circle/cross) | `minimum`     |
| Offset    | `other.offset`      | horizontal/vertical, wrap mode      | `offset`      |

### Neural Filters (AI)

| Filter                 | Type                         | Models                            | Description                        |
| ---------------------- | ---------------------------- | --------------------------------- | ---------------------------------- |
| Skin Smoothing         | `neural.skin-smoothing`      | MobileSAM/SAM2/EfficientSAM + Blur | Portrait skin retouching           |
| JPEG Artifacts Removal | `neural.jpeg-removal`        | FFDNet/DnCNN/RIDNet               | Compression artifact removal       |
| Style Transfer         | `neural.style-transfer`      | Mosaic/Candy/Starry Night         | Artistic style transfer            |
| Colorize               | `neural.colorize`            | DDColor/InstColorization          | B&W photo colorization             |
| Super Zoom             | `neural.super-zoom`          | Real-ESRGAN/SwinIR                | 2x/4x upscaling with face enhance  |
| Depth Blur             | `neural.depth-blur`          | Depth Anything/MiDaS              | Depth-aware lens blur              |
| Landscape Mixer        | `neural.landscape-mixer`     | Landscape Mixer/Sky Replacement   | Sky/terrain blending               |
| Smart Portrait         | `neural.smart-portrait`      | Smart Portrait/Face Landmark      | Facial feature editing             |
| Makeup Transfer        | `neural.makeup-transfer`     | Makeup Transfer/BeautyGAN         | Makeup application from reference  |
| Harmonization          | `neural.harmonization`       | Harmonizer/Color Transfer         | Color matching between images      |

### AI Filters

| Filter           | Type                  | Models                                 | Description                  |
| ---------------- | --------------------- | -------------------------------------- | ---------------------------- |
| Segmentation     | `ai.segmentation`     | MobileSAM, SAM2 Tiny, EfficientSAM-Ti  | Object/background separation |
| Super Resolution | `ai.super-resolution` | Real-ESRGAN 4x, Anime 4x, SwinIR 2x/4x | 2x/4x upscaling              |
| Denoise          | `ai.denoise`          | FFDNet, DnCNN, RIDNet                  | Noise reduction              |
| Colorize         | `ai.colorize`         | DDColor, InstColorization              | B&W to color                 |
| Inpaint          | `ai.inpaint`          | LaMA                                   | Object removal               |

## Filter Mask System

Each filter can have a mask input that controls where the filter is applied:

- Mask types: `layer` (layer mask), `selection`, `custom`
- Mask rendering: Blend mode shader applies mask via `u_hasMask` and `u_mask` uniforms
- Mask painting: UI for brush/gradient mask editing (FilterOptionsBar)

## Blend Modes

30+ Photoshop-compatible blend modes implemented in `BLEND_MODE_FRAGMENT`:

- Normal, Dissolve
- Darken, Multiply, Color Burn, Linear Burn, Darker Color
- Lighten, Screen, Color Dodge, Linear Dodge, Lighter Color
- Overlay, Soft Light, Hard Light, Vivid Light, Linear Light, Pin Light, Hard Mix
- Difference, Exclusion, Subtract, Divide
- Hue, Saturation, Color, Luminosity
- Reflect, Glow, Phoenix

Each filter node has:

- `blendMode`: string (one of the above)
- `opacity`: number [0,1]
- `enabled`: boolean

## Proxy Rendering & Mipmaps

### Proxy Levels

- Level 0: Full resolution (1:1)
- Level 1: 1/2 resolution
- Level 2: 1/4 resolution
- Level 3: 1/8 resolution

### Mipmap Chain

All textures generated with `gl.generateMipmap()` and `LINEAR_MIPMAP_LINEAR` min filter for zoom-independent quality.

### Auto Proxy Selection

```typescript
calculateProxyLevelForZoom(zoomScale: number): number {
  if (zoomScale >= 1.0) return 0;
  if (zoomScale >= 0.5) return 1;
  if (zoomScale >= 0.25) return 2;
  return 3;
}
```

## AI Filter Integration

### ONNX Runtime Web

- Dynamic import with fallback
- Model loading from Hugging Face CDN
- Session caching for multiple inferences
- WASM execution provider

### Tensor Processing

```typescript
// Preprocessing
const tensorData = new Float32Array(channels * height * width);
for each pixel:
  tensorData[c * H * W + y * W + x] = (pixel/255 - mean[c]) / std[c];

// Postprocessing
value = tensorData[idx] * std[c] + mean[c];
value = clamp(value, 0, 1);
```

### Supported Models

| Category         | Models                                                                                                                               |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| Segmentation     | MobileSAM (45MB), SAM2 Tiny (151MB), EfficientSAM-Ti (40MB)                                                                         |
| Super-resolution | Real-ESRGAN 4x, Real-ESRGAN Anime 4x, SwinIR 2x, SwinIR 4x                                                                          |
| Denoise          | FFDNet, DnCNN, RIDNet                                                                                                               |
| Colorize         | DDColor, InstColorization                                                                                                           |
| Inpaint          | LaMA                                                                                                                                |
| Depth Estimation | Depth Anything ViT-S, MiDaS Small                                                                                                   |
| Landscape Mixer  | Landscape Mixer, Sky Replacement                                                                                                    |
| Portrait         | Smart Portrait, Face Landmark                                                                                                       |
| Makeup           | Makeup Transfer, BeautyGAN                                                                                                          |
| Harmonization    | Harmonizer, Color Transfer                                                                                                          |
| Style Transfer   | Mosaic, Candy, Starry Night                                                                                                         |

Total: 28 models across 11 categories

## Serialization (PSF Format)

### PSF File Structure

```
PH-FILTER-1\n
1\n
<payload_length>\n
{
  "metadata": {
    "version": 1,
    "createdAt": 1234567890,
    "modifiedAt": 1234567890,
    "width": 1920,
    "height": 1080,
    "layerId": "layer-1",
    "layerName": "Background",
    "appVersion": "1.0.0",
    "filterCount": 3
  },
  "graph": { ... FilterGraph JSON ... },
  "filters": [ ... SmartFilter[] ... ]
}
```

### API

```typescript
// Export
exportFilterGraph(graph, filters, metadata, 'my-filters.psf');

// Import
const psf = await importFilterGraph(file);
const { graphImpl, filters } = applyPSFToLayer(psf, layerId);
```

## History Integration

Filter operations record to dedicated history stack:

- `add filter` - ADD_FILTER_ACTION
- `remove filter` - REMOVE_FILTER_ACTION
- `update filter` - UPDATE_FILTER_ACTION
- `reorder filters` - REORDER_FILTERS_ACTION
- `toggle filter` - TOGGLE_FILTER_ACTION

History stack limited to 50 entries with undo/redo support.

## Performance Monitoring

### PerformanceMonitor

- GPU time tracking per node
- Memory budget enforcement (default 512MB)
- Texture/framebuffer counting
- Cache hit rate tracking
- Frame time history (60 samples)
- Warning/critical thresholds (80%/95%)

### BudgetAwareTexturePool

- LRU eviction with memory budget
- Mipmap-aware memory estimation
- Automatic eviction when budget exceeded

## UI Integration

### FilterOptionsBar (src/components/ToolbarsRight/FilterOptionsBar.tsx)

- Filter category browser
- Add/remove/reorder filters
- Per-filter controls:
  - Enabled toggle
  - Opacity slider (0-100%)
  - Blend mode dropdown (30+ modes)
  - Parameter controls (sliders, checkboxes, selects, curves, gradients)
  - Mask source selector (none/layer/selection/custom)
  - Edit mask button
  - Move up/down/remove buttons
- Commit/Reset preview controls

### Toolbar Integration

- Filter tool in Blur group (`toolbar-mapping.ts`)
- DesktopHeader Tools menu
- Keyboard shortcut support

## E2E Test Coverage

Filter tests in `e2e/filter-tools.spec.ts`:

- Colors: grayscale, sepia, independent controls
- Blur: radius 0 no-op, blur carries color, reset discards preview
- Gradient: linear fill, stop colors
- Brightness/Contrast: brightness shift, contrast separation
- Selective Color: cyan in reds adjustment
- Channel Mixer: monochrome mode, red output mixing
- Filter Mask: blur with mask (placeholder)
- Filter Reordering: compounding effects

## Configuration

### FilterPipelineOptions

```typescript
interface FilterPipelineOptions {
  width: number;
  height: number;
  proxyLevel?: number; // 0-3
  useFloatTextures?: boolean; // RGBA16F
  onProgress?: (stage, progress) => void;
  enablePerformanceMonitoring?: boolean;
}
```

### Memory Budget

```typescript
performanceMonitor.setMaxMemoryMB(512);
performanceMonitor.setWarningThreshold(0.8);
performanceMonitor.setCriticalThreshold(0.95);
```

## File Structure

```
src/filters/
├── ai/
│   ├── AIModelConfigs.ts      # Model configurations (28 models)
│   ├── AIModelManager.ts      # ONNX session management
│   └── AIFilters.ts           # AI filter implementations (5 base + 10 neural)
├── graph/
│   ├── FilterGraph.ts         # DAG implementation
│   └── FilterTemplates.ts     # Filter registry (130+ filters)
├── integration/
│   ├── LayerFilters.ts        # Layer filter state management
│   ├── FilterSnapshots.ts     # Preview/apply/cancel snapshots
│   ├── FilterHistory.ts       # Filter history stack
│   ├── FilterSerializer.ts    # PSF import/export
│   └── FilterTool.ts          # Tool processor integration
├── performance/
│   └── PerformanceMonitor.ts  # GPU timing, memory budget
├── shaders/
│   └── FilterShaders.ts       # All fragment shaders (55+)
├── transport/
│   ├── protocol.ts            # Worker message types
│   ├── client.ts              # FilterWorkerClient
│   └── filter-worker.ts       # OffscreenCanvas worker
├── types/
│   └── index.ts               # Type definitions (196 filter types)
├── webgl/
│   ├── FilterRenderer.ts      # WebGL rendering
│   └── FilterPipeline.ts      # Pipeline orchestration
└── index.ts                   # Public exports
```

## Future Enhancements

1. **WebGPU Support** - Migrate from WebGL2 to WebGPU for compute shaders
2. **More AI Models** - Video frame interpolation, audio-driven animation, 3D generation
3. **Filter Presets** - Save/load named filter combinations
4. **Batch Processing** - Apply filter graph to multiple layers
5. **Scripting API** - JavaScript API for filter automation
6. **GPU Timing Queries** - EXT_disjoint_timer_query for accurate GPU timing
7. **Mask Painting Tools** - Brush/gradient/selection mask editor
8. **Video Filter Support** - Apply filter graphs to video frames
9. **Collaborative Filtering** - Real-time multi-user filter editing
10. **Cloud AI Offload** - Optional cloud inference for heavy models
