# Brief: Puppet Warp (as-rigid-as-possible) reference and oracle

- Work item: PEWORK-189 (PH-33-S02, step 33D, parent PH-33)
- Status: Draft for review. Prototype-only; nothing here is wired into tools, stores or rendering.
- Code: `src/util/puppet-warp-arap.ts`, tests in `src/util/__tests__/puppet-warp-arap.test.ts`
- Proposed paths in the ticket (`docs/engine/advanced-suite/puppet-warp.md`, `src/engine/warp/prototypes/arap/`) do not exist in this checkout. This brief and the code sit where the repo's current layout puts pure util modules. Moving them later is a rename.

## What this delivers

A dependency-free float64 reference for Puppet Warp: a triangle-mesh type, a model of the inputs a mesher needs, input validation with named error codes, and a small local-global ARAP solver using dense linear algebra. The solver is the oracle a later sparse, pre-factored solver is checked against. It is not meant to run on production-size meshes.

Covers ticket step A (references, degenerate cases) and step C (ARAP reference plus tests) in part. Step B (constrained triangulation from alpha), step D (preview budget and cancel) and step E (history and persistence) are not done.

## Method

- References: Igarashi, Moscovich, Hughes 2005 (ARAP shape manipulation, the puppet-pin formulation); Sorkine and Alexa 2007 (ARAP surface modelling, the local-global iteration used here). Neither paper was re-read for this brief; the formulation below is implemented from the standard published energy, and checking it against the papers is still open (see questions).
- Energy: `E(p') = sum_i sum_{j in N(i)} w_ij |e'_ij - R_i e_ij|^2`, with `e_ij = p_i - p_j` at rest, `e'_ij` deformed, `R_i` a proper rotation per vertex, and `w_ij` the cotangent weight (half the sum of cotangents of the angles opposite edge ij).
- Local step: optimal `R_i` for the current positions. In 2D this has a closed form, `theta = atan2(S01 - S10, S00 + S11)` with `S = sum w e e'^T`. No SVD, and no reflection case. Degenerate (zero) covariance falls back to the identity.
- Global step: minimise over free vertices with `R` fixed. The system is the cotangent Laplacian restricted to free vertices, with pinned vertices moved to the right-hand side. It does not change between iterations, so it is factored once (dense Cholesky) and reused.
- Monotonicity: the local step is an exact minimiser over `R` (weights are non-negative after clamping), and the global step is an exact minimiser of a convex quadratic (the clamped, non-negative-weight cotangent stiffness matrix is positive semi-definite and positive definite after pinning). So the reported energy is non-increasing up to rounding. It converges to a local minimum; ARAP is non-convex in `R`, so this is not a global optimum claim.
- Initial guess: per connected component, the rigid transform (rotation about the pin centroid plus translation) that best fits the pins' rest positions to their targets, applied to the whole component. One pin gives a pure translation; pins that moved rigidly give the exact answer at iteration zero. A caller may pass `initialPositions` to warm-start from the previous drag frame.

## Valid-input model (decisions)

Coordinates are layer pixels. Everything below is enforced by a `validate*` function, and `solveArap` throws `PuppetWarpValidationError` (carrying the issue list) for an invalid mesh, pins or options.

| Input                      | Rule                                                                                                                                                                                                                                                                                                                                                                                                           | Error codes                                                                                                                                                                                                                                            |
| -------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Alpha raster               | positive integer size, `alpha.length = width * height`, values 0..255, threshold 0..255, at least one pixel above threshold                                                                                                                                                                                                                                                                                    | `invalid-alpha-mask`, `empty-alpha-mask`                                                                                                                                                                                                               |
| Silhouette                 | list of regions; each is one outer ring plus zero or more hole rings; disconnected regions are separate entries                                                                                                                                                                                                                                                                                                | `no-regions`                                                                                                                                                                                                                                           |
| Ring                       | at least 3 vertices, finite, no consecutive repeat (including a repeated closing vertex), non-zero area, simple (no self-touching or crossing, no fold-back spike), outer rings positive shoelace area and holes negative                                                                                                                                                                                      | `ring-too-few-vertices`, `non-finite-ring-vertex`, `repeated-ring-vertex`, `zero-area-ring`, `wrong-ring-orientation`, `ring-self-intersection`                                                                                                        |
| Ring pair                  | no two rings touch or cross; each hole lies inside its own outer ring                                                                                                                                                                                                                                                                                                                                          | `ring-intersection`, `hole-outside-outer`                                                                                                                                                                                                              |
| Mesh                       | at least one vertex and triangle, at most 10000 vertices and 20000 triangles; finite vertices within +/-1e9; exactly three indices per triangle, integral and in range; no repeated vertex in a triangle; every triangle has strictly positive signed area and is not a sliver (`\|cross\| > 1e-9 * longest_edge^2`); no duplicate triangle; no edge shared by more than two triangles; no unreferenced vertex | `empty-mesh`, `mesh-too-large`, `vertex-out-of-range`, `non-finite-vertex`, `triangle-index-out-of-range`, `repeated-vertex-in-triangle`, `degenerate-triangle`, `inverted-triangle`, `duplicate-triangle`, `non-manifold-edge`, `unreferenced-vertex` |
| Pins                       | at least one and at most 10000; vertex index in range; finite target within +/-1e9; no two pins on one vertex                                                                                                                                                                                                                                                                                                  | `no-pins`, `too-many-pins`, `pin-target-out-of-range`, `pin-vertex-out-of-range`, `non-finite-pin-target`, `duplicate-pin`                                                                                                                             |
| Pin requests (user points) | a rest-space point must lie inside a triangle (boundary inclusive), so a point in a hole or between regions is refused                                                                                                                                                                                                                                                                                         | `pin-outside-mesh`, `non-finite-pin-request`, `duplicate-pin`                                                                                                                                                                                          |

Mesh topology validation runs after the structural checks. It rejects a disconnected triangle fan around an indexed vertex (`non-manifold-vertex`) and positive-area overlap between rest triangles (`overlapping-triangles`). Boundary-only contacts can pass the overlap check. This permits valid shared edges and does not certify that coincident but independently indexed edges are welded.

Silhouettes accept at most 256 rings and 8,192 total ring vertices (`silhouette-too-large`), with each coordinate in the same ±1e9 range as mesh vertices (`ring-vertex-out-of-range`). A hole inside another hole of the same region is invalid (`nested-holes`). A region inside another region's solid area is invalid (`overlapping-regions`). A separate region inside a hole is a valid island.

Both validators sweep sorted bounding boxes and stop after 4 million candidate pair checks (`topology-budget`). The contour count and size checks precede edge allocation. The contour containment pass runs after boundaries are known to be disjoint, so it only samples one vertex for each ring comparison.

Solver options include `maxIterations`, an integer from 0 to 10,000 (default 100), `tolerance` in [0, 1), and `initialPositions` with one finite point within ±1e9 per vertex. A caller can lower the 2,000 free-vertex, 10,000 total-vertex and 20,000 triangle limits through the corresponding options. Size and topology checks run before solver allocations. Mesh and silhouette validation can collect structural issues and report at most one topology failure. Alpha mask validation reports the first issue it finds, checking the size and threshold, length, then sample values.

Pin semantics:

- Pins are vertex-exact. A pinned vertex is assigned its target and never solved, so pin constraints hold bit for bit.
- A user point snaps to the nearest corner of its containing triangle (lowest triangle index, then lowest vertex index on ties). The vertex target is its rest position plus the drag displacement, so snapping does not make the handle jump.
- Pin validation and point resolution accept up to 10,000 pins or requests per call. Point resolution also applies the mesh size limits and stops before a batch would exceed 4 million triangle checks. A `pin-search-budget` refusal identifies the request that exhausted the budget and returns no pins from the batch.
- Minimum pins: one pin on a component is a pure translation of that component; two or more deform it. A component with no pin is held at rest and reported in `heldVertices`, rather than being an error, so a multi-region layer can be warped one region at a time.
- Two pins that resolve to the same vertex are an error, not a silent merge.

## Fold-over policy

ARAP does not prevent triangle flips. Policy: detect and report, never repair. `solveArap` returns `foldedTriangles`, the indices of triangles whose signed area is not strictly positive in the result, and leaves positions untouched. The caller (a future tool layer) decides whether to refuse the drag, hold the last unfolded frame, or warn. Folds among pinned-only triangles are detected the same way. This is a proposal; the product decision is an open question.

## Measured, and what is not

Measured here (dense oracle, one machine, a single run each, 2-pin diagonal drag on a square grid, 100 iteration cap):

| Vertices | Time         | Iterations | Converged |
| -------- | ------------ | ---------- | --------- |
| 121      | about 10 ms  | 21         | yes       |
| 441      | about 30 ms  | 25         | yes       |
| 961      | about 207 ms | 26         | yes       |

These are indicative only: no repeat runs, no warm-up control, not run through a harness.

Not measured, and the ticket's acceptance criterion is not met by this change: memory and solve time at 5k, 20k and 50k vertices. A dense system is `n_free^2 * 8` bytes: about 200 MB at 5k and about 3.2 GB at 20k, so those sizes need the sparse pre-factored solver, which the ticket sequences after the oracle. The frozen visual corpus (hand, limb, tree) also does not exist, so no quality claim is made.

## Acceptance criteria status

- Pure rotation/translation of all pins reproduces the rigid transform with near-zero energy: covered by tests (rotation plus translation with 2 and 3 pins, with a hole, single-pin translation); energy below 1e-18 and positions within 1e-10 on the test meshes.
- Fold-over detected with a stated policy: detection and policy stated above; tested on a deliberately folded pin configuration.
- Memory and time at 5k/20k/50k: not done (see above).
- Frozen visual corpus: not done.

## Decisions requested

1. Fold-over policy: report-only (as implemented) versus clamp/step-back inside the solver.
2. Pins on vertices only (as implemented) versus arbitrary barycentric positions inside triangles. Vertex pins keep the constraint exact and the solver simple; they make the result depend on mesh density near the click.
3. Pin depth/overlap ordering: the ticket excludes it unless the brief decides to include it. Recommendation: exclude from this phase. Overlap ordering matters only for self-overlapping results and needs a per-pin depth and a render-time order, which touch the resampler.
4. Unpinned components: held at rest (as implemented) versus an error.
5. Weights: cotangent, with each edge's summed weight clamped to >= 0 (as implemented), versus uniform. Unclamped cotangent weights go negative on obtuse (non-Delaunay) triangles, which makes the energy negative and not a distance; a review showed the old convergence checks then stopped at iteration 0 on such a mesh. Clamping keeps the Laplacian positive semi-definite and the energy non-negative, at the cost of no longer being the exact cotangent discretisation on obtuse meshes. A clamped edge can reach weight 0; a free vertex with all incident weights 0 would make the system singular, which surfaces as the existing numeric-degeneracy error. Convergence is a relative decrease against the previous energy, with a tiny absolute floor.
6. Size cap: the dense solver rejects more than `MAX_FREE_VERTICES` (2000, or the lower `maxFreeVertices` option) free vertices with an `invalid-option` validation error, because the O(nf^3) Cholesky took 54 s at 5k vertices and did not return at 90k.

## Open questions and limitations

- The method was implemented from the standard formulation without re-reading the two papers; reviewer should confirm against them (in particular Igarashi's two-step similarity-then-scale refinement, which this oracle does not implement; this oracle is pure rotation ARAP, so it does not rescale).
- Mesh generation, density budgets and stable pin identity under retessellation still need implementation. The topology checks operate on supplied rest meshes and contours.
- Sliver handling: triangles under the relative-area threshold are rejected, but slivers just above it produce very large cotangent weights and an ill-conditioned system. If factorisation fails numerically the solver throws; it reports that with the `degenerate-triangle` code, which is imprecise.
- The initial guess is a rigid fit. Large rotations of a non-convex shape can still land in a local minimum different from the one a user expects; no test drives a deliberately bad local minimum.
- Convergence criterion is a relative energy decrease (default 1e-10) with a 100-iteration cap; both are untuned. A real-time preview needs a cancel hook and a time budget (ticket step D), not present here.
- The result type returns plain object arrays for clarity; a production solver would use typed arrays.
- Rendering through the PH-32 singular-value resampler, single-generation resampling on commit, history and persistence records (ticket step E) are not addressed.
