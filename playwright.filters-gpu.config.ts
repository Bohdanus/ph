import baseConfig from './playwright.config.ts';
import { filtersQualificationConfig } from './src/engine/verification/filter-qualification.ts';

/**
 * The filter GPU qualification run (PEWORK-1029): the shared configuration, the qualification specs only,
 * no retries, one worker, a JSON report, and a renderer probe that FAILS the run on anything but a hardware
 * GPU. Local and on demand: `npm run qualify:filters:local` (it refuses under CI). See
 * docs/briefs/filter-gpu-qualification.md.
 */
export default filtersQualificationConfig(baseConfig, process.env);
