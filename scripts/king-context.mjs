#!/usr/bin/env node
import { closeSync, openSync, readFileSync, readSync } from 'node:fs';
import { TextDecoder } from 'node:util';
import { MAX_CARD_REPORT_INPUT_BYTES, reportCardSizes } from './lib/king-card-size.mjs';
import { isEntryPoint } from './lib/entrypoint.mjs';
import { compactInbox, compactWorkItems, KING_QUERY_PACK } from './lib/king-context.mjs';
import { pickupParitySql } from './lib/king-pickup-parity.mjs';
import { reportPickup } from './lib/king-pickup-report.mjs';

export function usage() {
  return (
    'Usage:\n' +
    '  node scripts/king-context.mjs --query-pack\n' +
    '  node scripts/king-context.mjs --compact-inbox [JSON_PATH|-]\n' +
    '  node scripts/king-context.mjs --compact-work-items [JSON_PATH|-]\n' +
    '  node scripts/king-context.mjs --card-size-report [JSON_PATH|-]\n' +
    '  node scripts/king-context.mjs --pickup-report [JSON_PATH|-]\n' +
    '  node scripts/king-context.mjs --pickup-parity-sql [PEWORK-N]\n' +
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

// Read at most one byte beyond the limit, including for stdin and growing files.
function readReportInput(path) {
  if (path === '') throw new TypeError('Empty input path.');
  const fd = path == null || path === '-' ? 0 : openSync(path, 'r');
  const buffer = Buffer.alloc(MAX_CARD_REPORT_INPUT_BYTES + 1);
  let length = 0;
  try {
    while (length < buffer.length) {
      const count = readSync(fd, buffer, length, buffer.length - length, null);
      if (!count) break;
      length += count;
    }
  } finally {
    if (fd !== 0) closeSync(fd);
  }
  if (length > MAX_CARD_REPORT_INPUT_BYTES) throw new RangeError('Input exceeds the report limit.');
  return new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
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
  if (argv[0] === '--pickup-parity-sql' && argv.length <= 2) {
    try {
      io.stdout.write(pickupParitySql(argv[1]));
      return 0;
    } catch (error) {
      io.stderr.write(`Cannot print pickup parity SQL: ${error.message}\n`);
      return 2;
    }
  }
  if ((argv[0] === '--card-size-report' || argv[0] === '--pickup-report') && argv.length <= 2) {
    try {
      const input = JSON.parse(readReportInput(argv[1]));
      const result = argv[0] === '--card-size-report' ? reportCardSizes(input) : reportPickup(input);
      io.stdout.write(`${JSON.stringify(result)}\n`);
      return 0;
    } catch {
      io.stderr.write(
        argv[0] === '--card-size-report'
          ? 'Invalid or oversized card report input.\n'
          : 'Invalid or oversized pickup report input.\n'
      );
      return 2;
    }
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
