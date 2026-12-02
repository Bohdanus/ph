#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import { pushGateEnvironment } from './lib/vitest-worker-policy.mjs';
import { runQuiet } from './quiet-command.mjs';

export const PUSH_GATE_COMMANDS = [
  ['npm', ['run', '--silent', 'test', '--', '--silent']],
  ['npm', ['run', '--silent', 'test:performance']],
];

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = pushGateEnvironment();
  for (const [command, args] of PUSH_GATE_COMMANDS) {
    const status = await runQuiet(command, args, { env });
    if (status !== 0) {
      process.exitCode = Number.isInteger(status) && status > 0 && status <= 255 ? status : 1;
      break;
    }
  }
}
