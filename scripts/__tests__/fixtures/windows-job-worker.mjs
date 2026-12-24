import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const self = fileURLToPath(import.meta.url);
const [mode, value] = process.argv.slice(2);
if (mode === 'allocate' || mode === 'allocate-child') {
  try {
    const bytes = Buffer.alloc(Number(value) * 1024 * 1024, 1);
    if (mode === 'allocate-child') {
      console.log('allocation-ok');
    } else {
      const result = spawnSync(process.execPath, [self, 'allocate-child', value], { stdio: 'inherit' });
      process.exitCode = result.status ?? 1;
    }
    // Keep the parent allocation live while the child runs.
    if (bytes[0] !== 1) throw new Error('allocation was not retained');
  } catch (error) {
    console.error('allocation-failed', error.message);
    process.exitCode = 77;
  }
} else if (mode === 'hold') {
  writeFileSync(value, String(process.pid));
  setInterval(() => {}, 1000);
} else if (mode === 'orphan') {
  const child = spawn(process.execPath, [self, 'hold', value], { detached: true, stdio: 'ignore' });
  writeFileSync(value, String(child.pid));
  child.unref();
} else if (mode === 'tree') {
  const result = spawnSync(process.execPath, [self, 'hold', value], { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} else {
  process.exitCode = 2;
}
