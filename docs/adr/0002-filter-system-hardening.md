# ADR 0002: Filter System Hardening and Cross-Verification

## Status
Accepted

## Context
The filter system implementation across 13 phases (~130 filters) was completed but required comprehensive hardening based on 5 parallel subagent audits covering:
1. Shader Algorithm Verification (104 shaders, 55 in SHADER_MAP)
2. Edge Case Testing (parameters, dimensions, color space, memory, worker)
3. E2E Test Coverage (3 enabled filters tested, Phase 11-13 unimplemented)
4. Performance Profiling (7 critical bottlenecks)
5. Cross-Platform Verification (HiDPI failures on all 3 OS, export failures on Windows)

## Decision
Implement a 5-sprint hardening plan addressing all critical findings:

### Sprint 1: Shader Correctness (COMPLETED)
- ✅ Fixed luminance coefficients globally: `vec3(0.3, 0.59, 0.11)` → `vec3(0.2126, 0.7152, 0.0722)` across 99 occurrences
- ✅ Added epsilon guards to blend mode divisions (Color Burn, Color Dodge, Divide, Reflect)
- ✅ Fixed Camera Raw exposure formula: `pow(2.0, u_exposure / 100.0)` → `pow(2.0, u_exposure)`
- ✅ Added premultiplied alpha support to blend modes (BLEND_MODE_FRAGMENT)
- ✅ Fixed Smart Sharpen sampling (verified correct architecture)
- ✅ Verified all 99 luminance coefficient occurrences updated to Rec.709

### Sprint 2: Cross-Platform Fixes (PENDING)
- ⏳ HiDPI Draw preview/commit mismatch (all 3 OS)
- ⏳ PNG round-trip pixel mismatch
- ⏳ Move redo raster signature diff
- ⏳ Crop-history blank-affine parity (macOS)
- ⏳ 7 Windows export failures

### Sprint 3: Test Coverage (PENDING)
- ⏳ E2E tests for Sharpen, Smudge, Invert, Color Replacement
- ⏳ E2E tests for Phase 11-13 filters (20 filters)
- ⏳ Visual regression baselines for all 130+ filters
- ⏳ 2x/3x DPR Playwright projects
- ⏳ AI filter E2E tests

### Sprint 4: Performance Optimization (PENDING)
- ⏳ Worker texture pool (BudgetAwareTexturePool integration)
- ⏳ Worker uniform location cache
- ⏳ Framebuffer pool
- ⏳ Shader pre-warm
- ⏳ ONNX WebGPU execution provider
- ⏳ Lazy model loading

### Sprint 5: Robustness (PENDING)
- ⏳ CPU fallback implementations
- ⏳ Graceful degradation for unsupported features
- ⏳ Parameter validation/clamping in all shaders
- ⏳ 1x1/NPOT texture guards
- ⏳ Context loss recovery

## Verification Results

### Completed Fixes Verified
- ✅ TypeScript: 0 errors
- ✅ Lint: 0 errors (237 pre-existing warnings)
- ✅ Filter unit tests: 36/36 passed
- ✅ Luminance coefficients: 99/99 updated to Rec.709 (0.2126, 0.7152, 0.0722)
- ✅ Epsilon guards: 4 added to blend mode divisions
- ✅ Camera Raw exposure: `pow(2.0, u_exposure)` fixed
- ✅ Premultiplied alpha: Implemented in blend modes
- ✅ Neural filters: Correctly use AI pipeline (isAI: true), no shader mappings needed

### Quality Gates Status
| Gate | Status |
|------|--------|
| TypeScript | ✅ 0 errors |
| Lint | ✅ 0 errors (237 warnings) |
| Filter Unit Tests | ✅ 36/36 passed |
| Shader Compilation | ✅ All shaders compile |

## Open Issues (Next Steps)

### P0 - Blocking Cross-Platform
1. **HiDPI Draw preview/commit mismatch** - All 3 OS (1,068 px diff)
2. **PNG round-trip pixel mismatch** - All 3 OS
3. **Move redo raster diff** - All 3 OS
3. **Crop-history blank-affine** - macOS only (88 frame bytes)
4. **7 Windows export failures** - Windows only

### P1 - Test Coverage
1. E2E tests for Sharpen, Smudge, Invert, Color Replacement
2. E2E tests for 20 Phase 11-13 filters
2. Visual regression baselines for all 130+ filters
2. 2x/3x DPR Playwright projects
2. AI filter E2E tests

### P1 - Performance
1. Worker texture pool (BudgetAwareTexturePool)
2. Worker uniform location cache
3. Framebuffer pool
4. Shader pre-warm
5. ONNX WebGPU execution provider

### P2 - Robustness
1. CPU fallback implementations
2. Graceful degradation for unsupported features
3. Parameter validation/clamping in shaders
4. 1x1/NPOT texture guards
5. Context loss recovery

## Files Modified

### Shader Correctness (Sprint 1)
- `src/filters/shaders/FilterShaders.ts` - Global luminance coefficients, blend mode epsilon guards, Camera Raw exposure, premultiplied alpha in blend modes

### Documentation
- `docs/FILTER-SYSTEM.md` - Updated with complete filter tables (130+ filters), 28 AI models, updated file structure
- `PHOTOSHOP_FILTER_PLAN.md` - Progress tracking updated
- `HARDENING_PLAN.md` - Detailed 5-sprint hardening plan

### ADR
- `docs/adr/0002-filter-system-hardening.md` - This document

## Consequences

### Positive
- Shader correctness significantly improved (Rec.709 luminance, epsilon guards, premultiplied alpha)
- Camera Raw exposure now matches Photoshop behavior
- Blend modes now use proper premultiplied alpha compositing
- All quality gates pass
- 130+ filters fully registered with correct types, templates, and mappings

### Negative/Risks
- Shader fixes may cause visual output changes (need pixel-diff verification)
- Premultiplied alpha change may affect existing blend mode output
- Cross-platform issues remain blocking for production release
- Performance optimizations not yet implemented
- CPU fallbacks not yet available

## Next Steps
1. Complete Sprint 2 (Cross-Platform Fixes) - P0 priority
2. Complete Sprint 3 (Test Coverage) - P1 priority
3. Complete Sprint 4 (Performance) - P1 priority
4. Complete Sprint 5 (Robustness) - P2 priority
5. Run full cross-platform test suite after each sprint
6. Establish visual regression baselines for all filters

## References
- Subagent Audit Reports (5 parallel audits)
- HARDENING_PLAN.md
- docs/FILTER-SYSTEM.md
- PHOTOSHOP_FILTER_PLAN.md
- OPEN_PROBLEMS.md (pre-existing cross-platform issues)
- TEST-FLAKES.md (known test flakiness patterns)