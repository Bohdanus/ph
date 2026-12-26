// Run by scripts/wsl-setup.sh before its first Git command. Does nothing outside WSL.
import { assertNativeWslCheckout } from './lib/wsl-task-fleet.mjs';

try {
  assertNativeWslCheckout(process.argv[2] ?? process.cwd());
} catch (error) {
  console.error(`ERROR: ${error.message}`);
  process.exitCode = 1;
}
