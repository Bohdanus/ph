# PH-01: history admission boundary for new raster work

Design contract, not an implementation. It defines the smallest boundary through which new
raster results may enter the editor. It adds no second history system and no GPU
migration. The existing two-history model is described once, in
[`../ARCHITECTURE.md`](../ARCHITECTURE.md#two-history-systems); this file only states what
new raster work must and must not do against it.

Status: **proposed**. Nothing here is admitted until the current owner of the shared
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

## Surface matrix

| Surface            | Authoritative state                      | New raster result may enter by                              | On failure                           |
| ------------------ | ---------------------------------------- | ----------------------------------------------------------- | ------------------------------------ |
| Preview            | Runtime presentation cache               | Staged result, never published to history                   | Discard staging; document unchanged  |
| Action append      | `dispatchAction` → `decideDurableAppend` | One logical action carrying immutable result identity       | Refuse append; no partial state      |
| Navigation         | Legacy cursor, durable cursor map        | Replay of stored content, not recomputation                 | Fall back to legacy replay           |
| Disabled-row edit  | Legacy entry `disabled` flag             | Refused if a stored raster result depends on changed inputs | Document unchanged                   |
| Export             | Durable projection when `current`        | Frozen revision only                                        | `partial`/`unavailable` use fallback |
| Document replace   | Fresh registry and timeline              | Nothing carries over                                        | n/a                                  |
| Source-backed edit | `replace-layer-source` (text/vector)     | Unchanged; raster results do **not** reuse it               | Existing `replaceLayerSourceProblem` |
| Asset lifetime     | `AssetRegistry` transaction owner        | Registered by the committing action only                    | Transaction rolls back               |

## Rules for a raster result

1. **One action, one logical entry.** A raster result is a single new operation kind,
   independent of `replace-layer-source`, whose text/vector restriction stays intact.
2. **Immutable content.** The result is a named asset, `{ assetId, width, height }`,
   never pixels inside the entry. Persistent content identity is distinct from runtime
   `AssetId`; only the former may be written to disk.
3. **Declared inputs.** The entry records the identities of every input it depended on, so a
   later edit to an upstream row can be detected.
4. **Version metadata.** The entry records the processor and its version. Nothing in
   `src/contexts` carries a processor version today (no `processorVersion` symbol exists), so
   this is new metadata owned by PH-02, not something to infer.
5. **Three acknowledgment states, never merged:** prepared, recoverably committed, and
   persistently checkpointed. Only the last may be reported as saved.
6. **Narrow admitted class.** Admit flat-layer, 8-bit-compatible results first. Anything
   with another precision or structure is refused with a named reason, in the same style as
   `UnsupportedHistoryFeatureError`, not coerced.
7. **Undo/redo restores stored content.** It does not re-run the processor for an admitted
   raster result.

## Disabled upstream row

If a stored raster result depends on inputs that a row edit would change, the edit is
refused and the document is not touched. There is no rebase algorithm; one needs its own
ticket. Ordinary undo and redo are unaffected.

## Handoff required before integration

Integration touches the shared files `StoreContext.tsx`, `useHistory.ts`, `useLayer.ts`,
`history-adapter.ts`, `history-append.ts`, `materialization.ts`, `presentation-evaluator.ts`
and the asset registry. Feature-local ownership does not grant any of them. Before PH-02 or
any application wiring starts:

- re-read current claims in Supabase `work_items` for those files;
- record the exact write set and base SHA the existing owner hands over;
- do not create an alternate owner or a parallel migration.

Isolated mathematics and prototype design may proceed without this handoff.

## Not decided here

- The concrete operation name and its serialized shape (PH-02).
- Asynchronous pointer ownership interfaces (PH-03).
- A rebase algorithm for disabled upstream rows.
- Any ADR change; accepted ADRs are preserved as written.
