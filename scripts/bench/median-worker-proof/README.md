# Median worker feasibility proof

This is an isolated experiment for PEWORK-1086. It reuses the existing tiled
studio Median implementation. It does not change application entry points,
filter behavior, production worker routing, or the shared memory ledger.

## Run

Use Node 24 from the repository root.

```sh
node --test scripts/bench/median-worker-proof/proof.test.mjs
node scripts/bench/median-worker-proof/benchmark.mjs
```

The tests use real Node worker threads and an independent pixel reference.
They cover alpha modes, feathered masks, odd dimensions and tile seams, a
missing-apron negative control, budget rejection, cancellation, stale results,
and ambiguous transport failure. The benchmark compares output hashes and
reports single cold and warm samples, including the input copy. It measures
Node event-loop delay and elapsed time. Repeat on representative systems before
drawing performance conclusions.

## Browser entry and ownership

`worker.ts` is a module-worker entry suitable for a bundler experiment.
A browser harness can construct it using
`new Worker(new URL('./worker.ts', import.meta.url), { type: 'module' })`
from a module in this directory. Connect the worker's message event to
`MedianProofClient.receive` and its transport to `worker.postMessage`.
The browser build and this wiring still require verification.

The adapter copies the caller's source and optional mask before transferring
them. The caller retains the original buffers. The worker transfers the
completed output back. The adapter permits one outstanding request and retains
its logical reservation until a terminal reply. Cancellation or invalidation
suppresses publication even if a late result arrives. An ambiguous send failure
keeps the reservation until the dedicated worker has actually terminated and
`confirmTerminated` is called. Wire worker error and termination handling in
the browser harness. Do not call `confirmTerminated` on a live worker.

The plan estimates typed-array payloads for source, mask, transfer, output,
padded tile scratch and bookkeeping. The 4 MP ceiling is a proof limit.
It does not bound process RSS, garbage collection, browser internals, GPU
allocations or concurrent application work. The supplied budget must come from
the caller's shared remaining headroom. The proof does not reserve that shared
budget itself. A production integration must atomically reserve before copying,
transfer output ownership to the shared ledger before releasing the job charge,
and account for all concurrent work and retained results.

## Handoff acceptance

1. Apply the patch to the matching source and run both commands above.
2. Run the repository TypeScript and lint checks. Resolve any bundler or type
   incompatibilities without broadening the production scope.
3. Build and exercise the browser module-worker entry. Verify transfer
   detachment, cancel/late-result behavior, error and termination cleanup.
4. Measure main-thread responsiveness, total latency and memory on supported
   hardware with representative images and concurrent work. Include cold and
   warm runs and report distributions.
5. Record the results in PEWORK-1086. Decide separately whether to integrate
   with the production scheduler and memory ledger. No production rollout is
   authorized by this experiment alone.

Source baseline for the candidate is public Bohdanus/ph main
`e71154de4412f9004c8ab73a52a0d82a10c73a8d`. Check the target branch for
changes to the reused filter implementation before applying.
