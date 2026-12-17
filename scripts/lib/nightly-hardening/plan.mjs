/**
 * PEWORK-288 (VERIFY-NH1): the PLANNER of the bounded nightly hardening run. Pure: it reads nothing, runs nothing and
 * writes nothing. It answers one question: given a canonical SHA, the receipts of earlier runs and the open P0/P1
 * findings a caller supplied, which checks run tonight, in which order, inside the budget, and what is left as debt.
 *
 * Rules fixed by the card (and PEDEC-29):
 *  - the target is ONE canonical SHA; sentinels A1 and A2 first, then every open P0/P1 finding, then exactly one
 *    rotating theme;
 *  - a deterministic proposed budget (60 minutes); what does not fit is explicit DEBT, never silently skipped;
 *  - the same target (same SHA, same Warsaw night, same item set) is a duplicate and plans nothing; the next night
 *    rotates to the next theme;
 *  - a finding persists until a later run of ITS OWN check passes: an absent or not-run check never clears it;
 *  - the planner never proposes a push, a repair, a source edit or any paid launch: every command is checked against
 *    {@link isAllowedCommand}, and an item that is not allowed is refused at planning time.
 */

export const RECEIPT_SCHEMA = 'ph-nightly-receipt/1';
export const DEFAULT_BUDGET_MINUTES = 60;
export const WARSAW = 'Europe/Warsaw';

const vitest = (...files) => ['npx', 'vitest', 'run', ...files];

/** A1 and A2: the accepted-state sentinels. Always first, never rotated out. */
export const SENTINELS = Object.freeze([
  {
    id: 'A1',
    kind: 'sentinel',
    title: 'accepted History state survives overlapping navigation (H-I1)',
    command: vitest('src/contexts/__tests__/architecture-history-overlap.test.tsx'),
    estimateMinutes: 3,
  },
  {
    id: 'A2',
    kind: 'sentinel',
    title: 'autosave accepted revision and delayed transaction (H04)',
    command: vitest('src/contexts/__tests__/architecture-autosave-revision.test.tsx'),
    estimateMinutes: 3,
  },
]);

/** One of these runs per night, in this order; the receipts decide where the rotation is. */
export const THEMES = Object.freeze([
  {
    id: 'T1-export-memory',
    kind: 'theme',
    title: 'export memory admission and durable export parity',
    command: vitest(
      'src/contexts/__tests__/export-memory-gate.test.ts',
      'src/contexts/__tests__/durable-export-adapter-parity.test.tsx'
    ),
    estimateMinutes: 5,
  },
  {
    id: 'T2-memory-ledger',
    kind: 'theme',
    title: 'workspace memory ledger and open preflight',
    command: vitest(
      'src/engine/memory/__tests__/architecture-workspace-memory-ledger.test.ts',
      'src/engine/memory/__tests__/png-open-preflight.test.ts'
    ),
    estimateMinutes: 5,
  },
  {
    id: 'T3-durable-replay',
    kind: 'theme',
    title: 'durable replay, projection and history identity',
    command: vitest(
      'src/contexts/__tests__/durable-replay.test.ts',
      'src/contexts/__tests__/durable-replay.invariants.test.ts',
      'src/contexts/__tests__/durable-render-projection.test.ts',
      'src/contexts/__tests__/architecture-history-identity.test.tsx'
    ),
    estimateMinutes: 8,
  },
  {
    id: 'T4-typecheck',
    kind: 'theme',
    title: 'whole-project type check',
    command: ['npx', 'tsc', '-b'],
    estimateMinutes: 10,
  },
  {
    id: 'T5-contexts-suite',
    kind: 'theme',
    title: 'the whole src/contexts suite',
    command: vitest('src/contexts'),
    estimateMinutes: 25,
  },
]);

/** Commands the runner may execute. Anything else, a push or a repair above all, is refused. */
const ALLOWED = [
  { exe: 'npx', next: 'vitest', then: 'run' },
  { exe: 'npx', next: 'tsc', then: '-b' },
];
const FORBIDDEN_WORDS = /^(git|gh|npm|curl|wget|ssh|scp|rsync|rm|mv|sed|python3?|psql|supabase)$/;

export function isAllowedCommand(command) {
  if (!Array.isArray(command) || command.length < 3) return false;
  if (command.some((part) => typeof part !== 'string' || part.length === 0 || FORBIDDEN_WORDS.test(part))) return false;
  if (command.slice(3).some((part) => part.startsWith('-') && !/^--(?:reporter|silent)(?:=|$)/.test(part))) {
    // vitest/tsc flags beyond a reporter could write snapshots (-u) or watch; none is needed.
    return false;
  }
  return ALLOWED.some((a) => command[0] === a.exe && command[1] === a.next && command[2] === a.then);
}

/** The calendar night, in Warsaw time, as `YYYY-MM-DD`. A run that crosses midnight belongs to the night it started. */
export function warsawNight(date) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: WARSAW,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(date);
  return parts;
}

const SHA = /^[0-9a-f]{40}$/;

/**
 * @param {object} input
 * @param {string} input.sha                 the pinned canonical SHA (40 hex).
 * @param {Date} input.now
 * @param {readonly object[]} [input.receipts]  earlier receipts, any order.
 * @param {readonly object[]} [input.findings]  open findings: `{ id, severity, title, command }`; P0/P1 only run.
 * @param {number} [input.budgetMinutes]
 */
export function planNight({ sha, now, receipts = [], findings = [], budgetMinutes = DEFAULT_BUDGET_MINUTES }) {
  if (!SHA.test(String(sha))) throw new TypeError('sha must be a full 40-character lowercase hex commit id');
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new TypeError('now must be a valid Date');
  if (!Number.isInteger(budgetMinutes) || budgetMinutes < 1 || budgetMinutes > 240) {
    throw new TypeError('budgetMinutes must be an integer from 1 to 240');
  }
  const night = warsawNight(now);

  // Rotation: the theme after the last one a COMPLETED run actually used. A night that was unavailable or cancelled
  // consumes nothing, and neither does one that left its theme as debt (a P0 finding can crowd it out of the budget):
  // otherwise the rotation would move on and that theme would never run.
  const completed = receipts
    .filter(
      (r) =>
        r?.schema === RECEIPT_SCHEMA &&
        r.theme &&
        r.outcome !== 'unavailable' &&
        r.outcome !== 'cancelled' &&
        !(Array.isArray(r.debt) && r.debt.some((d) => d?.id === r.theme))
    )
    .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  const lastTheme = completed.at(-1)?.theme;
  const lastIndex = THEMES.findIndex((t) => t.id === lastTheme);
  const theme = THEMES[(lastIndex + 1) % THEMES.length];

  const refused = [];
  const open = [];
  for (const f of findings) {
    if (!f || typeof f.id !== 'string') continue;
    if (f.severity !== 'P0' && f.severity !== 'P1') continue;
    if (!isAllowedCommand(f.command)) {
      refused.push({ id: f.id, reason: 'finding check is not an allowed read-only test command' });
      continue;
    }
    open.push({
      id: f.id,
      kind: 'finding',
      title: String(f.title ?? f.id),
      command: [...f.command],
      estimateMinutes: Number.isInteger(f.estimateMinutes) && f.estimateMinutes > 0 ? f.estimateMinutes : 5,
      severity: f.severity,
    });
  }
  // P0 before P1, then by id: deterministic.
  open.sort((a, b) => a.severity.localeCompare(b.severity) || a.id.localeCompare(b.id));

  const ordered = [...SENTINELS, ...open, theme];
  for (const item of ordered) {
    if (!isAllowedCommand(item.command)) throw new Error(`planner produced a disallowed command for ${item.id}`);
  }

  const itemKey = ordered.map((i) => i.id).join(',');
  // The target a night covers is the SHA, the night and the fixed items; the theme is chosen by rotation from the
  // receipts, so it must not take part (or the theme advancing after a run would make the same target look new).
  const targetKey = [...SENTINELS, ...open].map((i) => i.id).join(',');
  const duplicate = receipts.some(
    (r) =>
      r?.schema === RECEIPT_SCHEMA &&
      r.sha === sha &&
      r.night === night &&
      r.targetKey === targetKey &&
      r.outcome !== 'unavailable' &&
      r.outcome !== 'cancelled'
  );

  const planned = [];
  const debt = [];
  let used = 0;
  for (const item of ordered) {
    if (used + item.estimateMinutes <= budgetMinutes) {
      planned.push(item);
      used += item.estimateMinutes;
    } else {
      // Sentinels are never debt: if even they do not fit, the budget is wrong and the plan says so.
      debt.push({
        id: item.id,
        kind: item.kind,
        reason: 'does not fit the budget',
        estimateMinutes: item.estimateMinutes,
      });
    }
  }
  const sentinelDebt = debt.filter((d) => d.kind === 'sentinel');
  if (sentinelDebt.length > 0) throw new RangeError('the budget cannot hold both sentinels; raise budgetMinutes');

  return {
    schema: RECEIPT_SCHEMA,
    sha,
    night,
    budgetMinutes,
    plannedMinutes: used,
    theme: theme.id,
    itemKey,
    targetKey,
    duplicate,
    items: duplicate ? [] : planned,
    debt,
    refused,
  };
}

/**
 * Findings that stay open after a night: a finding is closed only by a PASS of its own item in the newest receipt
 * that ran it. Not-run, timed-out, unavailable and cancelled all leave it open (the stale finding persists).
 */
export function openFindingsAfter(findings, receipts) {
  const byTime = [...receipts]
    .filter((r) => r?.schema === RECEIPT_SCHEMA)
    .sort((a, b) => String(a.startedAt).localeCompare(String(b.startedAt)));
  return findings.filter((f) => {
    for (let i = byTime.length - 1; i >= 0; i--) {
      const result = byTime[i].results?.find((r) => r.id === f.id);
      if (result) return result.status !== 'PASS';
    }
    return true;
  });
}
