# Swap storage brief (PEWORK-256)

Rules and a model for the swap store's quota use, session lease, sweeper, RAM fallback and cross-tab headroom.
The code is `src/util/swap-storage.ts`; the tests in `src/util/__tests__/swap-storage.test.ts` are what an
implementation is checked against. It touches no browser API: the OPFS and Web Locks calls are the `SessionEnv`
and `SweepEnv` interfaces, and nothing imports it yet. The Chromium measurements in the ticket (truncate charging
quota, lock release on terminate, `removeEntry` refusal) were not re-run here and were not available to re-run
without a browser.

## Decisions

| #   | Finding                        | Decision                                                                                                                                                                                |
| --- | ------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Truncate charges quota at once | No preallocation. A file grows by a step of a sixty-fourth of the free quota, a power of two between 4 and 16 MiB. A first edit costs one step.                                         |
| 2   | Write timings                  | Not a rule; headless disk, not mobile flash. Unchanged.                                                                                                                                 |
| 3   | Lease released on terminate    | Relied on, as measured in Chromium. The model also covers a dead session whose handle is still open (deferred).                                                                         |
| 4   | Sweeper hazard                 | Per directory: skip if the lease is held, remove, treat a refusal as a deferral and look at the lease again. Never throws.                                                              |
| 5   | Lease ordering                 | Grant first, create the directory inside the grant. Every interleaving checked; the spec's order loses the live directory in 4 of 50.                                                   |
| 6   | RAM fallback sizing            | At the measured ratios 256 MiB of compressed slabs holds 936 to 1 080 tiles, not 1 587. One 50 MP layer fits, ten do not; unedited tiles are decoded again from the file (lazy source). |
| 7   | Quota shared by all tabs       | A tab may grow only if every lease holder could grow at once and the total stays under the cap and the headroom.                                                                        |
| 8   | Other browsers                 | Not verifiable here. Listed under open.                                                                                                                                                 |

## Arena growth

Preallocating a 256 MiB arena charges 256 MiB the moment the file is truncated (ticket, measured). Private
windows may report 50 to 200 MB, below one arena. The step rule:

| Free quota          | Step   | Driver                      |
| ------------------- | ------ | --------------------------- |
| 10.5 GB             | 16 MiB | OPFS                        |
| 1 GiB               | 16 MiB | OPFS                        |
| 512 MiB             | 8 MiB  | OPFS                        |
| 256 MiB             | 4 MiB  | OPFS                        |
| under 8 MiB         | none   | RAM                         |
| quota 50 MB (priv.) | none   | RAM (the headroom takes it) |

The driver is OPFS only when the quota minus the 64 MiB emergency headroom still leaves a step. A first brush
stroke on a 50 MP document (4 tiles, about 243 KiB each after compression, 16 pages each) stores 1 MiB and is
charged one 16 MiB step, sixteen times less than the spec arena. A whole 50 MP layer (782 tiles) stores 195.5 MiB
and is charged 208 MiB (13 steps), within one step of what it stores, in one file. Files are capped at 256 MiB; a
bigger store is several.

## Lease and sweeper

A session directory exists only while the session holds its lease. A session starts: grant the lease, create the
directory inside the grant, open the first handle. The sweeper lists the directories and, for each, skips it if
its lease is held, otherwise removes it. A refusal (`NoModificationAllowedError`, an open handle) is checked
against the lease again: held means live, free means deferred with a retry count; a second refusal abandons it. A
directory already gone counts as removed; any other error is reported and the sweep goes on. A lease that cannot be
read leaves the directory alone (unknown is treated as live), and a listing that fails ends the sweep; both are
reported in `failed` and nothing is thrown.

The model checks every interleaving of the agents (each one atomic storage call), not a sample:

| Case                                             | Schedules | Result                                                                      |
| ------------------------------------------------ | --------- | --------------------------------------------------------------------------- |
| Lease first, one dead directory, sweeper         | 38        | the live directory survives in all; the dead one is removed; nothing throws |
| Directory first (the spec's snippet), same       | 50        | 4 schedules remove the live directory, so its first handle fails            |
| Directory first, a sweeper that catches nothing  | 50        | some schedules throw `NoModificationAllowedError` out of the boot           |
| Lease first, a sweeper that catches nothing      | all       | cannot reach the live directory                                             |
| Dead directory with an open handle, either order | all       | deferred once, never thrown; the live directory untouched                   |
| Gate 3: A dead, B live, C starts and sweeps      | all       | A removed, B intact, C present                                              |
| Gate 3 plus B mid-creation                       | all       | no lost directory                                                           |
| Two sweepers                                     | all       | no failure; the dead directory is gone; both may report removing it         |

The catch is needed for a dead session whose handle is still open, and for the check right after a refusal; with
the lease first it is the second line of defence, not the first.

## RAM fallback

Tiles held by 256 MiB of compressed slabs, by ratio (raw over compressed):

| Ratio                          | Raw             | Tiles       |
| ------------------------------ | --------------- | ----------- |
| 3.10 (spec)                    | 794 MiB         | 1 587       |
| 2.34 (reference, high)         | 599 MiB         | 1 198       |
| 1.95 (reference, low)          | 499 MiB         | 998         |
| 2.11 (measured, 8-bit origin)  | 540 MiB         | 1 080       |
| 1.86 and 1.83 (measured noisy) | 476 and 468 MiB | 952 and 936 |

One fully materialized 50 MP layer is 782 tiles (391 MiB raw). With 90 percent of the budget used, at the
conservative ratio: 842 tiles. A document opens `full` if all its tiles fit, `lazy` if only the edited tiles need to
be held (the rest decoded again from the original file), and `read-mostly` if even those do not fit: viewing works
and the next edit is refused with a message. Ten layers (7 820 tiles) is `lazy` while fewer than 843 are edited.

## Quota shared by all tabs

Each tab reads the same quota and usage. A tab may grow by a step only if, assuming every lease holder grows by
a step now, usage stays at most 75 percent of the quota and the headroom stays free. The number of lease holders
is `navigator.locks.query()` filtered to session leases. Example: quota 1 GiB, usage 740 MiB, 8 MiB steps: three
tabs may grow, four may not (772 MiB is over the 768 MiB cap), where a per-tab check would let all four.

## Acceptance

| Criterion                                                    | State                                                                     |
| ------------------------------------------------------------ | ------------------------------------------------------------------------- |
| Gate 3 passes with zero `NoModificationAllowedError` escapes | Model only: every interleaving; not run on real OPFS in CI                |
| First edit on a 50 MP document uses a bounded quota          | Met in the model: one step (16 MiB at most); a full layer within one step |
| Private-mode behaviour per document size class               | Documented above (`full`, `lazy`, `read-mostly`)                          |

## Open

- Firefox and Safari: what `estimate()` returns, whether `createSyncAccessHandle` in Safari private browsing throws
  the errors the spec lists, whether truncate charges quota the same way. Mobile flash timings. A hard process kill
  rather than `worker.terminate()`.
- Whether a terminated worker's handles are always closed: the model assumes not.
- The step bounds (4 and 16 MiB), the 1/64 fraction and the 64 MiB headroom are my choices, not measured.
- Counting lease holders with `locks.query()` while another tab is between request and grant: the model grants
  before creating, so it counts only granted leases.
- The 90 percent fill of the RAM budget and the ratio used for the plan.
