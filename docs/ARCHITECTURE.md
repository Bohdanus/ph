# Architecture

What this code is, and the handful of facts about it that are expensive to
rediscover.

Read [`FEATURES.md`](FEATURES.md) first if you want to know what the app does.
This page is about how.

## The one fact that costs newcomers the most

**`store.durableDocument` is a complete, correctly-typed, fully-populated
document whose authority is surface-specific during the staged cutover.**

It has fourteen operation kinds, a versioned schema, deep-frozen clones, an asset
registry with generation counters and a memoizing materialization cache. It is
rebuilt on every commit and every navigation. Successful supported navigation,
eligible committed append/reorder presentation, and export consume its materialized
projection. Image/blank layer creates can request background presentation after their asset
transaction commits and reconciles only when the prior active cursor prefix passes the existing
ownership and frame gates. The create's own navigation cursor and later appends remain on the
legacy fallback until source ownership is proven across that cursor. Shape Tool creates convert to
typed vector sources but remain unpublished behind their `NEW_LAYER_ACTION` ownership gate; unit
and headless tests pin that boundary. Other source-backed commits, frame-changing commits, logical
timeline updates, previews and unsupported documents retain the legacy compatibility path until
their independent gates are explicit. Canvas navigation selects a complete durable
render projection only after its identity and frame match; pending navigation
preserves the previously painted canvas. Append/reorder composition runs in the
background while the already-visible legacy selector remains active, so a preview
never waits behind a durable pending state.

`durableStatus` is a second thing and has its own readers: `DevStatusStrip` and
the crash screen display it, so "read at one place" is a claim about
`durableDocument`, not about the shadow as a whole.

The corollary is the one that still bites: **`store.history` remains the logical
timeline for append, branch, and compatibility fallback, and it stores args,
never pixels.** Durable navigation uses a separate render projection selected by
`renderSelector`; preview and legacy fallback still re-run the tool processors.
Undo and compatibility replay are processor replays, not inverse or incremental
operations.

Evidence, all three current:

- `src/contexts/StoreContext.tsx` — the doc comment on `StoreData`'s
  `durableDocument` field — _"Durable logical document used by successful
  navigation/export; legacy history remains the structural fallback."_
- `src/contexts/StoreContext.tsx` — the doc comment on the `durableStatus` field
  beside it — _"A non-current sidecar must never be used as a replay or export
  input."_
- `src/contexts/useHistory.ts` — inside `resetHistoryTo()` — the durable
  publication is awaited and the complete legacy replay is painted only for the
  fallback outcome.

`src/contexts/materialization.ts` has one runtime production importer,
`src/contexts/durable-compositor.ts`; `durable-render-projection.ts` imports only
its `MaterializedLayer` type. `StoreContext.boundary-gates.test.ts` pins both
source-level import sites. **The compositor is no longer isolated:**
`StoreContext.tsx`'s staged navigation and background append/reorder publication
paths call
`composeDurableDocument()`, so the durable document feeds supported presentation
surfaces. It does not replace logical state:
the composition is staged off-tree, every layer is checked by
`durablePresentationIsRendererIdentical()` against the legacy structural replay,
and the complete result is published into `durableRenderProjection` with a
`renderSelector` identity gate. `PUBLISH_RUNTIME_PRESENTATION` remains the
legacy-compatible presentation path for other runtime updates. The awaitable
publication returns a durable outcome or a complete legacy fallback; any replay
carrying a `'legacy-tool'` source selects the latter.

The bounded image/blank create exception is reachable through one verified UI route: disable the
default blank History row, then paste a raster or create a transparent blank layer from the tablet
Layers drawer. `e2e/source-backed-history.spec.ts` pins exact canvas and export pixels for that
disabled-root prefix. This does not open the default active-root, imported-raster baseline, later
source-backed edit, or frame-changing gates; those paths remain on the complete legacy presentation
until their ownership and parity proofs are explicit.

The requirements and staged cutover sequence are owned by
[`HISTORY-MIGRATION.md`](HISTORY-MIGRATION.md). This page records the current
implementation boundary and does not duplicate the migration contract.

## The store

`src/contexts/StoreContext.tsx`, a `useReducer`. Its length moves with every
commit, so count it with `wc -l src/contexts/StoreContext.tsx` rather than
trusting a figure stored here.

- `reducer(state: StoreData, action: StoreAction)`, wired by
  `useReducer(reducer, initialState)`.
- `Action` is the public union of **36** kinds, with `StoreDispatch` exported beside
  it. `InternalAction` has **4** kinds, `PUBLISH_RUNTIME_PRESENTATION`,
  `ADOPT_LAYER_BITMAPS`, `SET_DURABLE_PRESENTATION` and `COMMIT_HISTORY_PLAN` (the
  commit of the private `publishHistoryPlan` command: a History timeline and the
  presentation of its target as one transition, dispatched only by that command and
  never by a caller). The paint callback of that command is shown `detachLayersForPaint()`
  of the layers it will install: plain metadata detached and frozen, native rasters
  borrowed, and each source object detached once so the renderer's bitmap-holds-this-source
  cache still hits from paint to paint; the cache compares an opaque frozen token that a
  source and its detached views share, never the state's own source object. What the command
  reports it reports quietly (a logger that throws changes no decision and skips no cleanup), and
  what it composed belongs to the accepted state from the moment the Store accepts the action,
  before anything is reported. The reducer accepts
  `StoreAction = Action | InternalAction`; `PublicAction` aliases `Action`, and
  `StoreDispatch` dispatches `PublicAction`.
- **The reducer has 40 case arms**, covering the public and internal kinds. The
  dispatcher registers `ADOPT_LAYER_BITMAPS` and returns without forwarding it.
  `SET_ORIGINAL_IMAGE` is a public typed no-op with no production writer or
  corresponding store field. The reducer's `never` guard makes missing arms a
  typecheck error.
- **The dispatcher intercepts twelve kinds** in `INTERCEPTED_STORE_ACTION_TYPES`:
  `PROMOTE_LAYER_PRESENTATIONS`, `ADOPT_LAYER_BITMAPS`,
  `PUBLISH_RUNTIME_PRESENTATION`, `REORDER_LAYERS`, `COMMIT_DOCUMENT_EDIT`,
  `APPLY_HISTORY_REPLAY`, `COMMIT_HISTORY_PLAN`, `REPLACE_DOCUMENT`, `SWITCH_DOCUMENT`,
  `RELEASE_PARKED_DOCUMENT`, `CLOSE_LIVE_DOCUMENT`, `PARK_LIVE_DOCUMENT`. Its default calls `reducer()`
  outside React against the current state before `rawDispatch`, so a second
  dispatch in the same batch sees the first transition.
- **The workspace shell** is the state with no live document while others are
  parked. `PARK_LIVE_DOCUMENT` enters it, dispatched only by
  `closeActiveWithoutNeighbor()` in `src/contexts/store-workspace.ts`, which closes
  the active photo without the memory a neighbour would need. `activateFromShell()`
  is the only way back; `WorkspaceCarousel` calls both. `dispatchAction()` then refuses every kind that `SHELL_ACTION_POLICY` does
  not allow, `REPLACE_DOCUMENT` included, so no route can publish a document that
  no session owns.
- **Workspace observation.** The mounted `WorkspaceProvider` exposes semantic commands and a stable, frozen
  value-only snapshot of session identity, labels, revisions and photo flags. The actual registry and bootstrap/cleanup
  writers stay in the provider closure; no parked document slice or raster handle crosses the context or a close decision.
  The observation cache weakly keys internal records so it does not retain retired backing. Active content is read from the
  Store, not the slot flags.
- **Editor-lifetime topology authority (PEWORK-1672, partial PEDEC-50 cutover).** The Store's lifetime-local logical authority
  accepts a retaining Add, Switch, Park, last Close or parked release only from the specific privately issued action object
  for the expected outgoing Store state and target. Ambient foreground admission alone cannot delegate any of these
  mutations. The Switch owner acquires before preparation and display admission, then delegates the exact parked slice through the switcher; it spans registry/Store acceptance and synchronous view/listener delivery;
  Park and last Close reset the outgoing view before registry notification; parked Close acquires before consent and holds the same owner through receipt-authorized retirement and listeners. An active Close's planned Switch/Park and exact retirement are ordered steps of one owner, with the next grant enabled only by the Store's actual acceptance. A spent parked-release action is not logical acceptance: the Store returns
  a private exact-action completion fact after removing its parked identity. A swallowed dispatch restores the registry;
  a fault after that completion cannot resurrect retired backing. Refusal before acceptance retains the earlier pair. Once accepted,
  view faults are reported without rolling back that pair. The separately committed pressure park and its physical release
  preserve the shell on release failure. The actual Workspace controller is owned once by the Store authority, not by a presentation provider mount. Standalone Store topology calls are refused without an exact grant too. This does not yet cover initial or
  non-retaining Open/New/Recover, History replay, direct asset-registry writers, or heavy-allocation/drain custody.
  White-box Store-only reducer fixtures acquire the real grant using a test-only factory probe; they are not mounted topology qualification.
- **Registry custody primitives (partial PEDEC-50 cutover).** Baseline membership and outstanding reader leases are
  separately counted. Only the exact idempotent release closure issued by `resolve` spends its reader obligation; the
  registry retires a raster only when both kinds of holders are gone. Raw asset-ID retain/release are not operations.
  The registry's backing maps and internal retirement routines are runtime private. Cache accounting exposes frozen
  scalar observations, not the underlying cache. Only a separately constructed registry receives its own teardown
  closure; the shared editor registry has no whole-registry shutdown operation. The authoritative memory ledger also
  has no identity-only release operation: its adoption or materialization returns the exact holder capability. The Store's per-document retirement
  and durable History reconciliation still need the exact accepted-document lifetime and physical-drain contract;
  public document-ID mutation methods and raster-bearing census observations are not yet eliminated.

`StoreData` has **48** top-level fields. These comprise nine refs, eleven
function-valued handles, five file/image fields, one tool field, three layer fields,
five selection fields, ten history and durable fields, two render/view state
values and two colours. The refs include `currentArgs`, `currentArgsForCommit`,
`transientToolPreview`, `previewLayers` and `viewStateRef` alongside the four
DOM refs. Tool args remain outside the reducer's changing state.

`EditorApp` in `src/App.tsx` nests **ten** providers: `File`, `Theme`, `Store`,
`UnsavedChanges`, `KeyboardEvents`, `CurrentTool`, `AutoSave`, `PanelLayout`,
`ScreenMode` and `RightPanelVisibility`. `CurrentTool` holds live tool args
outside the reducer because options bars change at pointer rate. The
`StoreContext.boundary-gates.test.ts` test pins the public and internal action
sets.

### Completing the shared authority cutover

PEDEC-50 is the accepted policy. The inventory below describes public main
`654f8a06baa7d2e368772fea04577d1364734c20`. PEWORK-1672 owns runtime integration.
King records which changes from PR #232 reached main and which checkpoints
await integration. Verify a checkpoint's parent, tree and overlapping paths
against current main before applying it.

A client needs three separate answers. Can the command start? Did its exact
transition become the accepted editor state? Have its native work and backing
settled? Use the existing editor authority for admission, the semantic command
for acceptance and the resource owner for settlement.

| Boundary                                   | Current route and remaining gap                                                                                                                                                                                                                                                | Migration and evidence                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Open, New, Recover, Switch and Close       | `store-workspace.ts` uses exact topology grants for Add, Switch, Park and Close. The Store validates an Open receipt when one is present or running. Some replacement paths can still submit a raw `REPLACE_DOCUMENT`.                                                         | Publish Store, Workspace and the accepted History together for the exact document lifetime under the semantic command. After conflict or refusal, preserve accepted pixels, History and backing. For parked Close, retire the exact removed document after its readers settle. PEWORK-1644, PEWORK-1647, PEWORK-1774 and PEWORK-1987.                                                                                                                                                                                                                      |
| Add Photo and Switch accounting            | The gated PEWORK-628 Add path recounts and charges the outgoing photo before decode. `withOutgoing` can infer acceptance from a materialized bitmap and a different active document ID. Workspace display high-water charges and exact overlay holders can overlap.            | Commit the outgoing charge from the same-generation accepted Store and Workspace operation for the intended added photo. Credit a retained backing once using exact identity, live geometry and custody. Pin policy to the editor lifetime. Give unproven coverage zero credit. PEWORK-1961, PEWORK-1962 and PEWORK-1963.                                                                                                                                                                                                                                  |
| Text, Filter, frame and layer edits        | The Store records acceptance for the exact `COMMIT_DOCUMENT_EDIT` action. Several `useLayer.ts` and selection writers still use void dispatch, then draw, clear a draft, or return without reading that result.                                                                | Prepare one payload and submit it once. Use exact acceptance for success, draft clearing and backing transfer. Preserve accepted state through diagnostic or cleanup errors. Extend the History writer inventory as each call family migrates. PEWORK-1879, PEWORK-1892, PEWORK-1923, PEWORK-1928, PEWORK-1978 and PEWORK-1984.                                                                                                                                                                                                                            |
| History, Save and autosave                 | `useHistory.ts` can apply a provisional timeline before presentation finishes. It retains an accepted anchor for compensation, including failures of the rollback dispatch.                                                                                                    | Keep one immutable accepted capture and one recovery path. Refuse edits, branch pruning, export and Switch against provisional state. Verify pixels, cursor, branch, dirty flag and redo suffix after recovery. An immutable autosave capture already accepted for writing can finish. PEWORK-1927, PEWORK-1955, PEWORK-2015 and PEWORK-1643.                                                                                                                                                                                                              |
| Allocation, retirement and editor teardown | The physical scope tracks outstanding retirement. An export render target can fail before the caller receives its backing. Workspace census charges also need an exact editor-lifetime teardown. Parked teardown can return a charge while its bitmap still awaits retirement. | Bind fresh backing to its owner at creation before growth or native work. Keep the Save grant through encoder settlement. On failure and teardown, preserve the exact obligation until it settles or transfers, including with numerical policy absent. Each child settles on its own effect and the aggregate waits for its own children. Retry only unfinished receipt obligations. Confirmed retirement, credit and document acknowledgement settle once. PEWORK-1664, PEWORK-1964, PEWORK-2021, PEWORK-2023, PEWORK-2026, PEWORK-2030 and PEWORK-2032. |
| Observations, consent and producer results | The Workspace context exposes a value snapshot. Some Store observations still alias mutable data. A raw presentation action can receive a parked photo's bitmap.                                                                                                               | Keep UI observations immutable at the accepted revision. Bind consent to the same lifetime, accepted revision and meaningful draft, with renewal after actual progress. Validate each producer's own exact result before promotion. Reject stale or foreign results at the boundary and leave foreign backing with its owner. PEWORK-1930, PEWORK-1983 and PEWORK-2034.                                                                                                                                                                                    |

Acquire the common operation before the first conflicting semantic mutation,
including a dirty-tool flush or draft disposal, callback, native submission or
allocation. Prepare privately, revalidate the target and approval, then publish accepted
state before notifying listeners. On refusal, keep the accepted state and
retire the command's own provisional backing. During uncertain cleanup, retain
its exact obligation for retry. A leaf must be able to settle while its parent
is waiting. Recovery of accepted editor state and settlement of native backing
can finish at different times.

Finish in this order.

1. Reconcile the single PEWORK-1672 checkpoint with main and finish Open,
   Switch, History replay and parked Close. Verify active and parked identity,
   frame and accepted History through failed Open, replay rollback and
   retirement. Keep the established pressure-close behaviour. Cover conflicting
   semantic writers, presentation and registry mutations, allocators and
   retirement entry points with the common authority, including writes that
   allocate no memory. Unconverted paths refuse while an independent owner
   holds the operation. Optional background work may wait or coalesce until
   idle. Required child work uses the active owner's delegation, and exact
   admitted backing can settle after logical cancellation. PEWORK-1646,
   PEWORK-1652, PEWORK-1655 and PEWORK-1666.
2. Migrate each edit family's remaining idle path onto the one acceptance
   contract. Begin with the existing Crop pilot and Text, then Filter and
   selection, then append/clipboard and merge. Remove raw paths once their
   real callers use the semantic command. Keep unrelated view interactions
   responsive. Before completing the cutover, inventory public and lower
   mutation boundaries and verify that incomplete writes cannot bypass the
   semantic command.
3. Use mounted tests to distinguish start, acceptance and exact physical
   settlement. Keep the native fixture adapters aligned with gated Add
   admission, including their declared accounting limits (PEWORK-2019 and
   PEWORK-2022). Use the real-admission profile for A+B accounting
   (PEWORK-1936 and PEWORK-1432). Qualify the 12 MP and 25 MP two-photo journeys
   with real Open, independent edits, Switch, Undo/Redo, export, Close and
   recovery when the exact budget admits them. If it does not, verify refusal
   before allocation preserves the accepted state and a fresh command can
   succeed after lawful settlement. Keep Add Photo default-off until the
   existing release decision. A passing vertical slice alone does not grant
   activation. Use actual native runs for native qualification.

## The pipeline, one gesture

Traced through Smudge, a `usePaintStroke` consumer:

1. **Down.** `usePaintStroke.ts` — `handlePointerDown()` — gates on
   `isPointerDownValid`, maps through `toDocumentPoint()` and seeds the gesture
   array.
2. **Move.** `usePaintStroke.ts` — `handlePointerMove()` — appends and calls
   `onMove(gesture)`: the live array, deliberately not a copy, which the `onMove`
   callback's own JSDoc states. `SmudgeToolArea.tsx`'s `onMove` callback rebases
   document→layer-local and merges into the current args.
   For a huge Smudge stroke (`smudgeStrokeIsSlow` in `src/tools/smudgePickup.ts`
   estimates the work from the dab plan alone) the callback stops previewing, and
   pointer-up holds the commit behind a "Large smudge" dialog: Wait commits as
   normal, Cancel drops the preview and writes no history. It is a gesture-time
   guard only; rendering, recorded args and replay are unchanged.
3. **Preview.** `src/contexts/useLayer.ts` — `tempUpdateLayer()` — commented
   _"THE ONE place a tool's pixels or geometry reach a layer"_. It looks
   the processor up (`findToolProcessor`) and runs the curried
   `imageProcessor({bitmap, size})(toolArgs)`. The result is stored in
   `previewLayersRef`, **not** in state.
4. **Render.** `drawAllLayers()` merges previews over layers and calls
   `drawLayersToCanvas()`.
5. **Up.** `usePaintStroke.ts` — `handlePointerUp()` — copies the gesture,
   because it is about to become history args, and commits that copy.
6. **Commit.** `useLayer.ts` — `updateLayerByTool()`. Gating order matters: the
   processor, then the layer, then **`isLayerLocked`**, above every branch,
   so a locked layer cannot get a history state with no pixel change, then the
   commit kind. It re-runs the same processor over the same args — by calling
   `tempUpdateLayer()` again — idempotent, not incremental — normalises the args
   with `normalizeCommittedToolArgs()`, and dispatches
   `COMMIT_DOCUMENT_EDIT` with a history item built by
   `src/contexts/history-utils.ts`'s `createHistoryItem()`, which deep-clones args
   and freezes them.
7. **Publish.** `StoreContext.tsx`'s `dispatchAction()` appends to the timeline,
   decides the durable append, rebuilds the durable shadow and projects the
   published timeline. Presentation caches are promoted by
   `promoteLayerPresentation()`, through `PROMOTE_LAYER_PRESENTATIONS`.

The args object is `ToolArgs`, a `toolName`-discriminated union — the
`ToolArgsByName` map and the `ToolArgs` union it is indexed into, in
`src/contexts/tool-types.ts`. **This is why commits are pure functions of
their args**: the durable replay has nothing else to replay from.

**Not every tool takes this path.** The Eraser — the example its own JSDoc cites —
rolls its own handlers with rAF coalescing and Shift-click line semantics
(`src/components/Main/EraserToolArea.tsx` — `handlePointerDown()` and its move and
up siblings) rather than using `usePaintStroke`. Both converge on the same two
writers in `useLayer.ts`.

## The layer model

`src/contexts/layer-types.ts`, quoted in the source. Three source kinds (`blank`,
`image`, `tool`), two operation kinds (`filter`, `affine-transform`), and a
`Layer` with `bitmap` and `tmpCanvas` as the two raster slots.

That is the **runtime** union. Durable replay has a different `DurableLayerSource`
union (`src/contexts/history-model.ts`) with `blank`, `raster`, `vector`, `text`,
`paint`, and `legacy-tool` arms. Do not use the durable kind names as if they were
runtime `LayerSource.kind` values; the adapter is the boundary between them.

The pixel payload is `BitmapSource`, declared in
`src/contexts/general-types.ts`: `ImageBitmap | HTMLCanvasElement |
HTMLImageElement | OffscreenCanvas`. Not
`ImageData`, which appears only as transport inside `psd-utils.ts` and the
pixel-loop tools.

**Operations are the canonical editable form; rendered bitmaps are disposable
materializations** — the source says so in the comment above
`FilterLayerOperation`. That is the
non-destructive mechanism: re-running a tool appends an operation rather than
destroying pixels.

One subtlety: `kind` is **optional** on `FilterLayerOperation`, so
`LayerOperation` is nominally two discriminants but is actually one plus a
structural test — `layer-renderer.ts`'s `enabledFilterOperations()` branches on
`'args' in operation`. The
optional discriminant is a compatibility hole for documents written before
operations were discriminated; the guard is what decides.

## Rendering

`src/contexts/layer-renderer.ts`, eleven functions of which four are exported —
`getLayerFilter()`, `drawLayerSource()`, `drawLayer()` and `drawLayersToCanvas()` —
counted with `grep -cE '^(export )?function ' src/contexts/layer-renderer.ts`. The
file's length moves with every commit, so count it with
`wc -l src/contexts/layer-renderer.ts` rather than trusting a figure stored here.

**Stage, then publish.** `drawLayersToCanvas()` draws every layer into a
freshly created `document.createElement('canvas')` and only then
resizes the visible canvas, clears it and blits the staging result. A
source or processor that throws leaves the visible canvas exactly as it was —
`restoreVisibleCanvas()` is what puts it back. Callers act on the boolean:
`useHistory.ts`'s `resetHistoryTo()` throws rather
than dispatching a transition whose pixels were never produced.

**A paint an owner judges afterwards.** `prepareLayersPaint()` makes the same paint but
returns a `PreparedPaint` instead of giving back the one private copy of the previous
presentation. `accept()` gives the copy back; `restore()` puts the previous pixels, backing
size, ratio and paint mark back from that same copy, so undoing a paint draws nothing and
allocates nothing, a failed restore keeps the copy for another ask, and a receipt writes nothing once
another paint has replaced its own. Every answer other than `'restored'` and `'kept'` wrote nothing and
says why (`'given-back'`, `'not-current'`, or `'superseded-complete'`/`-partial`/`-unknown` for what the
target shows instead), so an owner can tell a later paint that drew every layer from a target nobody can
vouch for; whether that later paint was also accepted is the owner's to know. Putting back is verified, not
assumed: the backing is written by the one primitive `resizeCanvas()` uses (`writeBackingSize()`, which putting back asks to
write both axes even at the size the canvas holds, because a write is what clears a partial paint), the size and ratio the canvas
took are read back, and the copy must be exactly the backing it goes back into, or the answer is `'kept'` and the copy stays. A
paint an owner judges afterwards also reads back the surfaces it is made on: a staging surface, or a target, that did not take its
size and ratio is refused or put back before it is reported, and the ordinary draw does not. Whichever way the copy leaves
(`accept()`, `restore()` in any of its answers, `abandon()`), the first answer of giving it back is the answer: a copy that would
not empty stays owed to the page and is never reported as given back. A
null result means only "nothing was written to the target": a paint that failed after it began to write the target returns a
`FailedPaint` that holds the one copy, with no `accept()`, for the owner that made the paint to `restore()` (again while it says
`'kept'`), or `abandon()` for a caller that repaints anyway (the ordinary draw restores first, and abandons only on `'kept'`). A strict paint (`requireVisibleLayerBitmaps`) is a complete one: a visible
layer left out for a filter the browser cannot apply refuses it before the target is touched, and a best-effort
paint's receipt says it is not `complete`. A copy that will not
empty stays owed to the page as an exact receipt. The caller may state what the paint and its
way back need before anything is allocated (`admit`) and whether the target still belongs to
it (`stillCurrent`); `backing-resize.ts` states the axis order `resizeCanvas` writes in and
what backing that passes through, for the forward resize and the way back alike. It has no
production caller yet: `drawLayersToCanvas()` is `prepareLayersPaint()` followed at once by
`accept()`.

**The canvas half of a History command.** `history-paint-host.ts` (dormant) is the paint
callback of the command's publication and what the command settles with the Store's answer
before it releases the page. One host is one attempt: `paint()` is a strict prepared paint that
keeps the one copy, and it answers false, allocating and writing nothing, to every call after the
first, where there is no canvas (a visible command never says it drew where there is nothing to
draw on; what a headless replay needs is another port), and when the canvas is no longer the
one it captured at entry or the command no longer holds the target, including right after the
renderer returned (the receipt is then kept for `settle(false)`). `settle(published)` accepts a
published paint and otherwise puts the old pixels, geometry, ratio and mark back from that
copy as the same owner, with one bounded immediate retry when the first putting back could not
be confirmed; its first answer is the answer, so a refused paint is never accepted by a later
call, and only a putting back that stayed `kept` is ever tried again, through `retry()` alone
(asked early, before the Store has answered, it does nothing). A canvas the command no longer
holds is left alone (`left`), and a copy that would not empty stays owed to the page without
changing an accepted result. It allocates nothing after the paint and never draws twice.
`prepareLayersPaint` asks the owner's `stillCurrent` before it reserves, after the reservation
has answered, and before it copies the target, so a target that is gone makes neither a staging
surface nor a copy; every report it makes goes through `reportQuietly`, and the receipt of a
failed putting back is built before anything is reported, so a logger that throws cannot take
the only copy. There is ONE way back: a write that failed after it began (the context missing
after the resize, a failed blit) is never put back inside `prepareLayersPaint`; it returns the
failed receipt with the copy held and the old pixels come back through `restore()`, which asks
the paint's `rollbackCurrent` (by default its `stillCurrent`) and the identity of the paint on the
canvas, so an owner that ended, a moved canvas or a newer paint is never written over. The two
predicates are apart so that a command whose logical owner has ended can keep the right to put back
while every start stays refused; `rollbackCurrent` permits nothing forward. The ordinary draw is its
own owner and settles its failed paint through the same `restore()`.

**The History command of the host.** `history-command.ts` (dormant) is the flow around that
paint, as one command: `run()` admits through `authority.holdOperation` synchronously, waits for
an earlier holder (`operation-wait.ts`; Cancel and the 30 s bound only while it waits), looks
at owed memory again before the Text flush and before the plan (a ready notice is a judgement,
not a grant), flushes Text once, plans from the accepted state, and makes exactly one
publication attempt with the host's paint. Whatever happened, in this order: the canvas is put
back (`settle`) while the page is still held, the page is released, then
`retryDisplayBacking()` (the display backing grows only once nothing holds the page). A
refusal, a debt seen at any point or a cancelled wait ends that intent with one truthful
notice, and nothing is retried or resumed under the old owner: the next command is a fresh
intent with a fresh owner. The intent is captured by the caller in the tick of the click and
handed through `run(label, intent)` to `plan(intent)`, never read from anything shared that a
second click could rewrite; the owner is asked again (`operation.admits()`) right after the wait
and before the Text flush, which receives that exact operation. What follows a decision already
made (the refusal notice, the waiting notice, the display-backing retry after the release) reports
its failure and never replaces a published result, a refusal, or the primary error of a publication
that threw. The Store enforces the same rule from its side: `publishHistoryPlan` takes one
offer per operation, whatever it came to (a publication, a refusal, a debt, a throw), asks
`ownsReadyOperation` first (an operation that is not this Store's, or not ready yet, is refused
without being marked, so asking too early does not end the intent), and refuses a second offer on
the same operation before any producer starts; a fresh command has its own operation. A second
command while one runs is dropped, not queued.

The right to put the canvas back is not the right to start anything. Between the plan and the
publication the command attaches one private child to its operation's owner (`attach`, a
`HeavyResource`; a page that admits none, for owed memory or another holder, ends the command
with `debt` or `heavy` before anything is written) and starts it. The paint's forward authority
(reservation, surface, draw, write) is the operation (`admits()`), the child's `current()` and
the plan still being the accepted state; its rollback authority is the child's
`settlementCurrent()` (started, attached to a live page entry: it survives the operation's
release and owed memory, and permits nothing forward) and `stillPlanned`, which the wiring must
make cover the Store lifetime, the document activation and the accepted state, so that a Store
that went away, a replaced document, a page that was reset, or another canvas is never written
over by a way back. When the canvas cannot be put back the command ENDS its own operation
(nothing it composed can write or publish again), keeps the copy and the child, so the page stays
held by the child alone (`recovering()`), refuses new commands with `recovery-required`, and
`recover()` makes one attempt per call by the rollback authority with nothing new allocated, one
at a time. A putting back that was made, or that found the canvas no longer the command's (one
coalesced redraw of the accepted state), lets the child go and the page with it. `dispose()` is
the end of the runner's lifetime (its Store unmounts), for good and at once: the copy of a kept
putting back is given up, never put back and never drawn to a canvas that may be detached or a
successor's (it stays owed to the page when it will not empty), and the child is let go. From
then on nothing is started, kept, said, redrawn or retried for that runner: `run` ends
`unmounted` without a notice, a command still running ends by itself and gives up a putting
back it could not make (never a recovery nobody can ask for), a result it published stays
accepted, and a successor owns the notices and the redraw mark. The end also revokes the
command's own operation (the release is idempotent; the physical children keep the page
draining until what they started has settled), and every stage (after the wait, after the
flush, after the plan, at the attachment and the start of the child) asks again, so nothing
that was not yet started is started whether or not the Store has revoked the operation by
then; an offer already made is judged by the Store as it is (it refuses what the operation no
longer owns, and what it accepted stays). The host's forward authority closes with the
lifetime; its way back does not, so a paint already made is still put back while the canvas is
the Store's and the end never leaves pixels that were not accepted. A remount makes a fresh runner,
built in the effect's setup (never in render or a memo whose cleanup disposed it); a disposed
one is never reused. Asked inside an attempt, the attempt's end gives up what it left. The host
takes the two authorities as two ports, `holdsTarget` (forward) and `holdsRollback` (default: the
forward one), each with the identity of the canvas it captured, and `giveUp()` is its half of
`dispose`: the copy is given back without a write and the answer is `left`. It has no production caller yet, and the ledger admission of the paint's own backing is
the `admit` its caller passes.

A canvas that cannot be read as the accepted presentation says so, explicitly
(`painted-document.ts`, the same per-canvas record as the paint mark, not a second gate): a
canvas without a record is the legacy "unmarked", benign for the readers that always accepted it;
an UNAVAILABLE record (`markPresentationUnavailable`) means a paint the accepted state does not
hold may be on the canvas, and it is an obligation. The host asks its owner for the stamp of the
presentation the canvas is meant to show (`stamp`, opaque here: the Store and the Workspace keep
the revisions, this module keeps no counter of them) before anything is written, and when the
putting back is `kept` it marks the canvas before the command ends. Only two things end it: the
guarded rollback that reinstates the exact preceding record (`restorePaintedDocument`, a mark, an
earlier unavailability or none), and `acceptPaintedPresentation`, an accepted paint that the
owner's judgement says covers the stamp (a judge that says no, or throws, leaves it, and so does
one that itself changed the canvas's record: the record it left is newer than the one it judged
and is compared, not overwritten). A generic
mark is refused, a forget does nothing, and a repaint that nobody accepted changes nothing; a
canvas whose first putting back ended `left` (it belongs to a successor) is not marked by the
command, one that was marked while `kept` stays marked when it later ends `left` or the copy is
given up (its pixels are unknown), and another canvas is never touched.
`isPaintedForOtherDocument` already treats an unavailable canvas as no document's pixels, which
covers the readers that ask it (the wand, quick selection, the lasso, display sampling, and the
clipboard's Copy and Layer via Copy, whose one admission of the canvas it is). The thumbnail copy
asks for a positive mark of the live photo, which an unavailable canvas never has. A reader that
takes an unmarked canvas as benign and asks only for the mark of another photo (merge's
foreign-paint check in `useLayer.ts`, the Crop tool's guide-colour sample) asks
`presentationUnavailable`, the one question, when History is activated (P6.6).
Activation also owes the way out: the accepted path of the host and the display repaint must end
an unavailability through `acceptPaintedPresentation` (a legacy mark or repaint cannot), with an
owner's judge that also accepts a paint of a later lifetime or activation of the same element,
since a canvas is reused from photo to photo. Until then nothing marks a canvas unavailable.

**The intent of a History command.** `history-intent.ts` (dormant, pure) seals what an event
asked for, in the tick of the event, as a frozen record of primitives: the kind (`jump` or
`toggle`), the original row by its stable id, the lifetime it was made in (document id,
document revision and the registry's activation epoch, with the photo the active one) and, for a
toggle, whether the row was switched off at the event (a toggle is a flip, so it pins what the
user saw). No row, ref or closure is kept, so a later click or render moves no pending intent.
A panel row also says what it was rendered for: the document, its revision, the activation and
the branch it was picked on; an event closure of another photo, revision or activation (A to B
to A) or branch is `stale` and is never read as a command for the photo that is live now. A
keyboard or menu event is read fresh from the live photo and says none. Every field of the ask,
the observation and the intent is read once, so what was validated is what is judged. The command
runs that intent (`run(label, intent)`), and `plan(intent)` resolves it against the accepted
state read once after the Text flush: the same lifetime or it is `stale` (an A to B to A round
trip is another activation of the same ids), never the cursor or the branch (a flush moves
both), and the ORIGINAL row id in the timeline as it is then, or it is `missing` (pruned) and a
toggle whose row survived but was flipped meanwhile is `stale`; never the old position, the
nearest row or the opposite action. What cannot hold is refused before the Text draft is
touched: the protected opening row, a timeline with a hole or a row without an id
(`malformed`), an id that is two rows (`ambiguous`), and two refusals stricter than the Store
and the legacy navigation, which act on them: a jump to the cursor row (`unchanged`, a no-op
that must not commit a Text draft) and the flipped row. The plan it returns is the request
against the five things of the accepted state that were read (the rows by reference, which is
what the Store compares), frozen; the Store still derives the timeline itself. The wiring maps
the refusal to its notice (the runner's plan port answers only a plan or nothing): one
persistent runner per mounted Store authority and the activation of the accepted path are not
in this module (the owned Text flush is in the ports below).

**The ports of the History command that carry a decision.** `history-command-ports.ts` (dormant,
no React) builds them from explicit dependencies so that each is tested before a hook uses it;
every other port is the caller's. `flushText(operation)` is the one Text flush, as the exact
operation the runner hands over, through the owned leaf (`commitDirtyTool(false, undefined,
{ baseLayers, owned })`): no draft is nothing to flush, and a draft that the Text branch cannot
commit (another tool is active, the layer it edits is gone or is not a Text layer, the leaf
refused or left the session active) is left as it is and ends the command, so navigation never
clears a draft it did not commit. `plan(intent)` resolves the sealed intent against the
accepted state and the live session (`history-intent.ts`) and remembers the activation the plan
was made in (the intent's own: the resolution has just judged that the live one is it). The
runner asks the intent once more BEFORE the flush (`preflight`, which reads and writes nothing):
a row that is gone, changed or already the cursor ends the command with its own reason and
touches no draft. After an accepted flush `plan` answers a plan or the reason there is none:
`missing` when the flush pruned the row, `unchanged`, `protected`, `stale` for another lifetime
or a flipped row, `incoherent` for a timeline or an intent that is not one. The flush stays
accepted and only the navigation is refused, with one truthful notice. `stillPlanned(plan)` is
the Store lifetime, that activation (A to B to A is another one) and the accepted state
(revision, branch, cursor, the rows by identity) still being the plan's; a plan these ports did
not make holds for none. It is what lets the old pixels be put back, beside the child.

**The one runner of a mounted Store.** `HistoryCommandsContext.tsx` (dormant: nothing mounts
`HistoryCommandsProvider` yet) builds the runner in the SETUP of a layout effect of the provider
and disposes it in that effect's cleanup, so there is one runner per mounted Store authority,
never one per caller or per render, and a remount (StrictMode's second setup) builds a fresh one
for a fresh lifetime while the old one, disposed for good, never answers again. The authority's
hold is taken there and nowhere else: the wrapper in `StoreContext.tsx` hands the provider the
authority as `WorkspaceProvider` does, and a consumer gets `useHistoryCommands()`: `press`,
`recovering` and `recover`, never the operation. `press(label, ask)` seals the ask in the tick of
the event against the accepted state and the live session: a panel of another photo, revision,
activation or branch is refused there with one notice, before the page is taken or a Text draft
is looked at, and a press after the lifetime ended is refused `unmounted` without one. The
notices, the dependencies of the render (the store value, the workspace, the Text commit) and the
canvas are read when they are asked, from the latest commit, never from the render that built the
runner, and the pixel ratio is read where the paint is made. The stamp of a paint (what the canvas
was meant to show if the old pixels cannot be put back) is the runner's Store lifetime, the
activation and the accepted document and branch revisions it was made against; without a live
session it throws, which refuses the paint before anything is written. The provider's cleanup may
run before or after the Store's own (`authority.unmount()` releases the operation): the runner's
dispose covers both orders, releasing what is left and giving up a kept putting back.

**What a rendered History panel asks.** `useHistoryPanelAsks.ts` (dormant: no panel uses it yet)
makes the asks of one render of the panel, desktop and mobile alike: the row to go to, and the
eye. An ask is made of what was RENDERED: the rendered store's document, revision and branch, the
workspace's activation epoch of that render, and for the eye the switched-off state the row was
rendered with. The builders hold those primitive values and nothing else (no ref, no getter, no
reference to the Store), so a handler that was retained keeps the identity it was rendered with. A
click that arrives after another photo was switched in, after an accepted edit of the same photo,
or after the same photo was switched away and back (the same ids, revision and rows in another
activation) is refused as `stale` by the command's seal, before the page is taken or a Text draft
is looked at, and never read as a command for the photo that is live now; an eye of a row that is
not as the user saw it is refused, never flipped back. A keyboard or menu event is rendered
nowhere and passes none of these: `historyStepAsk` computes the row before or after the cursor
from the live photo in the tick of the event (nothing where the legacy step did nothing), and the
command seals it against the photo that is live then.

Per layer: `ctx.globalAlpha = layer.opacity` and then
`ctx.globalCompositeOperation = layer.blendMode`, both inside `drawLayer()`, then
`ctx.filter = getLayerFilter(layer.operations)` before the draw, the string itself
built by `getLayerFilter()`. Affine composes first,
then the filter stack, inside `drawLayerSource()`.

**`mix-blend-mode` appears nowhere in `src/`.** Blend modes are canvas2D composite
operators only, with Photoshop's names mapped by the `blendModes` table in
`psd-utils.ts`.

**Layer-row previews use a narrower path.** `src/components/SidebarRight/LayerThumbnail.tsx`
draws one 48x32 canvas through `drawLayerSource()` using the row's committed or selected
preview layer. It does not call `drawLayer()` or `drawLayersToCanvas()`, so it is not a
complete document composite and does not independently apply neighboring-layer blending.
The tablet `MobileLayersDrawer` does not render this preview. In-flight `previewLayers`
are ref-backed and can change without a React store update, so the thumbnail contract is
committed-row coverage rather than a promise of repainting on every pointer sample.

`ctx.filter` is assigned in **four** places: `drawEvaluatedPresentation()` in
`presentation-evaluator.ts`, and the three processors `blur()` in `tools/blur.ts`,
`colors()` in `tools/colors.ts`, `levels()` in `tools/levels.ts`.
`grep -rn "ctx.filter *=" src/` returns those four plus
`supportsCanvasFilter()` in `canvas-filter.ts`, which writes a filter and reads it
back to detect support and then restores what it read — a probe, not an
application. `materialization.ts` assigns none: `materializeLayer()` builds
presentation descriptors, delegates the draw, and calls `requireCanvasFilter()` on a
`requiresCanvasFilter` processor on the way. **Every one of the four is behind a
capability check** — `requireCanvasFilter()` is the first statement of each
processor, and `requireLayerFilterSupport()` runs in `drawLayerSource()` before it
delegates the draw — so an engine that ignores the write raises
`CanvasFilterUnsupportedError` rather than applying the filter as a silent no-op, and
`drawLayersToCanvas()` catches that per layer and skips it.

**The renderer holds no assignment of its own.** `drawLayerSource()` builds a
`PresentationOperation[]`, evaluates it with `evaluatePresentationForDraw()`, calls
`requireLayerFilterSupport()`, and hands the result to `drawEvaluatedPresentation()`,
which owns the `ctx.filter` write. A claim that `layer-renderer.ts` assigns
`ctx.filter` no longer resolves: `grep -n "ctx.filter" src/contexts/layer-renderer.ts`
returns exactly **one** line, and it is the guard's comment, not the guard —
`requireLayerFilterSupport()` delegates to `requireCanvasFilter()` and never names
`ctx.filter` in its body.

### The presentation cache

`src/contexts/layer-presentation.ts`. `bitmap` is the layer's source or promoted
raster, while `tmpCanvas` is the shared disposable presentation slot: it carries
pending previews and the baked bitmap published by durable navigation. A non-null
`presentationBounds` identifies materialized bounds that differ from `pos`.
Promotion replaces the mutable canvas with an immutable `ImageBitmap` —
`materializePresentationBitmap()`, applied by the reducer's
`PROMOTE_LAYER_PRESENTATIONS` arm in `StoreContext.tsx`.

`DocumentPresentationScope` tracks published bitmap identities and their document
owners, and is **provider-scoped rather than document-scoped** — the rationale is
the comment above the `useMemo` that builds one `presentationScope` in
`StoreContext.tsx`. Document teardown uses
`DocumentPresentationScope.releaseDocument()`, and normal transitions retire only
unreferenced identities through `DocumentPresentationScope.retireUnreferenced()`.
A promotion or a background append publication also counts the layers of the held
navigation's `replayAnchor` as referenced, because a refused draw restores them.
When multiple documents publish the same bitmap, its leases and bitmap remain live
until the final owning document releases it; same-id replacement retires against
the replacement record because the document-change effect does not run.
A release callback may publish again: the scope drops every departing claim before
the first callback, so a reclaimed bitmap stays live and keeps its old leases
beside the new ones.

**No edit while a release callback executes.** From the publication of an accepted
transition until its last synchronous release has returned or thrown, and whenever any
other release callback runs (a retirement the page retries later, a registry release, a
disposal list), the page is in a release phase and the Store refuses every other
document edit: `dispatchAction()` drops each kind that `FOREGROUND_ACTION_POLICY` calls
`owner`, with a `console.warn`, and `wasDocumentEditAccepted()` stays false. The edit is
not queued. The phase is the page's, not a provider's: the scope keeps the open phases
(`beginRelease`, `runRelease`, `releaseExecuting` on the page view), so a callback of an
older provider, or of another Store of the page, is refused in the Store that is mounted
now. While a phase is open `admitsWrites()` is false whatever delegation is on the
stack, `hold`, `startDecoding` and an allocating topology command are refused, and a
release-only topology command (the retirement of a parked photo) may begin unless the
phase is the attempt of an exact retirement receipt. Heavy custody is not refused: the
Store's optional background presentation of an accepted edit takes the page at once, so no
Open, Add or drop begins between the edit and its presentation, and an Open's own
publication may take it too. That presentation starts no native work while a release
runs: it waits for the page's notice, given from a microtask after the outermost phase
has closed (`watchReleaseEnd`), and judges the state again, so an intent that a newer
edit or a replaced document has overtaken allocates nothing and lets the queued newest
one start. A writer that would drop a preview or a draft, resize a canvas, overtake an
import, copy or paste first asks `isReleasingBackings()`, which answers from the page. `commitSelection()` and `clearSelections()` answer `false` for
a refusal: a path built click by click is kept, a drag whose pointer is gone ends as an
abort, and the footer says why. Reorder, replay and
replacement hold the block from before their conversion, which releases assets too.
The block is lifted in a `finally`, so a failed close, whose debt the page scope
keeps, counts as finished and cannot lock the editor. Kinds that only settle
something, a promotion among them, are still admitted, so every sweep reads the
latest state of its own document and never an older record. This is a proof of
concept (PEWORK-1664): revisit it if edits are felt to be refused too often. It must
never be held across an `await`.

**One operation holds the page for a semantic command.** `holdOperation` on the page scope
(reached only through `EditorAuthority.holdOperation`, which a census pins) takes the page
for one command before it does anything. It is refused, with its reason, while a topology
command or a memory check holds the page, while a file reserves or decodes, while another
operation exists, while heavy work that did not say it is optional runs, or while unsettled
memory stays owed after one more retry. While an optional holder (a background presentation)
is still composing, the operation is pending: it holds the page, admits no producer and
attaches no child, and `whenReady` tells its one waiter, from a microtask and not while a
release callback runs, when the holder has let go (`ready`), when unsettled memory is owed
(`debt`) or when it was released or the page was reset (`ended`). The promotion is judged once:
every observer is told that same answer, so a debt that was owed is not turned into `ready` by
a later observer, and an operation released between the notice being queued and delivered is
told `ended`, never a stale `ready`. The authority rechecks, after the page answers, that the
Store was not unmounted (or remounted) meanwhile, and ends the operation it just took if so.
The one predicate that a child's start and a command's write ask is `ready()`: the promotion
was judged healthy. It is false while the operation waits, while it is promoted and not yet
judged (the judgement runs once the page is out of any release callback), and for good once
the judgement was `debt`: a failed intent stays failed after the debt settles, nothing may
begin on it, and the command releases it and a fresh one is issued. An operation taken with
nothing earlier is judged at its acquisition.
It is not a queue: a second
operation is refused, and releasing a pending one removes only itself, never the holder it
waited for. The page says it is idle only when no heavy entry remains. A Store's authority
owns its operation and ends it on unmount. No production code takes one yet (PEWORK-1672).

**While an operation holds the page only its own write changes the document.** The Store asks
the page (`operationHeld`, true from the moment an operation is taken, waiting, working or draining, in any
Store) before every action, and `OPERATION_ACTION_POLICY` decides each kind: every owner write
and the generic state changes among the settlements (the durable status, the selection
clipboard, the cancel of a draft) are refused unless the action is the exact object the
command permitted for itself, once (the `permit` of the exact operation that `holdOperation`
returned: it is refused unless that operation is still the Store's current one and ready, so
an ended command, or a retained continuation of it, issues nothing under its successor, and
the permit dies with the operation; `takePermit` is spent by the Store's gate alone). What only
settles an earlier owner (the presentation kinds, the save and parked-release receipts, a
leased adoption) and what is no document's state (the colours) stays admitted, so an earlier
optional holder finishes and a colour change neither waits nor supersedes the command. The
record is exhaustive and a census pins that no owner write is ever open. Refusals are logged
for now; the visible reason is the History command's own.

**The input routes refuse first, and say so.** The Store's gate refuses a write it did not
permit, but a route that commits a draft or discards a preview before it dispatches would
lose them to a refusal it ignores. So while a semantic command holds the page, waiting or not,
the routes ask the page and refuse before they touch anything: a stroke or drag at its claim
(`claimDocumentGesture`), every command that asks `refuseWhileDocumentGestureOpen` (the
History buttons, the clipboard, the layer commands), a mutating shortcut at its keydown, a
tool switch (before the commit of a draft on the way out) and a layer selection. Each says
what holds the page through the page's refusal notice, and the page is the one that is asked,
in any Store; a Save, an autosave or a photo census asks `hasPendingHistoryReplayPresentation`,
which is true for as long as a command holds the page, so none certifies a document a command
is about to replace. (The gesture module's "held operation" is another thing: a pending
asynchronous edit.)

**A cancelled command drains; it does not vanish.** Releasing an operation ends its authority
at once (`ready()` and `isHeld()` are false, so nothing it composed publishes and no permit is
issued), but the page entry stays until the last child of the command has finished, and
`operationHeld` stays true until then: the independent writes stay refused, no second command
and no producer is admitted, and no child is attached for the old one. Only what settles the
command's own earlier work (the leased adoption, the receipts) passes, as before. A waiting
command released before any child leaves at once, and the earlier optional holder it waited for
is untouched. The user-facing side is a plain "Cancelling..." that changes nothing.

A departing document's memory charge is held by `AssetRegistry.holdDocumentReleases()`
and settled through `DocumentPresentationScope.whenClosed()`, which waits until every
bitmap that document published has actually closed; after a close that throws it
is not returned by the live provider.

The guard that makes a promotion safe is `layersDifferOnlyByPresentation()`
over `PRESENTATION_FIELDS = ['bitmap', 'tmpCanvas', 'presentationBounds']`: a
publication that also moves logical state is refused and `console.error`'d, with the
offending ids from `divergentLayerIds()`, by the dispatcher's
`PUBLISH_RUNTIME_PRESENTATION` branch in `StoreContext.tsx`.

## Two history systems

### The legacy timeline — the production authority

`HistoryItem[]` plus `historyIndex`. Two exported types, `NewHistoryItem` and the
`HistoryItem` that extends it with an `id` and a `disabled` flag
(`src/contexts/history-types.ts`): an `actionName` from the **13** members of
`ActionType` in `src/util/constants.ts` (a fourteenth, `UPDATE_LAYER_ACTION`, is
commented out of the union and must stay that way), a
`layerId`, optional `layerSource`, optional `documentSource`, and `args` — **the
tool's args, never pixels.**

Undo is **a full replay from index zero**:
`src/contexts/history-replay.ts`'s `replayHistory()` walks
`for (let index = 0; index <= targetIndex; index += 1)`
from an empty accumulator, re-running each entry's processor through the
`applyRasterTool` dependency that `src/contexts/history-replay-build.ts`'s `buildHistoryReplay()` injects:
the one step (accepted state and timeline in, the eight fields of a navigation and the diagnostics of the replay out; it makes
private canvases and logs nothing itself) that `useHistory.ts`'s `replayToRow()` calls, for every navigation and toggle, and that the private `publishHistoryPlan` command calls from the
Store itself: that command's plan is only the row asked for and the accepted rows it was chosen against, so
no caller offers a layer, frame, selection or pixel.
Tool-created layer sources retain their original backing scale for this replay; older
entries without it fall back to the current device pixel ratio.
`undo()` is `resetHistoryTo(historyIndex - 1)`;
`redo()` is `+1`; `toggleDisabled()` flips one entry and replays the same cursor.

The timeline is unbounded and strictly linear — `branchRevision` is a monotonic
counter, not a branch, and `updateHistoryTimeline()` in
`src/contexts/history-timeline.ts` is its only writer.

### The durable document — the shadow

Typed in `src/contexts/history-model.ts`: fourteen operation kinds
(`create-layer`, `remove-layer`, `set-layer-properties`, `reposition-layer`,
`reorder-layers`, `apply-filter`, `apply-affine-transform`,
`apply-raster-processor`, `set-document-frame`, `set-document-resolution`, `transform-document`,
`replace-layer-source`,
`merge-document`, `set-selection`), wrapped in a versioned entry, deep-frozen on
every write by `freezeDurableDocument()` — or, for a write that only moves the
cursor or appends to the tip, by `refreezeDurableDocument()`, which reuses the
frozen copies that write retains — one operation at a time by
`cloneOperation()`. `replace-layer-source` is the lossless source-edit kind:
`history-adapter.ts` emits it, `durable-replay.ts` replays it, and
`history-append.ts`'s `replaceLayerSourceProblem()` refuses any shape that is not
the canonical one.

The boundary is `history-adapter.ts`: `legacyHistoryToDurable()` in,
`DurableDocument` (also in `history-model.ts`) out, with a whitelist —
`LAYER_PROPERTY_BY_ACTION`, `deriveSetSelectionEntry()`,
`operationForTool()`. An unsupported tool throws
`UnsupportedHistoryFeatureError` from `operationForTool()` rather than fabricating
a no-op. That throw is caught per entry, so the entry is omitted and named by an
`error` diagnostic in the pure converter. The safe boundary then withholds the
entire durable document for any error-severity diagnostic, rolls back the asset
transaction, and exposes no cursor map: the fold after the offending entry may have
been derived from stale state, so a later legacy cursor must not be paired with it.
That result is `partial`, a diagnostic-only status that exact-projection consumers
must treat like a fallback; a conversion that throws before producing a document
is `unavailable`. Warning-only diagnostics can retain a current document.

Rasters are named, not embedded. A durable raster is `{ assetId, width, height }` —
the `'raster'` arm of `DurableLayerSource` — and an `AssetId` is
_"only meaningful through the runtime asset registry"_, which is the JSDoc on
`AssetId` itself. `AssetRegistry` is both an
ownership ledger and a memoizing LRU of derived materializations —
`AssetRegistry.materialize()`, capped at 64 MiB / 64 entries by
`DEFAULT_MAX_CACHE_BYTES` and `DEFAULT_MAX_CACHE_ENTRIES`. Durable rasters
are registered with `ownership: 'borrow'` — by `registerRaster()` — so the
shadow can never close a bitmap the legacy path still owns.

**Production callers, exhaustively:** `convertLegacyHistorySafely` from
`StoreContext.tsx`'s `buildDurableDocument()`; `decideDurableAppend` from
`dispatchAction()`'s `REORDER_LAYERS` and `COMMIT_DOCUMENT_EDIT` branches;
`replayDurableDocument` directly from **four** production sites — internally from
`replayDurableAtCursor()`; from `durableLayersAtCursor()`, which feeds
`sourceBackedEntryContext()` the shadow's own layer order; from the `REORDER_LAYERS`
branch, where the order is read a second time and compared as a sequence against the
reorder being planned; and from `durableToolArgsForNavigation()` in `useCurrentTool.tsx`,
which reads the active durable text or vector source. Other consumers, including
`publishDurableNavigationPresentation()`, use `replayDurableAtCursor()` instead.
`materializeDocument` has one
production caller, `composeDurableDocument()` in `durable-compositor.ts`;
`materializeLayer` is reached only from inside `materializeDocument()` and has no
importer of its own.

**One operation reads other layers.** A Smudge stroke recorded with Sample All
Layers (`requiresDocumentSample()` in `src/tools/documentSample.ts`) picks its colour
up from the visible document composite as it was when the stroke started. Every
other operation reads only its own layer. `replayDurableDocument()` captures the
whole replayed state before such an operation into the layer's
`documentSamples`. `materializeLayer()` composites that capture with
`composeDurableDocument()`, a deliberate module cycle, and keys the layer on the
captured layers' own keys. Legacy replay passes `applyRasterTool` the layers
replayed so far. The live preview composites the committed store layers. Both use
`composeDocumentSample()` in `layer-renderer.ts`.

**A record keeps the version of the processor that made it.** `replay.version` on a
registry entry is the version a NEW action is made with. A history item snapshots it as
`processorVersion` when `createHistoryItem()` creates it, written only above 1, because
an absent field has always meant version 1. Replay never asks the registry what an old
record used: `resolveToolProcessorVersion()` in `src/tools/processorVersions.ts` returns
the registry entry when the version is the current one and a retired implementation
from `RETIRED_TOOL_PROCESSORS` otherwise, and refuses a malformed or unimplemented
version rather than run the newest algorithm. The adapter, the append boundary's
grading, legacy replay and `materializeLayer()` all resolve through it. To change a
tool's algorithm, copy its definition into the retired table first, then raise its
`replay.version`. Smudge also versions inside its own arguments (`args.algorithm`); the
two mechanisms do not relabel each other. Tool-backed layer sources do not carry a
version yet.

## The tool registry

Two registries with different key sets, which is easy to misread as one:

- **`src/tools/toolsMap.ts`** — **53** entries, and **exactly one per `ToolName`**:
  `ToolName` is `keyof ToolArgsByName`, which has **53** members, and the two key
  sets are **identical** — only the declaration order differs. Prove the equality by
  `diff`-ing two sorted key lists:
  `awk '/^export type ToolArgsByName = \{/,/^\};/' src/contexts/tool-types.ts | grep -oE "^  '?[a-zA-Z][a-zA-Z0-9-]*'?:" | tr -d " ':" | sort`
  against the same pipeline over
  `awk '/^export const toolsMap: ToolsMap = \{/,/^\};/' src/tools/toolsMap.ts`.
  **A `[a-zA-Z]+` pattern undercounts** because it drops the **24** hyphenated keys;
  53 − 24 = 29 keys are unhyphenated. Processor-backed entries spread their processor
  and add an `icon` and a `toolboxComponent`. The six pixel-free entries — `eyedropper`,
  `ruler`, `color-sampler`, `hand`, `zoom`, and `rotate-view` — carry only the icon and
  component, and there are **seven** `placeholderTool` entries: the six-key `pen` group
  (`pen`, `freeform-pen`, `curvature-pen`, `add-anchor-point`,
  `delete-anchor-point`, `convert-point`) plus `custom-shape`, which uses its own
  `custom-shape` group. Count them with
  `awk '/^export const toolsMap: ToolsMap = \{/,/^\};/' src/tools/toolsMap.ts | grep -cE "^  '?[a-zA-Z-]+'?:"`;
  the quoted keys are why the `-` is required in that character class.
- **`src/tools/toolProcessors.ts`** — **47** entries, `PixelToolName` derived by
  `Exclude` from `PIXEL_FREE_TOOLS`, both declared in `toolProcessors.ts`, which
  is how a tool that needs
  no raster stays out of this registry — `PIXEL_FREE_TOOLS` contains those same six
  members, which is why the registries differ by exactly six. Each entry is
  curried: `(params) => (args) => pixels`, where `params` carries the layer's
  raster and size and `args` the stroke — the shape `ToolProcessorDefinition.imageProcessor` declares.
  `commit` is one of eight kinds, `ToolCommitKind`, and `replay` is a typed
  descriptor naming a durable operation.

`toolbar-mapping.ts` (repository root) maps toolbar tiles to tools. Each **nested
array is one flyout tile**, which `toolbarMap`'s JSDoc states, and the first item
in a group is that tile's default — `SidebarLeft.tsx`'s `renderToolGroup()` states
the same rule as its own contract, and in `toolbar-mapping.ts` the default is the
entry carrying the tile's `shortcut`; the two-column rail
is derived from that same order. Selecting a tile that carries a `figure`
patches the shape tool's args before switching —
`SidebarLeft.tsx`'s `selectTool()`. The flyout opens on a
250 ms sustained press — `FLYOUT_LONG_PRESS_MS` — and not on hover, deliberately,
which `renderToolGroup()`'s contract comment states in as many words.

## Options bars

One directory per tool under `src/components/ToolbarsRight/`, mounted by
`ToolbarHorizontal()` in `ToolbarHorizontal/ToolbarHorizontal.tsx` from
`toolsMap[toolName]?.toolboxComponent`. The
component contract takes **no props** — `ToolbarRightComponent`, in
`ToolbarsRight/types.ts` — it reads the
live args from `useCurrentTool()`, the `CurrentToolContextState` declared in
`src/contexts/useCurrentTool.tsx`, which
is why it re-renders at slider rate without touching the store.

Settings persist through `saveLastSettings()`, called from `_setToolArgs()` in
`src/contexts/useCurrentTool.tsx`,
into a **module-level singleton** — `lastSavedSettings`, in
`src/tools/settings.ts` — seeded from
`defaultSettings`, with per-tool geometry stripped and an
`exhaustiveness` trap at the end of the other `saveLastSettings()`, in
`src/util/settings.ts`.

Grepping `localStorage` across `src/` returns two keys — `theme` and `panelLayout`.
**Tool settings do not survive a reload.** The clamp comments in
`ToolbarsRight/Sharpen/Sharpen.tsx` and `ToolbarsRight/Smudge/Smudge.tsx`, as well as the
clamping coverage in `ToolbarsRight/Sharpen/__tests__/Sharpen.test.tsx`, describe the
per-session module state accurately.

## Selection

A selection snapshot is either one or more polygon paths or an exact packed raster
mask, as represented by `Selection` in `src/contexts/general-types.ts`; it is stored
in the store as `selections` plus `activeSelectionId`. Magic Wand and Quick Selection
retain a raster mask when their boundary exceeds
`MAX_VECTOR_SELECTION_BOUNDARY_EDGES` in `src/util/selection-mask.ts`, rather than
materializing an unsafe number of points. The mask is row-major, one bit per pixel,
Base64 encoded for history, positioned by the selection's `pos`, and bounded to
`MAX_RASTER_SELECTION_PIXELS`. `isCanonicalRasterSelectionMask()` validates it before
history accepts it. Ants, hit-testing, processors, copy/move, and history replay read
the same committed selection snapshot through `src/util/selection.ts` and the history
selection helpers.

Polygon alpha coverage is rasterized on demand, including for clipboard and copy-to-
layer. Raster selections instead use their packed mask as the exact coverage source;
feathering is applied by the same alpha-mask builder.

`src/contexts/selection-baseline.ts` owns one rule: the baseline a selection
history entry restores to. `deriveSelectionBaseline()` scans the **unbounded**
timeline, and must. A later selection action's previous snapshot can be the only
record of the state that existed before that action, so bounding the search at
the replay target can make undoing a tool-switch deselect a silent no-op. The
baseline starts from the first enabled selection action's previous snapshot,
then rewinds only across earlier disabled selection rows whose next snapshot
exactly matches the current baseline. If all selection rows are disabled, only
a complete first before/after pair can seed it. Unsupported pixel-tool switches
still append an undoable selection clear; selection-aware tools keep the active
mask available for their operation.

## File I/O

The async shape is **promise-resolver refs over a hidden `<input type=file>`**, not
a callback API — the three resolver refs `FileProvider` holds, and
`openLoadImageDialog()`, in `src/contexts/useFile.tsx` — with a `cancel`
listener resolving `null`.

Decoding is sniff-then-dynamic-import. `loadDocumentFile()`,
in `src/contexts/image-load-save-utils.ts`, reads the first 64 bytes as its
`signature` and dispatches per format; the fallback is `loadImageFile()`'s
`FileReader.readAsDataURL` plus
`new Image()`. PSD is `ag-psd` — `loadPsd()` in `psd-utils.ts` imports it
dynamically, and its types come from that module's
`import type … from 'ag-psd'` — dispatched behind `loadDocumentFile()`'s PSD sniff
branch, and decoded
`ImageData` → canvas by `psd-utils.ts`'s recursive `visit()` layer reader.

Production reaches `createImageBitmap` through **seven** paths. Four are the
**immutability boundary** rather than the decode path — `immutableRaster()` in `useLayer.ts`,
`immutableRaster()` in `useApp.ts`,
`materializePresentationBitmap()` in `layer-presentation.ts`,
`AssetRegistry.registerBaselineAsync()` in `asset-registry.ts` — and one is
`mergeAllLayers()` in `useLayer.ts` (through its `mergeLayers()` helper). The
`toOwnedBitmap()` path is implemented once in `materialization-bitmap.ts` and
shared by `materialization.ts` and `durable-compositor.ts`. Clipboard image decoding
is the seventh path: `readImageFromClipboard()` in `util/clipboard.ts` defaults its
decoder to `globalThis.createImageBitmap`. Synchronous paths use
`OffscreenCanvas.transferToImageBitmap()` instead —
`immutableRasterCopy()`, in `asset-registry.ts`.

**There is no worker.** `ImageBitmapTransfer` and `Transferable` have zero
occurrences in `src/`. `OffscreenCanvas` is used for working surfaces only, never
off the main thread.

Saving branches once for PSD in `useFile.tsx`'s `handleImageSave()`, then
`saveImageToDisk()`, in `src/contexts/image-load-save-utils.ts`, uses
`canvas.toBlob` for PNG/JPEG/WebP
and a dynamic-import `switch` for the six
hand-written encoders, which the same function reaches through
`resolveImageFormat()`.

## Layer ownership, and where the coordinates change

Four coordinate spaces, and mixing them is the most common source of defects in
this codebase:

| Space       | What it is                                                                                          |
| ----------- | --------------------------------------------------------------------------------------------------- |
| client      | Pointer event coordinates on screen                                                                 |
| local       | Client coordinates divided by the contain-fit scale (`getLocalCoords()` in `usePointerPosition.ts`) |
| document    | Local plus the `DocumentFrame` offset — the space a tool's args are stored in                       |
| layer-local | Document minus the layer's own `pos` (`src/util/layer-space.ts`)                                    |

A layer's raster is layer-local; a tool's args are document-space. The conversion
between them is `documentPointsToLayerLocal`.

Shapes are a high-risk false-positive area. `ShapeToolArea.handlePointerUp()`
converts the preview points to document space, then `commitShape()` derives the
bounds there and stores the shape points relative to those bounds.
`createLayerFromTool()` preserves an explicitly supplied `pos`; only its
no-`pos` branch converts canvas geometry. The renderer maps the committed
document-space bounds back through the frame, so the preview and rendered shape
occupy the same canvas bounds. `computes the committed bounds from the same
geometry the preview draws` pins the gesture-to-commit relation, and `renders a
committed shape at its preview bounds through a non-zero frame` pins the
renderer side. Keep a non-zero frame in both cases; a zero origin hides a
dropped offset.

**A refused write consumes nothing.** `createLayerFromTool()` and `replaceLayerSource()`
answer a layer only when the Store accepted the exact action they dispatched
(`wasDocumentEditAccepted`). Refused, the Text draft, the overlay, the preview, the timeline
and the pixels stay as they were, and only the raster the call itself built, which is
private until published, is given back. Both refuse before they build anything while a file
opens, a release runs, or a semantic command that is not the flush holds the page (they
ask `refusesEdits`, which says so for every layer writer). The command's own Text flush
passes `owned` through `commitDirtyTool` to the two leaves: the operation the Store's
authority issued, which spends the command's one-shot permit on the exact action immediately
before it is dispatched (no permit, no dispatch). A write is believed to be the command's own
only if the Store says so at the entry (`ownsReadyOperation`, an observation that gives
nothing), before anything is built, closed or discarded: the operation is one THIS Store's
authority issued and is still its current, ready one (`admits()`, which decides and spends
nothing), so a genuine operation of another Store is not this Store's command. A permit is
given once ever for an exact action object: after it was spent, or while it waits, the same
object is not permitted again (a fresh action is). A callback, an object shaped like an
operation, a command that ended and one that still waits are none, and the write is refused
even when no command holds the page; so are the branches that close a Text draft with no
Store write, and the dry run that keeps previews when it is asked for a Text draft. It is
the Text draft's commit alone, never another tool's, and nothing is permitted for a stretch
of code: an independent write made meanwhile, from inside the build, is refused.

The implicit flush of a Text draft (a tool switch, a command's own flush) classifies its write by the Store's receipt for the exact
action that was dispatched, not by whether the write returned. The writers keep throwing, because the explicit Commit and the
layer append judge their own faults, and each records the receipt even when its dispatch threw. A fault after the Store accepted the
layer (a listener, the presentation request, the overlay) is said through a non-throwing diagnostic and the write stands: the flush
spends the draft once and answers the Store's accepted layers, so the next flush cannot write it a second time. A fault before
the receipt is the caller's error: the draft stays, and the raster that was built for it is given back.

**A Text draft is frozen while a command holds the page.** The command reads the draft once,
through its own flush, so what is typed, pasted, composed or styled after it was asked for
must not become that draft (including while it still waits behind an earlier holder, and
while a released command drains). `TextEditOverlay` refuses native input before the browser
changes the element (a cancelable `beforeinput`; paste; the keys that break the line or
commit), says so once through the page's notice, and measures and publishes nothing. An IME
composition cannot be cancelled: the candidate stays until it ends, then the element shows
the draft again, and nothing typed meanwhile is queued or replayed. The Text options bar
refuses the same way while a draft is open (style, colour, decorations, font, Convert,
Commit, Discard), without writing the preference that would have followed; with no draft
open a control only sets what the next draft starts from and is not refused. The question is
asked at the route, not in `setToolArgs`, which hydration and the command's own flush also
use. The public `commitDirtyTool()` already refuses at its entry, before the three Text
branches that write nothing (an emptied new draft, a placeholder never typed into, a draft
naming a layer that is no longer Text), so an independent Save cannot discard a draft
meanwhile.

**The Text and Crop boxes are claimed like every other drag.** Both place, move, resize and rotate
their box through `useRect`, which starts tracking, captures the pointer and previews as soon as
it accepts a press, and then writes the draft's rectangle and angle from its own refs, so the
route is refused at the press and not at the write. `useRectDragClaim` takes the existing document
claim before the press reaches the hook: a command that holds the page refuses it (said once)
before anything is tracked, captured, measured or previewed, and a drag already in flight keeps
the claim until the hook has nothing pressed, so a command asked for meanwhile is refused and a
stale release cannot land over it. The claim is given back for a press the hook refused, at the
release, a cancel or a lost capture, and on unmount; the Text box gives it back first thing in
its own release, because the implicit commit that release may cause refuses while a gesture is
open. Crop's window-capture Escape leaves a held page alone (neither clears the draft nor
swallows the key, which is the command's own cancel). The optional Small Caps preview answers
'deferred' at its lower entry while a command holds the page, before it measures, allocates,
renders, installs or paints, which its caller already reads as no fallback layout, no retry
and no chrome; a draw-only retry that fires meanwhile drops that attempt and is not re-armed,
and the next ordinary draw paints the accepted preview. The same-owner flush still clears its own preview. Composition that crosses the end of
a command (the IME) is not handled here: it needs a native witness.
