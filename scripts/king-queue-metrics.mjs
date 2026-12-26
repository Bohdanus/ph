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

/** Observe a single snapshot path, publishing the status of each attempted read. */
export function watchSnapshot(
  path,
  {
    watch = watchFile,
    unwatch = unwatchFile,
    readSnapshot = run,
    onStatus = (status) => {
      process.exitCode = status;
    },
  } = {}
) {
  const update = () => onStatus(readSnapshot([path]));
  // Register before the first read so an atomic replacement between setup and
  // that read is either observed immediately or triggers a later refresh.
  watch(path, { interval: 2000 }, update);
  update();
  return () => unwatch(path, update);
}

if (isEntryPoint(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length === 2 && args[1] === '--watch' && !args[0].startsWith('-')) {
    const stop = watchSnapshot(args[0]);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  } else process.exitCode = run(args);
}
