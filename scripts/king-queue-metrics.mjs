#!/usr/bin/env node
import { readFileSync, watchFile, unwatchFile } from 'node:fs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { queueMetrics } from './lib/king-queue-metrics.mjs';

export function run(
  argv,
  { read = (path) => readFileSync(path, 'utf8'), stdout = process.stdout, stderr = process.stderr } = {}
) {
  if (argv.length !== 1 || argv[0].startsWith('-')) {
    stderr.write('Usage: node scripts/king-queue-metrics.mjs SNAPSHOT.json [--watch]\n');
    return argv[0] === '--help' ? 0 : 2;
  }
  try {
    stdout.write(JSON.stringify(queueMetrics(JSON.parse(read(argv[0]))), null, 2) + '\n');
    return 0;
  } catch (error) {
    stderr.write(error.message + '\n');
    return 2;
  }
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 2 && args[1] === '--watch' && !args[0].startsWith('-')) {
    process.exitCode = run([args[0]]);
    const update = () => {
      process.exitCode = run([args[0]]);
    };
    watchFile(args[0], { interval: 2000 }, update);
    const stop = () => {
      unwatchFile(args[0], update);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } else process.exitCode = run(args);
}
