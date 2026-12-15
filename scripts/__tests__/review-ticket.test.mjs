import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { runController, savePacket } from '../lib/review-controller.mjs';
import { ingestInbox, submit } from '../lib/review-inbox.mjs';
import { MAX_AUTO_VOIDS, ReviewJournal } from '../lib/review-journal.mjs';
import {
  FREE_SLOTS,
  PAID_SLOT,
  SLOTS,
  buildPacket,
  chunkTag,
  adjudicationTag,
  digestOf,
  packetKeyOf,
  paidTag,
  parseAdjudicationAnswer,
  renderAdjudicationBrief,
  renderPaidBrief,
  renderPrompt,
  sha256,
  ticketKeyOf,
} from '../lib/review-packet.mjs';
import { buildReceipt } from '../lib/review-publisher.mjs';
import { evaluateAll, evaluateTicket, looksFree, overlaps, sessionKey, ticketsOf } from '../lib/review-ticket.mjs';

const dirs = [];
const freshDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'rvq-tkt-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const sha = (n) => n.toString(16).padStart(40, '0');
const MATERIAL = (n) =>
  [
    `diff --git a/src/file${n}.ts b/src/file${n}.ts`,
    `+export function compute${n}(input) { return clamp(input, 0, 255); }`,
    `+if (!Number.isFinite(input)) throw new RangeError("input ${n}");`,
    `+return table${n}[Math.floor(input)];`,
  ].join('\n');
const slotPacket = (n, slot, extra = {}) =>
  buildPacket({
    code: `PEWORK-${n}`,
    attempt: extra.attempt ?? 1,
    candidate: extra.candidate ?? sha(n),
    material: MATERIAL(n),
    acceptance: 'The function must clamp and reject NaN.',
    authors: extra.authors ?? ['claude-sonnet-5-5'],
    contributors: extra.contributors ?? ['chat:implementer-1'],
    bounded: extra.bounded ?? false,
    slot,
  });

/** The gate as the board would drive it: the live candidate of each ticket is the one that is expected. */
const gate = (journal, options) => {
  const packets = journal.packets();
  const expectations = new Map(
    [...packets.values()].filter((p) => p.status !== 'SUPERSEDED').map((p) => [p.code, { candidate: p.candidate }])
  );
  return evaluateAll(packets, expectations, options);
};
const ev = (list, expect = {}) => evaluateTicket(list, { candidate: list[0].candidate, ...expect });

const tagOf = (prompt) => /-----BEGIN PACKET ([0-9a-f]{16})-----/.exec(prompt)[1];
const bodyOf = (prompt) =>
  prompt.split(/-----BEGIN PACKET [0-9a-f]{16}-----\n/)[1].split(/\n-----END PACKET [0-9a-f]{16}-----/)[0];
const passText = (prompt) => {
  const lines = bodyOf(prompt)
    .split('\n')
    .filter((l) => l.length >= 30 && !/^(diff --git|index |--- |\+\+\+ |@@ )/.test(l))
    .slice(0, 3);
  return JSON.stringify({
    packet: tagOf(prompt),
    verdict: 'PASS',
    scope_checked: ['all'],
    checks: lines.map((anchor) => ({ claim: 'reads fine', anchor })),
    findings: [],
  });
};
const route = (name, model = 'upstage/solar-mini-4-5-free') => ({ name, model });
const FREE = 'kilo/upstage/solar-mini-4-5-free';
const ok = (text, resolved = FREE) => ({ ok: true, text, route: resolved });

/** Paid answer: three distinct material lines, tag and candidate echoed. */
const paidAnswer = (packet, overrides = {}) =>
  JSON.stringify({
    packet: paidTag(packet),
    candidate: packet.candidate,
    verdict: 'PASS',
    scope_checked: ['whole change'],
    checks: packet.chunks
      .join('')
      .split('\n')
      .filter((l) => l.startsWith('+') && l.length > 30)
      .slice(0, 3)
      .map((l) => ({ claim: 'checked', anchor: l.slice(1) })),
    findings: [],
    ...overrides,
  });

const ENV = (dir, n = 1) => {
  const journal = new ReviewJournal({ dir, agent: 'ctl', host: 'h', pidAlive: () => true }).open();
  const packets = SLOTS.map((slot) => slotPacket(n, slot));
  for (const p of packets) {
    savePacket(dir, p);
    journal.enqueue(p, { priority: 5 });
  }
  return { journal, packets };
};

const paidSubmission = (packet, overrides = {}) => ({
  kind: 'paid-verdict',
  packetId: packet.id,
  session: 'paid-session-1',
  model: 'claude-sonnet-5-5-review',
  provider: 'anthropic',
  startedAt: 1_700_000_000_000,
  endedAt: 1_700_000_060_000,
  text: paidAnswer(packet),
  ...overrides,
});

/** Run the free slots through the controller with a fake model; returns the controller summary. */
const runFree = (journal, dir, { models = ['a', 'b', 'c', 'd'], text = passText, delay = 5 } = {}) =>
  runController({
    journal,
    dir,
    routes: models.map((m) => route(m, `vendor-${m}/model-${m}:free`)),
    concurrency: 4,
    growAfter: 1000,
    reviewChunk: async ({ prompt, route: r }) => {
      await new Promise((resolve) => setTimeout(resolve, delay));
      return ok(text(prompt), `kilo/${r.model}`);
    },
  });

describe('slot keys', () => {
  it('give each slot its own id but share the ticket key, and refuse unknown slots', () => {
    const packets = SLOTS.map((slot) => slotPacket(7, slot));
    expect(new Set(packets.map((p) => p.id)).size).toBe(5);
    expect(new Set(packets.map((p) => p.ticketKey)).size).toBe(1);
    expect(packets[0].ticketKey).toBe(ticketKeyOf(packets[3].key));
    expect(packets.map((p) => p.lane)).toEqual(['free', 'free', 'free', 'free', 'paid']);
    expect(() => packetKeyOf({ code: 'PEWORK-7', attempt: 1, candidate: sha(7), slot: 'F5' })).toThrow(
      /slot must be one of/
    );
  });

  it('a different candidate or attempt gives a different ticket key', () => {
    const a = slotPacket(7, 'F1');
    expect(slotPacket(7, 'F1', { candidate: sha(8) }).ticketKey).not.toBe(a.ticketKey);
    expect(slotPacket(7, 'F1', { attempt: 2 }).ticketKey).not.toBe(a.ticketKey);
  });

  it('digest covers the acceptance text, so a changed acceptance is a different packet', () => {
    const a = slotPacket(7, 'F1');
    const b = buildPacket({
      code: 'PEWORK-7',
      attempt: 1,
      candidate: sha(7),
      material: MATERIAL(7),
      acceptance: 'Something else.',
      authors: ['claude-sonnet-5-5'],
      contributors: ['chat:implementer-1'],
      slot: 'F1',
    });
    expect(a.id).toBe(b.id);
    expect(a.digest).not.toBe(b.digest);
    expect(digestOf(a)).toBe(a.digest);
  });

  it('free prompts carry the acceptance and the slot emphasis; the paid brief carries the whole packet and its own tag', () => {
    const f2 = slotPacket(7, 'F2');
    const prompt = renderPrompt(f2, 0);
    expect(prompt).toContain('The function must clamp and reject NaN.');
    expect(prompt).toMatch(/regressions, edge cases/);
    const f1 = renderPrompt(slotPacket(7, 'F1'), 0);
    expect(f1).toMatch(/correctness/);
    const p1 = slotPacket(7, 'P1');
    const brief = renderPaidBrief(p1);
    expect(brief).toContain(paidTag(p1));
    expect(brief).toContain(MATERIAL(7).split('\n')[1]);
    expect(brief).not.toMatch(/regressions, edge cases/);
  });
});

describe('evaluateTicket: the 4 free + 1 paid gate', () => {
  it('four distinct free sessions plus one paid session over the same candidate are eligible', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    await runFree(journal, dir);
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const [verdict] = gate(journal);
    expect(verdict.blockers).toEqual([]);
    expect(verdict.eligible).toBe(true);
    expect(verdict.free).toEqual({ qualifying: 4, needed: 4 });
    expect(verdict.paid).toEqual({ qualifying: 1, needed: 1 });
    journal.close();
  });

  it('3 free + 1 paid is blocked', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    await runFree(journal, dir);
    const [f4] = [...journal.packets().values()].filter((p) => p.slot === 'F4');
    journal.park(f4.id, 'test-withdrawn');
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const [verdict] = gate(journal);
    expect(verdict.eligible).toBe(false);
    expect(verdict.blockers.map((b) => b.code)).toContain('free-slots');
    expect(verdict.free.qualifying).toBe(3);
    journal.close();
  });

  it('4 free + 0 paid is blocked with a named paid-slot blocker', async () => {
    const dir = freshDir();
    const { journal } = ENV(dir);
    await runFree(journal, dir);
    const [verdict] = gate(journal);
    expect(verdict.eligible).toBe(false);
    expect(verdict.blockers.map((b) => b.code)).toEqual(['paid-slot']);
    journal.close();
  });

  it('one session counted in two slots is blocked', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    await runFree(journal, dir);
    const table = journal.packets();
    const f1 = [...table.values()].find((p) => p.slot === 'F1');
    submit(dir, paidSubmission(packets[4], { session: f1.provenance.session }));
    ingestInbox(journal, dir);
    const [verdict] = gate(journal);
    expect(verdict.eligible).toBe(false);
    expect(verdict.blockers.map((b) => b.code)).toContain('same-session');
    journal.close();
  });

  it('a free slot whose resolved route is not free (unknown price) does not qualify, and nothing falls back to paid', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    await runFree(journal, dir);
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const list = [...ticketsOf(journal.packets()).values()][0];
    expect(ev(list).eligible).toBe(true); // the unmodified review is eligible, so only the change below can block it
    const verdict = ev(
      list.map((p) =>
        p.slot === 'F2' ? { ...p, verdict: { ...p.verdict, resolvedRoutes: ['kilo/vendor/unpriced-model'] } } : p
      )
    );
    expect(verdict.eligible).toBe(false);
    expect(verdict.free).toEqual({ qualifying: 3, needed: 4 });
    expect(verdict.paid.qualifying).toBe(1);
    expect(verdict.blockers.map((b) => b.code)).toEqual(['free-slots']);
    expect(verdict.slots.find((s) => s.slot === 'F2').why).toMatch(/not verified free/);
    journal.close();
  });

  it('a stale candidate or attempt (the board expects another) is blocked', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    await runFree(journal, dir);
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const list = [...ticketsOf(journal.packets()).values()][0];
    expect(ev(list, { candidate: sha(99) }).blockers.map((b) => b.code)).toContain('stale-candidate');
    expect(ev(list, { attempt: 2 }).blockers.map((b) => b.code)).toContain('stale-attempt');
    expect(ev(list, { candidate: sha(1), attempt: 1 }).eligible).toBe(true);
    journal.close();
  });

  it('a reviewer of the author family does not count', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    await runFree(journal, dir);
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const list = [...ticketsOf(journal.packets()).values()][0];
    const sameFamily = list.map((p) =>
      p.slot === 'F1'
        ? {
            ...p,
            authors: ['upstage/solar-mini-4-5-free'],
            provenance: { ...p.provenance, model: 'upstage/solar-mini-4-5-free' },
          }
        : { ...p, authors: ['upstage/solar-mini-4-5-free'] }
    );
    const verdict = ev(sameFamily);
    expect(verdict.slots.find((s) => s.slot === 'F1').why).toMatch(/author family/);
    expect(verdict.eligible).toBe(false);
    journal.close();
  });

  it('a paid reviewer who is a recorded contributor to the change does not count, even with a valid verdict', async () => {
    const dir = freshDir();
    const journal = new ReviewJournal({ dir, agent: 'ctl', host: 'h', pidAlive: () => true }).open();
    const packets = SLOTS.map((slot) => slotPacket(1, slot, { contributors: ['session:implementer'] }));
    for (const p of packets) {
      savePacket(dir, p);
      journal.enqueue(p, { priority: 5 });
    }
    await runFree(journal, dir);
    submit(dir, paidSubmission(packets[4], { session: 'session:implementer' }));
    expect(ingestInbox(journal, dir)[0].accepted).toBe(true);
    const [verdict] = gate(journal);
    expect(verdict.eligible).toBe(false);
    expect(verdict.slots.find((s) => s.slot === 'P1').why).toMatch(/contributor/);
    journal.close();
  });

  it('a paid review that is not paid-class, not bound to the candidate, or of a truncated packet does not count', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    await runFree(journal, dir);
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const list = () => [...ticketsOf(journal.packets()).values()][0];
    const why = (list) => ev(list).slots.find((s) => s.slot === 'P1').why;
    expect(ev(list()).eligible).toBe(true);
    expect(
      why(list().map((p) => (p.slot === 'P1' ? { ...p, provenance: { ...p.provenance, costClass: 'free' } } : p)))
    ).toMatch(/paid cost-class/);
    expect(
      why(list().map((p) => (p.slot === 'P1' ? { ...p, provenance: { ...p.provenance, candidate: sha(5) } } : p)))
    ).toMatch(/pinned candidate/);
    expect(
      why(list().map((p) => (p.slot === 'P1' ? { ...p, verdict: { ...p.verdict, truncated: true } } : p)))
    ).toMatch(/truncated/);
    expect(
      why(list().map((p) => (p.slot === 'P1' ? { ...p, provenance: { ...p.provenance, session: null } } : p)))
    ).toMatch(/session/);
    journal.close();
  });

  it('BLOCKED and INCONCLUSIVE free verdicts are not acceptance', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    await runFree(journal, dir, {
      text: (prompt) => JSON.stringify({ packet: tagOf(prompt), verdict: 'BLOCKED', findings: [], checks: [] }),
    });
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const [verdict] = gate(journal);
    expect(verdict.free.qualifying).toBe(0);
    expect(verdict.eligible).toBe(false);
    journal.close();
  });

  it('a material free finding with no paid ruling blocks; false-positive resolves; confirmed blocks; unverifiable blocks', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    let n = 0;
    await runFree(journal, dir, {
      text: (prompt) => {
        n += 1;
        return n === 1
          ? JSON.stringify({
              packet: tagOf(prompt),
              verdict: 'CHANGES',
              findings: [{ location: 'a:1', failure: 'NaN slips through', severity: 'high' }],
            })
          : passText(prompt);
      },
    });
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const dissenter = [...journal.packets().values()].find((p) => p.verdict?.verdict === 'CHANGES');
    expect(gate(journal)[0].blockers.map((b) => b.code)).toContain('unresolved-dissent');

    const adjudicate = (ruling) => {
      const text = JSON.stringify({
        packet: adjudicationTag(packets[4]),
        adjudications: [{ slot: dissenter.slot, finding: 0, ruling, reason: 'ran it against the code' }],
      });
      submit(dir, { kind: 'adjudication', packetId: packets[4].id, session: 'paid-session-1', text });
      return ingestInbox(journal, dir);
    };
    expect(adjudicate('unverifiable')[0].accepted).toBe(true);
    expect(gate(journal)[0].blockers.map((b) => b.code)).toContain('unresolved-dissent');
    adjudicate('false-positive');
    const resolved = gate(journal)[0];
    expect(resolved.blockers).toEqual([]);
    expect(resolved.eligible).toBe(true);
    // a confirmed defect is final for this candidate: a later false-positive file cannot undo it
    adjudicate('confirmed');
    expect(gate(journal)[0].blockers.map((b) => b.code)).toContain('confirmed-defect');
    adjudicate('false-positive');
    expect(gate(journal)[0].blockers.map((b) => b.code)).toContain('confirmed-defect');
    journal.close();
  });

  it('each free-slot disqualifier is enforced on its own', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    await runFree(journal, dir);
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const base = [...ticketsOf(journal.packets()).values()][0];
    const change = (fn) => base.map((p) => (p.slot === 'F1' ? fn(p) : p));
    const why = (list) => ev(list).slots.find((s) => s.slot === 'F1').why;
    expect(why(base)).toBeNull();
    expect(why(change((p) => ({ ...p, provenance: { ...p.provenance, costClass: 'paid' } })))).toMatch(
      /not verified free/
    );
    expect(why(change((p) => ({ ...p, provenance: { ...p.provenance, costClass: null } })))).toMatch(
      /not verified free/
    );
    expect(why(change((p) => ({ ...p, verdict: { ...p.verdict, digest: '0'.repeat(64) } })))).toMatch(
      /not bound to this packet digest/
    );
    expect(why(change((p) => ({ ...p, verdict: { ...p.verdict, acceptedChunks: 0 } })))).toMatch(/whole packet/);
    expect(why(change((p) => ({ ...p, verdict: { ...p.verdict, truncated: true } })))).toMatch(/whole packet/);
    expect(why(change((p) => ({ ...p, verdict: { ...p.verdict, checks: p.verdict.checks.slice(0, 2) } })))).toMatch(
      /three anchored checks/
    );
    expect(why(change((p) => ({ ...p, provenance: null })))).toMatch(/no session/);
    journal.close();
  });

  it('a paid CHANGES verdict blocks even when every free slot is clean', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    await runFree(journal, dir);
    submit(
      dir,
      paidSubmission(packets[4], {
        text: paidAnswer(packets[4], {
          verdict: 'CHANGES',
          findings: [{ location: 'a:1', failure: 'overflow', severity: 'high' }],
        }),
      })
    );
    ingestInbox(journal, dir);
    const [verdict] = gate(journal);
    expect(verdict.blockers.map((b) => b.code)).toEqual(['paid-changes']);
    expect(verdict.eligible).toBe(false);
    journal.close();
  });

  it('an imported paid verdict without a King receipt does not qualify at the gate either', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    await runFree(journal, dir);
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const base = [...ticketsOf(journal.packets()).values()][0];
    const imported = (receipt) =>
      base.map((p) => (p.slot === 'P1' ? { ...p, provenance: { ...p.provenance, imported: true, receipt } } : p));
    expect(ev(imported(undefined)).slots.find((s) => s.slot === 'P1').why).toMatch(/King receipt/);
    expect(ev(imported('PEMSG-12')).eligible).toBe(true);
    journal.close();
  });

  it('a ruling recorded by anyone but the paid session resolves nothing', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    let n = 0;
    await runFree(journal, dir, {
      text: (prompt) => {
        n += 1;
        return n === 1
          ? JSON.stringify({
              packet: tagOf(prompt),
              verdict: 'CHANGES',
              findings: [{ location: 'a:1', failure: 'NaN slips through', severity: 'high' }],
            })
          : passText(prompt);
      },
    });
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const dissenter = [...journal.packets().values()].find((p) => p.verdict?.verdict === 'CHANGES');
    expect(
      journal.recordAdjudication(dissenter.id, {
        finding: 0,
        ruling: 'false-positive',
        reason: 'trust me',
        by: 'someone-else',
      }).accepted
    ).toBe(true);
    expect(gate(journal)[0].blockers.map((b) => b.code)).toContain('unresolved-dissent');
    journal.close();
  });

  it('a material free finding blocks on its own, with the paid slot still empty', async () => {
    const dir = freshDir();
    const { journal } = ENV(dir);
    let n = 0;
    await runFree(journal, dir, {
      text: (prompt) => {
        n += 1;
        return n === 1
          ? JSON.stringify({
              packet: tagOf(prompt),
              verdict: 'CHANGES',
              findings: [{ location: 'a:1', failure: 'NaN slips through', severity: 'medium' }],
            })
          : passText(prompt);
      },
    });
    expect(gate(journal)[0].blockers.map((b) => b.code)).toEqual(['paid-slot', 'unresolved-dissent']);
    journal.close();
  });

  it('a low-severity finding is not material, and a new candidate leaves only the live ticket review', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    let n = 0;
    await runFree(journal, dir, {
      text: (prompt) => {
        n += 1;
        return n === 1
          ? JSON.stringify({
              packet: tagOf(prompt),
              verdict: 'CHANGES',
              findings: [{ location: 'a:1', failure: 'style nit', severity: 'low' }],
            })
          : passText(prompt);
      },
    });
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    expect(gate(journal)[0].eligible).toBe(true);
    for (const slot of SLOTS) {
      const next = slotPacket(1, slot, { candidate: sha(500) });
      savePacket(dir, next);
      journal.enqueue(next, { priority: 5 });
    }
    const all = gate(journal);
    expect(all).toHaveLength(1);
    expect(all[0].candidate).toBe(sha(500));
    expect(all[0].free.qualifying).toBe(0);
    journal.close();
  });

  it('the same ticket reviewed for two purposes is two separate gates', async () => {
    const dir = freshDir();
    const journal = new ReviewJournal({ dir, agent: 'ctl', host: 'h', pidAlive: () => true }).open();
    for (const purpose of ['code-review', 'evidence-check']) {
      for (const slot of SLOTS) {
        const p = buildPacket({
          code: 'PEWORK-1',
          attempt: 1,
          candidate: sha(1),
          material: MATERIAL(1),
          authors: ['claude-sonnet-5-5'],
          contributors: ['chat:implementer-1'],
          slot,
          purpose,
        });
        savePacket(dir, p);
        journal.enqueue(p, { priority: 5 });
      }
    }
    expect(gate(journal)).toHaveLength(1); // the default gate is the code-review gate
    const all = gate(journal, { purpose: null });
    expect(all).toHaveLength(2);
    expect(all.map((t) => t.slots.length)).toEqual([5, 5]);
    expect(new Set(all.map((t) => t.purpose))).toEqual(new Set(['code-review', 'evidence-check']));
    journal.close();
  });

  it('reviews of ticket A never qualify ticket B', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir, 1);
    await runFree(journal, dir);
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const b = SLOTS.map((slot) => slotPacket(2, slot));
    for (const p of b) {
      savePacket(dir, p);
      journal.enqueue(p, { priority: 5 });
    }
    const all = gate(journal);
    expect(all.find((t) => t.code === 'PEWORK-1').eligible).toBe(true);
    const second = all.find((t) => t.code === 'PEWORK-2');
    expect(second.eligible).toBe(false);
    expect(second.free.qualifying).toBe(0);
    journal.close();
  });
});

describe('inbox', () => {
  const setupPaid = async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    return { dir, journal, paid: packets[4], free: packets[0] };
  };

  it('accepts one valid paid verdict, files it under done, and refuses a second for the same slot', async () => {
    const { dir, journal, paid } = await setupPaid();
    submit(dir, paidSubmission(paid));
    const [first] = ingestInbox(journal, dir);
    expect(first.accepted).toBe(true);
    expect(readdirSync(join(dir, 'inbox', 'done'))).toHaveLength(1);
    submit(dir, paidSubmission(paid, { session: 'someone-else' }));
    const [second] = ingestInbox(journal, dir);
    expect(second.accepted).toBe(false);
    expect(second.reason).toMatch(/slot-not-queued/);
    expect(existsSync(join(dir, 'inbox', 'rejected'))).toBe(true);
    const slot = journal.packet(paid.id);
    expect(slot.provenance).toMatchObject({ session: 'paid-session-1', costClass: 'paid', candidate: paid.candidate });
    expect(slot.startedAt).toBe(1_700_000_000_000);
    expect(slot.endedAt).toBe(1_700_000_060_000);
    journal.close();
  });

  it.each([
    ['a free slot id', (p, f) => ({ packetId: f.id }), /not-a-paid-slot/],
    ['no session', () => ({ session: '' }), /provenance/],
    ['inverted interval', () => ({ startedAt: 1_700_000_060_000, endedAt: 1_700_000_000_000 }), /epoch milliseconds/],
    ['the wrong tag', (p) => ({ text: paidAnswer(p).replace(paidTag(p), 'f'.repeat(16)) }), /echo the packet tag/],
    ['another candidate', (p) => ({ text: paidAnswer(p, { candidate: sha(77) }) }), /pinned candidate/],
    [
      'forged anchors',
      (p) => ({
        text: paidAnswer(p, {
          checks: [1, 2, 3].map((i) => ({ claim: 'c', anchor: `this line is not in the packet ${i}` })),
        }),
      }),
      /anchor-not-in-packet/,
    ],
    ['a PASS with too few checks', (p) => ({ text: paidAnswer(p, { checks: [] }) }), /too-few-anchored-checks/],
  ])('refuses a paid submission with %s', async (_name, change, why) => {
    const { dir, journal, paid, free } = await setupPaid();
    submit(dir, paidSubmission(paid, change(paid, free)));
    const [outcome] = ingestInbox(journal, dir);
    expect(outcome.accepted).toBe(false);
    expect(outcome.reason).toMatch(why);
    expect(journal.packet(paid.id).status).toBe('QUEUED');
    journal.close();
  });

  it("a paid answer fills only the slot it names, not another ticket's paid slot", async () => {
    const { dir, journal, paid } = await setupPaid();
    const other = slotPacket(2, 'P1');
    savePacket(dir, other);
    journal.enqueue(other, { priority: 5 });
    submit(dir, paidSubmission(other));
    expect(ingestInbox(journal, dir)[0].accepted).toBe(true);
    expect(journal.packet(other.id).status).toBe('ACCEPTED');
    expect(journal.packet(paid.id).status).toBe('QUEUED');
    journal.close();
  });

  it('the journal refuses a ruling on a slot that has no verdict yet', async () => {
    const { journal, free } = await setupPaid();
    expect(journal.recordAdjudication(free.id, { finding: 0, ruling: 'false-positive', reason: 'x', by: 's' })).toEqual(
      {
        accepted: false,
        reason: 'no-verdict-to-rule-on',
      }
    );
    expect(
      journal.recordAdjudication('0'.repeat(64), { finding: 0, ruling: 'confirmed', reason: 'x', by: 's' }).reason
    ).toBe('not-a-slot');
    journal.close();
  });

  it('only the paid session may adjudicate, and only after its own verdict', async () => {
    const { dir, journal, paid } = await setupPaid();
    const text = JSON.stringify({
      packet: adjudicationTag(paid),
      adjudications: [{ slot: 'F1', finding: 0, ruling: 'false-positive', reason: 'checked' }],
    });
    submit(dir, { kind: 'adjudication', packetId: paid.id, session: 'paid-session-1', text });
    expect(ingestInbox(journal, dir)[0].reason).toMatch(/no accepted verdict/);
    submit(dir, paidSubmission(paid));
    ingestInbox(journal, dir);
    submit(dir, { kind: 'adjudication', packetId: paid.id, session: 'impostor', text });
    expect(ingestInbox(journal, dir)[0].reason).toMatch(/only the paid reviewer session/);
    journal.close();
  });

  it('an import must bring the receipt body, the same candidate, a matching cost class and checks that quote this packet', async () => {
    const { dir, journal, paid } = await setupPaid();
    const receiptBody = `rvq-key: x\nPEWORK-1 candidate ${paid.candidate}: PASS by an earlier independent reviewer`;
    const anchors = paid.chunks
      .join('')
      .split('\n')
      .filter((l) => l.startsWith('+') && l.length > 30)
      .slice(0, 3)
      .map((l) => l.slice(1));
    const base = {
      kind: 'import',
      packetId: paid.id,
      receipt: 'PEMSG-1189',
      receiptBody,
      receiptDigest: sha256(receiptBody),
      candidate: paid.candidate,
      session: 'earlier-paid',
      model: 'claude-sonnet-5-5',
      provider: 'anthropic',
      route: 'anthropic/claude-sonnet-5-5',
      costClass: 'paid',
      verdict: 'PASS',
      checks: anchors.map((anchor, i) => ({ claim: `c${i}`, anchor })),
    };
    const tries = [
      [{ receipt: 'not-a-receipt' }, /King receipt/],
      [{ receiptDigest: 'short' }, /receiptDigest/],
      [{ receiptDigest: 'a'.repeat(64) }, /not the sha256 of the receipt body/],
      [{ receiptBody: undefined }, /receipt body/],
      [{ candidate: sha(5) }, /different candidate/],
      [
        { receiptBody: 'PEWORK-1 only', receiptDigest: sha256('PEWORK-1 only') },
        /does not name this ticket and candidate/,
      ],
      [{ costClass: 'free' }, /cost class/],
      [{ model: 'upstage/solar-mini-4-5-free' }, /looks free cannot fill the paid slot/],
      [{ checks: [] }, /does not hold up against this packet/],
      [
        { checks: anchors.map((a, i) => ({ claim: 'c', anchor: `not in this packet ${i} ${a.length}` })) },
        /does not hold up/,
      ],
      [{ verdict: 'BLOCKED' }, /only PASS or CHANGES/],
      [{ verdict: 'PASS', findings: [{ location: 'a:1', failure: 'x', severity: 'high' }] }, /does not hold up/],
      [{ verdict: 'CHANGES', findings: [] }, /does not hold up/],
      [{ verdict: 'CHANGES', findings: [null] }, /findings/],
      [{ session: 'has space' }, /malformed session/],
    ];
    for (const [change, why] of tries) {
      submit(dir, { ...base, ...change });
      expect(ingestInbox(journal, dir)[0].reason).toMatch(why);
    }
    submit(dir, base);
    expect(ingestInbox(journal, dir)[0].accepted).toBe(true);
    expect(journal.packet(paid.id).provenance).toMatchObject({
      imported: true,
      receipt: 'PEMSG-1189',
      receiptDigest: sha256(receiptBody),
      costClass: 'paid',
    });
    // the same receipt cannot fill a second slot
    const free = slotPacket(1, 'F1');
    submit(dir, {
      ...base,
      packetId: free.id,
      costClass: 'free',
      model: 'vendor-a/model-a:free',
      route: 'kilo/vendor-a/model-a:free',
      provider: 'kilo',
    });
    expect(ingestInbox(journal, dir)[0].reason).toMatch(/already fills a slot/);
    journal.close();
  });

  it('an imported free review needs a free-looking route, quotes the packet, and cannot fill a truncated packet', async () => {
    const { dir, journal, free } = await setupPaid();
    const anchors = free.chunks
      .join('')
      .split('\n')
      .filter((l) => l.startsWith('+') && l.length > 30)
      .slice(0, 3)
      .map((l) => l.slice(1));
    const body = `PEWORK-1 ${free.candidate} review`;
    const base = {
      kind: 'import',
      packetId: free.id,
      receipt: 'PEMSG-1190',
      receiptBody: body,
      receiptDigest: sha256(body),
      candidate: free.candidate,
      session: 'earlier-free',
      model: 'vendor-a/model-a:free',
      provider: 'kilo',
      route: 'kilo/vendor-a/model-a',
      costClass: 'free',
      verdict: 'PASS',
      checks: anchors.map((anchor, i) => ({ claim: `c${i}`, anchor })),
    };
    submit(dir, base);
    expect(ingestInbox(journal, dir)[0].reason).toMatch(/route that looks free/);
    submit(dir, { ...base, route: 'kilo/vendor-a/model-a:free' });
    expect(ingestInbox(journal, dir)[0].accepted).toBe(true);
    const imported = journal.packet(free.id);
    expect(imported.verdict).toMatchObject({ truncated: false, digest: free.digest });
    // the same review cannot be imported into a packet whose material was cut: no verdict may be a PASS there
    const cut = slotPacket(1, 'F2', { bounded: true });
    expect(cut.truncated).toBe(true);
    const cutBody = `PEWORK-1 ${cut.candidate} review of a cut packet`;
    journal.enqueue(cut, { priority: 5 });
    savePacket(dir, cut);
    submit(dir, {
      ...base,
      packetId: cut.id,
      receipt: 'PEMSG-1191',
      receiptBody: cutBody,
      receiptDigest: sha256(cutBody),
      session: 'earlier-free-2',
      route: 'kilo/vendor-b/model-b:free',
      model: 'vendor-b/model-b:free',
    });
    expect(ingestInbox(journal, dir)[0].reason).toMatch(/truncated packet cannot be imported/);
    journal.close();
  });

  it('refuses files that are not JSON or have an unknown kind, and leaves a trace for each', async () => {
    const { dir, journal } = await setupPaid();
    const folder = join(dir, 'inbox');
    mkdirSync(folder, { recursive: true });
    expect(() => submit(dir, { kind: 'bogus', packetId: 'x' })).toThrow(/kind must be one of/);
    expect(() => submit(dir, { kind: 'import', packetId: '../x' })).toThrow(/64-hex/);
    writeFileSync(join(folder, `${'a'.repeat(64)}.bogus.json`), JSON.stringify({ kind: 'bogus', packetId: 'x' }));
    writeFileSync(join(folder, 'junk.json'), '{not json');
    const outcomes = ingestInbox(journal, dir);
    expect(outcomes.map((o) => o.accepted)).toEqual([false, false]);
    expect(outcomes.some((o) => /kind must be one of/.test(o.reason))).toBe(true);
    expect(outcomes.some((o) => o.reason === 'not JSON')).toBe(true);
    expect(readdirSync(join(folder, 'rejected')).filter((f) => f.endsWith('.why.json'))).toHaveLength(2);
    journal.close();
  });
});

describe('controller with slots', () => {
  it('runs the four free slots of one ticket at the same time, with distinct sessions, and records the interval of each', async () => {
    const dir = freshDir();
    const { journal } = ENV(dir);
    const live = new Set();
    let peak = 0;
    const summary = await runController({
      journal,
      dir,
      routes: ['a', 'b', 'c', 'd'].map((m) => route(m, `vendor-${m}/model-${m}:free`)),
      concurrency: 4,
      growAfter: 1000,
      reviewChunk: async ({ packet, prompt, route: r }) => {
        live.add(packet.id);
        peak = Math.max(peak, live.size);
        await new Promise((resolve) => setTimeout(resolve, 30));
        live.delete(packet.id);
        return ok(passText(prompt), `kilo/${r.model}`);
      },
    });
    expect(peak).toBe(4);
    expect(summary.accepted).toBe(4);
    expect(summary.queued).toBe(1); // the paid slot is never claimed by the free controller
    const slots = [...journal.packets().values()].filter((p) => p.lane === 'free');
    expect(new Set(slots.map((p) => p.provenance.session)).size).toBe(4);
    expect(new Set(slots.map((p) => p.route)).size).toBe(4); // diverse models while distinct ones exist
    expect(slots.every((p) => p.startedAt && p.endedAt && p.endedAt >= p.startedAt)).toBe(true);
    const { withinTicket } = overlaps(gate(journal));
    expect(withinTicket.length).toBeGreaterThanOrEqual(6);
    expect(journal.packet(SLOTS.map((s) => slotPacket(1, s)).at(4).id).status).toBe('QUEUED');
    journal.close();
  });

  it('keeps the four slots of a ticket on four different models even when other packets are interleaved', async () => {
    const dir = freshDir();
    const journal = new ReviewJournal({ dir, agent: 'ctl', host: 'h', pidAlive: () => true }).open();
    let extra = 900;
    for (const slot of FREE_SLOTS) {
      const p = slotPacket(1, slot);
      savePacket(dir, p);
      journal.enqueue(p, { priority: 5 });
      extra += 1;
      const plain = buildPacket({
        code: `PEWORK-${extra}`,
        attempt: 1,
        candidate: sha(extra),
        material: MATERIAL(extra),
        authors: ['claude-sonnet-5-5'],
      });
      savePacket(dir, plain);
      journal.enqueue(plain, { priority: 5 });
    }
    await runController({
      journal,
      dir,
      routes: ['a', 'b', 'c', 'd'].map((m) => route(m, `vendor-${m}/model-${m}:free`)),
      concurrency: 1,
      growAfter: 1000,
      reviewChunk: async ({ prompt, route: r }) => ok(passText(prompt), `kilo/${r.model}`),
    });
    const slots = [...journal.packets().values()].filter((p) => p.slot);
    expect(slots).toHaveLength(4);
    expect(new Set(slots.map((p) => p.route)).size).toBe(4);
    journal.close();
  });

  it('falls back to a shared model only when no other usable model remains, and still keeps four sessions', async () => {
    const dir = freshDir();
    const { journal } = ENV(dir);
    await runFree(journal, dir, { models: ['only'] });
    const slots = [...journal.packets().values()].filter((p) => p.lane === 'free');
    expect(new Set(slots.map((p) => p.route)).size).toBe(1);
    expect(new Set(slots.map((p) => p.provenance.session)).size).toBe(4);
    journal.close();
  });

  it('two tickets run at the same time across tickets', async () => {
    const dir = freshDir();
    const journal = new ReviewJournal({ dir, agent: 'ctl', host: 'h', pidAlive: () => true }).open();
    for (const n of [1, 2]) {
      for (const slot of FREE_SLOTS) {
        const p = slotPacket(n, slot);
        savePacket(dir, p);
        journal.enqueue(p, { priority: 5 });
      }
    }
    await runController({
      journal,
      dir,
      routes: ['a', 'b'].map((m) => route(m, `vendor-${m}/model-${m}:free`)),
      concurrency: 8,
      growAfter: 1000,
      reviewChunk: async ({ prompt, route: r }) => {
        await new Promise((resolve) => setTimeout(resolve, 25));
        return ok(passText(prompt), `kilo/${r.model}`);
      },
    });
    const { acrossTickets } = overlaps(gate(journal));
    expect(acrossTickets.length).toBeGreaterThan(0);
    journal.close();
  });

  it('an inbox paid verdict that arrives while the free slots run is ingested in the same run', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    let submitted = false;
    const summary = await runController({
      journal,
      dir,
      routes: ['a', 'b', 'c', 'd'].map((m) => route(m, `vendor-${m}/model-${m}:free`)),
      concurrency: 2,
      growAfter: 1000,
      reviewChunk: async ({ prompt, route: r }) => {
        if (!submitted) {
          submitted = true;
          submit(dir, paidSubmission(packets[4]));
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
        return ok(passText(prompt), `kilo/${r.model}`);
      },
    });
    expect(summary.inbox.some((o) => o.accepted && o.slot === 'P1')).toBe(true);
    expect(gate(journal)[0].eligible).toBe(true);
    journal.close();
  });

  it('survives a restart: a published slot is not run again and a new journal sees the same slot table', async () => {
    const dir = freshDir();
    const first = ENV(dir);
    await runFree(first.journal, dir);
    first.journal.close();
    const journal = new ReviewJournal({ dir, agent: 'ctl2', host: 'h', pidAlive: () => true }).open();
    let calls = 0;
    await runController({
      journal,
      dir,
      routes: [route('a')],
      concurrency: 4,
      growAfter: 1000,
      reviewChunk: async ({ prompt }) => {
        calls += 1;
        return ok(passText(prompt));
      },
    });
    expect(calls).toBe(0);
    expect(gate(journal)[0].free.qualifying).toBe(4);
    journal.close();
  });
});

describe('receipts and briefs', () => {
  it('a slot receipt names slot, session, cost class and interval; the paid one says it is paid', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    await runFree(journal, dir);
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const table = journal.packets();
    const free = buildReceipt([...table.values()].find((p) => p.slot === 'F3'));
    expect(free.subject).toMatch(/PEWORK-1 F3 PASS g1/);
    const body = JSON.parse(free.body.split('\n')[1]);
    expect(body).toMatchObject({ slot: 'F3', costClass: 'free' });
    expect(body.session).toBeTruthy();
    expect(body.startedAt).toBeLessThanOrEqual(body.endedAt);
    const paid = JSON.parse(buildReceipt(table.get(packets[4].id)).body.split('\n')[1]);
    expect(paid).toMatchObject({ slot: 'P1', costClass: 'paid', session: 'paid-session-1' });
    expect(paid.cost).toMatch(/paid reviewer route/);
    journal.close();
  });

  it('the adjudication brief lists every free finding and parseAdjudicationAnswer accepts only the tagged, unambiguous answer', () => {
    const p1 = slotPacket(1, 'P1');
    const brief = renderAdjudicationBrief(p1, [
      { slot: 'F2', finding: 0, severity: 'high', location: 'a:1', failure: 'NaN slips' },
    ]);
    expect(brief).toContain('F2#0');
    const good = JSON.stringify({
      packet: adjudicationTag(p1),
      adjudications: [{ slot: 'F2', finding: 0, ruling: 'confirmed', reason: 'ran it' }],
    });
    expect(parseAdjudicationAnswer(good, p1).accepted).toBe(true);
    expect(parseAdjudicationAnswer(good.replace(adjudicationTag(p1), 'e'.repeat(16)), p1).accepted).toBe(false);
    expect(parseAdjudicationAnswer(`${good}\n${good.replace('confirmed', 'false-positive')}`, p1).reason).toBe(
      'ambiguous-answers'
    );
    expect(
      parseAdjudicationAnswer(
        JSON.stringify({
          packet: adjudicationTag(p1),
          adjudications: [{ slot: 'F9', finding: 0, ruling: 'confirmed', reason: 'x' }],
        }),
        p1
      ).accepted
    ).toBe(false);
  });

  it('the paid tag cannot be replayed from a free chunk tag, and an unknown ruling is dropped', () => {
    const p1 = slotPacket(1, 'P1');
    expect(paidTag(p1)).not.toBe(chunkTag(p1, 0));
    const odd = JSON.stringify({
      packet: adjudicationTag(p1),
      adjudications: [{ slot: 'F2', finding: 0, ruling: 'maybe', reason: 'x' }],
    });
    expect(parseAdjudicationAnswer(odd, p1)).toEqual({ accepted: false, reason: 'no-valid-rulings' });
  });

  it('PAID_SLOT is separate from the free slots', () => {
    expect(FREE_SLOTS).not.toContain(PAID_SLOT);
    expect(SLOTS).toHaveLength(5);
  });
});

describe('hardening: what the independent review of the gate found', () => {
  const changesText = (prompt, severity = 'high') =>
    JSON.stringify({
      packet: tagOf(prompt),
      verdict: 'CHANGES',
      findings: [{ location: 'a:1', failure: 'NaN slips through', severity }],
    });
  const inconclusiveText = (prompt) =>
    JSON.stringify({ packet: tagOf(prompt), verdict: 'INCONCLUSIVE', scope_checked: [], checks: [], findings: [] });
  /** A ticket review that is eligible; `dissent` makes the first free reviewer find a high-severity defect. */
  const eligibleTicket = async ({ dissent = false } = {}) => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    let n = 0;
    await runFree(journal, dir, {
      text: dissent
        ? (prompt) => {
            n += 1;
            return n === 1 ? changesText(prompt) : passText(prompt);
          }
        : passText,
    });
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const list = [...ticketsOf(journal.packets()).values()][0];
    return { dir, journal, packets, list };
  };
  const asF1 = (list, change) => list.map((p) => (p.slot === 'F1' ? change(p) : p));
  const adjudicate = (dir, journal, packets, slot, ruling, finding = 0) => {
    submit(dir, {
      kind: 'adjudication',
      packetId: packets[4].id,
      session: 'paid-session-1',
      text: JSON.stringify({
        packet: adjudicationTag(packets[4]),
        adjudications: [{ slot, finding, ruling, reason: 'ran it against the code' }],
      }),
    });
    return ingestInbox(journal, dir);
  };

  it.each(['critical', 'blocker', 'major', 'P0', ' HIGH ', 'severe', '', undefined])(
    'a free finding of severity %j is material: it needs the paid reviewer, whatever the label',
    async (severity) => {
      const { journal, list } = await eligibleTicket();
      const verdict = ev(
        asF1(list, (p) => ({
          ...p,
          verdict: {
            ...p.verdict,
            verdict: 'CHANGES',
            findings: [{ location: 'a:1', failure: 'data loss', severity }],
          },
        }))
      );
      expect(verdict.eligible).toBe(false);
      expect(verdict.blockers.map((b) => b.code)).toContain('unresolved-dissent');
      journal.close();
    }
  );

  it.each(['low', ' Low '])('only a finding the reviewer itself called %j is not material', async (severity) => {
    const { journal, list } = await eligibleTicket();
    const verdict = ev(
      asF1(list, (p) => ({
        ...p,
        verdict: { ...p.verdict, verdict: 'CHANGES', findings: [{ location: 'a:1', failure: 'naming', severity }] },
      }))
    );
    expect(verdict.eligible).toBe(true);
    journal.close();
  });

  it('a PASS that carries findings, free or paid, is not an acceptance at the gate', async () => {
    const { journal, list } = await eligibleTicket();
    const finding = [{ location: 'a:1', failure: 'x', severity: 'low' }];
    const withFindings = (slot) =>
      ev(list.map((p) => (p.slot === slot ? { ...p, verdict: { ...p.verdict, findings: finding } } : p)));
    expect(withFindings('F3').slots.find((s) => s.slot === 'F3').why).toMatch(/PASS that carries findings/);
    expect(withFindings('P1').slots.find((s) => s.slot === 'P1').why).toMatch(/PASS that carries findings/);
    expect(withFindings('P1').eligible).toBe(false);
    journal.close();
  });

  it('a malformed finding or findings list never makes the gate throw: it is dissent, or no acceptance', async () => {
    const { journal, list } = await eligibleTicket();
    const change = (findings) =>
      ev(asF1(list, (p) => ({ ...p, verdict: { ...p.verdict, verdict: 'CHANGES', findings } })));
    expect(change([null]).blockers.map((b) => b.code)).toContain('unresolved-dissent');
    expect(change('not a list').slots.find((s) => s.slot === 'F1').why).toMatch(/CHANGES without a finding/);
    expect(change({}).free.qualifying).toBe(3);
    journal.close();
  });

  it('a ruling counts only for the exact verdict and the exact finding text it was given on', async () => {
    const { dir, journal, packets } = await eligibleTicket({ dissent: true });
    const dissenter = [...journal.packets().values()].find((p) => p.verdict?.verdict === 'CHANGES');
    expect(gate(journal)[0].blockers.map((b) => b.code)).toContain('unresolved-dissent');
    expect(adjudicate(dir, journal, packets, dissenter.slot, 'false-positive')[0].accepted).toBe(true);
    expect(gate(journal)[0].eligible).toBe(true);
    const list = [...ticketsOf(journal.packets()).values()][0];
    const swap = (change) => ev(list.map((p) => (p.id === dissenter.id ? change(p) : p)));
    // same index, different finding: the ruling does not carry over
    expect(
      swap((p) => ({
        ...p,
        verdict: { ...p.verdict, findings: [{ ...p.verdict.findings[0], failure: 'remote code execution' }] },
      })).blockers.map((b) => b.code)
    ).toContain('unresolved-dissent');
    // a later generation of the same slot: the ruling does not carry over
    expect(swap((p) => ({ ...p, gen: p.gen + 1 })).blockers.map((b) => b.code)).toContain('unresolved-dissent');
    journal.close();
  });

  it('re-enqueueing with changed contributors or authors voids the slots: verdicts, rulings and provenance are gone', async () => {
    const { dir, journal, packets } = await eligibleTicket({ dissent: true });
    const dissenter = [...journal.packets().values()].find((p) => p.verdict?.verdict === 'CHANGES');
    adjudicate(dir, journal, packets, dissenter.slot, 'false-positive');
    expect(journal.packet(dissenter.id).adjudications).toHaveLength(1);
    const outcomes = SLOTS.map((slot) => {
      const corrected = slotPacket(1, slot, { contributors: ['chat:implementer-1', 'chat:found-later'] });
      savePacket(dir, corrected);
      return journal.enqueue(corrected, { priority: 5 }).status;
    });
    expect(outcomes).toEqual(Array(5).fill('digest-changed'));
    const after = journal.packet(dissenter.id);
    expect(after).toMatchObject({ status: 'QUEUED', verdict: null, provenance: null, adjudications: [] });
    expect(after.contributors).toContain('chat:found-later');
    expect(gate(journal)[0].eligible).toBe(false);
    journal.close();
  });

  it('identities are compared after trimming, lowercasing and removing a chat:/session: prefix; an empty contributor list blocks', async () => {
    expect(sessionKey(' CHAT:Implementer-1 ')).toBe('implementer-1');
    expect(sessionKey('session:abc')).toBe('abc');
    const { journal, list } = await eligibleTicket();
    const paidAs = (session) =>
      ev(list.map((p) => (p.slot === 'P1' ? { ...p, provenance: { ...p.provenance, session } } : p)));
    for (const alias of ['CHAT:IMPLEMENTER-1 ', 'implementer-1', 'Session:Implementer-1'])
      expect(paidAs(alias).slots.find((s) => s.slot === 'P1').why).toMatch(/recorded contributor/);
    const free = ev(
      asF1(list, (p) => ({ ...p, provenance: { ...p.provenance, session: 'CHAT:implementer-1' } }))
    ).slots.find((s) => s.slot === 'F1');
    expect(free.why).toMatch(/recorded contributor/);
    const none = ev(list.map((p) => ({ ...p, contributors: [] })));
    expect(none.eligible).toBe(false);
    expect(none.slots[0].why).toMatch(/no contributor sessions recorded/);
    journal.close();
  });

  it('the paid slot cannot be filled by a model that looks free, by submission or at the gate', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    await runFree(journal, dir);
    submit(dir, paidSubmission(packets[4], { provider: 'openrouter', model: 'upstage/solar-mini-4-5-free' }));
    expect(ingestInbox(journal, dir)[0].reason).toMatch(/looks free cannot fill the paid slot/);
    submit(dir, paidSubmission(packets[4]));
    ingestInbox(journal, dir);
    const list = [...ticketsOf(journal.packets()).values()][0];
    const posing = ev(
      list.map((p) => (p.slot === 'P1' ? { ...p, provenance: { ...p.provenance, model: 'vendor/x:free' } } : p))
    );
    expect(posing.slots.find((s) => s.slot === 'P1').why).toMatch(/looks free/);
    expect(posing.eligible).toBe(false);
    journal.close();
  });

  it('a paid answer that is not an acceptance does not use up the paid slot', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    submit(dir, paidSubmission(packets[4], { text: paidAnswer(packets[4], { verdict: 'INCONCLUSIVE' }) }));
    expect(ingestInbox(journal, dir)[0].reason).toMatch(/does not fill the slot/);
    expect(journal.packet(packets[4].id).status).toBe('QUEUED');
    submit(dir, paidSubmission(packets[4]));
    expect(ingestInbox(journal, dir)[0].accepted).toBe(true);
    journal.close();
  });

  it('an interval in the future, or longer than a day, is refused for the paid slot', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    const now = Date.now();
    submit(dir, paidSubmission(packets[4], { startedAt: now + 3_600_000, endedAt: now + 3_700_000 }));
    expect(ingestInbox(journal, dir)[0].reason).toMatch(/in the future/);
    submit(dir, paidSubmission(packets[4], { startedAt: now - 3 * 86_400_000, endedAt: now - 1000 }));
    expect(ingestInbox(journal, dir)[0].reason).toMatch(/longer than a day/);
    journal.close();
  });

  it('a free slot that answers BLOCKED or INCONCLUSIVE is re-run a bounded number of times, then stays for the operator to retry', async () => {
    const once = freshDir();
    const a = ENV(once);
    let n = 0;
    const summary = await runFree(a.journal, once, {
      text: (prompt) => {
        n += 1;
        return n === 1 ? inconclusiveText(prompt) : passText(prompt);
      },
    });
    expect(summary.voided).toBe(1);
    const free = [...a.journal.packets().values()].filter((p) => p.lane === 'free');
    expect(free.every((p) => p.status === 'ACCEPTED' && p.verdict.verdict === 'PASS')).toBe(true);
    expect(free.filter((p) => p.voids === 1)).toHaveLength(1);
    a.journal.close();

    const always = freshDir();
    const b = ENV(always);
    await runFree(b.journal, always, { text: inconclusiveText });
    const stuck = [...b.journal.packets().values()].filter((p) => p.lane === 'free');
    expect(stuck.every((p) => p.status === 'ACCEPTED' && p.verdict.verdict === 'INCONCLUSIVE')).toBe(true);
    expect(stuck.every((p) => p.voids === MAX_AUTO_VOIDS)).toBe(true);
    // the operator can retry it (a new generation); an acceptance is never voided
    expect(b.journal.voidVerdict(stuck[0].id, 'operator retry')).toMatchObject({ accepted: true });
    expect(b.journal.packet(stuck[0].id)).toMatchObject({ status: 'QUEUED', verdict: null });
    expect(a.journal.voidVerdict(free[0].id)).toMatchObject({ accepted: false });
    b.journal.close();
  });

  it('an import is checked like a live review: a contributor session does not qualify even when imported', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    const f1 = packets[0];
    const anchors = f1.chunks
      .join('')
      .split('\n')
      .filter((l) => l.startsWith('+') && l.length > 30)
      .slice(0, 3)
      .map((l) => l.slice(1));
    const body = `PEWORK-1 ${f1.candidate} earlier review`;
    submit(dir, {
      kind: 'import',
      packetId: f1.id,
      receipt: 'PEMSG-1186',
      receiptBody: body,
      receiptDigest: sha256(body),
      candidate: f1.candidate,
      session: 'chat:implementer-1',
      model: 'vendor-a/model-a:free',
      provider: 'kilo',
      route: 'kilo/vendor-a/model-a:free',
      costClass: 'free',
      verdict: 'PASS',
      checks: anchors.map((anchor, i) => ({ claim: `c${i}`, anchor })),
    });
    expect(ingestInbox(journal, dir)[0].accepted).toBe(true);
    const list = [...ticketsOf(journal.packets()).values()][0];
    expect(ev(list).slots.find((s) => s.slot === 'F1')).toMatchObject({ qualifies: false });
    expect(ev(list).slots.find((s) => s.slot === 'F1').why).toMatch(/recorded contributor/);
    journal.close();
  });

  it('an adjudication needs its own tag: the paid verdict tag cannot be replayed as rulings', async () => {
    const { dir, journal, packets } = await eligibleTicket({ dissent: true });
    const dissenter = [...journal.packets().values()].find((p) => p.verdict?.verdict === 'CHANGES');
    submit(dir, {
      kind: 'adjudication',
      packetId: packets[4].id,
      session: 'paid-session-1',
      text: JSON.stringify({
        packet: paidTag(packets[4]),
        adjudications: [{ slot: dissenter.slot, finding: 0, ruling: 'false-positive', reason: 'x' }],
      }),
    });
    expect(ingestInbox(journal, dir)[0].reason).toBe('no-tagged-adjudication');
    expect(adjudicationTag(packets[4])).not.toBe(paidTag(packets[4]));
    journal.close();
  });

  it('a paid verdict and its adjudication dropped together are ingested in the right order, whatever the file names sort as', async () => {
    const dir = freshDir();
    const { journal, packets } = ENV(dir);
    let n = 0;
    await runFree(journal, dir, {
      text: (prompt) => {
        n += 1;
        return n === 1 ? changesText(prompt) : passText(prompt);
      },
    });
    const dissenter = [...journal.packets().values()].find((p) => p.verdict?.verdict === 'CHANGES');
    submit(dir, {
      kind: 'adjudication',
      packetId: packets[4].id,
      session: 'paid-session-1',
      text: JSON.stringify({
        packet: adjudicationTag(packets[4]),
        adjudications: [{ slot: dissenter.slot, finding: 0, ruling: 'false-positive', reason: 'checked' }],
      }),
    });
    submit(dir, paidSubmission(packets[4]));
    const outcomes = ingestInbox(journal, dir);
    expect(outcomes.map((o) => o.accepted)).toEqual([true, true]);
    expect(gate(journal)[0].eligible).toBe(true);
    journal.close();
  });

  it('a ruling for an unknown ruling word or a finding that does not exist is refused by the journal', async () => {
    const { journal, packets } = await eligibleTicket({ dissent: true });
    const dissenter = [...journal.packets().values()].find((p) => p.verdict?.verdict === 'CHANGES');
    const rule = (extra) =>
      journal.recordAdjudication(dissenter.id, {
        finding: 0,
        ruling: 'false-positive',
        reason: 'x',
        by: 's',
        ...extra,
      });
    expect(rule({ ruling: 'flase-positive' })).toEqual({ accepted: false, reason: 'invalid-ruling' });
    expect(rule({ finding: 7 })).toEqual({ accepted: false, reason: 'no-such-finding' });
    expect(rule({ finding: -1 })).toEqual({ accepted: false, reason: 'invalid-ruling' });
    expect(rule({})).toEqual({ accepted: true });
    expect(packets).toHaveLength(5);
    journal.close();
  });

  it("without the board's candidate nothing is eligible; with it only that candidate is; the default gate is code-review", async () => {
    const { journal } = await eligibleTicket();
    const blind = evaluateAll(journal.packets());
    expect(blind[0].eligible).toBe(false);
    expect(blind[0].blockers.map((b) => b.code)).toEqual(['candidate-unchecked']);
    expect(gate(journal)[0].eligible).toBe(true);
    expect(
      evaluateAll(journal.packets(), new Map([['PEWORK-1', { candidate: sha(1), attempt: 2 }]]))[0].blockers
    ).toEqual([expect.objectContaining({ code: 'stale-attempt' })]);
    expect(gate(journal, { purpose: 'evidence-check' })).toEqual([]);
    journal.close();
  });

  it('a stale spec re-run does not undo a newer candidate, and one unmovable file does not stop the inbox', async () => {
    const dir = freshDir();
    const journal = new ReviewJournal({ dir, agent: 'ctl', host: 'h', pidAlive: () => true }).open();
    const enqueueAll = (candidate) =>
      SLOTS.map((slot) => {
        const p = slotPacket(1, slot, { candidate });
        savePacket(dir, p);
        return journal.enqueue(p, { priority: 5 }).status;
      });
    expect(enqueueAll(sha(1))).toEqual(Array(5).fill('queued'));
    expect(enqueueAll(sha(2))).toEqual(Array(5).fill('queued'));
    expect(enqueueAll(sha(1))).toEqual(Array(5).fill('superseded'));
    const live = [...journal.packets().values()].filter((p) => p.status !== 'SUPERSEDED');
    expect(live).toHaveLength(5);
    expect(new Set(live.map((p) => p.candidate))).toEqual(new Set([sha(2)]));

    // inbox/rejected is a regular file: the refusal cannot be filed, and that is reported, not thrown
    mkdirSync(join(dir, 'inbox'), { recursive: true });
    writeFileSync(join(dir, 'inbox', 'rejected'), 'in the way');
    writeFileSync(join(dir, 'inbox', 'junk.json'), '{not json');
    const outcomes = ingestInbox(journal, dir);
    expect(outcomes).toHaveLength(1);
    expect(outcomes[0]).toMatchObject({ accepted: false, retained: true });
    journal.close();
  });

  it('only a route that ends in :free or -free looks free', () => {
    for (const route of ['kilo/vendor/model:free', 'v/model-free', ' kilo/x:FREE '])
      expect(looksFree(route)).toBe(true);
    for (const route of ['x/sugar-free-pro', 'kilo/v/model:free-plus', 'anthropic/claude', '', null, undefined])
      expect(looksFree(route)).toBe(false);
  });

  it('who wrote and who contributed are part of the packet: a ticket review without a contributor is refused, and a correction is a new digest', () => {
    expect(() =>
      buildPacket({
        code: 'PEWORK-7',
        attempt: 1,
        candidate: sha(7),
        material: MATERIAL(7),
        authors: ['claude-sonnet-5-5'],
        slot: 'F1',
      })
    ).toThrow(/needs the contributor sessions/);
    const base = slotPacket(7, 'F1');
    expect(slotPacket(7, 'F1', { contributors: ['chat:implementer-1', 'chat:x'] }).digest).not.toBe(base.digest);
    expect(slotPacket(7, 'F1', { authors: ['claude-sonnet-5-5', 'openai/gpt-5'] }).digest).not.toBe(base.digest);
    expect(digestOf(base)).toBe(base.digest);
  });
});
