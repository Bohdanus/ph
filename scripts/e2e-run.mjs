import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './lib/entrypoint.mjs';

export { findFreePort, isPortFree, reservePort, resolvePort } from './e2e-run/port.mjs';

export { acquireE2ELocks } from './e2e-run/lock.mjs';

export { runOutputPaths, resolvePlaywrightCli } from './e2e-run/output.mjs';

export { assertOwnServer, runPlaywright, run, main } from './e2e-run/index.mjs';

// Place the entire local run inside the boundary before it acquires suite locks.
if (isEntryPoint(import.meta.url)) {
  const script = (name) => fileURLToPath(new URL(name, import.meta.url));
  const child = spawn(
    process.execPath,
    [script('./e2e-memory-cap.mjs'), '--', process.execPath, script('./e2e-run/cli.mjs'), ...process.argv.slice(2)],
    { stdio: 'inherit' }
  );
  const forward = (signal) => () => child.kill(signal);
  const onInt = forward('SIGINT');
  const onTerm = forward('SIGTERM');
  const onHup = forward('SIGHUP');
  process.on('SIGINT', onInt);
  process.on('SIGTERM', onTerm);
  process.on('SIGHUP', onHup);
  child.once('error', (error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
  child.once('exit', (code, signal) => {
    process.off('SIGINT', onInt);
    process.off('SIGTERM', onTerm);
    process.off('SIGHUP', onHup);
    process.exitCode = signal ? 128 + (constants.signals[signal] ?? 1) : (code ?? 1);
  });
}
