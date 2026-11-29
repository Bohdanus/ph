import { writeSync } from 'node:fs';

/**
 * Test-only crash rendezvous. Set PH_FAULT=<point> in a child process; the test
 * helper waits for the marker and sends SIGKILL. With the variable absent this
 * function is an inert branch.
 */
export function faultPoint(point, { env = process.env, output = process.stdout } = {}) {
  const requested = String(env.PH_FAULT ?? '').split(':', 1)[0];
  if (requested !== point) return false;
  writeSync(output.fd ?? 1, Buffer.from('PH_FAULT_READY ' + point + '\n'));
  const gate = new Int32Array(new SharedArrayBuffer(4));
  while (true) Atomics.wait(gate, 0, 0, 60_000);
}
