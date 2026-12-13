#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { compactInbox, compactWorkItems, KING_QUERY_PACK } from './lib/king-context.mjs';

export function usage() {
  return (
    'Usage:\n' +
    '  node scripts/king-context.mjs --query-pack\n' +
    '  node scripts/king-context.mjs --compact-inbox [JSON_PATH|-]\n' +
    '  node scripts/king-context.mjs --compact-work-items [JSON_PATH|-]\n' +
    'The query pack is static and read-only. It does not connect to Supabase or accept an actor ID.\n'
  );
}

function parseInput(text, label) {
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} is not valid JSON: ${error.message}`);
  }
}

function readInput(path) {
  if (!path || path === '-') return readFileSync(0, 'utf8');
  return readFileSync(path, 'utf8');
}

export function run(argv = process.argv.slice(2), io = { stdout: process.stdout, stderr: process.stderr }) {
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    io.stdout.write(usage());
    return 0;
  }
  if (argv.length === 1 && argv[0] === '--query-pack') {
    io.stdout.write(`${JSON.stringify(KING_QUERY_PACK)}\n`);
    return 0;
  }
  if (argv[0] === '--compact-inbox' && argv.length <= 2) {
    const result = compactInbox(parseInput(readInput(argv[1]), 'inbox input'));
    io.stdout.write(`${result.json}\n`);
    return result.ok ? 0 : 2;
  }
  if (argv[0] === '--compact-work-items' && argv.length <= 2) {
    const result = compactWorkItems(parseInput(readInput(argv[1]), 'work item input'));
    io.stdout.write(`${result.json}\n`);
    return result.ok ? 0 : 2;
  }
  io.stderr.write(usage());
  return 2;
}

if (isEntryPoint(import.meta.url)) process.exitCode = run();
