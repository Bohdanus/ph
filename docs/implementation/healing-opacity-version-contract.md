# Healing opacity and history compatibility

PEWORK-1179 qualifies the legacy behavior and a possible versioned change. No
runtime algorithm or feature is enabled by this proof.

## Legacy behavior

Healing Brush and Spot Healing apply opacity to each overlapping dab. Each dab
solves against the evolving destination while sampling the original stroke
input. The result can differ from applying opacity once to the finished stroke.
The difference depends on the image and stroke; the simple constant-color
accumulation formula is not a general model for the Poisson correction.

`heal-opacity-compatibility.test.ts` checks both tools on textured opaque and
translucent inputs at 0, 0.3, 0.6 and 1 opacity. The dense references use the
shared brush geometry and pixel blend, but solve the linear systems separately
from the production solver. The spot digests were recorded from the unmodified
processor at `791dfd083bd4e8d650ca439c517c58f508f8a11a`. The test also drives
pointer events through the editor and checks preview, commit, undo and redo
pixels, and separately replays versionless entries.

## Proposed version 2 contract

1. Keep the existing implementations as immutable version 1 entries in
   `RETIRED_TOOL_PROCESSORS`. An absent `processorVersion` means version 1
   forever; never infer it from the current registry or rewrite old entries.
2. Only after the retouch/history owner agrees on the exact shared write set,
   introduce version 2 for new strokes. Render the complete stroke at full
   strength against the stroke-start input, then interpolate from the original
   to that result once using opacity in premultiplied RGBA. Preserve untouched
   pixels and handle zero alpha explicitly. Do not change sampling or brush
   geometry in the same change.
3. Snapshot the new version when recording a new action. Resolve the recorded
   version in legacy replay and durable conversion/materialization, including
   export. Reject unsupported versions rather than substituting the latest.
   Preview and commit must use the same version and stroke-start input.
4. Prove versionless and explicit v1 pixels remain exact across undo, redo,
   replay and export. Prove v2 at 0, 0.3, 0.6 and 1 on opaque and translucent
   inputs, including alpha and overlapping dabs. Check a v1/v2 mixed timeline
   and unknown-version refusal. At full opacity v2 must match v1 exactly.

The recovered v2 patch was evaluated only in a disposable copy. Its focused
tests and separate premultiplied interpolation checks passed; the legacy
compatibility check rejects it when applied without version routing. This does
not authorize a shared runtime edit or establish Photoshop parity.
