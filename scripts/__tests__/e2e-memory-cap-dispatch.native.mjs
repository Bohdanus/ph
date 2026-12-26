import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../e2e-memory-cap.mjs', import.meta.url));
const limit = 512 * 1024 ** 2;

test(
  'Windows CLI publishes the verified job receipt and preserves exit status',
  {
    skip: process.platform !== 'win32',
    timeout: 120_000,
  },
  () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'ph-memory-dispatch-test-'));
    try {
      for (const code of [0, 7]) {
        const receiptPath = path.join(directory, 'receipt-' + code + '.json');
        const run = spawnSync(
          process.execPath,
          [
            cli,
            '--limit-bytes',
            String(limit),
            '--receipt',
            receiptPath,
            '--',
            process.execPath,
            '-e',
            'process.exit(' + code + ')',
          ],
          { encoding: 'utf8', timeout: 55_000, windowsHide: true }
        );
        assert.ifError(run.error);
        assert.equal(run.status, code, run.stderr);
        const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'));
        assert.equal(receipt.version, 2);
        assert.equal(receipt.backend, 'windows-job-object');
        assert.equal(receipt.metric, 'job-committed-bytes');
        assert.equal(receipt.classification, code === 0 ? 'success' : 'failure');
        assert.equal(receipt.exitCode, code);
        assert.equal(receipt.limitBytes, limit);
        assert.ok(receipt.memoryMaxBytes > 0 && receipt.memoryMaxBytes <= limit);
        assert.ok(receipt.peakBytes > 0);
        assert.ok(['observed', 'not-observed'].includes(receipt.limitSignal));
        assert.ok(run.stderr.includes('E2E_MEMORY_CAP_RECEIPT '));
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
);
