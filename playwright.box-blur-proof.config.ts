import baseConfig from './playwright.config.ts';
import { isCiEnvironment, qualificationAppProblem } from './src/engine/verification/filter-qualification.ts';

/**
 * Isolated PEWORK-2203 proof, not the existing production filter qualification or a receipt.
 * On demand: npm run test:e2e -- --config playwright.box-blur-proof.config.ts
 * The renderer annotation records the backend; neither creates a production receipt nor activates Box Blur.
 */
if (isCiEnvironment(process.env)) throw new Error('Box Blur proof is an on-demand local run');
const problem = qualificationAppProblem(process.env);
if (problem) throw new Error(problem);

export default {
  ...baseConfig,
  testMatch: '**/box-blur-proof.qualify.ts',
  workers: 1,
  retries: 0,
  fullyParallel: false,
};
