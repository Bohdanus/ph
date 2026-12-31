> **Archived research snapshot, reviewed 2026-12-31.** This is a proposal written on 2026-11-23, not a current design or implementation spec. The model catalog, runtime claims, availability, sizes, licenses, tensor shapes, URLs, FPS figures, and roadmap below are leads only. Recheck the exact model artifact and revision, its weights license, current runtime support, browser coverage, tensor contract, and reproducible device benchmarks before relying on any entry.
>
> The source was recovered from the untracked `AI_FILTERS_EXPLORATION.md` in worktree `ai-filters-exploration-20261123` (branch `exploration/ai-filters-20261123`, worktree HEAD `372a18d3aebfd395b9cc9f92155f5ff56a9727e4`). A later AI implementation branch is not part of this document. At the 2026-12-31 check, main’s filter path was a versioned serializable linear stack with only Invert available plus a WebGL2 runner; it had no AI inference runtime. See [`PEWORK-153 review`](../handoffs/PEWORK-153-report.md) for the later probe results on the proposed graph/AI implementation, including graph order and wiring, snapshot/history serialization, renderer dispatch, cold ONNX initialization, and LaMa tensor shape. The proposed DAG is not the architecture currently in main.
>
> **Source checks completed on 2026-12-31:**
>
> - The upstream [YOLOv10 repository license](https://github.com/THU-MIG/yolov10/blob/main/LICENSE) is AGPL-3.0, while the catalog says Apache-2.0. Check the exact model-weight license separately before selecting a specific artifact.
> - The original footer claimed that all model sizes, benchmarks, and license details were verified on 2026-11-23. This copy has no row-level citations or benchmark receipts, so that claim is not treated as evidence.
> - The [Xenova SlimSAM model page](https://huggingface.co/Xenova/slimsam-77-uniform/tree/main) lists Apache-2.0 and a 74.3 MB total across the repository, not a single model file. The earlier “about 14 MB” figure is not verified without an exact file, quantization, and revision.
> - The [Transformers.js WebGPU guide](https://github.com/huggingface/transformers.js/blob/main/packages/transformers/docs/source/guides/webgpu.md) documents a WebGPU path and platform-dependent compatibility; do not assume an unconditional WebGPU-to-WASM fallback for every model/browser combination.
>
> Preserve this document as a candidate index and design-history record. The useful next research step is to revalidate candidates against current main and capture exact artifact/revision, license, tested task and I/O shape, runtime/backend, browser/device matrix, model file size, and repeatable latency/memory results.

# AI Filters & Image Processing Exploration Document

- **Project**: `ph` (Photoshop clone)
- **Source worktree**: `exploration/ai-filters-20261123`
- **Date**: 2026-11-23
- **Status**: Historical research leads; not an approved architecture decision.

---

## Executive Summary

This document provides a comprehensive exploration of implementing AI-powered filters and image processing features in the `ph` Photoshop-clone web editor. The research covers open-source models for browser deployment, WebGL/WebGPU runtimes, reference editor architectures, filter implementation strategies, and integration with the existing `ph` architecture.

### Top Recommendations

| Priority | Area                    | Recommendation                                                                                                                                                 |
| -------- | ----------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **P0**   | **Runtime**             | **Transformers.js + ONNX Runtime Web (WebGPU → WASM fallback)** — Best model ecosystem, active maintenance, WebGPU support, quantization (q4/q8/fp16)          |
| **P0**   | **Face/Body Models**    | **MediaPipe (TFJS/MediaPipe runtimes)** for face detection, face mesh (478 landmarks), selfie segmentation — Proven, lightweight (~3-4MB), real-time on mobile |
| **P0**   | **Segmentation**        | **SlimSAM-77 (5.5M params, 14MB)** via Transformers.js for SAM-quality segmentation at 100x compression; **SAM 2.x** via WebGPU for desktop                    |
| **P0**   | **Filter Architecture** | **WebGL2 Fragment Shaders** for current filters (CSS `ctx.filter` limitation); **WebGPU Compute Shaders** for new AI filters and heavy processing              |
| **P1**   | **Object Detection**    | **YOLOv8n/YOLOv10n (6-12MB quantized)** via Transformers.js or ONNX Runtime Web                                                                                |
| **P1**   | **Super-resolution**    | **Real-ESRGAN / SwinIR** via ONNX Runtime Web (WebGPU)                                                                                                         |
| **P1**   | **Architecture**        | **Filter Graph (Node-based)** like GEGL — non-destructive, reusable, supports Smart Filters                                                                    |
| **P2**   | **Depth/Pose**          | **DepthAnything / MiDaS** via Transformers.js; **MoveNet / MediaPipe Pose**                                                                                    |
| **P2**   | **Inpainting**          | **LaMa / PowerPaint** via ONNX Runtime Web (large models, WebGPU required)                                                                                     |

---

## 1. Open Source Model Catalog

### 1.1 Face Detection & Recognition

| Model                              | Size     | Input             | Backend                         | License             | FPS (Desktop) | FPS (Mobile) | Notes                                         |
| ---------------------------------- | -------- | ----------------- | ------------------------------- | ------------------- | ------------- | ------------ | --------------------------------------------- |
| **BlazeFace (MediaPipe)**          | ~3MB     | 128×128 / 256×256 | TFJS WebGL/WASM, MediaPipe WASM | Apache-2.0          | 185-225       | 12-30        | Best for real-time; 6 keypoints               |
| **MediaPipe Face Detection**       | ~3MB     | 128×128 / 256×256 | TFJS, MediaPipe                 | Apache-2.0          | 185-225       | 12-30        | Official Google; 6 landmarks                  |
| **face-api.js (SSD MobileNetV1)**  | 5.4MB    | Configurable      | TFJS                            | MIT                 | ~30           | ~2-15        | 18k★; includes landmarks, recognition         |
| **face-api.js (TinyFaceDetector)** | 190KB    | 128-608           | TFJS                            | MIT                 | ~45           | ~12          | Best for mobile; less accurate on small faces |
| **RetinaFace (ONNX)**              | ~20MB    | 640×640           | ONNX Runtime Web                | MIT                 | ~15-30        | ~5-10        | Higher accuracy; 5 landmarks + bbox           |
| **YOLOv8n-face (Custom)**          | 6MB (q8) | 640×640           | Transformers.js, ONNX           | Depends on training | ~30-60        | ~10-20       | Custom training needed                        |

**Recommendation**: **MediaPipe Face Detection** via `@mediapipe/tasks-vision` or TFJS `@tensorflow-models/face-detection` — best balance of speed, accuracy, license, and maintenance.

### 1.2 Face Mesh / Landmarks (468-478 points)

| Model                           | Size        | Input   | Backend                    | License    | FPS (Desktop)  | FPS (Mobile) | Notes                                                     |
| ------------------------------- | ----------- | ------- | -------------------------- | ---------- | -------------- | ------------ | --------------------------------------------------------- |
| **MediaPipe FaceMesh**          | ~4MB        | 256×256 | TFJS WebGL, MediaPipe WASM | Apache-2.0 | 74-123         | 25-42        | 478 landmarks + iris (refineLandmarks)                    |
| **micro-facemesh (WebGPU)**     | 2.6MB (f16) | 256×256 | **WebGPU only**            | MIT        | 3.3ms (300fps) | 5ms (60fps)  | 22 WGSL shaders; no WASM fallback; Chrome 113+/Safari 18+ |
| **TFJS FaceLandmarksDetection** | ~3MB        | 256×256 | TFJS WebGL/WASM            | Apache-2.0 | 42-74          | 14-42        | Wrapper for MediaPipe                                     |

**Recommendation**: **MediaPipe FaceMesh** via TFJS for broad compatibility; **micro-facemesh** for WebGPU-only premium path.

### 1.3 Human Segmentation

| Model                             | Size | Input             | Backend                 | License    | Classes                            | Notes                                 |
| --------------------------------- | ---- | ----------------- | ----------------------- | ---------- | ---------------------------------- | ------------------------------------- |
| **MediaPipe Selfie Segmentation** | ~4MB | 144×256 / 256×256 | TFJS WebGL, MediaPipe   | Apache-2.0 | Binary (person)                    | Landscape (fast) / General (accurate) |
| **MediaPipe Selfie Multiclass**   | ~4MB | 256×256           | MediaPipe (WASM/WebGPU) | Apache-2.0 | 6 (person, skin, face, hair, etc.) | Used in Google Meet                   |
| **BodyPix (TFJS)**                | ~5MB | 256×256           | TFJS WebGL              | Apache-2.0 | 24 body parts                      | Heavier, more classes                 |

**Recommendation**: **MediaPipe Selfie Segmentation** (landscape model for speed, general for quality).

### 1.4 General Segmentation (SAM)

| Model               | Size                    | Backend                       | License    | Notes                                         |
| ------------------- | ----------------------- | ----------------------------- | ---------- | --------------------------------------------- |
| **SAM (ViT-H/L/B)** | 637MB / 308MB / 91MB    | ONNX Runtime Web (WebGPU)     | Apache-2.0 | Original; too large for browser               |
| **SlimSAM-77**      | **5.5M params (~14MB)** | Transformers.js (WASM/WebGPU) | Apache-2.0 | **100x compression; recommended for browser** |
| **MobileSAM**       | ~39MB                   | ONNX Runtime Web              | Apache-2.0 | Faster encoder                                |
| **FastSAM**         | ~23MB                   | ONNX Runtime Web              | Apache-2.0 | Real-time; single-stage                       |
| **EfficientSAM**    | ~8-30MB                 | ONNX Runtime Web              | Apache-2.0 | Efficient ViT variants                        |
| **SAM 2.x**         | 145-878MB               | ONNX Runtime Web (WebGPU)     | Apache-2.0 | Video support; needs WebGPU                   |

**Recommendation**: **SlimSAM-77 (Xenova/slimsam-77-uniform)** via Transformers.js — best browser SAM. **SAM 2.x** via WebGPU for desktop Pro features.

### 1.5 Object Detection

| Model          | Size (q8) | Input   | Backend               | License                | mAP (COCO) | Notes           |
| -------------- | --------- | ------- | --------------------- | ---------------------- | ---------- | --------------- |
| **YOLOv8n**    | ~6MB      | 640×640 | Transformers.js, ONNX | AGPL-3.0 / Ultralytics | 37.3       | Nano; fast      |
| **YOLOv10n**   | ~6MB      | 640×640 | Transformers.js, ONNX | Apache-2.0             | ~38-39     | Faster than v8  |
| **YOLO-NAS-S** | ~9MB      | 640×640 | ONNX                  | Apache-2.0             | ~40        | Deci; optimized |
| **RT-DETR**    | ~20MB     | 640×640 | ONNX                  | Apache-2.0             | ~53        | Real-time DETR  |
| **DFINE-N**    | ~12MB     | 640×640 | Transformers.js       | Apache-2.0             | ~49        | Efficient DETR  |

**Recommendation**: **YOLOv10n** or **DFINE-N** via Transformers.js — best Apache-2.0 license, good speed/accuracy.

### 1.6 Super-Resolution

| Model           | Size     | Scale | Backend                   | License      | Notes                   |
| --------------- | -------- | ----- | ------------------------- | ------------ | ----------------------- |
| **Real-ESRGAN** | ~67MB    | 2x/4x | ONNX Runtime Web (WebGPU) | BSD-3-Clause | Best perceptual quality |
| **ESRGAN**      | ~67MB    | 4x    | ONNX                      | BSD-3-Clause | Classic GAN             |
| **SwinIR**      | ~30-90MB | 2x/4x | ONNX                      | MIT          | Transformer-based; SOTA |
| **BSRGAN**      | ~67MB    | 4x    | ONNX                      | MIT          | Blind SR                |
| **HAT**         | ~100MB+  | 4x    | ONNX                      | MIT          | Hybrid attention        |

**Recommendation**: **SwinIR-Light** or **Real-ESRGAN** quantized to q8/fp16 (~15-30MB) via ONNX Runtime Web WebGPU.

### 1.7 Denoising

| Model      | Size  | Backend    | License | Notes                 |
| ---------- | ----- | ---------- | ------- | --------------------- |
| **DnCNN**  | ~1MB  | ONNX, TFJS | MIT     | Classic; fast         |
| **FFDNet** | ~2MB  | ONNX       | MIT     | Noise-level map input |
| **RIDNet** | ~5MB  | ONNX       | MIT     | Real-image denoising  |
| **MIRNet** | ~15MB | ONNX       | MIT     | SOTA; heavier         |

**Recommendation**: **DnCNN** or **FFDNet** quantized — lightweight, fast enough for real-time preview.

### 1.8 Colorization

| Model                | Size    | Backend     | License    | Notes                       |
| -------------------- | ------- | ----------- | ---------- | --------------------------- |
| **DeOldify**         | ~100MB+ | ONNX (slow) | MIT        | GAN-based; artistic         |
| **DDColor**          | ~50MB   | ONNX        | Apache-2.0 | Transformer; better realism |
| **InstColorization** | ~30MB   | ONNX        | MIT        | Interactive hints           |

**Recommendation**: **DDColor** quantized — best quality/license balance.

### 1.9 Inpainting

| Model                           | Size   | Backend              | License    | Notes             |
| ------------------------------- | ------ | -------------------- | ---------- | ----------------- |
| **LaMa**                        | ~200MB | ONNX (WebGPU)        | Apache-2.0 | Large mask SOTA   |
| **MAT**                         | ~150MB | ONNX                 | Apache-2.0 | Transformer-based |
| **PowerPaint**                  | ~300MB | ONNX                 | Apache-2.0 | Multi-task        |
| **Stable Diffusion Inpainting** | 2GB+   | Not browser-feasible | —          | Too large         |

**Recommendation**: **LaMa** (quantized fp16 ~100MB) via ONNX Runtime Web WebGPU — only viable browser inpainting.

### 1.10 Depth Estimation

| Model             | Size      | Backend               | License | Notes                        |
| ----------------- | --------- | --------------------- | ------- | ---------------------------- |
| **DepthAnything** | ~50-100MB | Transformers.js, ONNX | MIT     | SOTA; ViT-based              |
| **ZoeDepth**      | ~100MB    | ONNX                  | MIT     | Metric depth                 |
| **MiDaS**         | ~50MB     | ONNX                  | MIT     | Relative depth; classic      |
| **DPT**           | ~100MB    | ONNX                  | MIT     | Dense prediction transformer |

**Recommendation**: **DepthAnything-Small** (~50MB q8) via Transformers.js.

### 1.11 Pose Estimation

| Model                           | Size     | Backend               | License    | Keypoints | Notes                          |
| ------------------------------- | -------- | --------------------- | ---------- | --------- | ------------------------------ |
| **MoveNet (Lightning/Thunder)** | 3-8MB    | TFJS, MediaPipe       | Apache-2.0 | 17        | Real-time; single/multi-person |
| **MediaPipe Pose**              | ~5MB     | MediaPipe             | Apache-2.0 | 33        | Full body                      |
| **YOLOv8-Pose**                 | ~6MB     | ONNX, Transformers.js | AGPL       | 17        | Fast                           |
| **RTMPose**                     | ~10-30MB | ONNX                  | Apache-2.0 | 17/133    | SOTA; mmpose                   |

**Recommendation**: **MoveNet Lightning** via TFJS — smallest, fastest, Apache-2.0.

---

## 2. Browser ML Runtime Comparison

### 2.1 Runtime Decision Matrix

| Criterion           | **Transformers.js**  | **ONNX Runtime Web** | **TensorFlow.js**  | **MediaPipe**    | **Custom WebGL** |
| ------------------- | -------------------- | -------------------- | ------------------ | ---------------- | ---------------- |
| **Model Zoo**       | ★★★★★ (HuggingFace)  | ★★★★☆ (ONNX Hub)     | ★★★☆☆ (TF Hub)     | ★★★☆☆ (Google)   | ★☆☆☆☆ (DIY)      |
| **WebGPU**          | ✅ (via ORT Web)     | ✅ Native            | ❌ (WebGL only)    | ✅ (WASM SIMD)   | ✅ Manual        |
| **WASM**            | ✅ (q4/q8 default)   | ✅ (SIMD, threads)   | ✅ (XNNPACK)       | ✅               | N/A              |
| **Quantization**    | q4, q8, fp16, fp32   | fp16, int8, uint8    | int8, float16      | int8             | Manual           |
| **Bundle Size**     | ~500KB + models      | ~1MB + models        | ~500KB + backends  | ~300KB + models  | Minimal          |
| **API Ergonomics**  | ★★★★★ (Pipeline API) | ★★★★☆ (Session API)  | ★★★★☆ (Layers API) | ★★★★☆ (Task API) | ★★☆☆☆            |
| **License**         | Apache-2.0           | MIT                  | Apache-2.0         | Apache-2.0       | Custom           |
| **Maintenance**     | Active (Xenova/HF)   | Active (MS)          | Active (Google)    | Active (Google)  | You              |
| **WebWorker**       | ✅ Easy              | ✅ Easy              | ✅ Easy            | ✅               | Manual           |
| **OffscreenCanvas** | ✅                   | ✅                   | ✅                 | ✅               | ✅               |

### 2.2 Recommended Stack

**Primary**: **Transformers.js** (wraps ONNX Runtime Web)

- Pipeline API: `pipeline('task', 'model-id', { device: 'webgpu', dtype: 'q4' })`
- Automatic model download/caching via CDN (HuggingFace)
- Quantization reduces download 4-8x (q4 = 4-bit)
- WebGPU when available, WASM fallback

**Secondary**: **ONNX Runtime Web** directly

- For models not in Transformers.js (LaMa, custom YOLO, SwinIR)
- More control over execution providers, IOBinding, FP16
- `ort.InferenceSession.create(model, { executionProviders: ['webgpu', 'wasm'] })`

**Specialized**: **MediaPipe Tasks Vision** (`@mediapipe/tasks-vision`)

- Face detection, face mesh, selfie segmentation, pose, hand tracking
- Pre/post-processing built-in (letterbox, anchor decode, NMS)
- WASM SIMD + GPU delegate; WebGPU in newer versions

**Custom WebGL/WebGPU Shaders**: For Photoshop-compatible filters (blend modes, adjustments, blurs, distortions) — not ML models.

---

## 3. Open Source Editor Architecture Analysis

### 3.1 Photopea (Ivan Kutskir)

- **Stack**: Pure JavaScript + GLSL (WebGL), no frameworks
- **Architecture**:
  - WebGL for ALL layer compositing, blend modes, adjustments, filters
  - CPU fallback when WebGL unavailable
  - Layer styles cached in GPU memory
  - Smart Objects with filter stack (re-applied on change)
  - 2048×1152, 10 layers: 850ms CPU → 55ms GPU
- **Key Insight**: "Modern computers run machine code. Both JS and C can be efficient if written right. GPU through WebGL is the key."
- **Filters**: Implemented as GLSL shaders (Gaussian blur, sharpen, noise, clouds, etc.)
- **Adjustments**: Levels, Curves, Hue/Sat, Color Balance, Vibrance, B&W, Gradient Map, Selective Color — all as shaders

### 3.2 Polarr Next

- **Stack**: WebGL2 (main pipeline), TensorFlow (AI), WASM (RawSpeed, Exiv2, Lensfun)
- **Architecture**: Modular pipeline framework (`@polarr-next`)
  - Offscreen renderer with managed WebGL context (main thread + worker)
  - Pipeline steps registered as modules
  - Global + Local adjustments with mask groups (radial, gradient)
  - Mask blending: ADD/SUBTRACT operations
- **Key Insight**: Separation of pipeline framework from operations; WebWorker for AI

### 3.3 Pixlr (Rewrite from Flash)

- **Stack**: 99% TypeScript, no frameworks, custom WebGL filters
- **Architecture**: Custom renderer, all filters in WebGL
- **Key Insight**: "Browser is a shitty environment for this kind of app. Performance is a struggle at every step."

### 3.4 GIMP / GEGL

- **Architecture**: **Node-based data flow graph (DAG)**
  - GeglBuffer: tiled, sparse, larger-than-RAM, multi-threaded
  - OpenCL acceleration, hybrid CPU/GPU
  - Subgraph caching for non-destructive editing
  - Mipmap preview rendering (zoomed out = 25%/6.25% pixels)
  - Operations in scRGB (32-bit float linear RGBA)
- **Key Insight**: Graph-based = maximum flexibility for Smart Filters, layer effects, adjustment layers

### 3.5 PhotoSplice (Rust + WASM)

- **Architecture**: Engine-first, headless-first
  - Commands with typed serializable parameters
  - CPU reference (Rust + rayon) + GPU (WGSL) implementations
  - Immutable snapshots, copy-on-write 256² tiles
  - Determinism: same input → same output (CPU/GPU parity ≤1/255)
  - wgpu compute/render pipelines with specialized shaders per blend family

### 3.6 Patina (WebGL2 + WebAssembly)

- **Pipeline**: Two-pass WebGL2
  1. Develop shader → RGBA16F linear-light framebuffer
  2. Display pass → tone-map to screen
  - Same shader for preview AND export (WYSIWYG)
  - Local adjustments: radial/linear gradient masks with on-canvas handles
  - RAW decode: libraw-wasm (web, 8-bit) / native Rust (16-bit)

### 3.7 mini-gl / glfx.js (Evan Wallace)

- **glfx.js**: 3.5k★, MIT, WebGL filter library
  - Chainable API: `canvas.draw(texture).filter(params).update()`
  - Filters: brightness/contrast, curves, denoise, hue/sat, noise, sepia, unsharp mask, vibrance, vignette, lens blur, tilt-shift, triangle blur, zoom blur, color halftone, dot screen, edge work, hexagonal pixelate, ink, bulge/pinch, matrix warp, perspective, swirl
- **webgl-filter**: Full editor demo, core moved to glfx.js

### 3.8 Key Architectural Patterns

| Pattern                         | Used By                                      | Pros                                | Cons                                     |
| ------------------------------- | -------------------------------------------- | ----------------------------------- | ---------------------------------------- |
| **Linear Pipeline**             | Photopea (current), glfx.js                  | Simple, fast                        | Hard to insert/reorder; no Smart Filters |
| **Filter Graph (DAG)**          | GEGL, PhotoSplice, Polarr, OpenRV            | Non-destructive, reusable, parallel | Complex; caching invalidation            |
| **Layer Stack + Operations**    | `ph` (current), Photopea (adjustment layers) | Familiar Photoshop model            | Operations baked per layer               |
| **Smart Object + Filter Stack** | Photopea, Photoshop                          | True non-destructive                | Re-compute on any change                 |
| **Tile-Based / Mipmap**         | GEGL, PhotoSplice, Photopea (implied)        | Large images, zoom-independent      | Complex implementation                   |

---

## 4. Filter Implementation Strategy

### 4.1 Current `ph` Architecture Analysis

**Existing Filter System** (`src/tools/functions.ts`, `src/contexts/presentation-evaluator.ts`):

- CSS `CanvasRenderingContext2D.filter` for: `blur`, `grayscale`, `sepia`, `saturate`, `brightness`, `contrast`
- **Limitation**: Browser support incomplete (Safari <17.6); refused via `requireCanvasFilter()`
- **Tools using it**: `blur`, `color` (grayscale/sepia/saturation), `levels` (brightness/contrast)
- **Raster Processors** (commit: `raster`): `invert`, `sharpen`, `smudge`, `dodge`, `burn`, `sponge`, `clone-stamp`, `red-eye`, `spot-healing`, `healing-brush`, `patch`, `color-replacement`, `eraser`, `magic-eraser`, `paint-bucket`, `brush`, `pencil`
- **Durable Replay**: `apply-filter` (CSS filters) and `apply-raster-processor` (pixel ops) in history-model

**Gap**: CSS filters cover only basic adjustments. No Photoshop-compatible blend modes, curves, hue/sat, color balance, selective color, artistic filters, distortions, etc.

### 4.2 WebGL Fragment Shader Library Design

**Required Shaders for Photoshop Parity**:

#### Blend Modes (27+)

All implemented in `glsl-blend` (MIT) — port to TypeScript/WebGL:

```
Normal, Dissolve, Darken, Multiply, Color Burn, Linear Burn, Darker Color,
Lighten, Screen, Color Dodge, Linear Dodge, Lighter Color,
Overlay, Soft Light, Hard Light, Vivid Light, Linear Light, Pin Light, Hard Mix,
Difference, Exclusion, Subtract, Divide,
Hue, Saturation, Color, Luminosity
```

#### Adjustments (CSS filter replacement + extensions)

| Adjustment          | Implementation                                                 |
| ------------------- | -------------------------------------------------------------- |
| **Levels**          | 3-channel LUT (256×3) or piecewise linear in shader            |
| **Curves**          | Catmull-Rom spline interpolation; 1D texture (256) per channel |
| **Hue/Saturation**  | RGB→HSL→modify→RGB in shader (or matrix)                       |
| **Color Balance**   | 3×3 matrix per tonal range (shadows/midtones/highlights)       |
| **Vibrance**        | Non-linear saturation boost (protect skin tones)               |
| **Selective Color** | CMYK simulation in shader per color range                      |
| **Channel Mixer**   | 4×4 matrix (RGBA)                                              |
| **Gradient Map**    | 1D gradient texture lookup by luminance                        |
| **Posterize**       | `floor(val * levels) / levels`                                 |
| **Threshold**       | `step(threshold, val)`                                         |
| **Invert**          | `1.0 - val`                                                    |
| **Black & White**   | Luminance + channel mixer                                      |

#### Blurs (Separable Convolution)

| Blur                            | Kernel                 | Implementation                                        |
| ------------------------------- | ---------------------- | ----------------------------------------------------- |
| **Gaussian**                    | Separable 1D (σ-based) | 2-pass (horiz + vert); texture filtering optimization |
| **Box**                         | Uniform                | Separable; fast                                       |
| **Motion**                      | 1D line                | Single pass with oriented sampling                    |
| **Radial/Zoom**                 | Polar coordinates      | Center + strength params                              |
| **Lens/Bokeh**                  | Hexagonal (6-blade)    | 3 rhombi separable; float texture for brightness      |
| **Surface**                     | Variable radius        | Depth map driven                                      |
| **Shape/Field/Iris/Tilt-Shift** | Custom kernels         | Parametric                                            |

#### Noise & Sharpening

| Filter            | Implementation                               |
| ----------------- | -------------------------------------------- |
| **Add Noise**     | Hash-based random (blue noise)               |
| **Reduce Noise**  | Bilateral / Non-local means (compute shader) |
| **Median**        | Sort 3×3/5×5 in shader (slow) or compute     |
| **Unsharp Mask**  | `original + (original - blur) * amount`      |
| **Smart Sharpen** | Edge-aware (bilateral-guided)                |
| **High Pass**     | `original - blur + 0.5`                      |

#### Distortions (Coordinate Warping)

| Filter               | Implementation                     |
| -------------------- | ---------------------------------- |
| **Pinch/Spherize**   | Polar coordinate warp              |
| **Twirl**            | Angle = radius × strength          |
| **Ripple/Wave**      | Sinusoidal offset                  |
| **Glass**            | Normal map displacement            |
| **Ocean Ripple**     | Combined wave + glass              |
| **Displace**         | Displacement map (RGB → XY offset) |
| **Lens Correction**  | Polynomial radial distortion       |
| **Perspective/Warp** | Homography matrix                  |

#### Stylize & Artistic (Multi-pass / Compute)

| Filter           | Approach                                              |
| ---------------- | ----------------------------------------------------- |
| **Oil Paint**    | Bilateral + quantization (compute)                    |
| **Watercolor**   | Edge detection + paper texture + color simplification |
| **Poster Edges** | Edge detect + posterize                               |
| **Cutout**       | Quantization + edge detect                            |
| **Dry Brush**    | Texture + edge preserve                               |
| **Film Grain**   | Blue noise + temporal                                 |

### 4.3 Shader Architecture for `ph`

```
src/
├── shaders/
│   ├── core/
│   │   ├── quad.vert              # Full-screen quad
│   │   ├── blendModes.frag        # All 27+ blend modes (uniform int)
│   │   ├── colorSpace.frag        # sRGB ↔ Linear ↔ OKLab ↔ XYZ
│   │   └── convolution.frag       # Generic separable convolution
│   ├── adjustments/
│   │   ├── levels.frag            # 3-channel LUT
│   │   ├── curves.frag            # Catmull-Rom 1D texture
│   │   ├── hueSaturation.frag     # HSL matrix
│   │   ├── colorBalance.frag      # 3×3×3 matrix
│   │   ├── vibrance.frag          # Non-linear sat
│   │   ├── selectiveColor.frag    # CMYK per range
│   │   ├── channelMixer.frag      # 4×4 matrix
│   │   ├── gradientMap.frag       # 1D gradient texture
│   │   ├── posterize.frag
│   │   ├── threshold.frag
│   │   ├── invert.frag
│   │   └── blackWhite.frag
│   ├── blurs/
│   │   ├── gaussian.frag          # 2-pass separable
│   │   ├── box.frag
│   │   ├── motion.frag
│   │   ├── radial.frag
│   │   ├── lens.frag              # Hexagonal bokeh
│   │   └── tiltShift.frag
│   ├── distortions/
│   │   ├── pinch.frag
│   │   ├── twirl.frag
│   │   ├── ripple.frag
│   │   ├── displace.frag
│   │   ├── perspective.frag
│   │   └── lensCorrection.frag
│   ├── noise/
│   │   ├── addNoise.frag
│   │   ├── median.frag
│   │   └── bilateral.frag         # Compute shader preferred
│   ├── sharpen/
│   │   ├── unsharpMask.frag
│   │   ├── smartSharpen.frag
│   │   └── highPass.frag
│   └── artistic/
│       ├── oilPaint.wgsl          # Compute
│       ├── watercolor.wgsl
│       └── filmGrain.frag
├── webgl/
│   ├── FilterRegistry.ts          # Shader compilation cache
│   ├── FilterPipeline.ts          # Chain filters (FBO ping-pong)
│   ├── TexturePool.ts             # Reuse render targets
│   └── UniformBuffer.ts           # Efficient uniform updates
└── webgpu/
    ├── ComputePipeline.ts         # For bilateral, artistic, AI post-process
    ├── WorkgroupMemory.ts         # Tiled convolution
    └── ShaderCompiler.ts          # WGSL with #include support
```

### 4.4 Integration with Existing `ph` Pipeline

**Current Flow** (from `layer-renderer.ts`, `presentation-evaluator.ts`):

1. Layer has `operations: LayerOperation[]` (affine + filters)
2. `getPresentationFilter()` → CSS filter string (`blur(5px) grayscale(50%) ...`)
3. `drawEvaluatedPresentation()` → `ctx.filter = filterString; ctx.drawImage()`

**New Flow** (WebGL/WebGPU):

1. Layer operations → **Filter Graph Nodes** (not CSS string)
2. **FilterPipeline** compiles graph → WebGL/WebGPU command sequence
3. **TexturePool** allocates intermediate render targets (FBOs)
4. Execute passes: `source → [filter1] → [filter2] → ... → output`
5. Result: `ImageBitmap` or `OffscreenCanvas` → layer bitmap

**Fallback Chain**:

```
WebGPU Compute/Render → WebGL2 Fragment/Compute → Canvas2D (CSS filter) → CPU (WASM/JS)
```

**Smart Filter Architecture** (GEGL-style):

```
Layer
├── source: BitmapSource | VectorSource | TextSource
├── filterGraph: FilterNode[]  # Non-destructive, reorderable, maskable
│   ├── FilterNode { id, type, params, enabled, mask?, blendMode?, opacity? }
│   └── ...
├── bakedBitmap?: BitmapSource  # Cached result
└── presentationBounds?: Pos    # For transformed filters
```

---

## 5. Proposed Architecture for `ph`

### 5.1 High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                        ph Application                            │
├─────────────────────────────────────────────────────────────────┤
│  UI Layer (React)                                               │
│  ├── ToolbarRight (Options Bars)                                │
│  ├── Layers Panel (Filter Graph UI)                             │
│   └── Properties Panel (AI Model Config)                        │
├─────────────────────────────────────────────────────────────────┤
│  Store (Zustand/Redux-like)                                     │
│  ├── Document State (layers, selections, history)               │
│  ├── Filter Graph State (per-layer node graphs)                 │
│  └── AI Model State (loaded models, inference queue)            │
├─────────────────────────────────────────────────────────────────┤
│  Rendering Engine                                               │
│  ├── WebGL2 Renderer (current + new shaders)                    │
│  ├── WebGPU Renderer (compute + render pipelines)               │
│  ├── FilterPipeline (graph → GPU commands)                      │
│  ├── TexturePool (FBO/render target management)                 │
│  └── Fallback Chain (WebGPU → WebGL2 → Canvas2D → CPU)          │
├─────────────────────────────────────────────────────────────────┤
│  AI Inference Layer                                             │
│  ├── ModelManager (Transformers.js + ONNX Runtime Web)          │
│  ├── InferenceQueue (WebWorker, prioritized)                    │
│  ├── Pre/Post Processing (WASM/WebGPU)                          │
│  └── Result Cache (by input hash + params)                      │
├─────────────────────────────────────────────────────────────────┤
│  History / Durable Replay                                       │
│  ├── Filter Graph → Durable Operations (apply-filter-graph)     │
│  ├── AI Inference → Durable (apply-ai-model: modelId, params)  │
│  └── Replay: Re-execute graph / Re-run inference                │
└─────────────────────────────────────────────────────────────────┘
```

### 5.2 Filter Graph Data Model

```typescript
// src/filters/types.ts

type FilterNodeId = string & { readonly __filterNodeId: unique symbol };

interface FilterNodeBase {
  id: FilterNodeId;
  type: FilterType;
  enabled: boolean;
  opacity: number; // 0-1
  blendMode: BlendMode; // 27+ modes
  mask?: MaskReference; // Optional raster/vector mask
}

type FilterType =
  | 'adjustment.levels'
  | 'adjustment.curves'
  | 'adjustment.hueSaturation'
  | 'adjustment.colorBalance'
  | 'adjustment.vibrance'
  | 'adjustment.selectiveColor'
  | 'adjustment.channelMixer'
  | 'adjustment.gradientMap'
  | 'adjustment.posterize'
  | 'adjustment.threshold'
  | 'adjustment.invert'
  | 'adjustment.blackWhite'
  | 'blur.gaussian'
  | 'blur.box'
  | 'blur.motion'
  | 'blur.radial'
  | 'blur.lens'
  | 'blur.tiltShift'
  | 'sharpen.unsharpMask'
  | 'sharpen.smartSharpen'
  | 'sharpen.highPass'
  | 'noise.add'
  | 'noise.reduce'
  | 'noise.median'
  | 'distort.pinch'
  | 'distort.twirl'
  | 'distort.ripple'
  | 'distort.displace'
  | 'distort.perspective'
  | 'distort.lensCorrection'
  | 'artistic.oilPaint'
  | 'artistic.watercolor'
  | 'artistic.filmGrain'
  // AI Filters
  | 'ai.faceDetection'
  | 'ai.faceMesh'
  | 'ai.selfieSegmentation'
  | 'ai.objectDetection'
  | 'ai.segmentation' // SAM
  | 'ai.superResolution'
  | 'ai.denoise'
  | 'ai.colorize'
  | 'ai.inpaint'
  | 'ai.depthEstimation'
  | 'ai.poseEstimation';

interface FilterGraph {
  nodes: Map<FilterNodeId, FilterNode>;
  edges: FilterNodeId[]; // Topological order (DAG)
  input: 'source' | FilterNodeId; // Source bitmap or previous node
  output: FilterNodeId; // Final output node
}

interface LayerFilterState {
  graph: FilterGraph;
  bakedBitmap?: BitmapSource;
  bakedRevision: number;
  isDirty: boolean;
}
```

### 5.3 AI Model Integration

```typescript
// src/ai/ModelManager.ts

interface AIModelConfig {
  id: string; // e.g., 'Xenova/slimsam-77-uniform'
  task: 'segmentation' | 'detection' | 'classification' | 'depth' | 'pose';
  backend: 'webgpu' | 'wasm' | 'auto';
  dtype: 'fp32' | 'fp16' | 'q8' | 'q4';
  inputSize: { width: number; height: number };
  maxBatchSize: number;
}

interface InferenceRequest {
  id: string;
  modelId: string;
  input: ImageBitmap | OffscreenCanvas | HTMLCanvasElement;
  params: Record<string, unknown>;
  priority: 'realtime' | 'interactive' | 'background';
  resolve: (result: InferenceResult) => void;
  reject: (error: Error) => void;
}

interface InferenceResult {
  // Segmentation
  masks?: ImageBitmap[]; // Binary/multiclass masks
  labels?: string[]; // Class labels
  scores?: number[]; // Confidence scores
  // Detection
  boxes?: Float32Array; // [x1, y1, x2, y2, score, classId]...
  // Keypoints
  keypoints?: Float32Array; // [x, y, z?, score]...
  // Depth
  depthMap?: ImageBitmap; // Normalized 0-1 or metric
  // Metadata
  inferenceTimeMs: number;
  modelVersion: string;
}
```

**Model Loading Strategy**:

1. **Lazy Load**: Download on first use (Transformers.js auto-caches)
2. **Progressive**: Load q4 first (fast), upgrade to fp16/q8 in background
3. **WebWorker**: All inference off main thread
4. **Batching**: Queue multiple requests, process in micro-batches
5. **Caching**: LRU cache by `(modelId, inputHash, paramsHash)`

### 5.4 Performance Targets

| Metric                  | Desktop (dGPU) | Tablet (iGPU) | Mobile |
| ----------------------- | -------------- | ------------- | ------ |
| **Preview FPS** (1080p) | 60             | 30            | 20     |
| **Export Time** (4K)    | <2s            | <5s           | <10s   |
| **Model Load** (first)  | <3s            | <5s           | <8s    |
| **First Inference**     | <500ms         | <1s           | <2s    |
| **GPU Memory**          | <2GB           | <1GB          | <512MB |
| **System RAM**          | <4GB           | <2GB          | <1GB   |

**Optimization Strategies**:

- **Tile-based processing** for >4K images (256×256 tiles, mipmap pyramid)
- **Proxy resolution** for interactive preview (1/4 or 1/8 scale)
- **OffscreenCanvas + WebWorker** for all heavy lifting
- **Texture pooling** to avoid GC pressure
- **Shader compilation cache** (IndexedDB)
- **Model quantization** (q4 default, fp16 for quality)
- **ROI tracking** for video/real-time (skip detection every N frames)

---

## 6. Implementation Phases

### Phase 1: Foundation (Weeks 1-3)

**Goal**: Replace CSS filters with WebGL shader pipeline; add core adjustments

| Task | Deliverable                                                                                                           |
| ---- | --------------------------------------------------------------------------------------------------------------------- |
| 1.1  | WebGL2 renderer core: `FilterPipeline`, `TexturePool`, `ShaderRegistry`                                               |
| 1.2  | Blend mode shaders (port `glsl-blend` to TypeScript)                                                                  |
| 1.3  | Adjustment shaders: Levels, Curves, Hue/Sat, Color Balance, Vibrance, B&W, Invert, Posterize, Threshold, Gradient Map |
| 1.4  | Integrate with `presentation-evaluator.ts` → replace CSS filter string with filter graph                              |
| 1.5  | Fallback: WebGL2 → Canvas2D (CSS) → CPU                                                                               |
| 1.6  | Unit tests: pixel parity with Photoshop for each adjustment                                                           |
| 1.7  | E2E tests: filter preview, commit, undo/redo, history replay                                                          |

### Phase 2: Blur & Sharpen Family (Weeks 4-5)

| Task | Deliverable                                                      |
| ---- | ---------------------------------------------------------------- |
| 2.1  | Separable Gaussian blur (2-pass, texture filtering optimization) |
| 2.2  | Box, Motion, Radial, Zoom, Lens/Bokeh (hexagonal) blurs          |
| 2.3  | Tilt-Shift, Field, Iris blurs                                    |
| 2.4  | Unsharp Mask, Smart Sharpen (bilateral-guided), High Pass        |
| 2.5  | Smart Filter UI: non-destructive stack per layer                 |

### Phase 3: Distortions & Noise (Weeks 6-7)

| Task | Deliverable                                                                         |
| ---- | ----------------------------------------------------------------------------------- |
| 3.1  | Distort shaders: Pinch, Twirl, Ripple, Wave, Displace, Perspective, Lens Correction |
| 3.2  | Noise: Add (blue noise), Reduce (bilateral compute), Median                         |
| 3.3  | Artistic: Film Grain, basic Oil Paint/Watercolor stubs                              |

### Phase 4: AI Models - Face & Segmentation (Weeks 8-10)

| Task | Deliverable                                                                                    |
| ---- | ---------------------------------------------------------------------------------------------- |
| 4.1  | `ModelManager` with Transformers.js + ONNX Runtime Web                                         |
| 4.2  | WebWorker inference queue with prioritization                                                  |
| 4.3  | MediaPipe Face Detection integration (TFJS or `@mediapipe/tasks-vision`)                       |
| 4.4  | MediaPipe FaceMesh (478 landmarks)                                                             |
| 4.5  | MediaPipe Selfie Segmentation (landscape + general)                                            |
| 4.6  | SlimSAM-77 via Transformers.js (segmentation)                                                  |
| 4.7  | AI Filter Nodes: `ai.faceDetection`, `ai.faceMesh`, `ai.selfieSegmentation`, `ai.segmentation` |
| 4.8  | UI: Face-aware adjustments (skin smoothing, eye enhance, relighting)                           |

### Phase 5: AI Models - General Vision (Weeks 11-13)

| Task | Deliverable                                    |
| ---- | ---------------------------------------------- |
| 5.1  | YOLOv10n / DFINE-N object detection            |
| 5.2  | SwinIR / Real-ESRGAN super-resolution (WebGPU) |
| 5.3  | DnCNN / FFDNet denoising                       |
| 5.4  | DDColor colorization                           |
| 5.5  | LaMa inpainting (WebGPU, fp16)                 |
| 5.6  | DepthAnything depth estimation                 |
| 5.7  | MoveNet pose estimation                        |
| 5.8  | AI Filter Nodes for each                       |

### Phase 6: Smart Filters & Polish (Weeks 14-16)

| Task | Deliverable                                                 |
| ---- | ----------------------------------------------------------- |
| 6.1  | Full Filter Graph UI (Layers panel → Filter Stack)          |
| 6.2  | Filter masks (raster + vector) with ADD/SUBTRACT blend      |
| 6.3  | Filter reordering, enable/disable, parameter editing        |
| 6.4  | Smart Object filter stack (re-apply on source change)       |
| 6.5  | Durable replay: `apply-filter-graph` operation              |
| 6.6  | Performance: tile-based >4K, proxy preview, texture pooling |
| 6.7  | Documentation, migration guide, Photoshop parity tests      |

---

## 7. Risk Assessment & Mitigation

| Risk                                    | Likelihood | Impact | Mitigation                                                           |
| --------------------------------------- | ---------- | ------ | -------------------------------------------------------------------- |
| **WebGPU browser support < 85%**        | High       | Medium | Full WebGL2/WASM fallback; progressive enhancement                   |
| **Model download size > 50MB**          | High       | High   | Default q4 quantization (4-bit); lazy load; CDN caching              |
| **Mobile GPU memory OOM**               | Medium     | High   | Tile-based processing; proxy resolution; aggressive texture pooling  |
| **Safari WebGL `ctx.filter` bug**       | High       | Medium | Already handled via `requireCanvasFilter()`; WebGL shaders bypass    |
| **ONNX Runtime Web WebGPU bugs**        | Medium     | Medium | Pin ORT version; WASM fallback; test matrix in CI                    |
| **Transformers.js model compatibility** | Low        | Medium | Use Xenova-converted models; report upstream                         |
| **Photoshop parity gaps**               | High       | High   | Automated visual regression (pixel diff ≤1/255); manual spot-checks  |
| **History replay divergence**           | Medium     | High   | Durable operations for filter graph; deterministic replay            |
| **WebWorker communication overhead**    | Low        | Medium | Transferable objects (ImageBitmap, OffscreenCanvas); batch inference |
| **Shader compilation stutter**          | Medium     | Medium | Precompile at startup; cache in IndexedDB; async compile             |

---

## 8. Appendix

### 8.1 Key Resources & References

**Models & Runtimes**:

- Transformers.js: https://huggingface.co/docs/transformers.js
- ONNX Runtime Web: https://onnxruntime.ai/docs/get-started/with-javascript/web.html
- MediaPipe Tasks Vision: https://www.npmjs.com/package/@mediapipe/tasks-vision
- TFJS Models: https://github.com/tensorflow/tfjs-models
- Xenova Models (HF): https://huggingface.co/Xenova

**Shader Libraries**:

- glsl-blend: https://github.com/jamieowen/glsl-blend (MIT)
- glfx.js: https://github.com/evanw/glfx.js (MIT)
- Photoshop blend math: https://www.deepskycolors.com/apps/formulas-for-photoshop-blending-modes/
- WebGL Gaussian blur: https://www.songho.ca/webgl/webgl_blur.html

**Editor Architectures**:

- Photopea blog: https://blog.photopea.com/
- GEGL: https://gegl.org/
- PhotoSplice: https://github.com/eolix/PhotoSplice
- Polarr Next SDK: https://github.com/Polarrco/polarr-next-sdk
- Patina: https://github.com/joaopfsilva/patina

**WebGPU Compute**:

- WebGPU Samples: https://github.com/webgpu/webgpu-samples
- Learn WebGPU: https://eliemichel.github.io/LearnWebGPU/
- Joan León WebGPU Image Processing: https://joanleon.dev/en/webgpu-image-processing/

### 8.2 Shader Template (WebGL2 Fragment)

```glsl
// src/shaders/core/convolution.frag
#version 300 es
precision highp float;

in vec2 v_uv;
out vec4 fragColor;

uniform sampler2D u_source;
uniform vec2 u_texelSize;      // 1.0 / textureSize
uniform int u_kernelSize;      // Half kernel radius (e.g., 7 for 15-tap)
uniform float u_kernel[31];    // Half kernel weights (center + positive)
uniform vec2 u_direction;      // (1,0) horizontal or (0,1) vertical
uniform bool u_useLinearFilter; // Optimize with bilinear sampling

void main() {
  vec3 color = texture(u_source, v_uv).rgb * u_kernel[0];

  if (u_useLinearFilter) {
    // Optimized: pair samples using hardware bilinear interpolation
    for (int i = 1; i < u_kernelSize; i += 2) {
      float k = u_kernel[i] + u_kernel[i+1];
      float t = u_kernel[i+1] / k;
      vec2 offset = u_direction * (float(i) + t) * u_texelSize;
      color += texture(u_source, v_uv + offset).rgb * k;
      color += texture(u_source, v_uv - offset).rgb * k;
    }
  } else {
    for (int i = 1; i < u_kernelSize; i++) {
      vec2 offset = u_direction * float(i) * u_texelSize;
      color += texture(u_source, v_uv + offset).rgb * u_kernel[i];
      color += texture(u_source, v_uv - offset).rgb * u_kernel[i];
    }
  }

  fragColor = vec4(color, 1.0);
}
```

### 8.3 WGSL Compute Shader Template (WebGPU)

```wgsl
// src/shaders/webgpu/bilateral.wgsl
struct Params {
  width: u32,
  height: u32,
  sigmaSpatial: f32,
  sigmaRange: f32,
  radius: u32,
};

@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var inputTex: texture_2d<f32>;
@group(0) @binding(2) var outputTex: texture_storage_2d<rgba8unorm, write>;

@compute @workgroup_size(16, 16)
fn main(@builtin(global_invocation_id) id: vec3<u32>) {
  let coords = vec2<i32>(i32(id.x), i32(id.y));
  let size = vec2<i32>(i32(params.width), i32(params.height));

  if (coords.x >= size.x || coords.y >= size.y) { return; }

  let center = textureLoad(inputTex, coords, 0).rgb;
  var sum = vec3<f32>(0.0);
  var weightSum = 0.0;

  for (var ky = -i32(params.radius); ky <= i32(params.radius); ky++) {
    for (var kx = -i32(params.radius); kx <= i32(params.radius); kx++) {
      let sample = clamp(coords + vec2<i32>(kx, ky), vec2<i32>(0), size - 1);
      let neighbor = textureLoad(inputTex, sample, 0).rgb;

      let distSq = f32(kx*kx + ky*ky);
      let rangeSq = dot(neighbor - center, neighbor - center);

      let wSpatial = exp(-distSq / (2.0 * params.sigmaSpatial * params.sigmaSpatial));
      let wRange = exp(-rangeSq / (2.0 * params.sigmaRange * params.sigmaRange));
      let w = wSpatial * wRange;

      sum += neighbor * w;
      weightSum += w;
    }
  }

  let result = sum / weightSum;
  textureStore(outputTex, coords, vec4<f32>(result, 1.0));
}
```

### 8.4 Model Conversion Script (Python)

```python
# scripts/convert_model.py
# Convert PyTorch/TF/JAX → ONNX → Transformers.js compatible

import torch
from optimum.exporters.onnx import main_export

# Example: Convert SAM to ONNX for Transformers.js
main_export([
    "--model", "facebook/sam-vit-base",
    "--task", "image-segmentation",
    "--opset", "17",
    "--output", "./onnx/sam-vit-base",
    "--dtype", "fp16",  # or fp32
    "--optimize", "O4",  # ORT graph optimization
])

# Quantize to q4/q8
from optimum.onnxruntime import ORTQuantizer
from optimum.onnxruntime.configuration import AutoQuantizationConfig

quantizer = ORTQuantizer.from_pretrained("./onnx/sam-vit-base")
qconfig = AutoQuantizationConfig.avx512_vnni(is_static=False, per_channel=False)
quantizer.quantize(
    save_dir="./onnx/sam-vit-base-q8",
    quantization_config=qconfig,
)
```

### 8.5 `ph` Integration Checklist

- [ ] Add `@xenova/transformers` and `onnxruntime-web` to `package.json`
- [ ] Create `src/ai/ModelManager.ts` with WebWorker inference queue
- [ ] Create `src/webgl/FilterPipeline.ts` replacing CSS filter path
- [ ] Port `glsl-blend` to `src/shaders/core/blendModes.frag`
- [ ] Implement adjustment shaders (levels, curves, hue/sat, etc.)
- [ ] Update `presentation-evaluator.ts` to use filter graph
- [ ] Update `layer-renderer.ts` to consume `ImageBitmap` from pipeline
- [ ] Add Filter Graph UI to Layers panel (right-click layer → Filters)
- [ ] Durable operations: `apply-filter-graph`, `apply-ai-model`
- [ ] History adapter: convert filter graph → durable ops
- [ ] Durable replay: re-execute filter graph / re-run AI inference
- [ ] E2E tests: visual regression vs Photoshop baselines
- [ ] Performance benchmarks: 4K export, mobile preview, model load times

---

## 9. Next Steps

1. **Review this document** with stakeholders
2. **Prioritize Phase 1 tasks** based on product roadmap
3. **Set up CI/CD** for visual regression testing (Playwright + pixelmatch)
4. **Create spike branch** for WebGL filter pipeline proof-of-concept
5. **Evaluate WebGPU support** in target browser matrix (analytics)
6. **Select initial AI models** for MVP (face detection + segmentation)
7. **Allocate engineering capacity** (2-3 engineers for 16 weeks)

---

_Dated 2026-11-23. The original source claimed to use 50+ references and to verify model sizes, benchmarks, and licenses; this archive has no row-level citations or benchmark receipts to substantiate that claim._
