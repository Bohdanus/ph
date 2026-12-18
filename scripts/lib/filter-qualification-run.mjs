/**
 * The two qualification commands' logic (PEWORK-1029, audit B3/B4), with every side effect injected so the
 * decisions are unit-tested without git, a browser or the filesystem:
 *
 *   checkFilterQualification  `npm run qualify:filters:check`: is the current filter GPU file set covered by a
 *                             valid HARDWARE receipt under qualification/filters/? If not, which surface files
 *                             changed since the newest receipt.
 *   assembleLocalReceipt      the end of `npm run qualify:filters:local`: from the JSON report of the run, the
 *                             git facts and the machine facts, the receipt text and its file name, or why not.
 *
 * Neither function commits, pushes or gates anything. A human reads the output and commits the receipt.
 */
import { createHash } from 'node:crypto';

import { computeSurfaceDigest, diffSurface } from './filter-gpu-surface.mjs';
import {
  FILTER_QUALIFICATION_SPECS,
  summarizePlaywrightResultsText,
} from '../../src/engine/verification/filter-qualification.ts';
import {
  buildQualificationReceipt,
  MAX_QUALIFICATION_RECEIPT_BYTES,
  parseProbeAnnotation,
  parseQualificationReceipt,
  parseQualificationReceiptFileName,
  qualificationReceiptFileName,
  QUALIFICATION_RECEIPT_DIR,
  serializeQualificationReceipt,
  verifyQualificationReceipt,
} from '../../src/engine/verification/gpu-qualification-receipt.ts';

/** At most this many files are read from the receipt directory; more is a review problem, not a run. */
export const MAX_RECEIPT_FILES = 512;

/**
 * The receipt files COMMITTED in a tree: the direct children of `qualification/filters/` in `entries`
 * (`git ls-tree` of HEAD), sorted by name. `regular` is false for a symlink (mode 120000), a submodule or
 * anything but a 100644/100755 blob: those are never read.
 */
export function receiptBlobsIn(entries) {
  const prefix = `${QUALIFICATION_RECEIPT_DIR}/`;
  const files = entries
    .filter((e) => e.path.startsWith(prefix) && !e.path.slice(prefix.length).includes('/'))
    .map((e) => ({
      name: e.path.slice(prefix.length),
      oid: e.oid,
      regular: e.type === 'blob' && (e.mode === '100644' || e.mode === '100755'),
    }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { files };
}

/**
 * Decide whether `headEntries` (the tree being checked) is qualified.
 *
 * @param {object} input
 * @param {ReadonlyArray<{mode:string,type:string,oid:string,path:string}>} input.headEntries
 * @param {ReadonlyArray<{name:string,text:string|null,unreadable?:string}>} input.receiptFiles  the committed
 *        receipt files (already capped at MAX_RECEIPT_FILES), with their text (null when not read: over the size
 *        bound, or `unreadable` says why)
 * @param {number} [input.receiptCount]  how many receipt files the tree holds (before the cap)
 * @param {(rev:string)=>ReadonlyArray<object>|null} input.treeAt  tree entries of a tree or commit id, or null if
 *        that object is not in this clone
 * @param {(commit:string)=>string|null} [input.treeOidAt]  the tree id of a commit, or null if unknown
 * @param {ReadonlyArray<string>} input.dirtySurfacePaths  surface paths with uncommitted changes in the worktree
 * @param {ReadonlyArray<string>} [input.uncommittedReceipts]  receipt paths that are untracked or modified (not read)
 * @returns {{qualified:boolean, digest:string, unmatchedPatterns:readonly string[], valid:object[], invalid:object[],
 *            older:object|null, dirty:readonly string[], lines:string[]}}
 */
export function checkFilterQualification({
  headEntries,
  receiptFiles,
  receiptCount = receiptFiles.length,
  treeAt,
  treeOidAt = () => null,
  dirtySurfacePaths = [],
  uncommittedReceipts = [],
}) {
  const surface = computeSurfaceDigest(headEntries);
  const lines = [];
  const valid = [];
  const invalid = [];
  const olderCandidates = [];
  const notes = [];
  const files = receiptFiles.slice(0, MAX_RECEIPT_FILES);
  const total = Math.max(receiptCount, receiptFiles.length);
  if (total > files.length) lines.push(`note: only the first ${files.length} of ${total} receipt files were read`);
  for (const file of files) {
    const named = parseQualificationReceiptFileName(file.name);
    if (!named) {
      if (file.name.endsWith('.json')) invalid.push({ file: file.name, reasons: ['not a <digest>.<label>.json name'] });
      continue;
    }
    if (file.text === null) {
      invalid.push({
        file: file.name,
        reasons: [file.unreadable ?? `larger than ${MAX_QUALIFICATION_RECEIPT_BYTES} bytes; not read`],
      });
      continue;
    }
    if (named.surfaceDigest !== surface.digest) {
      const parsed = parseQualificationReceipt(file.text);
      if (parsed.ok && parsed.receipt.surfaceDigest === named.surfaceDigest) olderCandidates.push(parsed.receipt);
      continue;
    }
    const verified = verifyQualificationReceipt(safeJson(file.text), {
      surfaceDigest: surface.digest,
      requiredSpecs: FILTER_QUALIFICATION_SPECS,
    });
    const reasons = [];
    if (!verified.ok) reasons.push(...verified.errors.map((e) => `${e.path} ${e.code}: ${e.message}`));
    else {
      const receipt = verified.receipt;
      if (receipt.machine.label !== named.label)
        reasons.push(`the file name says ${named.label} but the receipt says ${receipt.machine.label}`);
      // Provenance from the TREE the run tested (a tree id survives a squash or rebase that keeps the
      // content; the commit may not): when that tree is in this clone, its surface digest must be the one the
      // receipt claims, so a digest (and file name) edited to match HEAD fails. The commit is an optional extra:
      // when present it must point at that tree. A missing object is a note, not a failure, because the claimed
      // digest already equals HEAD's (checked above), so every clone gives the same verdict.
      const then = treeAt(receipt.git.tree);
      if (then === null)
        notes.push(
          `${file.name}: tree ${receipt.git.tree.slice(0, 12)} is not in this clone; its digest was not re-derived`
        );
      else if (computeSurfaceDigest(then).digest !== receipt.surfaceDigest)
        reasons.push(`the surface digest of tree ${receipt.git.tree.slice(0, 12)} is not the one it claims`);
      const treeOid = treeOidAt(receipt.git.commit);
      if (treeOid === null)
        notes.push(
          `${file.name}: commit ${receipt.git.commit.slice(0, 12)} is not in this clone (squashed or rebased?)`
        );
      else if (treeOid !== receipt.git.tree)
        reasons.push(`commit ${receipt.git.commit.slice(0, 12)} has tree ${treeOid}, not ${receipt.git.tree}`);
    }
    if (reasons.length > 0) invalid.push({ file: file.name, reasons });
    else valid.push({ file: file.name, receipt: verified.receipt });
  }

  if (surface.unmatchedPatterns.length > 0)
    lines.push(`surface patterns that select no tracked file: ${surface.unmatchedPatterns.join(', ')}`);
  lines.push(`filter GPU surface digest: ${surface.digest} (${surface.entries.length} files)`);
  for (const { file, receipt } of valid)
    lines.push(
      `QUALIFIED by ${QUALIFICATION_RECEIPT_DIR}/${file}: ${receipt.gpu.renderer}, ${receipt.browser.product} ${receipt.browser.version}, commit ${receipt.git.commit.slice(0, 12)}, ${receipt.totals.passed} tests`
    );
  for (const note of notes) lines.push(`note: ${note}`);
  for (const { file, reasons } of invalid) {
    lines.push(`refused ${QUALIFICATION_RECEIPT_DIR}/${file}:`);
    for (const reason of reasons) lines.push(`  - ${reason}`);
  }

  let older = null;
  if (valid.length === 0) {
    lines.push('NOT QUALIFIED: no valid hardware receipt for this filter GPU file set.');
    // The newest receipt for another digest: what changed since it was taken.
    olderCandidates.sort((a, b) => (a.ranAt < b.ranAt ? 1 : a.ranAt > b.ranAt ? -1 : 0));
    const newest = olderCandidates[0];
    if (newest) {
      const then = treeAt(newest.git.tree) ?? treeAt(newest.git.commit);
      if (then === null) {
        older = { commit: newest.git.commit, label: newest.machine.label, changes: null };
        lines.push(
          `the newest receipt (${newest.machine.label}, commit ${newest.git.commit.slice(0, 12)}) is for a commit this clone does not have`
        );
      } else {
        const changes = diffSurface(computeSurfaceDigest(then).entries, surface.entries);
        older = { commit: newest.git.commit, label: newest.machine.label, changes };
        lines.push(
          `surface files changed since the newest receipt (${newest.machine.label}, commit ${newest.git.commit.slice(0, 12)}):`
        );
        for (const change of changes) lines.push(`  ${change.change.padEnd(8)} ${change.path}`);
      }
    } else {
      lines.push('there is no earlier receipt to compare with.');
    }
    lines.push(
      'Run `npm run qualify:filters:local` on a machine with a hardware GPU, then commit the receipt it writes.'
    );
  }
  if (uncommittedReceipts.length > 0) {
    lines.push('warning: these receipt files are not committed and were not read (only HEAD is trusted):');
    for (const path of uncommittedReceipts) lines.push(`  ${path}`);
  }
  if (dirtySurfacePaths.length > 0) {
    lines.push('warning: these surface files have uncommitted changes; the verdict above is for the committed tree:');
    for (const path of dirtySurfacePaths) lines.push(`  ${path}`);
  }
  return {
    qualified: valid.length > 0,
    digest: surface.digest,
    unmatchedPatterns: surface.unmatchedPatterns,
    valid,
    invalid,
    older,
    dirty: Object.freeze([...dirtySurfacePaths]),
    lines,
  };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return text; // not an object: the verifier refuses it with a typed reason
  }
}

/**
 * Turn a finished run into a receipt.
 *
 * @param {object} input
 * @param {string|null} input.resultsText  the Playwright JSON report, or null when the run wrote none
 * @param {object} input.git  `{ commit, tree, clean }` read AFTER the run
 * @param {object} input.gitBefore  `{ commit, tree, clean }` read BEFORE the run
 * @param {ReadonlyArray<object>} input.headEntries  tree entries of `git.commit`
 * @param {string} input.ranAt  ISO time the run started
 * @param {object} input.machine  `{ label, os, arch, cpu, logicalCpus, memGiB }`
 * @param {string} input.command
 * @param {number|null} input.runStatus  the exit status of the e2e run (null: killed by a signal); must be 0
 * @returns {{ok:true, fileName:string, path:string, text:string, receipt:object} | {ok:false, reasons:string[]}}
 */
export function assembleLocalReceipt({ resultsText, git, gitBefore, headEntries, ranAt, machine, command, runStatus }) {
  const reasons = [];
  if (runStatus !== 0) reasons.push(`the e2e run exited ${String(runStatus)}, not 0`);
  if (gitBefore.commit !== git.commit || gitBefore.tree !== git.tree)
    reasons.push('HEAD moved during the run; the run did not test one commit');
  if (!gitBefore.clean || !git.clean) reasons.push('the worktree was not clean before and after the run');
  if (resultsText === null) reasons.push('the run wrote no JSON report');
  const surface = computeSurfaceDigest(headEntries);
  if (surface.unmatchedPatterns.length > 0)
    reasons.push(`surface patterns select no tracked file: ${surface.unmatchedPatterns.join(', ')}`);
  if (reasons.length > 0) return { ok: false, reasons };

  const summary = summarizePlaywrightResultsText(resultsText);
  if (!summary.ok) return { ok: false, reasons: [`the JSON report was refused: ${summary.reason}`] };
  if (summary.probeAnnotations.length !== 1)
    return { ok: false, reasons: [`expected one renderer probe record, found ${summary.probeAnnotations.length}`] };
  const probe = parseProbeAnnotation(summary.probeAnnotations[0]);
  if (!probe.ok) return { ok: false, reasons: [`the renderer probe record was refused: ${probe.reason}`] };

  const built = buildQualificationReceipt({
    surfaceDigest: surface.digest,
    git: { commit: git.commit, tree: git.tree, clean: git.clean },
    ranAt,
    machine,
    probe: probe.probe,
    command,
    specs: summary.specs,
    totals: summary.totals,
    runErrors: summary.runErrors,
    resultsDigest: createHash('sha256').update(resultsText, 'utf8').digest('hex'),
  });
  if (!built.ok) return { ok: false, reasons: built.errors.map((e) => `${e.path} ${e.code}: ${e.message}`) };
  const verified = verifyQualificationReceipt(built.receipt, {
    surfaceDigest: surface.digest,
    requiredSpecs: FILTER_QUALIFICATION_SPECS,
  });
  if (!verified.ok) return { ok: false, reasons: verified.errors.map((e) => `${e.path} ${e.code}: ${e.message}`) };
  const fileName = qualificationReceiptFileName(surface.digest, machine.label);
  if (fileName === null) return { ok: false, reasons: [`machine label ${JSON.stringify(machine.label)} is not valid`] };
  return {
    ok: true,
    fileName,
    path: `${QUALIFICATION_RECEIPT_DIR}/${fileName}`,
    text: serializeQualificationReceipt(verified.receipt),
    receipt: verified.receipt,
  };
}
