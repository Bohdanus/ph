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

### Noise

| Filter    | Type        | Parameters                          | Shader      |
| --------- | ----------- | ----------------------------------- | ----------- |
| Add Noise | `noise.add` | amount, distribution, monochromatic | `add-noise` |

### Distort

| Filter          | Type                      | Parameters                                                         | Shader            |
| --------------- | ------------------------- | ------------------------------------------------------------------ | ----------------- |
| Pinch           | `distort.pinch`           | center, amount                                                     | `pinch`           |
| Twirl           | `distort.twirl`           | center, angle, radius                                              | `twirl`           |
| Ripple          | `distort.ripple`          | (not yet implemented)                                              | `ripple`          |
| Displace        | `distort.displace`        | map, horizontal/vertical scale                                     | `displace`        |
| Perspective     | `distort.perspective`     | 3x3 matrix                                                         | `perspective`     |
| Lens Correction | `distort.lens-correction` | geometric, horizontal/vertical perspective, angle, scale, vignette | `lens-correction` |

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

| Category         | Models                                                      |
| ---------------- | ----------------------------------------------------------- |
| Segmentation     | MobileSAM (45MB), SAM2 Tiny (151MB), EfficientSAM-Ti (40MB) |
| Super-resolution | Real-ESRGAN 4x, Anime 4x, SwinIR 2x/4x                      |
| Denoise          | FFDNet, DnCNN, RIDNet                                       |
| Colorize         | DDColor, InstColorization                                   |
| Inpaint          | LaMA                                                        |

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
│   ├── AIModelConfigs.ts      # Model configurations (13 models)
│   ├── AIModelManager.ts      # ONNX session management
│   └── AIFilters.ts           # AI filter implementations
├── graph/
│   ├── FilterGraph.ts         # DAG implementation
│   └── FilterTemplates.ts     # Filter registry (40+ filters)
├── integration/
│   ├── LayerFilters.ts        # Layer filter state management
│   ├── FilterSnapshots.ts     # Preview/apply/cancel snapshots
│   ├── FilterHistory.ts       # Filter history stack
│   ├── FilterSerializer.ts    # PSF import/export
│   └── FilterTool.ts          # Tool processor integration
├── performance/
│   └── PerformanceMonitor.ts  # GPU timing, memory budget
├── shaders/
│   └── FilterShaders.ts       # All fragment shaders (40+)
├── transport/
│   ├── protocol.ts            # Worker message types
│   ├── client.ts              # FilterWorkerClient
│   └── filter-worker.ts       # OffscreenCanvas worker
├── types/
│   └── index.ts               # Type definitions
├── webgl/
│   ├── FilterRenderer.ts      # WebGL rendering
│   └── FilterPipeline.ts      # Pipeline orchestration
└── index.ts                   # Public exports
```

## Future Enhancements

1. **WebGPU Support** - Migrate from WebGL2 to WebGPU for compute shaders
2. **More AI Models** - Depth estimation, style transfer, face enhancement
3. **Filter Presets** - Save/load named filter combinations
4. **Batch Processing** - Apply filter graph to multiple layers
5. **Scripting API** - JavaScript API for filter automation
6. **GPU Timing Queries** - EXT_disjoint_timer_query for accurate GPU timing
7. **Filter Gallery Modal** - Photoshop-style modal filter gallery
8. **Mask Painting Tools** - Brush/gradient/selection mask editor
