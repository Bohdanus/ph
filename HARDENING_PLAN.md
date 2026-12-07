# Filter System Hardening Plan

Based on 5 parallel subagent audits covering:
1. **Shader Algorithm Verification** (104 shaders, 55 in SHADER_MAP)
2. **Edge Case Testing** (parameter boundaries, dimensions, color space, memory, worker)
3. **E2E Test Coverage** (3 enabled filters tested, 19 disabled, Phase 11-13 unimplemented)
4. **Performance Profiling** (5 critical bottlenecks identified)
5. **Cross-Platform Verification** (HiDPI failures on all 3 OS, export failures on Windows)

---

## CRITICAL FINDINGS

### Shader Correctness (P0 - Immediate)
- **Luminance coefficients WRONG in 40+ shaders**: Using `vec3(0.3, 0.59, 0.11)` instead of Rec.709 `vec3(0.2126, 0.7152, 0.0722)`
- **Blend mode division by zero**: Color Burn, Color Dodge, Reflect lack epsilon guards
- **Camera Raw exposure formula WRONG**: `pow(2.0, exposure/100)` vs Photoshop's `pow(2.0, exposure)`
- **Smart Sharpen/Noise Reduction sample `u_input` not current result** - bug in blur/sharpen chain
- **Alpha compositing WRONG**: No premultiplied alpha anywhere; blend modes copy `base.a`
- **Artistic filters use fixed-angle strokes** vs Photoshop's gradient-adaptive strokes

### Cross-Platform Failures (P0 - Blocking)
- **HiDPI Draw preview/commit mismatch**: All 3 OS (1,068 px diff, max delta 1)
- **PNG round-trip pixel mismatch**: All 3 OS (first diff at 147,145 green channel)
- **Move redo raster signature diff**: All 3 OS
- **Crop-history blank-affine parity**: macOS only (88 frame bytes)
- **7 export visual failures**: Windows only

### Missing Test Coverage (P1)
- **Phase 11-13 filters**: 0% E2E coverage (6+10+4=20 filters)
- **Sharpen, Smudge, Invert, Color Replacement**: No E2E tests
- **AI filters**: 0% E2E coverage (11 neural + 5 base AI filters)
- **Visual regression baselines**: Missing for all new filters
- **Cross-browser DPR testing**: No 2x/3x test projects

### Performance Bottlenecks (P1)
1. **No texture pool in worker** → 5-20ms/node allocation
2. **No uniform location cache in worker** → 10-30 getUniformLocation/frame
3. **Per-node framebuffer allocation** → 1-3ms/node
4. **Shader compilation on-demand** → 5-15ms first use
5. **AI model download + WASM init** → 2-10s cold start
6. **Sequential execution only** → 2-10x slower for complex graphs
7. **No CPU fallback** → Complete failure on unsupported HW

---

## HARDENING SPRINTS

### Sprint 1: Shader Correctness (Week 1-2)
| Task | Files | Effort |
|------|-------|--------|
| Fix luminance coefficients globally | `FilterShaders.ts` (40+ shaders), blend modes | 2 days |
| Add epsilon guards to blend divisions | `BLEND_MODE_FRAGMENT` | 0.5 days |
| Fix Camera Raw exposure formula | `CAMERA_RAW_FRAGMENT` | 1 day |
| Fix Smart Sharpen/Noise Reduction source sampling | `SMART_SHARPEN_FRAGMENT`, denoise shaders | 1 day |
| Add premultiplied alpha to blend modes | `BLEND_MODE_FRAGMENT`, compositing shaders | 2 days |
| Fix Filter Gallery dispatcher | `FILTER_GALLERY_FRAGMENT` | 1 day |

### Sprint 2: Cross-Platform Fixes (Week 2-3)
| Task | Files | Effort |
|------|-------|--------|
| Fix HiDPI Draw preview/commit mismatch | `layer-renderer.ts`, materialization | 3 days |
| Fix PNG round-trip pixel mismatch | Export pipeline, color space handling | 2 days |
| Fix Move redo raster diff | `useLayer.ts`, transform accumulation | 2 days |
| Fix Crop-history blank-affine (macOS) | Crop tool, blank layer materialization | 2 days |
| Fix Windows export failures | Export pipeline, Chrome version pin | 2 days |

### Sprint 3: Test Coverage (Week 3-4)
| Task | Files | Effort |
|------|-------|--------|
| Add E2E tests for Sharpen, Smudge, Invert, Color Replacement | `e2e/filter-tools.spec.ts` | 3 days |
| Add E2E tests for Phase 11-13 filters (20 filters) | `e2e/filter-tools.spec.ts` | 5 days |
| Add visual regression baselines for all filters | `e2e/visual-regression.spec.ts` | 2 days |
| Add 2x/3x DPR Playwright projects | `playwright.config.ts` | 1 day |
| Add AI filter E2E tests | `e2e/ai-filters.spec.ts` | 3 days |

### Sprint 4: Performance Optimization (Week 4-5)
| Task | Files | Effort |
|------|-------|--------|
| Add texture pool to worker | `filter-worker.ts` + `BudgetAwareTexturePool` | 2 days |
| Add uniform location cache to worker | `filter-worker.ts:667-680` | 1 day |
| Add framebuffer pool | `FilterRenderer.ts:156-168` | 1 day |
| Add shader pre-warm | `FilterRenderer.ts:57-73` | 1 day |
| Add ONNX WebGPU execution provider | `AIModelManager.ts:74-77` | 2 days |
| Add lazy model loading | `AIModelManager.ts` | 1 day |

### Sprint 5: Robustness (Week 5-6)
| Task | Files | Effort |
|------|-------|--------|
| Add CPU fallback implementations | `src/filters/cpu/` new folder | 5 days |
| Add graceful degradation for unsupported features | `filter-worker.ts`, `FilterRenderer.ts` | 2 days |
| Add parameter validation/clamping in all shaders | `FilterShaders.ts` | 2 days |
| Add 1x1 texture handling / NPOT guards | `FilterShaders.ts`, `TexturePoolImpl` | 1 day |
| Add graceful degradation for context loss | `filter-worker.ts`, `FilterRenderer.ts` | 2 days |

---

## VERIFICATION CHECKLIST

### Before Sprint 1 Complete
- [ ] All luminance coefficients = `vec3(0.2126, 0.7152, 0.0722)`
- [ ] All blend mode divisions have `max(denom, 1e-6)`
- [ ] Camera Raw exposure = `pow(2.0, u_exposure)`
- [ ] Smart Sharpen samples current result, not `u_input`
- [ ] Blend modes use premultiplied alpha
- [ ] Filter Gallery dispatches to actual shaders

### Before Sprint 2 Complete
- [ ] HiDPI Draw preview = commit (pixel-perfect on 1x, 2x, 3x)
- [ ] PNG round-trip = pixel-identical
- [ ] Move redo = pixel-identical to original
- [ ] Crop-history blank-affine passes on macOS
- [ ] All 7 Windows export baselines pass

### Before Sprint 3 Complete
- [ ] 100% E2E coverage for enabled filters
- [ ] Visual regression baselines for all 130+ filters
- [ ] 2x/3x DPR tests pass on all browsers
- [ ] AI filter E2E tests pass (with mock models)

### Before Sprint 4 Complete
- [ ] Worker texture pool hit rate > 80%
- [ ] Uniform cache eliminates getUniformLocation calls
- [ ] Framebuffer pool eliminates allocation overhead
- [ ] Shader pre-warm < 500ms cold start
- [ ] WebGPU EP for ONNX 3-5x faster inference

### Before Sprint 5 Complete
- [ ] CPU fallbacks for all filter categories
- [ ] Graceful degradation on context loss
- [ ] All shaders have parameter clamping
- [ ] 1x1 / NPOT textures handled
- [ ] Context loss recovery works

---

## RISK REGISTER

| Risk | Probability | Impact | Mitigation |
|------|-------------|--------|------------|
| Shader fixes break visual output | High | High | Pixel-diff against Photoshop references; golden master tests |
| Cross-platform fixes introduce regressions | Medium | High | Run full test suite on all 3 OS after each fix |
| Shader pre-warm increases startup time | Low | Medium | Lazy compile; only pre-warm used shaders |
| CPU fallback quality gap | Medium | Medium | Document quality difference; allow user override |
| WebGPU ONNX not available on Safari | Medium | Medium | Keep WASM fallback; feature detect |

---

## SUCCESS CRITERIA

**Definition of Done:**
1. All 5 subagent audit findings addressed
2. All quality gates pass (TypeScript 0, Lint 0, Tests pass)
3. Cross-platform tests pass on Linux, macOS, Windows
3. Visual regression baselines established for all 130+ filters
4. Performance: <100ms for typical 5-filter chain on 2K image
5. Cold start < 2s (including model loading)
6. Graceful degradation on all unsupported platforms

---

## OWNERSHIP

| Area | Owner |
|------|-------|
| Shader Correctness | Graphics Engineer |
| Cross-Platform | Platform Engineer |
| E2E Test Coverage | QA Engineer |
| Performance | Performance Engineer |
| Robustness/CPU Fallbacks | Systems Engineer |

---

*Generated from 5 parallel subagent audits on 2026-12-07*
