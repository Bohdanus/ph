# PH-01: history admission boundary for new raster work

Design contract, not an implementation. It defines the smallest boundary through which new
raster results may enter the editor. It adds no second history system and no GPU
migration. The existing two-history model is described once, in
[`../ARCHITECTURE.md`](../ARCHITECTURE.md#two-history-systems); this file only states what
new raster work must and must not do against it.

Status: **proposed**, except the pending-edit module in the last section (PH-03), which is implemented. Nothing here is admitted until the current owner of the shared
history files hands over an exact write set and base (see
[Handoff](#handoff-required-before-integration)).

## Authority

| Concern               | Authority today                                                                    |
| --------------------- | ---------------------------------------------------------------------------------- |
| Logical timeline      | Legacy `HistoryItem[]` plus `historyIndex`; undo is full replay                    |
| Eligible projection   | Durable document, converted at `convertLegacyHistorySafely` (`history-adapter.ts`) |
| Raster identity       | Runtime `AssetId` through `AssetRegistry`, registered `borrow`                     |
| Publication safeguard | Whole-result: an error diagnostic withholds the entire durable document            |

New raster work keeps all four. The legacy timeline stays the source of truth; the durable
projection serves navigation, append/reorder presentation and export only when it is exact.

Today the legacy timeline stores tool **arguments**, never pixels, and `history-replay.ts`
replays from index 0 to the target by re-running each entry's processor. The durable model
already has a processor operation, `apply-raster-processor` (`processorId`, `version`, `args`;
`history-model.ts`), emitted for `commit === 'raster'` processors. That kind is recomputation by
design. Everything below is about results that are stored content instead.

## Surface matrix

| Surface            | Authoritative state                      | New raster result may enter by                                             | On failure                                                |
| ------------------ | ---------------------------------------- | -------------------------------------------------------------------------- | --------------------------------------------------------- |
| Preview            | Runtime presentation cache               | Staged result, never published to history                                  | Discard staging; document unchanged                       |
| Action append      | `dispatchAction` → `decideDurableAppend` | One logical action carrying immutable result identity                      | Refuse append; no partial state                           |
| Navigation         | Legacy cursor, durable cursor map        | Restore of stored content (needs a `history-replay.ts` change, see rule 7) | Legacy replay recomputes from args; reported as non-exact |
| Disabled-row edit  | Legacy entry `disabled` flag             | Refused if a stored raster result depends on changed inputs                | Document unchanged                                        |
| Export             | Durable projection when `current`        | Frozen revision only                                                       | `partial`/`unavailable`/`stale` use fallback              |
| Document replace   | Per-document dispose (`disposeDocument`) | Nothing carries over                                                       | n/a                                                       |
| Source-backed edit | `replace-layer-source` (text/vector)     | Unchanged; raster results do **not** reuse it                              | Existing `replaceLayerSourceProblem`                      |
| Asset lifetime     | `AssetRegistry` transaction owner        | Registered by the committing action only                                   | Transaction rolls back                                    |

## Rules for a raster result

1. **One action, one logical entry.** A stored raster result is one operation, independent of
   `replace-layer-source`, whose text/vector restriction stays intact. Its relation to the
   existing `apply-raster-processor` is **open and must be decided by PH-02 before code**: a
   parallel kind (for example a stored-result kind), or an extension of the existing kind with a
   result reference. Either way the existing kind keeps replaying as today, and the new shape
   must pass the `operationShapeReason` whitelist in `history-append.ts` and every exhaustive
   switch over the operation kinds in `history-model.ts`.
2. **Immutable content.** The result is a named asset, `{ assetId, width, height }`,
   never pixels inside the entry. Persistent content identity is distinct from runtime
   `AssetId`; only the former may be written to disk.
3. **Declared inputs.** The entry records the identities of every input it depended on, so a
   later edit to an upstream row can be detected.
4. **Version metadata.** The entry records the processor and its version.
   `apply-raster-processor` already carries `processorId` and a numeric `version` for
   recomputation. What does not exist today is a version or identity for **stored content**
   (no `processorVersion` symbol, no content hash). That is new metadata owned by PH-02, not
   something to infer from the existing field.
5. **Three acknowledgment states, never merged:** prepared, recoverably committed, and
   persistently checkpointed (defined below). Only the last may be reported as saved. None of
   these terms exists in `src` today; they are proposed vocabulary with no owner or storage yet
   (PH-02 for the entry, PH-03 for asynchronous pointer ownership).
6. **Narrow admitted class.** Admit flat-layer, 8-bit-compatible results first, meaning a
   `RasterDescriptor` (`src/engine/contracts/raster.ts`) with `format: 'rgba8-unorm'` and a
   single layer. Anything with another precision or structure is refused with a named reason, in
   the same style as `UnsupportedHistoryFeatureError`, not coerced.
7. **Undo/redo restores stored content.** It does not re-run the processor for an admitted
   raster result. This is **not achievable without changing `history-replay.ts`**, which
   today rebuilds by running processors from args; that file is therefore in the handoff list.
   Until that change exists, navigation over an admitted result falls back to legacy replay,
   which recomputes, and must report itself as non-exact instead of claiming the stored result.

## Terms (proposed; none exists in `src` today)

- **Staged result**: pixels held by the runtime for a preview or a pending commit; not part of
  any history entry and discarded on failure.
- **Persistent content identity**: an identity for the stored bytes that survives a reload (for
  example a content hash plus the `RasterDescriptor`). Distinct from the runtime `AssetId`,
  which is minted per session by the registry. Where and by whom it is written is undecided
  (PH-02).
- **Prepared**: the result exists and validates but nothing refers to it.
  **Recoverably committed**: the entry and its content survive a crash on this device.
  **Persistently checkpointed**: the above is in the durable document the user can reopen.
- **Frozen revision**: an export input that cannot change while the export runs.

## Disabled upstream row

If a stored raster result depends on inputs that a row edit would change, the edit is
refused and the document is not touched. There is no rebase algorithm; one needs its own
ticket. Ordinary undo and redo are unaffected.

## Handoff required before integration

Integration touches the shared files `StoreContext.tsx`, `useHistory.ts`, `useLayer.ts`,
`history-adapter.ts`, `history-append.ts`, `history-replay.ts`, `history-model.ts`,
`history-types.ts`, `history-timeline.ts`, `durable-replay.ts`, `materialization.ts`,
`presentation-evaluator.ts` and the asset registry. Feature-local ownership does not grant any of them. Before PH-02 or
any application wiring starts:

- re-read current claims in Supabase `work_items` for those files;
- record the exact write set and base SHA the existing owner hands over;
- do not create an alternate owner or a parallel migration.

Isolated mathematics and prototype design may proceed without this handoff.

## Pending edits after pointer-up (PH-03)

A result computed off the main thread is not ready at pointer-up. `src/engine/history/edit-admission.ts`
owns the edit from then until its one history append; it writes no pixels and no history of its own.

- **States.** `preview`, `prepared` (the result is in memory, not recoverable, not saved),
  `acknowledging` (being made recoverable), `committing` (the synchronous append, which nothing can
  interrupt), then `committed` or `aborted`. The outcome reports `durability: 'memory'` or
  `'recoverable'` and never "saved": persistent checkpointing is PH-10/11's to report.
- **Identity.** Every publication (each preview, the move to `prepared`, the append) rechecks an
  `EditIdentity` against the host's live one: document, document and branch revision, history
  index, layer, layer and selection revision, algorithm version, frozen source revision. A
  mismatch, or a host refusal such as a locked layer, aborts it and rolls the consumer's preview
  back through `onAbort`.
- **One append.** `commit` is idempotent; a duplicate or late reply returns the first outcome. An
  aborted operation publishes nothing, and an `abort` from inside the append is refused.
- **Sessions.** One `EditAdmission` per provider; `dispose` aborts only its own operations, and a
  session has one pending operation (a newer one supersedes it).
- **Pointer to pending, without a gap.** `usePaintStroke` with `holdClaimOnCommit` keeps the document
  claim through `onCommit`; if that returns a `PendingStrokeEdit` (`beginPendingStrokeEdit`) the
  claim is transferred to it (`transferDocumentGestureToOperation`) instead of released. Only the
  operation's ticket releases it. Every other tool is unchanged: the claim is still released before
  a synchronous `onCommit`.
- **Refuse, do not cancel or queue (PEWORK-1633, PEDEC-50).** While an accepted pending edit holds
  the claim, a matching document-mutating shortcut, Undo/Redo, a history rewind, a tool switch to
  another tool or a layer selection is refused and said (`refuseWhileDocumentGestureOpen`,
  `refuseWhileOperationHeld`): the edit keeps running, the command is dropped (never replayed), and
  it is pressed again after the edit settles. This replaces the earlier rule that these commands
  cancelled the edit, which threw away work the user had asked for by a command that did not name it.
  The deliberate cancel is the Escape key (`cancelDocumentOperation`, not inside a text field and
  not when another control already took the press) or the Cancel edit button in the refusal notice,
  which a touch user can reach; either aborts the edit once and a late result is ignored. A pointer gesture that has not become an
  operation is never cancelled and its refusals are not announced: its own surface owns it.
- **Writing history.** The history writers refuse while a claim is held, so the consumer releases it
  inside `commit`'s `append`, just before the append (`PendingStrokeHandle.releaseClaim`).

Not built: any consumer (no tool is asynchronous yet), the worker client's use of it, and the
recoverable acknowledgment, which needs PH-10/11. Worker identity (`worker-protocol.ts`) and this
identity are separate: the worker drops replies from a replaced worker, this module drops results for
a changed document.

## Active stroke journal (PEWORK-254)

`src/engine/history/active-stroke-journal.ts` is the contract for replaying a stroke interrupted by
device loss, as a pure model with nothing importing it. It proves the contract, not that a real GPU is
deterministic across a device recreation (untested). Every figure is pinned in
`src/engine/history/__tests__/active-stroke-journal.test.ts`.

- **Format.** A 36-byte header ("ASJ1", version, tool, flags and state, base revision, RNG seed, sample
  count, checkpoint reference, frozen-input digest, first-sample index, checksum) and 24-byte samples
  (x, y, pressure, azimuth, altitude, dt as f32). Decoding is strict: magic, version, tool, flags,
  length, checkpoint flag, checksum and bound.
- **Bound.** 16 KiB for the whole journal: 681 samples, which is 2.84 s at 240 Hz and 0.68 s at
  1000 Hz. A live stroke must use the f32 sample `append` returns, or it differs from its own replay.
- **Overflow.** A tool that declares itself resample-safe is compacted (every second sample dropped,
  dt folded) and the journal is flagged, so its replay is no longer exact. Any other tool is
  checkpointed: the caller flushes the in-progress tiles and the tool's carried state (smudge pickup,
  clone offset, generator state) to a snapshot and the journal keeps only the tail and the absolute
  index of its first sample. A replay from tiles alone, or with the index restarted, diverges.
- **Frozen inputs.** A journal cannot begin without every input its tool class reads (parameters, the
  pre-stroke snapshot, selection and mask, document transform, plus seed and dynamics for brush tools
  and a source layer for samplers). Their references are digested and a replay handed others is
  refused. Which keys a tool needs is a proposal for each tool's owner to confirm.
- **A loss at each moment.** Recording on the base revision: restore the pre-stroke tiles and replay.
  Base moved: abort and restore. After the commit began: an advanced revision means the stroke is in
  the document (discard); otherwise restore first, because tiles may be half written, then replay.
  Never replay onto unknown current tiles.
- **No pointer stream** (filter apply, Content-Aware Fill, Develop apply): abort and restore the
  pre-operation snapshot with a message.
- **Equality.** Exact for the same adapter, backend and an uncompacted replay; perceptual otherwise.
  f16 spacing is 2^(e-10), above 1e-4 for every value at or above 0.125, so the old 1e-4 tolerance
  means bit-identical there.

Not built: the wiring into the device-loss state machine and edit admission, a journal for any real
tool, the perceptual bound's value, and a measurement on real GPUs.

## Not decided here

- The concrete operation name and its serialized shape (PH-02).
- A consumer of the pending-edit interface, and the store adapter that builds an `EditIdentity`.
- A rebase algorithm for disabled upstream rows.
- Any ADR change; accepted ADRs are preserved as written.
