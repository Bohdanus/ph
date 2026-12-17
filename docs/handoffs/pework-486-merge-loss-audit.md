# Historical merge-loss audit

The read-only audit compares each parent's changes since the merge base with the committed merge result. It counts missing added lines, restored deleted lines, path changes and mode changes. It treats line movement as retained content. Scores are leads for human review and do not establish that a merge resolution was wrong.

Run from the repository root with a full Git history.

```sh
node scripts/audit-merge-loss.mjs --ref 8c820a2ba64d7a1a31c6f3db62286cef9c58afdc --since 2026-10-01 --json
node scripts/audit-merge-loss.mjs --commit acb2f0e1
```

Exit 2 indicates an incomplete comparison, including multiple merge bases, unsupported blobs, a shallow repository or a limited scan. JSON includes separate comparisons for each real base when Git may have synthesized a virtual base. The audit never creates a virtual base or changes refs. Use `--limit` for a bounded preview.

## Recorded results

At the pinned tip, the scan visited 2,787 merges and ranked 230 with findings from unambiguous bases. It separately compared both bases for 27 crisscross merges. Four parent/path comparisons across two merges were unassessable because of non-text or unsupported blobs. The exit status was 2. See the [full ranked report](pework-486-merge-loss-8c820a2b.json).

| Reported case | Evidence                                                                                                                                                                                                                                                                             |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `20feb924`    | Rank 19, score 129. The Windows process-tree implementation and tests contain missing lines relative to the parent. The later removal of the PowerShell fallback had a separate PID-reuse safety rationale.                                                                          |
| `df49071e`    | Rank 80, score 19. The merged Vitest configuration omits lines from one parent. Worker policy was subsequently revised.                                                                                                                                                              |
| `acb2f0e1`    | A single-parent pre-merge commit, not a merge. Its deletions already exist in the first parent of `0ef5d3e0`. The latter scores 2 for AGENTS.md only. The [separate commit report](pework-486-pre-merge-acb2f0e1.json) records 334 changed paths and 326 paths with removed content. |

The comparison ignores blank lines and normalizes CRLF. It does not detect changes in ordering when line counts are unchanged. Renames appear as deletion and addition. Formatting changes and deliberate conflict resolutions can score highly. Review source history before deciding whether to restore anything.
