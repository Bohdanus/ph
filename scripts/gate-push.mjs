#!/usr/bin/env node

import { fileURLToPath } from 'node:url';
import { pushGateEnvironment } from './lib/vitest-worker-policy.mjs';
import { runQuiet } from './quiet-command.mjs';

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = pushGateEnvironment();
  const commands = [
    ['npm', ['run', '--silent', 'test', '--', '--silent']],
    ['npm', ['run', '--silent', 'test:performance']],
  ];

  for (const [command, args] of commands) {
    const status = await runQuiet(command, args, { env });
    if (status !== 0) {
      process.exitCode = Number.isInteger(status) && status > 0 && status <= 255 ? status : 1;
      break;
    }
  }
}
