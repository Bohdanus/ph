# Puppet Warp pin depth and rotation fixture

PEWORK-1387 research phase against `651c5a0ea96392ec708bbc28c0edb043bd77ba5f`.
Native Photoshop captures are pending. Use the existing [ARAP brief](../briefs/puppet-warp-arap.md)
and [reference tests](../../src/util/__tests__/puppet-warp-arap.test.ts) for the repository comparison.
PEWORK-1386 covers rest topology; PEWORK-1388 covers solve and preview bounds.

## Native capture matrix

| Case                             | Adobe Help documents                                                                                                                                                                | Capture and repository comparison                                                                                                                                                                                                                                                                                                                                                                                                                      |
| -------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Mesh mode and pin edits          | Mode controls elasticity, Distort allows flexible warping, and pins anchor or move areas. A selected pin can be deleted. [Puppet Warp Help][adobe]                                  | Record available mode labels on the installed build, then repeat identical drag targets in Rigid, Normal and Distort where offered. Compare joint displacement, limb widths and anchor positions. Test single selection, additive selection and multi-pin drag on fresh copies. Record whether deleting one selected pin moves the remaining pins or changes the preview. The oracle solves vertex targets; it has no mode switch or selection model.  |
| Rotation                         | Adobe describes rotation by dragging the rotation ring with Alt/Option and automatic rotation based on mesh mode. [Puppet Warp Help][adobe]                                         | Use a fresh pose, set a 90° rotation at one shoulder and measure the signed angle of its local marker and the pivot displacement. Repeat in Auto while dragging that limb's wrist. Record other anchor drift and the actual value shown in the UI. The oracle's rigid-transform tests use multiple prescribed position targets; they do not establish native pin-angle behavior.                                                                       |
| Depth and overlap                | Pin Depth controls reveal overlapped mesh areas. [Puppet Warp Help][adobe]                                                                                                          | Produce the crossing fixture below, freeze pin targets, toggle depth in both directions and record sampled RGBA in the crossing and in neighboring limb interiors. Also record mesh or landmark geometry before and after the toggle. Pin Depth changes and folded or invalid geometry are separate observations. The oracle reports folded deformed triangles and has no depth renderer. Rest-mesh overlap rejection covers supplied rest input only. |
| Translation and unpinned regions | Pins can move or anchor areas. Adobe does not specify the one-pin or unpinned-island solver rules. [Puppet Warp Help][adobe]                                                        | On a fresh copy place one pin at the torso and drag by (+32, +18), with the island untouched. Track three non-collinear body markers and all island markers. The oracle translates a one-pin component and holds an unpinned component at rest.                                                                                                                                                                                                        |
| Cancel, history and eligibility  | Adobe describes applying the feature to image layers and layer masks, recommends Smart Objects for nondestructive edits, and documents Enter to complete. [Puppet Warp Help][adobe] | Record available/disabled command and resulting target state for an unlocked raster, active layer mask, active rectangular selection on the raster, and Smart Object. Check Cancel after drag/depth preview, and Commit → Undo → Redo separately. Capture the guard layer, target pixels and bounds, history panel, and Smart Filter/mask state where applicable. These are native application checks; the oracle exposes a pure solve.                |

## Repeatable input

Use a transparent 640 × 480 RGB/8 raster with one connected body and one disconnected island,
with a contrasting guard layer visible beneath it. Draw the torso as a rectangle from (230, 260)
to (410, 390). Draw a 44 px wide red limb through (250, 280), (185, 210) and (135, 135),
and a 44 px wide blue limb through (390, 280), (455, 210) and (505, 135). Use round joins and ends,
so both limbs overlap the torso in the source while remaining separate from each other. Put an
opaque green 32 × 32 island at (540, 340). Add asymmetric contrasting marks at each joint, three
non-collinear markers on the torso and three on the island. Record layer-local coordinates at
100% zoom. Save an unwarped copy with the guard layer separate.

Place pins on the torso at (270, 345) and (370, 345), and at the two shoulders, elbows and wrists.
Keep the shoulders and torso fixed for the crossing. Move the red elbow toward (265, 195) and
its wrist toward (430, 115), then the blue elbow toward (375, 195) and its wrist toward
(210, 115). Record achieved pin positions. Confirm a red/blue interior crossing by eye and a
mesh-overlay capture before starting depth comparisons. Adjust wrist positions if needed to
produce a crossing, then freeze those positions for all depth toggles. Choose a sample well
inside the crossing and one off-crossing sample per limb, away from antialiased edges and pins.
Capture forward, back and a return to the original order, with the grid and adjustment pins
hidden for pixel samples. Repeat with both candidate depth pins, one selected at a time.

For a separate deformation limit probe, move one elbow across its fixed shoulder toward the
opposite lower torso corner, with its wrist held. Capture a geometry overlay, alerts, the last
accepted position and the committed result. Report a visually overlapped region separately from
a visibly reversed mesh cell. If the native mesh cannot be observed, leave cell inversion
unmeasured. Use valid source topology for both probes.

Record the Photoshop build, OS, GPU, depth, effect target, mode, density, expansion, operation
path, pin coordinates, relevant screenshots and sampled colors. Keep unmeasured fields open.
Use [the existing ARAP suites](../../src/util/__tests__/puppet-warp-arap.test.ts) for prototype
checks. Track precision and topology controls independently of any native render result.

[adobe]: https://helpx.adobe.com/photoshop/desktop/effects-filters/artistic-stylize-filters/distort-specific-image-areas-with-puppet-warp.html
