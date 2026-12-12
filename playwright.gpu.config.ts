import baseConfig from './playwright.config.ts';
import { gpuHarnessConfig } from './src/engine/verification/gpu-playwright-config.ts';

/**
 * The GPU harness run (PEWORK-213): the shared configuration, the harness spec only, the software
 * adapter's launch flags when `PH_GPU_PROFILE=software`, and a run that FAILS when there is no
 * WebGPU adapter. See docs/implementation/ph-gpu-verification-harness.md for how to run it.
 */
export default gpuHarnessConfig(baseConfig, process.env);
