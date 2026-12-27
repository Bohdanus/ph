# PSD layer conversion qualification

PEWORK-1690 characterizes the mounted replacement path on `93b2196c53f727729df12b4a86e418d589d3d961`.
The [provider suite](../../src/hooks/__tests__/useApp.psd-import-drain.test.tsx) drives
`useApp.setImageFromUpload` with three distinct colored canvases and a borrowed bitmap.
Completion order and failures are controlled at the `createImageBitmap` boundary.

## Confirmed boundary

- `useApp` constructs every conversion promise before awaiting `allSettled`. A rejection,
  supersession, or teardown after dispatch can therefore leave other already-started work to
  drain. The expected-failure cases describe the desired single-flight conversion policy.
- Cleanup attempts each fulfilled owned result after the started work settles and retains the
  original conversion error if a close throws. That test confirms an attempted close and error
  reporting. Physical release or durable recovery of the failed close remains unverified.
- Abandoning the import leaves its borrowed bitmap alone. Successful publication includes all
  layer bitmaps in the accepted document's adoption set. Existing positive controls cover its
  release on replacement. Changing that contract requires proving caller ownership first.
- Successful Open and recovery-style imports publish a single history baseline and the same
  layer identities, with the expected dirty flag. Recovery-style coverage uses the shared hook
  with `hasUnsavedChanges`; the recovery UI and codec are outside this fixture.

## Aggregate charge

`loadDocumentFile` checks the PSD header before `loadPsd`. The latter bounds leaf count and
declared raster/ZIP work. Those checks bound decoder inputs. The layered branch of
`useApp.setImageFromUpload` receives decoded canvases and has no aggregate reservation before
starting immutable copies. The upstream open decode lane controls decode work; its completion
should not be treated as evidence of transfer of a retained conversion charge.

For three 4000 × 3000 mutable RGBA sources, the nominal source floor is 144,000,000 bytes
and the three immutable results add 144,000,000 bytes. Keep the sum of those obligations
while both representations may be live. A borrowed raster, if already counted, needs a pin
against its existing charge. With three mounted 4000 × 3000 display surfaces at DPR 1, the
nominal staged display addition is 144,000,000 bytes. Count only the actual attachments and
backing dimensions. Include outgoing retained document, its still-live display backing,
metadata and conversion scratch where the shared authority requires it. These are arithmetic
estimates. The mounted test uses small canvases and a stubbed native port, with no bound
display hosts. Native memory peaks remain unmeasured.

## Repair handoff

The PEWORK-1672/1664 integration owner should clear the shared write scope for Open and Recover.
Registered obligations need to cover the source pins, sum of retained results, actual staged
display, metadata and covered scratch before native conversion. Reuse the common authority.
Once admitted, start at most one delegated native conversion, await settlement, then check
cancellation, provider and replacement identity before starting the next. On refusal or terminal
failure, stop scheduling. Drain the pending native operation and preserve the original outcome.
Keep unresolved close or rollback custody identifiable. Transfer accepted outputs on publication
and retire decoded inputs only once their ownership and lack of aliases are established.

After wiring the shared admission, verify exact fit and one unit short for both raster and
metadata pressure. Refusal should cause zero native starts and preserve accepted pixels,
history, redo and dirty state. Promote the expected-failure tests after the new behavior is
verified. Add true-browser Open/Recover, cancellation and ownership checks before making any
native memory or pixel-equivalence claim.
