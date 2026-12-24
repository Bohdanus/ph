// A stand-in for `systemctl --user stop <unit>`: it records the call and ends the process group of that unit only.
import { appendFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const root = process.env.PH_FAKE_LINUX_ROOT;
const args = process.argv.slice(2);
appendFileSync(join(root, 'systemctl.log'), JSON.stringify(args) + '\n');
if (process.env.PH_FAKE_SYSTEMCTL_MODE === 'fails') {
  console.error('Failed to connect to bus: No medium found');
  process.exit(1);
}
if (args[0] === '--user' && args[1] === 'stop') {
  try {
    const group = Number(readFileSync(join(root, 'units', args[2]), 'utf8'));
    process.kill(-group, 'SIGKILL');
  } catch {
    // The unit never started or has already ended.
  }
}
