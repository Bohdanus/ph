import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { MedianProofClient } from './client.ts';
import { planMedianProof, prepareMedianProof, runMedianProof, RADIUS } from './core.ts';
import { medianFilter, medianFilterReference } from '../../../src/util/studio-filters.ts';

function fixture(width, height) {
  const source = new Uint8ClampedArray(width * height * 4);
  const mask = new Uint8Array(width * height);
  for (let p = 0; p < mask.length; p++) {
    source.set([(p * 31) & 255, (p * 13 + 19) & 255, (p * 7 + 73) & 255,
      p % 5 === 0 ? 0 : (p * 17 + 97) & 255], p * 4);
    mask[p] = [0, 64, 128, 255][p % 4];
  }
  return { source, mask };
}

function input(width, height, masked = true, alphaMode = 'ignore-transparent') {
  const { source, mask } = fixture(width, height);
  const plan = planMedianProof({ width, height, masked });
  return { scope: 'document-A:1', width, height, source, ...(masked ? { mask } : {}),
    alphaMode, budgetBytes: plan.peakBytes };
}

function connect() {
  const worker = new Worker(new URL('./node-worker.mjs', import.meta.url));
  const client = new MedianProofClient((message, transfer) => worker.postMessage(message, transfer));
  worker.on('message', (message) => client.receive(message));
  return { worker, client };
}

test('plans distinct source, transfer, output and mask payloads', () => {
  const plain = planMedianProof({ width: 37, height: 11, masked: false });
  const masked = planMedianProof({ width: 37, height: 11, masked: true });
  assert.equal(plain.sourceBytes, 37 * 11 * 4);
  assert.equal(masked.peakBytes - plain.peakBytes, 2 * 37 * 11);
  assert.equal(plain.peakBytes, plain.sourceBytes + plain.transferBytes + plain.outputBytes + plain.scratchBytes);
  for (const [width, height] of [[0, 1], [-1, 1], [1.5, 2], [Infinity, 2], [4_000_001, 1]]) {
    assert.throws(() => planMedianProof({ width, height, masked: false }), RangeError);
  }
});

test('rejects one byte below the estimate before preparing a transfer', () => {
  const i = input(7, 5);
  assert.throws(() => prepareMedianProof('1', i.width, i.height, i.source, i.mask, i.alphaMode, i.budgetBytes - 1), RangeError);
  const p = prepareMedianProof('1', i.width, i.height, i.source, i.mask, i.alphaMode, i.budgetBytes);
  assert.notEqual(p.request.source, i.source.buffer);
  assert.equal(i.source.byteLength, 7 * 5 * 4);
  assert.equal(p.transfer.length, 2);
});

test('real worker matches the independent reference for alpha modes and feathered masks', async () => {
  const { worker, client } = connect();
  try {
    for (const alphaMode of ['independent', 'ignore-transparent', 'preserve']) {
      const i = input(7, 5, true, alphaMode);
      const original = new Uint8ClampedArray(i.source);
      const expected = medianFilterReference({ width: i.width, height: i.height, data: i.source },
        { radius: RADIUS, alphaMode, mask: i.mask }).data;
      const result = await client.start(i);
      assert.equal(result.status, 'done');
      assert.deepEqual(result.output, expected);
      assert.deepEqual(i.source, original);
      assert.equal(client.reservedBytes, 0);
    }
  } finally { await worker.terminate(); client.confirmTerminated(); }
});

test('real worker joins odd-sized units exactly across apron seams', async () => {
  const { worker, client } = connect();
  try {
    const i = input(67, 19, false);
    const expected = medianFilter({ width: i.width, height: i.height, data: i.source },
      { radius: RADIUS, alphaMode: i.alphaMode }).data;
    const result = await client.start(i);
    assert.equal(result.status, 'done');
    assert.deepEqual(result.output, expected);
  } finally { await worker.terminate(); client.confirmTerminated(); }
});

test('a missing-apron mutant differs at the seam', () => {
  const width = 67, height = 19, split = 32;
  const { source } = fixture(width, height);
  const expected = medianFilter({ width, height, data: source }, { radius: RADIUS }).data;
  const mutant = new Uint8ClampedArray(source.length);
  for (const [x0, x1] of [[0, split], [split, width]]) {
    const w = x1 - x0;
    const crop = new Uint8ClampedArray(w * height * 4);
    for (let y = 0; y < height; y++) {
      crop.set(source.subarray((y * width + x0) * 4, (y * width + x1) * 4), y * w * 4);
    }
    const filtered = medianFilter({ width: w, height, data: crop }, { radius: RADIUS }).data;
    for (let y = 0; y < height; y++) {
      mutant.set(filtered.subarray(y * w * 4, (y + 1) * w * 4), (y * width + x0) * 4);
    }
  }
  assert.notDeepEqual(mutant, expected);
});

test('real worker cancellation retains the slot until a terminal reply', async () => {
  const { worker, client } = connect();
  try {
    const i = input(256, 256);
    worker.on('message', (message) => {
      if (message.type !== 'started') return;
      client.cancel();
      assert.equal(client.reservedBytes, i.budgetBytes);
    });
    const result = await client.start(i);
    assert.equal(result.status, 'cancelled');
    assert.equal(client.reservedBytes, 0);
    assert.equal(i.source.byteLength, 256 * 256 * 4);
  } finally { await worker.terminate(); client.confirmTerminated(); }
});

test('cancellation wins over a late done reply and keeps the slot charged until terminal', async () => {
  const sent = [];
  const client = new MedianProofClient((message) => sent.push(message));
  const i = input(7, 5);
  const pending = client.start(i);
  const id = sent[0].request.id;
  client.cancel();
  assert.equal(client.reservedBytes, i.budgetBytes);
  assert.throws(() => client.start(i), /busy/);
  client.receive({ type: 'done', id, output: new ArrayBuffer(i.source.byteLength), slices: 1 });
  assert.deepEqual(await pending, { status: 'cancelled' });
  assert.equal(client.reservedBytes, 0);
});

test('stale scope and unrelated replies never publish', async () => {
  const sent = [];
  const client = new MedianProofClient((message) => sent.push(message));
  const i = input(7, 5);
  const pending = client.start(i);
  const id = sent[0].request.id;
  client.invalidate('document-B:2');
  client.receive({ type: 'cancelled', id: 'other', slices: 0 });
  assert.equal(client.reservedBytes, i.budgetBytes);
  client.invalidate(i.scope);
  client.receive({ type: 'done', id, output: new ArrayBuffer(i.source.byteLength), slices: 1 });
  assert.deepEqual(await pending, { status: 'stale' });
});

test('ambiguous send retains charge until confirmed termination', async () => {
  const client = new MedianProofClient(() => { throw new Error('transport failed'); });
  const i = input(7, 5);
  const pending = client.start(i);
  client.receive({ type: 'cancelled', id: '1', slices: 0 });
  assert.equal(client.reservedBytes, i.budgetBytes);
  client.confirmTerminated();
  assert.equal((await pending).status, 'failed');
  assert.equal(client.reservedBytes, 0);
});

test('rejects a malformed output and honors cooperative cancellation', async () => {
  const sent = [];
  const client = new MedianProofClient((message) => sent.push(message));
  const i = input(7, 5);
  const pending = client.start(i);
  client.receive({ type: 'done', id: sent[0].request.id, output: new ArrayBuffer(1), slices: 1 });
  assert.equal((await pending).status, 'failed');
  const prepared = prepareMedianProof('abort', i.width, i.height, i.source, i.mask, i.alphaMode, i.budgetBytes);
  const controller = new AbortController();
  const result = await runMedianProof(prepared.request, controller.signal, () => controller.abort());
  assert.equal(result.status, 'cancelled');
  assert.equal('output' in result, false);
});

test('a queued second job cannot dispatch while the first is draining', async () => {
  const { worker, client } = connect();
  try {
    const first = input(128, 128);
    const second = input(9, 7);
    const pending = client.start(first);
    client.cancel();
    assert.throws(() => client.start(second), /busy/);
    assert.equal(client.reservedBytes, first.budgetBytes);
    assert.equal((await pending).status, 'cancelled');
    const next = await client.start(second);
    assert.equal(next.status, 'done');
    assert.equal(client.reservedBytes, 0);
  } finally { await worker.terminate(); client.confirmTerminated(); }
});

test('confirmed real worker termination settles an outstanding job', async () => {
  const { worker, client } = connect();
  const i = input(128, 128);
  const pending = client.start(i);
  assert.equal(client.reservedBytes, i.budgetBytes);
  await worker.terminate();
  client.confirmTerminated();
  assert.equal((await pending).status, 'failed');
  assert.equal(client.reservedBytes, 0);
  assert.equal(i.source.byteLength, 128 * 128 * 4);
});
