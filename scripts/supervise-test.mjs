#!/usr/bin/env node
import { writeSync } from 'node:fs';
import { superviseTest } from './lib/supervised-test.mjs';

const args = process.argv.slice(2);
const receipt = args[0] === '--receipt';
if (receipt) args.shift();
const timeout = Number(args.shift());
if (args.shift() !== '--') {
  process.stderr.write('Usage: node scripts/supervise-test.mjs [--receipt] <timeout-ms> -- <command> [args...]\n');
  process.exitCode = 2;
} else {
  try {
    const parent = process.ppid;
    const watch = setInterval(() => {
      if (process.ppid !== parent) process.emit('SIGTERM');
    }, 250);
    try {
      const result = await superviseTest(args, timeout);
      if (receipt) writeSync(3, JSON.stringify(result));
      else if (result.timedOut || result.cancelled || !result.drained || result.spawnError) {
        process.stderr.write(`Test supervision failed: ${JSON.stringify(result)}\n`);
      }
      process.exitCode = result.timedOut
        ? 124
        : result.cancelled
          ? 130
          : !result.drained || result.spawnError
            ? 1
            : (result.exitCode ?? 1);
    } finally {
      clearInterval(watch);
    }
  } catch (error) {
    process.stderr.write(error.message + '\n');
    process.exitCode = 2;
  }
}
