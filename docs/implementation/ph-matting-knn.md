# Matting KNN anchor bridging (PEWORK-296)

Status: built and tested, **no callers** (wiring is PEWORK-107). Child slice of PEWORK-105 (PH-21). CPU reference only:
no GPU, no WASM, no PatchMatch port. Files: `src/util/matting-knn.ts` (new), `src/util/matting-laplacian.ts` (one
optional option), `src/util/__tests__/matting-knn.test.ts` (new; the existing matting test file is untouched).

## The problem, measured

The matting Laplacian only couples pixels in a shared 3x3 window. An unknown region that touches known pixels of one
class only has nothing else to say about its level: constants (and affine functions of the colours) have zero energy,
so the minimiser is the level of the border. The card expected the weak prior anchor (0.5) to show up for a hair loop
that encloses an island of sky. It does not. The weak anchor applies only to an unknown component with no known pixel
within reach, which in practice means a trimap with no definite pixel at all. The measured baseline on the synthetic
loop (3 px foreground ring, sky far outside, island unknown, no definite pixel within Chebyshev 2 of its interior) is:

| Case                           | Without soft anchors             | With `buildKnnSoftAnchors` defaults       |
| ------------------------------ | -------------------------------- | ----------------------------------------- |
| Sky island, converged          | alpha 1.0000 everywhere (53 its) | alpha 0.0000 everywhere (40 its)          |
| Inner rim of the loop          | mean 1.0, worst error 0.96       | worst error 0.007 against the true ramp   |
| Island of hair colour          | alpha 1.0 (24 its)               | alpha 1.0 (24 its), anchors agree         |
| Island of mid colour           | alpha 1.0                        | unchanged (no anchor in the kernel range) |
| Mid colour, wide kernel option | alpha 1.0                        | mean 0.586, inside [0, 1]                 |
| `unconstrainedCount`           | 0                                | 0 (the count describes the trimap)        |

So the loop island is not a prior-0.5 problem but a wrong-level problem: the solver is confident and wrong.

## Model

KNN matting (Chen, Li and Tang 2013) restricted to links between an unknown pixel and KNOWN pixels. Feature, 5-D:
Oklab L, a, b of the straight linear RGB (`linearToOklab` of `defringe.ts`, deterministic cube root) plus
`positionWeight * (x, y) / diagonal`, with the diagonal `sqrt(w^2 + h^2)`. Every unknown pixel takes its K nearest
anchors under a bounded radius with the clipped linear kernel `w = max(0, 1 - d / kernelRadius)`. The energy
`gamma * sum_k (w_k / K') (alpha_u - alpha_k)^2`, `K' = min(K, anchorCount)`, collapses per pixel to a diagonal
`W_u = gamma * sum w / K'` and a right-hand side `W_u * T_u`, `T_u` the kernel-weighted mean of the anchors' alpha. It
is a non-negative diagonal added to `L_UU`, so the system stays symmetric positive semidefinite and conjugate gradients
is unchanged. `W_u <= gamma`. A pixel with no anchor in range gets `W_u = 0` and is exactly as before.

Anchors are the definite pixels with an unknown pixel within Chebyshev `boundaryReach`. Above `maxAnchors` each class
is subsampled by a jittered stride (groups of `ceil(count / budget)` entries, one member per group chosen by the
murmur3 finaliser of the group number): O(count), no random numbers, no sort. The budget is split by class so a small
class is not starved. Because the stride is a whole number the kept count per class lies between half its budget and
its budget (31112 anchors from 280000 boundary pixels at the default 32768).

Output: `softAnchors = { weight: Float32Array, target: Float32Array }`, one entry per UNKNOWN pixel in ascending pixel
order, which is exactly the order of `solveMatting`'s unknown set.

## Solver hook

`MattingOptions.softAnchors?: { weight: ArrayLike<number>; target: ArrayLike<number> }`. Lengths must equal the
unknown count, `weight` finite and >= 0, `target` finite; otherwise `RangeError`, also when the unknown set is empty.
It adds `diag(weight)` to the operator and the preconditioner and `weight * target` to the right-hand side.

- Without the option (or with all weights zero) the solve is byte-identical to the one before this slice: the same
  arrays and the same operations. The test pins the FNV hash of the output bytes recorded from the pre-change solver
  and compares zero weights against omission on four scenes, one with a non-positive weak anchor weight.
- Weak-anchor handover: a pixel flagged unconstrained loses its weak anchor when its soft weight is positive and at
  least `anchorWeight`, so the weak pull towards the prior does not bias a level the soft anchor already fixes. A
  softer soft anchor keeps both and the level is their stiffness-weighted mean. `unconstrainedCount` is unaffected.

## Parameters

| Option           | Default | Meaning                                                                              |
| ---------------- | ------- | ------------------------------------------------------------------------------------ |
| `k`              | 8       | Nearest anchors per unknown pixel, 1 to 256                                          |
| `gamma`          | 0.002   | Largest stiffness of one pixel; the Laplacian's own is O(1)                          |
| `kernelRadius`   | 0.1     | Feature distance at which the kernel reaches 0                                       |
| `positionWeight` | 0.25    | Scale of the position features against Oklab; 0 ignores position                     |
| `maxAnchors`     | 32768   | Upper bound on anchors kept, subsampled per class beyond it                          |
| `boundaryReach`  | 1       | Chebyshev distance within which a definite pixel counts as touching the band, 1 to 4 |

The defaults were tuned on three fixtures (loop island, thin wisps over a gradient sky, a grey ramp), not guessed.
Larger `gamma` or `kernelRadius` fix the island faster but bias genuinely mixed pixels in thin-strand regions towards
the nearer class: gamma 0.05 and radius 0.3 pushed the wisps fixture to an MSE of 6.7e-2, far above the 2.5e-3 spec
gate; the defaults give 3.0e-4 over the unknown band and 1.0e-3 on the wisp pixels, with the island exactly 0. The
trade-off is inherent to a unary pull, and it is why `gamma` is small.

## Cost and limits

Time: O(N) for the boundary scan, O(A log A) for the tree, O(U (log A + K)) for U unknown pixels, A <= `maxAnchors`.
Memory: no per-image-pixel array. 8 bytes per unknown pixel (the two outputs), 4 bytes per boundary pixel (growable
list, up to 8 with slack), about 50 bytes per anchor.
In the solver the option adds 24 bytes per unknown pixel while it runs (Float64 copies of `weight` and `target`, plus the
combined stiffness array); with the option absent nothing is allocated.

Measured on this machine (node, one thread, CPU reference):

| Image            | Unknown | Boundary | Anchors | Build time | Buffer growth |
| ---------------- | ------- | -------- | ------- | ---------- | ------------- |
| 1 MP, straight   | 100000  | 3268     | 3268    | 0.6 s      | 0.9 MB        |
| 4 MP, straight   | 400000  | 6538     | 6538    | 2.2 s      | 3.4 MB        |
| 1 MP, many holes | 90000   | 70000    | 23334   | 1.0 s      | 2.3 MB        |
| 4 MP, many holes | 360000  | 280000   | 31112   | 4.4 s      | 6.1 MB        |

A solve with the option costs the same per iteration as without (ratio 0.99 to 1.15 on 512 x 512, three of four
repetitions within 2 percent). Cancellation: the `AbortSignal` is read once per 64 rows of the boundary scan and once
per 2048 unknown pixels of the query loop.

Not done: no callers or wiring (PEWORK-107); no KNN links between two unknown pixels (that is the full KNN Laplacian,
a different matrix); no GPU, WASM or PatchMatch port; no trimap change; no change to the archived PEWORK-47, 53, 54 or
PEWORK-154 work. A region whose colour is far from both classes gets no anchor, by design. Foreground and background of
one colour give both classes and a target of their mean: no information, no harm.

## Drive audit

The card cites spec text_5 section 4.2 item 3. The exact wording was **not found**: Drive full-text and title searches
for "KNN", "KNN matting", "non-local", "k-nearest", "nearest anchors", "boundary anchors", "anchor bridging", "KD-tree",
"closed-form matting", "matting Laplacian", "Refine Hair", "Select & Mask", "Browser-Native Select" and "text_5", plus
folder-scoped searches under the spec and matting folders, returned no document containing that item. The only Drive
mention of KNN is the audit `PH specs audit main a79fa17c 2026-12-12`, which lists "KNN non-local term | ABSENT". The
design is therefore taken from the card text and the published KNN-matting model, not from the spec.

Adopted from the card: the 5-D Oklab-plus-position feature, boundary-anchor selection and subsampling, a small KD-tree,
K nearest anchors with a clipped linear kernel, per-pixel soft anchors. Adapted: the term is restricted to known
neighbours (so it is a diagonal and a right-hand side, with no symmetrisation), and the kernel is normalised so the
total weight is at most `gamma`. Rejected: KNN links between unknown pixels, and any Drive patch code (none was found
for this item; the `AI-slice1_matting-pipeline` patches were not used).

KD-tree boundary (PEWORK-363): `buildKdTree` throws `RangeError` for a point coordinate that is not finite (a NaN breaks
the strict (coordinate, id) order), `createKdSearch` for a `maxDistSq` that is not a number >= 0 (0 finds nothing, a bound
is exclusive, `Infinity` is unbounded), and `nearest` for a query that does not have exactly `dims` finite coordinates,
before it changes anything. These used to give a tree built on NaN order, or a silent "no neighbours" from a NaN distance.
`buildKnnSoftAnchors` already validated its own features and is unaffected.
