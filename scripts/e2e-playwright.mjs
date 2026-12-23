import { spawn } from 'node:child_process';
import { constants } from 'node:os';
import { resolvePlaywrightCli } from './e2e-run/output.mjs';

const child = spawn(process.execPath, [resolvePlaywrightCli(), ...process.argv.slice(2)], { stdio: 'inherit' });
const forward = (signal) => () => child.kill(signal);
const onInt = forward('SIGINT');
const onTerm = forward('SIGTERM');
process.on('SIGINT', onInt);
process.on('SIGTERM', onTerm);
child.once('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.once('exit', (code, signal) => {
  process.off('SIGINT', onInt);
  process.off('SIGTERM', onTerm);
  process.exitCode = signal ? 128 + (constants.signals[signal] ?? 1) : (code ?? 1);
});
