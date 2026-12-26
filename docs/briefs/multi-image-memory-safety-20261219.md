# Multi-image editing: memory safety and delivery plan

## Scope and evidence

Review of public main at `e71154de4412f9004c8ab73a52a0d82a10c73a8d` and King documents 46 and related work items on 19 December 2026. This is a source review. No browser, hardware, runtime or test execution was available for this change. Treat the proposed checks as unverified until run against the integrated revision.

The target is independent RAM-resident photo sessions, with one active editor. Ordinary edits and Undo remain local to the active photo. Explicit batch application is a later release. The roadmap allows multiple small photos and typically one or two large ones, subject to admission. The 25 MP whole-layer filter rule is independent of total workspace capacity.

## Current position

| Area | Evidence and remaining work |
| --- | --- |
| Sessions | `session-registry.ts`, `workspace-store.ts`, `session-switch.ts` provide identity, revisions and prepare/publish coordination. The store's normal close refuses an active session with other sessions open. Actual editor and canvas ownership still requires end-to-end verification. |
| Open | `open-admission-gate.ts` reads a bounded PNG header and uses the export policy's shared ledger when qualified. `open-admission.ts` defaults extra peak to zero, which covers only final RGBA8 bytes. A header grant alone cannot qualify decoder, retained layers or first presentation. Unknown profiles must not enable second-open. |
| Accounting | `architecture-workspace-memory-ledger.ts` tracks live, pending, cancelled and peak charges. Holder leases exist. Actual allocation identity, CPU/GPU separation, overlapping phase peaks and drain must be established at all production call sites. Configured budgets are not measurements of free device memory. |
| Export | `export-memory-gate.ts` admits supported raster formats and durable composition under a qualified policy. PSD as a whole and omitted formats lack complete coverage. This patch rejects ensure after cancellation, retaining existing charges until release. It does not activate a policy. |
| Filters and tools | Filter memory planning and admission modules exist. Confirm actual qualified profile, GPU device loss behavior and fallback policy on each enabled path. Brush, Smudge, transforms and selection operations can grow a surface beyond the visible frame. |
| History | Legacy replay and durable projection coexist. Retained redo, source assets, masks and replay staging can dominate memory. Preserve editable dependencies and exact cursor/branch; verify failed replay leaves the visible state and next edit base consistent. |
| Recovery | Single-slot autosave can race open, close or delayed writes. Verify ownership and generation through IndexedDB transaction completion. Multi-photo recovery policy remains an owner decision. Keep second-open disabled until a safe policy is implemented and visible. |

## Failure inventory and expected behavior

| Trigger | Required behavior |
| --- | --- |
| File open, drop, paste, new canvas, import or recovery | Bound metadata reads, dimensions, encoded extent, precision, layers and frames before full reads or decode. Reserve overlapping decoder, retained raster, staging and first presentation. Admit sequentially; keep existing sessions and report skipped inputs. |
| Layers, crop, transform, masks, selection and large brush strokes | Check resulting bounds including off-frame extents and temporary buffers before allocation. Refuse safely without altering the accepted document. |
| History and replay | Charge unique backing allocations including redo, immutable sources, cached checkpoints and pending replay. Preserve required pixels. Drop only reproducible unpinned caches, then recompute admission. |
| Filter, Smudge, AI and GPU work | Reserve peak incremental CPU and GPU charges before preview or execution. Bound queues and avoid overlapping previews. Cancel publication immediately and hold charges until actual drain. GPU loss must not trigger unbudgeted CPU retry. |
| Export, PSD, thumbnails and autosave | Include compositor, encoder, readback, output buffers, serialization and concurrent jobs. PSD layer-by-layer processing needs its own proven peak model using the same authority. Preserve format, quality and dirty state on refusal. |
| Switch, close and late completion | Revalidate session lifetime, content revision, branch and activation epoch as applicable. A→B→A invalidates old presentation callbacks. Explicit low-memory close must release the requested session without allocating a successor canvas. Leave survivors closable in a lightweight shell. |
| Browser termination or device loss | Browser memory may fail below estimates. Keep last acknowledged recovery where enabled, report recovery limits and preserve manual save. Never promise that a JS reference drop immediately frees native or GPU memory. |
| Repeated activity | Measure peak and retained charges separately across open/switch/close, undo/redo, export and cancellation loops. Track undrained work and bounded pools. Check for upward retention after drain. |

## Delivery sequence

1. Reconcile exact main, existing owners and current King receipts. PEWORK-628 owns the open pipeline; reuse PEWORK-581 close acceptance and PEWORK-290/409 export evidence. Keep one writer for shared files. This change is a bounded export lease correction.
2. Qualify PNG end to end using the actual browser route and runtime profile. Include FileReader data URLs, decoder scratch, retained layers and first presentation. Bound metadata before materializing input. Record unobservable native and GPU costs and reserve headroom. Unknown or changed profiles fail closed for multi-photo admission.
3. Prove shared accounting across open, export, filters, edits, history, recovery and thumbnails. Test exact fit and one byte over, independent CPU/GPU limits, shared identity and ABA release, cancel with late completion, partial allocation failure, stale plans and concurrent jobs.
4. Prove A→B→A with duplicate filenames, selections, zoom, negative crop origins, redo and delayed callbacks. Check real pixels, panels and next edit. Normal close may prepare a neighbor. Explicit pressure close must unmount without a second image-sized allocation; failed activation leaves remaining sessions accessible and individually closable.
5. Resolve recovery ownership before enabling a second session. Prefer per-session durable records with separate storage quota, immutable generations and atomic conditional writes/deletes. Pausing recovery in multi-photo mode requires explicit owner approval and visible status. Protect unresolved recovery offers and prevent closed sessions from reappearing.
6. Run browser and hardware qualification on the integrated revision. Exercise actual file routes and injected tiny budgets, real GPU loss and failed storage transactions. Include negative controls that bypass admission or release on cancel. Measure mixed sizes and many small photos on low-memory devices. Record browser/backend, input envelope, observed peaks and blind spots.
7. Enable second-open only after the gates pass. On regression disable new admissions while keeping existing sessions available for individual save and close. R2 performance tuning and explicit multi-photo edits follow the safety gate.

## Illustrative sizing

RGBA8 uses four bytes per pixel. A 5000 × 5000 surface is 100,000,000 bytes (95.4 MiB). Two photos with one layer each require at least 190.7 MiB for those surfaces alone. Ten photos with three independent surfaces each require about 2.79 GiB before decoder, GPU, history and encoder overhead. Compressed file size cannot establish the peak.

## Verification and rollback

The export cancellation change includes a regression test for growth after cancellation and release accounting. Tests and type checks remain unrun. Revert the two export files' commits if integrated checks reveal incompatibility. No rollout flag, budget, recovery policy or main-branch state is changed by this patch.
