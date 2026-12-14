/**
 * PEWORK-330: find failure-masking steps inside LOCAL composite actions that a required CI job uses.
 *
 * WHY. `e2e-timeout-contract.test.mjs` proves that a required job and its own steps carry no non-false
 * `continue-on-error`. A step `uses: ./.github/actions/x` runs a composite action whose own steps can carry
 * `continue-on-error: true`, which the job-level scan never sees, so a required job could report green over a
 * swallowed failure. This module walks the literal `./` action references of the jobs it is given, recursively,
 * reads each repository-contained `action.yml`/`action.yaml`, and reports every composite step whose
 * `continue-on-error` is anything but the boolean false (the same rule the job scan applies).
 *
 * WHAT IT PROMISES. It reads files and parses YAML; it never executes anything, never follows a path out of the
 * repository, and never calls a thing it could not read "verified": every reference it cannot inspect is listed
 * under `unverified` with a reason (`external`, `missing`, `ambiguous`, `malformed`, `escape`, `cycle`,
 * `not-composite`, `local-reusable-workflow`, `depth`, and two that name a spelling the module will not guess at:
 * `unrecognised-key` for a `uses` or `continue-on-error` key written in another letter case, and `unrecognised-ref`
 * for a `uses` value that starts with a dot but not with `./`), so the caller can fail closed or print the gap.
 * `ok` is true only when there is no finding and nothing is unverified except `external` actions, which are reported
 * but are not a local file this module could ever read. Every other reason, those two included, makes `ok` false.
 *
 * Input names are NOT a signal: `with: { continue-on-error: true }` is an input, not the step key.
 */
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';

import { parse as parseYaml } from 'yaml';

const MAX_DEPTH = 32;

const isMapping = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** The same rule the job-level scan uses: present and not the boolean false. */
const masksFailure = (step) =>
  isMapping(step) && Object.hasOwn(step, 'continue-on-error') && step['continue-on-error'] !== false;

const within = (root, target) => {
  const rel = relative(root, target);
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel));
};

/**
 * Resolve a literal `./...` reference to the single action file it names, or say why not.
 * -> { file } | { reason, detail }
 */
function resolveLocalAction(ref, root, realRoot) {
  const rest = ref.slice(2);
  const directory = resolve(root, rest);
  if (!within(root, directory)) return { reason: 'escape', detail: `${ref} leaves the repository` };
  const candidates = ['action.yml', 'action.yaml'].map((name) => join(directory, name)).filter((p) => existsSync(p));
  if (candidates.length === 0) return { reason: 'missing', detail: `${ref} has no action.yml or action.yaml` };
  if (candidates.length > 1) return { reason: 'ambiguous', detail: `${ref} has both action.yml and action.yaml` };
  let real;
  try {
    real = realpathSync(candidates[0]);
  } catch {
    return { reason: 'missing', detail: `${ref} could not be resolved` };
  }
  if (!within(realRoot, real))
    return { reason: 'escape', detail: `${ref} resolves outside the repository through a link` };
  try {
    if (!statSync(real).isFile()) return { reason: 'malformed', detail: `${ref} action file is not a regular file` };
  } catch {
    return { reason: 'missing', detail: `${ref} could not be read` };
  }
  return { file: candidates[0], real };
}

/**
 * Inspect the local composite actions reachable from `jobs` of a parsed workflow.
 *
 * @param {{ workflow: object, repoRoot: string, jobs?: string[] }} input  `jobs` defaults to every job.
 * @returns {{ ok: boolean, findings: Array<{ via: string[], file: string, step: string, value: unknown }>,
 *   unverified: Array<{ via: string[], ref: string, reason: string, detail: string }>, inspected: string[] }}
 */
export function inspectLocalCompositeActions({ workflow, repoRoot, jobs }) {
  const findings = [];
  const unverified = [];
  const inspected = [];
  const root = resolve(repoRoot);
  const realRoot = realpathSync(root);

  const inspectedReal = new Set();
  const note = (via, ref, reason, detail) => unverified.push({ via, ref, reason, detail });

  /** Look at one list of steps that belong to `via` (a job or a composite action). */
  const walkSteps = (steps, via, stack) => {
    if (!Array.isArray(steps)) return;
    for (const [index, step] of steps.entries()) {
      if (!isMapping(step)) continue;
      const where = [...via, `steps[${index}]`];
      // A key that is `uses` or `continue-on-error` in another letter case is not read by the rules below; whether
      // the runner reads it is not something this module can prove, so it is reported, never silently passed.
      for (const key of Object.keys(step)) {
        const folded = key.toLowerCase();
        if ((folded === 'uses' || folded === 'continue-on-error') && key !== folded) {
          note(
            where,
            key,
            'unrecognised-key',
            `the step key ${JSON.stringify(key)} is not spelled in lower case, so it is not inspected`
          );
        }
      }
      if (typeof step.uses !== 'string') continue;
      const ref = step.uses.trim();
      if (ref.startsWith('.') && !ref.startsWith('./')) {
        // `.\x`, `.x`, `..`: shaped like a local reference but not the literal `./` form this module resolves.
        note(where, ref, 'unrecognised-ref', 'a reference that starts with a dot but not with "./" is not resolved');
        continue;
      }
      if (!ref.startsWith('./')) {
        note(where, ref, 'external', 'an external action is not inspected: its steps are not in this repository');
        continue;
      }
      visit(ref, where, stack);
    }
  };

  const visit = (ref, via, stack) => {
    if (stack.length >= MAX_DEPTH) {
      note(via, ref, 'depth', `local actions are nested deeper than ${MAX_DEPTH}`);
      return;
    }
    const resolved = resolveLocalAction(ref, root, realRoot);
    if (!resolved.file) {
      note(via, ref, resolved.reason, resolved.detail);
      return;
    }
    if (inspectedReal.has(resolved.real) && !stack.includes(resolved.real)) return; // already reported once
    if (stack.includes(resolved.real)) {
      note(via, ref, 'cycle', `${ref} is already being inspected through ${via.join(' > ')}`);
      return;
    }
    let action;
    try {
      action = parseYaml(readFileSync(resolved.real, 'utf8'));
    } catch (error) {
      note(
        via,
        ref,
        'malformed',
        `${ref} is not valid YAML: ${error instanceof Error ? error.message.split('\n')[0] : 'unreadable'}`
      );
      return;
    }
    if (!isMapping(action) || !isMapping(action.runs)) {
      note(via, ref, 'malformed', `${ref} has no runs mapping`);
      return;
    }
    const file = relative(root, resolved.file).split(sep).join('/');
    if (action.runs.using !== 'composite') {
      note(via, ref, 'not-composite', `${ref} is a ${String(action.runs.using)} action: its code is not inspected`);
      return;
    }
    if (!Array.isArray(action.runs.steps)) {
      note(via, ref, 'malformed', `${ref} composite action has no steps list`);
      return;
    }
    inspectedReal.add(resolved.real);
    inspected.push(file);
    for (const [index, step] of action.runs.steps.entries()) {
      if (masksFailure(step)) {
        findings.push({
          via,
          file,
          step: typeof step.name === 'string' ? step.name : `steps[${index}]`,
          value: step['continue-on-error'],
        });
      }
    }
    walkSteps(action.runs.steps, [...via, file], [...stack, resolved.real]);
  };

  const allJobs = isMapping(workflow?.jobs) ? workflow.jobs : {};
  for (const name of jobs ?? Object.keys(allJobs)) {
    const job = allJobs[name];
    if (!isMapping(job)) {
      note([`jobs.${name}`], name, 'missing', `the workflow has no job named ${name}`);
      continue;
    }
    const via = [`jobs.${name}`];
    if (typeof job.uses === 'string') {
      note(
        via,
        job.uses.trim(),
        job.uses.trim().startsWith('./') ? 'local-reusable-workflow' : 'external',
        'a reusable workflow is not inspected by this check'
      );
    }
    walkSteps(job.steps, via, []);
  }

  const blocking = unverified.filter((u) => u.reason !== 'external');
  return { ok: findings.length === 0 && blocking.length === 0, findings, unverified, inspected };
}
