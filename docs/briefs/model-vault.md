# Model vault brief (PEWORK-215)

Rules and a model for the shared store of ONNX model files: manifest schema, what is on disk, the download
protocol under a lock, the check of a stored file, the eviction plan and the license rule. The code is
`src/util/model-vault.ts`; the tests in `src/util/__tests__/model-vault.test.ts` are what an implementation is
checked against. It touches no browser API: the OPFS and Web Locks calls are the `VaultEnv` and `ReadEnv`
interfaces, and nothing imports it yet. The Chromium measurements in the ticket (OPFS and `navigator.locks` exist,
`crypto.subtle.digest` is one-shot, `move()` exists, a second sync access handle throws) were not re-run here and
were not available to re-run without a browser; Firefox and Safari were not run at all.

## Decisions

| #   | Finding                 | Decision                                                                                                                                                                                                                       |
| --- | ----------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | OPFS and locks          | Implemented as a protocol over `VaultEnv`: one exclusive lock per model for downloading, one shared lock per model for use. Safari and Firefox behavior is open.                                                               |
| 2   | Hashing                 | Incremental, with the repository's `Sha256` (`src/util/sha256.ts`, FIPS 180-4, checked against `node:crypto`), fed as the bytes arrive. Never `crypto.subtle.digest`: it takes the whole buffer.                               |
| 3   | Rename                  | None. The bytes go to the final name and a manifest written last says they are complete. A file without a valid manifest is `partial` and is deleted by the next lock holder.                                                  |
| 4   | Stale partial files     | Deleted under the download lock before a new download. Tested for a partial file, a manifest without its file, and a file of the wrong length.                                                                                 |
| 5   | Eviction by the browser | `evicted` is a normal state, handled by the same protocol as `absent`. Nothing calls `navigator.storage.persist()`; whether it helps is open.                                                                                  |
| 6   | Licenses                | The manifest carries the license, the origin of the weights, the training-data status and the date the card was read. `admission()` turns that into admitted, blocked or needs-review. No model is admitted yet (table below). |
| 7   | Versions                | At most two per family, least recently used first; a model with an open session is never deleted; the session holds a shared lock, so there is no counter that a killed tab could leave behind.                                |

## State machine

Five states are what the disk shows (`classifyDisk`); `downloading` and `verifying` are the two generators while
they run and are not stored anywhere.

| Disk                                                                   | State     | Next                                                 |
| ---------------------------------------------------------------------- | --------- | ---------------------------------------------------- |
| no file, no manifest, never held                                       | `absent`  | `ensureModel` downloads                              |
| no file, no manifest, was ready                                        | `evicted` | `ensureModel` downloads (progress shown again)       |
| manifest, no file                                                      | `evicted` | as above                                             |
| file, no valid manifest                                                | `partial` | next lock holder deletes it, then downloads          |
| manifest differs from the expected one, or the file has another length | `corrupt` | deleted, then downloads                              |
| manifest equal to the expected one, file of its length                 | `ready`   | use; `verifyFile` before first use checks every byte |

`ready` is decided by the manifest and the length only. A flipped bit in a file of the right length is `ready` to
`classifyDisk` and `ensureModel` (a test pins this) and is found by `verifyFile`, which the caller runs before the
first use of a model, not at every start (the policy in the ticket's hardening addendum). A download is hashed
while it arrives, so a file written by `ensureModel` has been checked once already.

## Download protocol

`ensureModel(env, spec)` is a generator that yields between every storage or network call, and a `Wait` while it
asks for the lock, so that a test (or a scheduler) can interleave tabs at every point.

1. Refuse a model that `admission()` does not admit (`not-admitted`), before any network.
2. If the disk is `ready`, return. No lock, no network.
3. Ask for the download lock `model-download:<family>/<version>`; wait until granted.
4. Read the disk again: another tab may have finished while this one waited.
5. Delete what is there (partial file, orphan manifest, wrong length). The manifest goes first, so that a kill
   between the two deletes leaves a `partial` file, which the next holder cleans up.
6. Stop with `no-space` if free quota is under the model size plus the 64 MiB headroom.
7. Stream the chunks into the file, hashing each, reporting `progress(loaded, total)`, and looking at `cancelled()`
   before every chunk. A network error removes the partial file and returns `offline`; `QuotaExceededError`
   returns `no-space`; any other write error returns `failed`; cancel returns `cancelled`. All remove the file.
8. At the end the length and the SHA-256 must match, else the file is removed and the result is `corrupt`. A stream
   that runs past the stated length stops there and is `corrupt`.
9. Write the manifest, last. Release the lock on every path.

Progress and cancel are the whole UI contract: `progress` is called after each appended chunk with bytes so far and
the manifest length; `cancelled` is polled once per chunk, so a cancel takes effect within one chunk (1 MiB).

## Hashing and memory

The ticket's open question (whole buffer or incremental) is decided: incremental. `Sha256` holds 64 + 256 + 32
bytes of state and copies nothing, so the peak is the chunk being read. Measured on this Mac under Node (the
repository's own hasher, 85 MiB in 1 MiB chunks, agreeing with `node:crypto`): 2.2 s, 39 MiB/s, and the process's
array-buffer total stayed at 2.9 MiB throughout, where a one-shot `digest` of the same file needs the 85 MiB buffer
itself. This is a desktop figure; a phone is slower and was not measured. At a tenth of that rate an 85 MiB model
would take 22 s, which is why the check of a stored file runs once before first use and the download is hashed
while the bytes pass through anyway.

## Locks

| Lock                            | Mode      | Held by                           | Purpose                                                                |
| ------------------------------- | --------- | --------------------------------- | ---------------------------------------------------------------------- |
| `model-download:<family>/<ver>` | exclusive | the tab that downloads or repairs | one download at a time; stale partial files cleaned                    |
| `model-use:<family>/<ver>`      | shared    | every session that uses the model | deleting needs it exclusive; the browser releases it when the tab dies |

A reference count in storage would be wrong after a killed tab. A shared lock cannot be: the browser drops it with
the tab. `planEviction` takes `inUse` from whoever lists the held locks (`navigator.locks.query()` in the
browsers that have it, unverified here).

## Interleavings

Every schedule of two tabs was run, not a sample: each storage or network call is one step, a tab waiting for the
lock cannot step, and a tab may be killed at any step (its lock is then released, as the browser does). Three tabs
have too many schedules for that and are run as seeded random ones.

| Scenario                                                    | Schedules          | Result                                                          |
| ----------------------------------------------------------- | ------------------ | --------------------------------------------------------------- |
| two tabs, same model, no tab killed                         | 202                | both `ready`, one download, lock released, none waiting         |
| two tabs, tab A killed at any step                          | 1 449              | B `ready`, disk `ready`, lock free; 1 or 2 downloads started    |
| two tabs, a partial file already on disk, either tab killed | 1 744 for each tab | the surviving tab `ready`, disk `ready`                         |
| two tabs, one fed corrupt bytes                             | all                | one `ready`; the lock is free at the end                        |
| two tabs, quota short                                       | all                | both `no-space`, nothing written, no stream opened              |
| three tabs                                                  | 400 seeded random  | all `ready`, exactly one download                               |
| two tabs without the lock, stepping in turn                 | 1                  | both report `ready`, 6 000 bytes on disk, the disk is `corrupt` |

The last row is why the lock is not optional: without it both tabs append to one file and each believes it
succeeded. The schedule counts are pinned in the tests, so merging or splitting a step (which changes what another
tab can observe between two calls) fails a test instead of passing silently.

One race the explorer cannot show but a test pins: a manifest left behind by an earlier version must be deleted
before the bytes are written. Otherwise, the moment the new file reaches the full length it would look `ready` to
a reader that does not take the lock, before its SHA-256 was checked. The test watches the disk after every
appended chunk, for an empty disk, a partial file, an orphan manifest and a full-length wrong file, and requires
that it never looks `ready` before the manifest is written.

## Quota and eviction

`planEviction(entries, incoming, free)`: keep two versions per family, the incoming one included, dropping the least
recently used first; then, if the free bytes do not cover the incoming bytes plus the headroom, drop the least
recently used of other families until they do. Models in use are skipped; if that leaves the family over its limit
or the space short, `blocked` is true and nothing is promised. The version being replaced is not counted or
evicted: the download deletes it itself.

## Licenses

Read by a subagent from the model cards on 2026-12-12, once, and not re-read by me; each line needs a human to open
the page before a manifest gets a `reviewedOn` date. `admission()` admits only a known license that allows
commercial use, read from the card, with training data whose terms were read. Nothing below meets the last
condition, so no model is admitted, and the ticket's acceptance line ("license table complete for every admitted
model") holds vacuously.

| Model                               | License on the card                            | Commercial use   | Training data named on the page                              | Status                                                         |
| ----------------------------------- | ---------------------------------------------- | ---------------- | ------------------------------------------------------------ | -------------------------------------------------------------- |
| SAM 2.1 (`facebook/sam2.1-hiera-*`) | apache-2.0; README says checkpoints Apache 2.0 | yes              | SA-V (its own terms not read)                                | needs-review: SA-V terms                                       |
| HQ-SAM (`lkeab/hq-sam`)             | apache-2.0 (metadata)                          | yes              | none: the card is empty                                      | needs-review: no data named, no card text                      |
| EdgeTAM (`facebook/EdgeTAM`)        | apache-2.0 (metadata)                          | yes              | none named; the code repo was not read                       | needs-review                                                   |
| big-lama (`advimman/lama`)          | Apache-2.0 (code LICENSE)                      | yes for the code | Places2 and Places365-Challenge, terms not stated            | needs-review: weights license not stated, dataset terms unread |
| RMBG-1.4 (`briaai/RMBG-1.4`)        | bria-rmbg-1.4; body says non-commercial        | no               | none named ("fully licensed" images)                         | blocked                                                        |
| RMBG-2.0 (`briaai/RMBG-2.0`)        | bria-rmbg-2.0; CC BY-NC 4.0                    | no               | none named                                                   | blocked                                                        |
| BiRefNet (`ZhengPeng7/BiRefNet`)    | MIT (metadata; LICENSE not read)               | yes              | DIS-TR for the standard model; terms not read                | needs-review                                                   |
| U-2-Net (`xuebinqin/U-2-Net`)       | Apache-2.0 (sidebar; LICENSE not read)         | yes              | DUTS-TR, Supervisely persons, APDrawingGAN; terms not stated | needs-review                                                   |

The repackaged big-lama card the ticket mentions was not among the pages read; the original repository states the
code license only. The manifest also needs, per file, the exact hash and size, which can only be filled when a
file is chosen.

## Acceptance

| Ticket line                                     | Status                                                                                                |
| ----------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| two-tab race: one download, two ready tabs      | tested over every interleaving, and over 400 seeded random schedules of three tabs                    |
| killed tab recovers                             | tested at every step of the downloading tab, with and without a partial file already there            |
| corrupted file detected                         | tested: bad download, short and long streams (`corrupt`); flipped bit in a stored file (`verifyFile`) |
| peak memory during verify under the budget      | one chunk; measured flat at 2.9 MiB of array buffers for 85 MiB; not measured on a phone              |
| license table complete for every admitted model | no model admitted yet; table above                                                                    |

## Open

- Firefox, Safari and Safari Private Browsing: OPFS write path, `navigator.locks` behavior on tab kill, whether
  `navigator.locks.query()` exists and is reliable enough for `inUse`.
- `navigator.storage.persist()` and eviction policy in Safari.
- A real OPFS implementation of `VaultEnv` and a download over `fetch`; the module has none.
- Whether manifest-first deletion is atomic enough on each browser (the model assumes two separate deletes).
- Each license row above, and the manifests' `reviewedOn` and hashes.
- The Cache API fallback named under rollback in the ticket.
