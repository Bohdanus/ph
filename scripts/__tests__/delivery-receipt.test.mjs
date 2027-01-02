import { describe, expect, it, vi } from 'vitest';

import {
  collectRuns,
  createGit,
  gitAncestry,
  main,
  observeLocal,
  observeRemote,
  parseArgs,
  tableAncestry,
  UsageError,
} from '../delivery-receipt.mjs';
import {
  buildDeliveryReceipt,
  buildPrimaryDeliveryReport,
  DELIVERY_RECEIPT_SCHEMA,
  isFullSha,
  oneLineReason,
  PRIMARY_DELIVERY_REPORT_SCHEMA,
  renderDeliveryReceipt,
} from '../lib/delivery-receipt.mjs';
import { ROLE_POLICY } from '../lib/repository-roles.mjs';

const sha = (n) => n.toString(16).padStart(40, '0');
const A = sha(1); // the history: A <- B <- C <- D (the candidate is C), and E branches off B
const B = sha(2);
const C = sha(3);
const D = sha(4);
const E = sha(5);
const PARENTS = { [A]: [], [B]: [A], [C]: [B], [D]: [C], [E]: [B] };

/** Ancestry over the toy history; any commit it has never heard of is "cannot be determined" (null). */
const isAncestor = (ancestor, descendant) => {
  if (!(ancestor in PARENTS) || !(descendant in PARENTS)) return null;
  const seen = new Set();
  const walk = (node) => {
    if (node === ancestor) return true;
    if (seen.has(node)) return false;
    seen.add(node);
    return PARENTS[node].some(walk);
  };
  return walk(descendant);
};

const at = '2026-12-14T17:00:00.000Z';
const seen = (revision, extra = {}) => ({ sha: revision, at, ...extra });
const receipt = (overrides = {}) =>
  buildDeliveryReceipt({
    ticket: 'PEWORK-9',
    attempt: 1,
    candidate: C,
    observed: { local: seen(C), origin: seen(C), mirror: seen(C) },
    isAncestor,
    now: at,
    ...overrides,
  });
const run = (id, headSha, jobs, extra = {}) => ({
  id,
  attempt: 1,
  workflow: '.github/workflows/ci.yml',
  event: 'push',
  headSha,
  status: 'completed',
  conclusion: 'success',
  jobs: jobs.map(([name, conclusion = 'success', status = 'completed']) => ({ name, conclusion, status })),
  ...extra,
});
const ci = (runs, required = ['CI checks'], extra = {}) => ({ access: 'direct', required, runs, ...extra });
const missingFor = (r, obligation) => r.missing.find((item) => item.obligation === obligation);

describe('PEWORK-2243 dormant primary delivery report', () => {
  const policy = { ...ROLE_POLICY, mode: 'single-primary' };
  // Deliberately swap the conventional names. Only the repository identity assigns the role.
  const remote = (name, identity) => {
    const url = `https://${identity}.git`;
    return { name, fetchUrls: [url], pushUrls: [url] };
  };
  const primary = remote('mirror', policy.primary);
  const release = remote('origin', policy.release);
  const observation = (identity, { name }, revision, extra = {}) =>
    seen(revision, { repositoryIdentity: identity, remote: name, ...extra });
  const dev = (revision, extra) => observation(policy.primary, primary, revision, extra);
  const released = (revision, extra) => observation(policy.release, release, revision, extra);
  const report = (observed, overrides) =>
    buildPrimaryDeliveryReport({
      policy,
      remotes: [release, primary],
      ticket: 'PEWORK-2243',
      attempt: 1,
      candidate: C,
      isAncestor,
      now: at,
      observed,
      ...overrides,
    });

  it('keeps the existing report schema and both legacy publisher obligations', () => {
    const value = receipt({ observed: { local: seen(C), origin: seen(C), mirror: seen(B) } });
    expect(value).toMatchObject({
      schema: 'delivery-receipt/1',
      delivery: { status: 'origin-only' },
      reportOnly: true,
    });
    expect(value.missing.map(({ obligation }) => obligation)).toEqual(['mirror']);
    expect(() => report({ primary: dev(C) }, { policy: ROLE_POLICY })).toThrow(/legacy mode/);
  });

  it.each([
    ['lagging', released(B)],
    ['absent', null],
    ['unavailable', released(C, { visibility: 'unavailable' })],
  ])('reports primary containment independently of a %s release endpoint', (_, releaseObservation) => {
    const value = report({ primary: dev(D), release: releaseObservation });
    expect(value).toMatchObject({
      schema: PRIMARY_DELIVERY_REPORT_SCHEMA,
      reportOnly: true,
      roles: { version: 1, mode: 'single-primary', primary: policy.primary, release: policy.release },
      delivery: { status: 'primary-contained', unknown: [] },
      proof: 'no-required-result-named',
      missing: [],
    });
    expect(value.endpoints.primary.state).toBe('contains-candidate');
    expect(renderDeliveryReceipt(value)).toMatch(/release\s+\S+/);
    expect(renderDeliveryReceipt(value)).not.toMatch(/missing release|publish to the mirror/);
  });

  it('can report a primary-only configured repository', () => {
    const value = report({ primary: dev(C), release: released(C) }, { remotes: [primary] });
    expect(value.delivery.status).toBe('primary-contained');
    expect(value.endpoints.release.state).toBe('unverified');
    expect(value.missing).toEqual([]);
  });

  it.each([
    ['lagging', dev(B), 'primary-not-contained'],
    ['diverged', dev(E), 'primary-not-contained'],
    ['absent', null, 'primary-unverified'],
    ['different repository', released(C), 'primary-unverified'],
    ['different remote', dev(C, { remote: release.name }), 'primary-unverified'],
    ['held', dev(C, { status: 'held' }), 'primary-unverified'],
    ['unknown ancestry', dev(sha(999)), 'primary-unverified'],
  ])('cannot promote a release or local hit while the primary is %s', (_, primaryObservation, status) => {
    const value = report({ local: seen(C), primary: primaryObservation, release: released(C) });
    expect(value.delivery.status).toBe(status);
    expect(value.proof).toBe('incomplete');
    expect(value.missing.map(({ obligation }) => obligation)).toEqual(['primary']);
  });

  it('refuses ambiguous role resolution instead of trusting a matching SHA', () => {
    expect(() => report({ primary: dev(C) }, { remotes: [primary, { ...primary, name: 'another' }] })).toThrow(
      /more than one remote/
    );
  });

  it('reports named CI separately from primary containment', () => {
    const observed = { primary: dev(C) };
    const stale = report(observed, { ci: ci([run(1, B, [['CI checks', 'success']])]) });
    expect(stale.delivery.status).toBe('primary-contained');
    expect(stale.proof).toBe('incomplete');
    expect(stale.missing.map(({ obligation }) => obligation)).toEqual(['CI checks']);
    const current = report(observed, { ci: ci([run(2, C, [['CI checks', 'success']])]) });
    expect(current).toMatchObject({ proof: 'observed-and-ci-passed', reportOnly: true, missing: [] });
  });
});

describe('endpoints: where the candidate actually is', () => {
  it('each endpoint exactly at the candidate is delivered', () => {
    const r = receipt();
    expect(r.schema).toBe(DELIVERY_RECEIPT_SCHEMA);
    expect(Object.values(r.endpoints).map((e) => e.state)).toEqual(['at-candidate', 'at-candidate', 'at-candidate']);
    expect(r.delivery).toEqual({ status: 'delivered', unknown: [] });
    expect(r.endpoints.origin).toMatchObject({ sha: C, at });
  });

  it('a local-only candidate is not delivered: origin and mirror are behind it, and the publisher is named', () => {
    const r = receipt({ observed: { local: seen(C), origin: seen(B), mirror: seen(B) } });
    expect(r.delivery.status).toBe('local-only');
    expect(r.endpoints.origin).toMatchObject({ state: 'behind', sha: B });
    expect(missingFor(r, 'origin').next).toMatch(/sole publisher/);
    expect(missingFor(r, 'mirror').next).toMatch(/sole publisher/);
    expect(r.proof).toBe('incomplete');
  });

  it('an origin-only sighting is not delivery: the mirror is still missing it', () => {
    const r = receipt({ observed: { local: seen(C), origin: seen(C), mirror: seen(B) } });
    expect(r.delivery.status).toBe('origin-only');
    expect(missingFor(r, 'mirror')).toMatchObject({ state: 'behind' });
    expect(missingFor(r, 'origin')).toBeUndefined();
  });

  it('a mirror-only sighting is not delivery either, and a diverged origin is reported as such', () => {
    const r = receipt({ observed: { local: seen(C), origin: seen(E), mirror: seen(C) } });
    expect(r.delivery.status).toBe('mirror-only');
    expect(r.endpoints.origin).toMatchObject({ state: 'diverged', sha: E });
    expect(missingFor(r, 'origin').state).toBe('diverged');
  });

  it('nothing anywhere is not delivered', () => {
    const r = receipt({ observed: { local: seen(B), origin: seen(B), mirror: seen(B) } });
    expect(r.delivery.status).toBe('not-delivered');
  });

  it('a legitimately superseding fast-forward still delivers, and is reported as a different tip that contains the candidate', () => {
    const r = receipt({ observed: { local: seen(D), origin: seen(D), mirror: seen(D) } });
    expect(r.delivery.status).toBe('delivered');
    expect(r.endpoints.origin.state).toBe('contains-candidate');
    expect(r.endpoints.origin.state).not.toBe('at-candidate');
    expect(r.endpoints.origin.reason).toMatch(/different tip that contains/);
  });

  it('a candidate is never delivered by an endpoint that merely shares an ancestor with it', () => {
    const r = receipt({ observed: { local: seen(C), origin: seen(E), mirror: seen(E) } });
    expect(r.delivery.status).toBe('local-only');
    expect(r.proof).toBe('incomplete');
  });
});

describe('endpoints: what cannot be established is unverified, never a pass and never a failure', () => {
  it('an endpoint nobody observed makes delivery unverified and says which', () => {
    const r = receipt({ observed: { local: seen(C), origin: seen(C), mirror: null } });
    expect(r.endpoints.mirror).toMatchObject({ state: 'not-observed' });
    expect(r.delivery).toEqual({ status: 'unverified', unknown: ['mirror'] });
    expect(r.proof).toBe('incomplete');
  });

  it('an endpoint that is not visible (private) is its own state, separate from absent', () => {
    const r = receipt({ observed: { local: seen(C), origin: { at, visibility: 'unavailable' }, mirror: seen(C) } });
    expect(r.endpoints.origin.state).toBe('unverified-private');
    expect(r.delivery).toEqual({ status: 'unverified', unknown: ['origin'] });
  });

  it('an attributable restricted-origin receipt counts as the observation and is marked as such', () => {
    const receiptRef = { id: 'PEMSG-1', by: 'agent-x' };
    const r = receipt({
      observed: {
        local: seen(C),
        origin: seen(C, { source: 'restricted-receipt', receipt: receiptRef }),
        mirror: seen(C),
      },
    });
    expect(r.delivery.status).toBe('delivered');
    expect(r.endpoints.origin).toMatchObject({ source: 'restricted-receipt', receipt: receiptRef });
    expect(renderDeliveryReceipt(r)).toContain('[restricted-receipt]');
  });

  it.each(['held', 'partial'])('an endpoint that reported a %s update is not counted as reached', (status) => {
    const r = receipt({ observed: { local: seen(C), origin: seen(C, { status }), mirror: seen(C) } });
    expect(r.endpoints.origin.state).toBe(status);
    expect(r.delivery).toEqual({ status: 'unverified', unknown: ['origin'] });
  });

  it('ancestry that cannot be determined (an object this observer does not have) is unverified, not behind', () => {
    const unknown = sha(0xfff);
    const r = receipt({ observed: { local: seen(C), origin: seen(unknown), mirror: seen(C) } });
    expect(r.endpoints.origin.state).toBe('unverified');
    expect(r.endpoints.origin.reason).toMatch(/ancestry/);
    expect(r.delivery.status).toBe('unverified');
  });

  it('a throwing or non-boolean ancestry answer is "cannot be determined"', () => {
    for (const bad of [
      () => {
        throw new Error('git exploded');
      },
      () => 'yes',
      () => undefined,
    ]) {
      const r = receipt({ isAncestor: bad, observed: { local: seen(C), origin: seen(D), mirror: seen(C) } });
      expect(r.endpoints.origin.state).toBe('unverified');
    }
  });

  it.each([
    ['a short sha', C.slice(0, 12)],
    ['an upper-case sha', 'A'.repeat(40)],
    ['an empty string', ''],
    ['null', null],
    ['a number', 3],
  ])('%s is not an exact full SHA and proves nothing', (_label, bad) => {
    const r = receipt({ observed: { local: seen(C), origin: seen(bad), mirror: seen(C) } });
    expect(r.endpoints.origin.state).toBe('unverified');
    expect(r.delivery.status).toBe('unverified');
  });

  it('a revision that is not an exact full SHA is unverified even when the ancestry function would answer for it', () => {
    // git resolves abbreviated names, so an answering ancestry function must not be allowed to vouch for one
    const everything = () => true;
    const r = receipt({
      isAncestor: everything,
      observed: { local: seen(C), origin: seen(C.slice(0, 12)), mirror: seen(C) },
    });
    expect(r.endpoints.origin).toMatchObject({ state: 'unverified', reason: expect.stringMatching(/exact full SHA/) });
    expect(r.delivery).toEqual({ status: 'unverified', unknown: ['origin'] });
  });

  it('the exact SHA of a different candidate length (sha-256 object ids) is accepted', () => {
    const long = 'a'.repeat(64);
    expect(isFullSha(long)).toBe(true);
    expect(isFullSha('a'.repeat(41))).toBe(false);
    const r = buildDeliveryReceipt({
      ticket: 'PEWORK-9',
      candidate: long,
      observed: { local: seen(long), origin: seen(long), mirror: seen(long) },
      isAncestor: () => null,
    });
    expect(r.delivery.status).toBe('delivered');
  });

  describe('a tip whose ancestry is only half answered is unverified, never guessed as diverged', () => {
    const origin = (oracle) =>
      receipt({ observed: { local: seen(C), origin: seen(E), mirror: seen(C) }, isAncestor: oracle });

    it('the candidate is known NOT to be in the tip, but whether the tip precedes it cannot be told', () => {
      const r = origin((ancestor, descendant) => (ancestor === C && descendant === E ? false : null));
      expect(r.endpoints.origin.state).toBe('unverified');
      expect(r.endpoints.origin.reason).toMatch(/could not be determined/);
    });

    it('the tip is known NOT to precede the candidate, but whether it contains it cannot be told', () => {
      const r = origin((ancestor, descendant) => (ancestor === E && descendant === C ? false : null));
      expect(r.endpoints.origin.state).toBe('unverified');
    });

    it('an oracle that throws is the same: unverified', () => {
      const r = origin(() => {
        throw new Error('bad object');
      });
      expect(r.endpoints.origin.state).toBe('unverified');
    });

    it('when BOTH directions are answered false the tips really are diverged', () => {
      expect(origin(() => false).endpoints.origin.state).toBe('diverged');
    });
  });
});

describe('CI: a named result is proven only on a revision that is or contains the candidate', () => {
  it('a passing named job on the exact candidate is proven, and with delivery gives delivered-and-proven', () => {
    const r = receipt({ ci: ci([run('1', C, [['CI checks']])]) });
    expect(r.ci.results[0]).toMatchObject({
      name: 'CI checks',
      status: 'passed',
      relation: 'exact',
      testedSha: C,
      runId: '1',
    });
    expect(r.proof).toBe('delivered-and-proven');
    expect(r.missing).toEqual([]);
  });

  it('a passing run on ANOTHER sha that does not contain the candidate is wrong-sha, not a pass', () => {
    const r = receipt({ ci: ci([run('1', E, [['CI checks']])]) });
    expect(r.ci.results[0]).toMatchObject({ status: 'wrong-sha', testedSha: E, relation: 'unrelated' });
    expect(r.ci.results[0].reason).toMatch(/does not contain the candidate/);
    expect(r.proof).toBe('incomplete');
    expect(missingFor(r, 'CI checks').state).toBe('wrong-sha');
  });

  it('a passing run on an ancestor of the candidate is also not the candidate', () => {
    const r = receipt({ ci: ci([run('1', B, [['CI checks']])]) });
    expect(r.ci.results[0].status).toBe('wrong-sha');
  });

  it('a different tested tip that CONTAINS the candidate counts, labelled as not the candidate itself', () => {
    const r = receipt({ ci: ci([run('1', D, [['CI checks']])]) });
    expect(r.ci.results[0]).toMatchObject({ status: 'passed', relation: 'contains', testedSha: D });
    expect(r.ci.results[0].note).toMatch(/not the candidate itself/);
    expect(r.proof).toBe('delivered-and-proven');
  });

  it('prefers the exact run over a containing run, and a passing attempt over a failing one', () => {
    const r = receipt({
      ci: ci([
        run('1', D, [['CI checks']]),
        run('2', C, [['CI checks']], { attempt: 2 }),
        run('3', C, [['CI checks', 'failure']], { attempt: 1, conclusion: 'failure' }),
      ]),
    });
    expect(r.ci.results[0]).toMatchObject({ status: 'passed', runId: '2', relation: 'exact', attempt: 2 });
  });

  it('a canceled run is canceled, and is not turned into a pass or a failure', () => {
    const r = receipt({ ci: ci([run('1', C, [['CI checks', 'cancelled']], { conclusion: 'cancelled' })]) });
    expect(r.ci.results[0]).toMatchObject({ status: 'cancelled', conclusion: 'cancelled' });
    expect(missingFor(r, 'CI checks').state).toBe('cancelled');
    expect(r.proof).toBe('incomplete');
  });

  it('a run still in progress is pending, and the next step is to wait, not to rerun', () => {
    const r = receipt({
      ci: ci([run('1', C, [['CI checks', null, 'in_progress']], { status: 'in_progress', conclusion: null })]),
    });
    expect(r.ci.results[0].status).toBe('pending');
    expect(missingFor(r, 'CI checks').next).toMatch(/no rerun/);
  });

  it('a job that is not completed is pending even when it already carries a conclusion', () => {
    const r = receipt({
      ci: ci([
        run('1', C, [['CI checks', 'success', 'in_progress']], { status: 'in_progress', conclusion: 'success' }),
      ]),
    });
    expect(r.ci.results[0]).toMatchObject({ status: 'pending', conclusion: 'success' });
    expect(r.proof).toBe('incomplete');
  });

  it('a run with no usable revision never proves anything, even when the ancestry function would say yes', () => {
    const r = receipt({ isAncestor: () => true, ci: ci([run('1', undefined, [['CI checks']])]) });
    expect(r.ci.results[0]).toMatchObject({ status: 'unverified', testedSha: null, relation: 'unknown' });
    expect(r.proof).toBe('incomplete');
  });

  it('of two passing runs on the candidate the later attempt is the one reported, whichever order they arrive in', () => {
    const first = run('1', C, [['CI checks']], { attempt: 1 });
    const second = run('2', C, [['CI checks']], { attempt: 3 });
    for (const runs of [
      [first, second],
      [second, first],
    ]) {
      expect(receipt({ ci: ci(runs) }).ci.results[0]).toMatchObject({ runId: '2', attempt: 3 });
    }
  });

  it('a required name given twice (or empty, or not a string) is judged once', () => {
    const r = receipt({ ci: ci([run('1', C, [['CI checks']])], ['CI checks', 'CI checks', '', null, 7]) });
    expect(r.ci.results.map((x) => x.name)).toEqual(['CI checks']);
  });

  describe('expected workflow and event', () => {
    const pr = run('1', C, [['CI checks']], { event: 'pull_request' });
    const other = run('2', C, [['CI checks']], { workflow: '.github/workflows/nightly.yml' });
    const expectIn = (expect, runs) => receipt({ ci: ci(runs, ['CI checks'], { expect }) });

    it('a pass in a run of another event is wrong-event, not a pass', () => {
      const r = expectIn({ event: 'push' }, [pr]);
      expect(r.ci.results[0]).toMatchObject({ status: 'wrong-event', event: 'pull_request', runId: '1' });
      expect(r.ci.results[0].reason).toMatch(/not the expected push/);
      expect(r.proof).toBe('incomplete');
      expect(missingFor(r, 'CI checks').state).toBe('wrong-event');
    });

    it('a pass in a run of another workflow is wrong-workflow, not a pass', () => {
      const r = expectIn({ workflow: 'ci.yml' }, [other]);
      expect(r.ci.results[0]).toMatchObject({ status: 'wrong-workflow', workflow: '.github/workflows/nightly.yml' });
      expect(r.ci.results[0].reason).toMatch(/not the expected ci.yml/);
    });

    it('the expected run wins over a mismatched one in either order, and what was expected is on the receipt', () => {
      const good = run('3', C, [['CI checks']]);
      for (const runs of [
        [pr, other, good],
        [good, other, pr],
      ]) {
        const r = expectIn({ workflow: 'ci.yml', event: 'push' }, runs);
        expect(r.ci.results[0]).toMatchObject({
          status: 'passed',
          runId: '3',
          workflow: '.github/workflows/ci.yml',
          event: 'push',
        });
        expect(r.ci.expect).toEqual({ workflow: 'ci.yml', event: 'push' });
      }
    });

    it('a failure in the expected run is reported even when a mismatched run passed', () => {
      const bad = run('4', C, [['CI checks', 'failure']], { conclusion: 'failure' });
      expect(expectIn({ event: 'push' }, [pr, bad]).ci.results[0]).toMatchObject({ status: 'failed', runId: '4' });
    });

    it('only mismatched runs that did not pass are missing, with the reason', () => {
      const red = run('5', C, [['CI checks', 'failure']], { event: 'pull_request', conclusion: 'failure' });
      const r = expectIn({ event: 'push' }, [red]);
      expect(r.ci.results[0]).toMatchObject({ status: 'missing' });
      expect(r.ci.results[0].reason).toMatch(/another workflow or event/);
    });

    it('with nothing expected every event and workflow counts, and blank or non-string expectations are ignored', () => {
      expect(expectIn({}, [pr]).ci.results[0].status).toBe('passed');
      const r = expectIn({ workflow: '', event: 7 }, [pr]);
      expect(r.ci.results[0].status).toBe('passed');
      expect(r.ci.expect).toEqual({});
    });

    it('a mismatched run on the wrong revision is still wrong-sha first', () => {
      const r = expectIn({ event: 'push' }, [run('6', E, [['CI checks']], { event: 'pull_request' })]);
      expect(r.ci.results[0].status).toBe('wrong-sha');
    });

    it('a workflow is its file path or the file name, with any @ref suffix ignored, and never the per-run title', () => {
      const file = (path) => run('1', C, [['CI checks']], { workflow: path });
      for (const path of ['.github/workflows/ci.yml', '.github/workflows/ci.yml@refs/heads/main']) {
        for (const wanted of ['ci.yml', '.github/workflows/ci.yml']) {
          expect(expectIn({ workflow: wanted }, [file(path)]).ci.results[0]).toMatchObject({
            status: 'passed',
            workflow: '.github/workflows/ci.yml',
          });
        }
      }
      const titled = file('CI 402 @ 5274d0018b402627a39e1a87868d51e874cdf47c');
      expect(expectIn({ workflow: 'ci.yml' }, [titled]).ci.results[0].status).toBe('wrong-workflow');
      expect(expectIn({ workflow: 'ci' }, [file('.github/workflows/ci.yml')]).ci.results[0].status).toBe(
        'wrong-workflow'
      );
      expect(expectIn({ workflow: 'workflows/ci.yml' }, [file('.github/workflows/ci.yml')]).ci.results[0].status).toBe(
        'wrong-workflow'
      );
    });

    it('a run-level result is named by the workflow file, not by a run title', () => {
      const wf = run('1', C, [], { workflow: '.github/workflows/ci.yml', conclusion: 'success' });
      expect(receipt({ ci: ci([wf], ['ci.yml']) }).ci.results[0]).toMatchObject({ name: 'ci.yml', status: 'passed' });
      expect(receipt({ ci: ci([wf], ['CI 402']) }).ci.results[0].status).toBe('missing');
    });

    it('is shown in the rendering', () => {
      expect(renderDeliveryReceipt(expectIn({ event: 'push' }, [pr]))).toContain('[ci.yml/pull_request]');
    });
  });

  it('a skipped required job is not a pass', () => {
    const r = receipt({ ci: ci([run('1', C, [['CI checks', 'skipped']])]) });
    expect(r.ci.results[0].status).toBe('skipped');
    expect(r.proof).toBe('incomplete');
  });

  it('a partial run: the required job passed while the run as a whole is red, and that is stated', () => {
    const r = receipt({
      ci: ci([run('1', C, [['CI checks'], ['Windows platform tests', 'failure']], { conclusion: 'failure' })]),
    });
    expect(r.ci.results[0]).toMatchObject({ status: 'passed', overallRunConclusion: 'failure' });
    expect(renderDeliveryReceipt(r)).toContain('overall run failure');
    expect(r.proof).toBe('delivered-and-proven');
  });

  it('a failing required job is failed, and so is a timed-out one', () => {
    for (const conclusion of ['failure', 'timed_out']) {
      const r = receipt({ ci: ci([run('1', C, [['CI checks', conclusion]], { conclusion })]) });
      expect(r.ci.results[0]).toMatchObject({ status: 'failed', conclusion });
    }
  });

  it('a result no run carries is missing; a run list that was truncated cannot say so and is unverified', () => {
    expect(receipt({ ci: ci([run('1', C, [['audit']])]) }).ci.results[0]).toMatchObject({
      status: 'missing',
      reason: 'no run carries this result',
    });
    const truncated = receipt({ ci: ci([run('1', C, [['audit']])], ['CI checks'], { truncated: true }) });
    expect(truncated.ci.results[0].status).toBe('unverified');
    expect(renderDeliveryReceipt(truncated)).toContain('absence of a result is not proof of absence');
    // truncation does not weaken a result that WAS found
    expect(
      receipt({ ci: ci([run('1', C, [['CI checks']])], ['CI checks'], { truncated: true }) }).ci.results[0].status
    ).toBe('passed');
  });

  it('when CI metadata is not visible every required result is unavailable and the observer is told to attach a receipt', () => {
    const r = receipt({ ci: { access: 'unavailable', required: ['CI checks', 'audit'], runs: [] } });
    expect(r.ci.results.map((x) => x.status)).toEqual(['unavailable', 'unavailable']);
    expect(missingFor(r, 'CI checks').next).toMatch(/attributable receipt/);
    expect(r.proof).toBe('incomplete');
  });

  it('a run whose tested revision cannot be related to the candidate is unverified, and so is a run with no revision', () => {
    const unknown = sha(0xabc);
    expect(receipt({ ci: ci([run('1', unknown, [['CI checks']])]) }).ci.results[0].status).toBe('unverified');
    expect(receipt({ ci: ci([run('1', 'not-a-sha', [['CI checks']])]) }).ci.results[0].status).toBe('unverified');
  });

  it('a result can be a workflow-level conclusion when no job has that name', () => {
    const r = receipt({ ci: ci([run('1', C, [], { conclusion: 'success' })], ['ci.yml']) });
    expect(r.ci.results[0]).toMatchObject({ name: 'ci.yml', status: 'passed' });
  });

  it('every required name is judged on its own', () => {
    const r = receipt({
      ci: ci(
        [run('1', C, [['CI checks'], ['audit', 'failure']], { conclusion: 'failure' })],
        ['CI checks', 'audit', 'Windows platform tests']
      ),
    });
    expect(r.ci.results.map((x) => [x.name, x.status])).toEqual([
      ['CI checks', 'passed'],
      ['audit', 'failed'],
      ['Windows platform tests', 'missing'],
    ]);
    expect(r.missing.map((m) => m.obligation)).toEqual(['audit', 'Windows platform tests']);
  });

  it('with no required result named there is no proof, however delivered the candidate is', () => {
    const r = receipt({ ci: ci([run('1', C, [['CI checks']])], []) });
    expect(r.delivery.status).toBe('delivered');
    expect(r.proof).toBe('no-required-result-named');
  });

  it('proof needs delivery AND every required result: a green check does not rescue an undelivered candidate', () => {
    const r = receipt({
      observed: { local: seen(C), origin: seen(B), mirror: seen(B) },
      ci: ci([run('1', C, [['CI checks']])]),
    });
    expect(r.ci.results[0].status).toBe('passed');
    expect(r.proof).toBe('incomplete');
    expect(r.missing.map((m) => m.obligation)).toEqual(['origin', 'mirror']);
  });
});

describe('CI: a newer red run of the same revision is shown next to the pass', () => {
  const pass = (id, revision = C) => run(id, revision, [['CI checks']]);
  const fail = (id, revision = C) => run(id, revision, [['CI checks', 'failure']], { conclusion: 'failure' });
  const result = (runs) => receipt({ ci: ci(runs) });

  it('keeps the pass as the best evidence, and names the newer failed run on the same revision', () => {
    const r = result([pass('100'), fail('101')]);
    expect(r.ci.results[0]).toMatchObject({
      status: 'passed',
      runId: '100',
      newerFailedRun: { runId: '101', conclusion: 'failure', testedSha: C },
    });
    expect(r.warnings).toEqual([
      expect.objectContaining({
        obligation: 'CI checks',
        warning: 'newer-failed-run',
        passedRunId: '100',
        failedRunId: '101',
      }),
    ]);
    expect(r.proof).toBe('delivered-and-proven'); // the pass is still real; the warning is what the reader must not miss
    expect(renderDeliveryReceipt(r)).toMatch(/WARNING: a newer run 101 of the same revision failed/);
  });

  it('is order-independent: the run list may arrive newest first', () => {
    expect(result([fail('101'), pass('100')]).warnings).toHaveLength(1);
  });

  it('an OLDER red run, followed by a green one, is not a warning', () => {
    const r = result([fail('99'), pass('100')]);
    expect(r.warnings).toEqual([]);
    expect(r.ci.results[0].newerFailedRun).toBeUndefined();
  });

  it('reports the newest of several newer failures', () => {
    expect(result([pass('100'), fail('101'), fail('105'), fail('103')]).ci.results[0].newerFailedRun.runId).toBe('105');
  });

  it('compares run ids as numbers, not as text (9 is older than 10), and tolerates leading zeros', () => {
    expect(result([pass('9'), fail('10')]).warnings).toHaveLength(1);
    expect(result([pass('10'), fail('9')]).warnings).toEqual([]);
    expect(result([pass('100'), fail('0101')]).warnings).toHaveLength(1);
    expect(result([pass('0101'), fail('100')]).warnings).toEqual([]);
    expect(result([pass('100'), fail('0099')]).warnings).toEqual([]); // 99 is older than 100 although '0099' is longer
    expect(result([pass('0099'), fail('100')]).warnings).toHaveLength(1);
  });

  it('ids that cannot be ordered never produce a warning', () => {
    expect(result([pass('abc'), fail('abd')]).warnings).toEqual([]);
    expect(result([pass('100'), { ...fail('101'), id: null }]).warnings).toEqual([]);
  });

  it('a red run of ANOTHER revision does not contradict the pass: not a descendant, and not a different descendant either', () => {
    expect(result([pass('100'), fail('101', E)]).warnings).toEqual([]); // unrelated: not even qualifying evidence
    expect(result([pass('100'), fail('101', D)]).warnings).toEqual([]); // a later tip that contains C failed, C itself passed
  });

  it('only a pass is annotated: when the best evidence is itself a failure there is nothing to contrast', () => {
    const r = result([fail('100'), fail('101')]);
    expect(r.ci.results[0].status).toBe('failed');
    expect(r.ci.results[0].newerFailedRun).toBeUndefined();
    expect(r.warnings).toEqual([]);
  });

  it('a newer run that is cancelled or pending is not a failure', () => {
    const cancelled = run('101', C, [['CI checks', 'cancelled']], { conclusion: 'cancelled' });
    const pending = run('102', C, [['CI checks', null, 'in_progress']], { status: 'in_progress', conclusion: null });
    expect(result([pass('100'), cancelled, pending]).warnings).toEqual([]);
  });

  it('is reported per required name', () => {
    const second = run('201', C, [['audit']]);
    const secondRed = run('202', C, [['audit', 'failure']], { conclusion: 'failure' });
    const r = receipt({ ci: ci([pass('100'), fail('101'), second, secondRed], ['CI checks', 'audit']) });
    expect(r.warnings.map((w) => w.obligation).sort()).toEqual(['CI checks', 'audit']);
  });
});

describe('CI: why CI could not be read is a single safe line', () => {
  const unavailable = (reason) =>
    receipt({ ci: ci([], ['CI checks'], { access: 'unavailable', unavailableReason: reason }) });

  it('is carried into the receipt and rendered, and every required name stays unavailable', () => {
    const r = unavailable('gh api repos/a/b/actions/runs failed (exit 1): gh: Not Found (HTTP 404)');
    expect(r.ci.access).toBe('unavailable');
    expect(r.ci.unavailableReason).toMatch(/Not Found \(HTTP 404\)/);
    expect(r.ci.results[0]).toMatchObject({ name: 'CI checks', status: 'unavailable' });
    expect(r.proof).toBe('incomplete');
    expect(renderDeliveryReceipt(r)).toMatch(/ci: unavailable - gh api repos\/a\/b\/actions\/runs failed/);
  });

  it('strips control characters and line breaks, redacts token-shaped text and is bounded', () => {
    const hostile = `line one\nline two\u001b[31m\u0007 ghp_${'a'.repeat(30)} github_pat_${'B'.repeat(30)} ${'x'.repeat(400)}`;
    const reason = unavailable(hostile).ci.unavailableReason;
    expect(reason).not.toMatch(/[\u0000-\u001f\u007f]/);
    expect(reason).not.toMatch(/ghp_a|github_pat_B/);
    expect(reason).toContain('[redacted-token]');
    expect(reason.length).toBeLessThanOrEqual(200);
  });

  it('is omitted when there is no usable text, and ignored when CI was readable', () => {
    for (const nothing of [undefined, null, '', '   \n\t ', 42, {}]) {
      expect(unavailable(nothing).ci).not.toHaveProperty('unavailableReason');
    }
    const direct = receipt({ ci: ci([run('1', C, [['CI checks']])], ['CI checks'], { unavailableReason: 'stale' }) });
    expect(direct.ci).not.toHaveProperty('unavailableReason');
  });

  it('oneLineReason: collapses whitespace, keeps ordinary text, honours the limit', () => {
    expect(oneLineReason('  a \n b\t\tc  ')).toBe('a b c');
    expect(oneLineReason('abcdef', 3)).toBe('abc');
    expect(oneLineReason('')).toBeNull();
    expect(oneLineReason(undefined)).toBeNull();
  });
});

describe('the receipt is a report, not an action', () => {
  it('says so, never names a closing state, and does not change what it was given', () => {
    const input = {
      ticket: 'PEWORK-9',
      attempt: 2,
      candidate: C,
      observed: { local: seen(C), origin: seen(D), mirror: seen(D) },
      isAncestor,
      ci: ci([run('1', D, [['CI checks']])]),
      now: at,
    };
    const frozen = structuredClone({ observed: input.observed, ci: input.ci });
    const r = buildDeliveryReceipt(input);
    expect(input.observed).toEqual(frozen.observed);
    expect(input.ci).toEqual(frozen.ci);
    expect(r.reportOnly).toBe(true);
    expect(r.note).toMatch(/does not close or move any card/);
    expect(JSON.stringify(r)).not.toMatch(/"Done"/);
    expect(r).toMatchObject({ ticket: 'PEWORK-9', attempt: 2, candidate: C, observedAt: at });
  });

  it.each([
    [{ ticket: 'nope' }, /ticket/],
    [{ candidate: C.slice(0, 7) }, /exact full SHA/],
    [{ attempt: 0 }, /attempt/],
    [{ attempt: 1.5 }, /attempt/],
    [{ isAncestor: undefined }, /isAncestor/],
    [{ ci: { access: 'maybe' } }, /unknown ci access/],
  ])('refuses malformed input %j', (override, message) => {
    expect(() => receipt(override)).toThrow(message);
  });

  it('renders every endpoint, every required result and every missing obligation', () => {
    const r = receipt({
      observed: { local: seen(C), origin: seen(B), mirror: null },
      ci: ci([run('1', E, [['CI checks']])]),
    });
    const text = renderDeliveryReceipt(r);
    expect(text).toContain(`candidate ${C}`);
    expect(text).toContain('proof: incomplete; delivery: unverified (unknown: mirror)');
    expect(text).toMatch(/origin\s+behind/);
    expect(text).toMatch(/mirror\s+not-observed/);
    expect(text).toContain('ci CI checks: wrong-sha');
    expect(text).toContain('missing origin (behind)');
    expect(text).toContain('missing CI checks (wrong-sha)');
    expect(text.endsWith(r.note)).toBe(true);
  });
});

describe('scripts/delivery-receipt.mjs', () => {
  const base = ['--ticket', 'PEWORK-9', '--candidate', C];

  describe('parseArgs', () => {
    it('reads the flags and repeated lists', () => {
      expect(
        parseArgs([
          ...base,
          '--attempt',
          '2',
          '--github',
          'a/b',
          '--run',
          '11',
          '--run',
          '12',
          '--require',
          'CI checks',
          '--json',
        ])
      ).toMatchObject({
        ticket: 'PEWORK-9',
        candidate: C,
        attempt: '2',
        github: 'a/b',
        run: ['11', '12'],
        require: ['CI checks'],
        json: true,
      });
    });

    it.each([
      [['--candidate', C], /--ticket is required/],
      [['--ticket', 'PEWORK-9'], /--candidate is required/],
      [['--ticket', 'PEWORK-9', '--candidate', 'main'], /exact full SHA/],
      [[...base, '--attempt', '0'], /--attempt/],
      [[...base, '--origin', '--evil'], /needs a value/],
      [[...base, '--origin', 'a b'], /remote name/],
      [[...base, '--mirror', '-x'], /remote name|needs a value/],
      [[...base, '--github', 'not a repo'], /OWNER\/REPO/],
      [[...base, '--run', '12'], /needs --github/],
      [[...base, '--event', 'Push; rm'], /event name/],
      [[...base, '--event', ''], /needs a value|event name/],
      [[...base, '--workflow', 'bad\nname'], /plain workflow name/],
      [[...base, '--github', 'a/b', '--run', '1; rm -rf'], /numeric run id/],
      [[...base, '--push'], /unknown flag/],
      [[...base, 'stray'], /unexpected argument/],
      [[...base, '--observations', 'f.json', '--github', 'a/b'], /offline/],
      [[...base, ...Array.from({ length: 21 }, (_, i) => ['--require', `n${i}`]).flat()], /at most 20/],
    ])('refuses %j', (argv, message) => {
      expect(() => parseArgs(argv)).toThrow(UsageError);
      expect(() => parseArgs(argv)).toThrow(message);
    });
  });

  describe('observers', () => {
    const fakeGit = (table) => (args) => {
      const key = args.join(' ');
      const hit = Object.entries(table).find(([prefix]) => key.startsWith(prefix));
      return hit ? hit[1] : { status: 128, stdout: '', stderr: 'fatal', error: null };
    };

    it('observeLocal reads one full SHA; a failing git or a missing branch is not visible, not absent', () => {
      expect(observeLocal(fakeGit({ 'rev-parse': { status: 0, stdout: C } }), at)).toEqual({ sha: C, at });
      expect(observeLocal(fakeGit({ 'rev-parse': { status: 1, stdout: '' } }), at)).toEqual({
        at,
        visibility: 'unavailable',
      });
      expect(observeLocal(fakeGit({ 'rev-parse': { status: 0, stdout: 'garbage' } }), at)).toEqual({
        at,
        visibility: 'unavailable',
      });
      // a failing git is not believed even if it printed a full SHA first
      for (const status of [1, 128, null]) {
        expect(observeLocal(fakeGit({ 'rev-parse': { status, stdout: C } }), at)).toEqual({
          at,
          visibility: 'unavailable',
        });
      }
    });

    it('observeRemote parses ls-remote for refs/heads/main only; a failure is not visible; an absent branch has no sha', () => {
      const ok = fakeGit({ 'ls-remote': { status: 0, stdout: `${D}\trefs/heads/main` } });
      expect(observeRemote(ok, 'origin', at)).toEqual({ sha: D, at });
      expect(observeRemote(fakeGit({ 'ls-remote': { status: 128, stdout: '' } }), 'origin', at)).toEqual({
        at,
        visibility: 'unavailable',
      });
      expect(observeRemote(fakeGit({ 'ls-remote': { status: 0, stdout: '' } }), 'origin', at)).toEqual({
        sha: null,
        at,
      });
      const decoy = fakeGit({
        'ls-remote': { status: 0, stdout: `${D}\trefs/heads/main-old\n${E}\trefs/heads/other` },
      });
      expect(observeRemote(decoy, 'origin', at)).toEqual({ sha: null, at });
    });

    it('gitAncestry maps exit 0 to yes, 1 to no, and anything else (unknown object, error) to cannot-tell', () => {
      const answer = (status) => gitAncestry(() => ({ status, stdout: '', stderr: '' }))(B, C);
      expect([answer(0), answer(1), answer(128), answer(null), answer(2)]).toEqual([true, false, null, null, null]);
    });

    it('createGit gives every child an explicit cwd, no shell, and no inherited GIT_* routing', () => {
      const spawn = vi.fn(() => ({ status: 0, stdout: 'x\n', stderr: '' }));
      const git = createGit({
        cwd: '/work',
        spawn,
        environment: { PATH: '/bin', GIT_DIR: '/elsewhere/.git', GIT_WORK_TREE: '/elsewhere', git_index_file: '/x' },
      });
      expect(git(['rev-parse', 'HEAD'])).toMatchObject({ status: 0, stdout: 'x' });
      const [command, args, options] = spawn.mock.calls[0];
      expect([command, args]).toEqual(['git', ['rev-parse', 'HEAD']]);
      expect(options).toMatchObject({ cwd: '/work', shell: false });
      const gitVariables = Object.keys(options.env).filter((key) => /^GIT_/i.test(key));
      expect(gitVariables.sort()).toEqual([
        'GIT_CONFIG_GLOBAL',
        'GIT_CONFIG_NOSYSTEM',
        'GIT_GRAFT_FILE',
        'GIT_NO_REPLACE_OBJECTS',
        'GIT_OPTIONAL_LOCKS',
        'GIT_TERMINAL_PROMPT',
      ]);
      expect(options.env).toMatchObject({
        PATH: '/bin',
        GIT_GRAFT_FILE: '',
        GIT_NO_REPLACE_OBJECTS: '1',
      });
    });

    it('createGit reports a git that cannot start as no status, never as success', () => {
      const git = createGit({ cwd: '/w', spawn: () => ({ error: new Error('spawn git ENOENT'), status: null }) });
      expect(git(['status'])).toMatchObject({ status: null });
      expect(git(['status']).error).toBeInstanceOf(Error);
    });
  });

  describe('collectRuns', () => {
    const runPayload = (id, extra = {}) => ({
      path: '.github/workflows/ci.yml',
      id,
      run_attempt: 2,
      name: 'CI',
      event: 'push',
      head_sha: C,
      status: 'completed',
      conclusion: 'success',
      ...extra,
    });
    const jobsPayload = (names, extra = {}, runId = 1) => ({
      total_count: names.length,
      jobs: names.map((name, index) => ({
        id: index + 1,
        run_id: runId,
        name,
        status: 'completed',
        conclusion: 'success',
      })),
      ...extra,
    });

    it('merges the explicit run ids with every run whose head is the candidate, once each, and reads only GET endpoints', () => {
      const calls = [];
      const getJson = (endpoint) => {
        calls.push(endpoint);
        if (endpoint.includes('?head_sha=')) return { total_count: 2, workflow_runs: [{ id: 11 }, { id: 22 }] };
        if (endpoint.includes('/jobs?'))
          return jobsPayload(['CI checks', 'audit'], {}, Number(/runs\/(\d+)/.exec(endpoint)[1]));
        const id = Number(/runs\/(\d+)$/.exec(endpoint)[1]);
        return runPayload(id);
      };
      const { runs, truncated } = collectRuns({ github: 'a/b', runIds: ['11'], candidate: C, getJson });
      expect(runs.map((r) => String(r.id))).toEqual(['11', '22']);
      expect(runs[0]).toMatchObject({
        attempt: 2,
        headSha: C,
        workflow: '.github/workflows/ci.yml',
        jobs: [
          { name: 'CI checks', conclusion: 'success' },
          { name: 'audit', conclusion: 'success' },
        ],
      });
      expect(truncated).toBe(false);
      expect(calls[0]).toBe(`repos/a/b/actions/runs?head_sha=${C}&per_page=100`);
      expect(calls.every((endpoint) => endpoint.startsWith('repos/a/b/actions/runs'))).toBe(true);
    });

    it('marks the result truncated when the API says there are more runs or more jobs than it returned', () => {
      const moreRuns = (endpoint) =>
        endpoint.includes('?head_sha=')
          ? { total_count: 150, workflow_runs: [{ id: 1 }] }
          : endpoint.includes('/jobs?')
            ? jobsPayload(['x'])
            : runPayload(1);
      expect(collectRuns({ github: 'a/b', runIds: [], candidate: C, getJson: moreRuns }).truncated).toBe(true);
      const moreJobs = (endpoint) =>
        endpoint.includes('?head_sha=')
          ? { total_count: 1, workflow_runs: [{ id: 1 }] }
          : endpoint.includes('/jobs?')
            ? jobsPayload(['x'], { total_count: 140 })
            : runPayload(1);
      expect(collectRuns({ github: 'a/b', runIds: [], candidate: C, getJson: moreJobs }).truncated).toBe(true);
    });
  });

  describe('tableAncestry', () => {
    it('answers from the table and says cannot-tell for anything it was not given', () => {
      const answer = tableAncestry([
        [B, C, true],
        [E, C, false],
      ]);
      expect([answer(B, C), answer(E, C), answer(A, C)]).toEqual([true, false, null]);
      expect(tableAncestry(undefined)(A, B)).toBeNull();
    });
  });

  describe('main', () => {
    const lines = () => {
      const out = [];
      return { out, write: (line) => out.push(line) };
    };

    it('prints the receipt for fully injected observations and exits 0 even when the proof is incomplete (it is not a gate)', () => {
      const git = (args) => {
        if (args[0] === 'rev-parse') return { status: 0, stdout: C, stderr: '' };
        if (args[0] === 'ls-remote')
          return { status: 0, stdout: `${args[2] === 'origin' ? D : B}\trefs/heads/main`, stderr: '' };
        if (args[0] === 'merge-base') {
          const answer = isAncestor(args[2], args[3]);
          return { status: answer === null ? 128 : answer ? 0 : 1, stdout: '', stderr: '' };
        }
        throw new Error(`unexpected git command: ${args.join(' ')}`);
      };
      const sink = lines();
      const code = main([...base, '--json'], { git, now: at, out: sink.write });
      expect(code).toBe(0);
      const parsed = JSON.parse(sink.out[0]);
      expect(parsed.delivery.status).toBe('origin-only');
      expect(parsed.endpoints.origin).toMatchObject({ state: 'contains-candidate', sha: D });
      expect(parsed.endpoints.mirror).toMatchObject({ state: 'behind', sha: B });
      expect(parsed.ci.access).toBe('unavailable');
    });

    it('issues only read-only git commands (rev-parse, ls-remote, merge-base) and only GET-style gh endpoints', () => {
      const git = vi.fn((args) =>
        args[0] === 'ls-remote'
          ? { status: 0, stdout: `${C}\trefs/heads/main`, stderr: '' }
          : args[0] === 'rev-parse'
            ? { status: 0, stdout: C, stderr: '' }
            : { status: 0, stdout: '', stderr: '' }
      );
      const endpoints = [];
      const getJson = (endpoint) => {
        endpoints.push(endpoint);
        if (endpoint.includes('?head_sha=')) return { total_count: 1, workflow_runs: [{ id: 7 }] };
        if (endpoint.includes('/jobs?'))
          return {
            total_count: 1,
            jobs: [{ id: 11, run_id: 7, name: 'CI checks', status: 'completed', conclusion: 'success' }],
          };
        return {
          id: 7,
          run_attempt: 1,
          name: 'CI',
          path: '.github/workflows/ci.yml',
          event: 'push',
          head_sha: C,
          status: 'completed',
          conclusion: 'success',
        };
      };
      const sink = lines();
      expect(
        main([...base, '--github', 'a/b', '--require', 'CI checks', '--json'], {
          git,
          getJson,
          now: at,
          out: sink.write,
        })
      ).toBe(0);
      expect(JSON.parse(sink.out[0]).proof).toBe('delivered-and-proven');
      const verbs = new Set(git.mock.calls.map(([args]) => args[0]));
      expect([...verbs].sort()).toEqual(['ls-remote', 'rev-parse']);
      for (const forbidden of ['fetch', 'push', 'pull', 'merge', 'checkout', 'reset', 'update-ref', 'config', 'gc']) {
        expect(verbs.has(forbidden)).toBe(false);
      }
      expect(endpoints.length).toBeGreaterThan(0);
      expect(endpoints.every((endpoint) => /^repos\/a\/b\/actions\/runs/.test(endpoint))).toBe(true);
    });

    describe('a repository the observer cannot read still gets a receipt', () => {
      const git = (args) =>
        args[0] === 'ls-remote'
          ? { status: 0, stdout: `${C}\trefs/heads/main`, stderr: '' }
          : args[0] === 'rev-parse'
            ? { status: 0, stdout: C, stderr: '' }
            : { status: 0, stdout: '', stderr: '' };
      const notFound = new Error(
        'gh api repos/a/b/actions/runs?head_sha=x&per_page=100 failed (exit 1): gh: Not Found (HTTP 404)'
      );
      const go = (getJson, extra = ['--json']) => {
        const sink = lines();
        const code = main([...base, '--github', 'a/b', '--require', 'CI checks', ...extra], {
          git,
          getJson,
          now: at,
          out: sink.write,
        });
        return { code, out: sink.out };
      };

      it('a 404 on the first request: exit 0, git half intact, CI unavailable with the reason, nothing thrown', () => {
        const { code, out } = go(() => {
          throw notFound;
        });
        expect(code).toBe(0);
        const parsed = JSON.parse(out[0]);
        expect(parsed.delivery.status).toBe('delivered');
        expect(parsed.ci.access).toBe('unavailable');
        expect(parsed.ci.unavailableReason).toMatch(/Not Found \(HTTP 404\)/);
        expect(parsed.ci.results).toEqual([expect.objectContaining({ name: 'CI checks', status: 'unavailable' })]);
        expect(parsed.proof).toBe('incomplete');
      });

      it('a failure part way (the list answered, one run did not) drops the partial runs: unavailable, never "missing"', () => {
        const { out } = go((endpoint) => {
          if (endpoint.includes('?head_sha=')) return { total_count: 1, workflow_runs: [{ id: 7 }] };
          throw notFound;
        });
        const parsed = JSON.parse(out[0]);
        expect(parsed.ci.access).toBe('unavailable');
        expect(parsed.ci.results[0].status).toBe('unavailable');
        expect(parsed.ci.results[0].status).not.toBe('missing');
      });

      it('a missing gh, an unauthenticated gh and a thrown non-Error all end the same way', () => {
        for (const failure of [
          new Error('gh CLI not found on PATH; install it from https://cli.github.com and authenticate it'),
          new Error('gh is not authenticated. Run gh auth login'),
          'a plain string',
        ]) {
          const { code, out } = go(() => {
            throw failure;
          });
          expect(code).toBe(0);
          expect(JSON.parse(out[0]).ci.access).toBe('unavailable');
        }
      });

      it('the text rendering prints the reason on its own line', () => {
        const { out } = go(() => {
          throw notFound;
        }, []);
        expect(out[0]).toMatch(/ci CI checks: unavailable/);
        expect(out[0]).toMatch(/ci: unavailable - gh api repos\/a\/b\/actions\/runs/);
      });

      it('a readable repository is untouched by the guard: access stays direct and there is no reason', () => {
        const { out } = go((endpoint) => {
          if (endpoint.includes('?head_sha=')) return { total_count: 0, workflow_runs: [] };
          throw new Error('not reached');
        });
        const parsed = JSON.parse(out[0]);
        expect(parsed.ci.access).toBe('direct');
        expect(parsed.ci).not.toHaveProperty('unavailableReason');
      });
    });

    it('works fully offline from an observations file, with an ancestry table, and starts no git and no gh', () => {
      const file = {
        observed: { local: seen(C), origin: seen(D), mirror: seen(D) },
        ancestry: [[C, D, true]],
        ci: { access: 'restricted-receipt', required: ['audit'], runs: [run('9', D, [['audit']])] },
      };
      const sink = lines();
      const code = main([...base, '--observations', 'obs.json', '--require', 'CI checks', '--json'], {
        readFile: () => JSON.stringify(file),
        now: at,
        out: sink.write,
        git: () => {
          throw new Error('git must not start offline');
        },
      });
      expect(code).toBe(0);
      const parsed = JSON.parse(sink.out[0]);
      expect(parsed.delivery.status).toBe('delivered');
      expect(parsed.ci.results.map((r) => [r.name, r.status])).toEqual([
        ['audit', 'passed'], // run 9 tested D, and the table says D contains the candidate
        ['CI checks', 'missing'], // the --require flag adds a name the receipt file did not carry
      ]);
      expect(parsed.ci.access).toBe('restricted-receipt');
    });

    it('--workflow and --event reach the receipt live and offline, and a run of another event does not count', () => {
      const git = (args) =>
        args[0] === 'ls-remote'
          ? { status: 0, stdout: `${C}\trefs/heads/main`, stderr: '' }
          : { status: 0, stdout: C, stderr: '' };
      const getJson = (endpoint) => {
        if (endpoint.includes('?head_sha=')) return { total_count: 1, workflow_runs: [{ id: 7 }] };
        if (endpoint.includes('/jobs?'))
          return {
            total_count: 1,
            jobs: [{ id: 11, run_id: 7, name: 'CI checks', status: 'completed', conclusion: 'success' }],
          };
        return {
          id: 7,
          run_attempt: 1,
          name: 'CI 7 @ run title',
          path: '.github/workflows/ci.yml',
          event: 'pull_request',
          head_sha: C,
          status: 'completed',
          conclusion: 'success',
        };
      };
      const live = lines();
      main(
        [...base, '--github', 'a/b', '--require', 'CI checks', '--workflow', 'ci.yml', '--event', 'push', '--json'],
        {
          git,
          getJson,
          now: at,
          out: live.write,
        }
      );
      const parsed = JSON.parse(live.out[0]);
      expect(parsed.ci.expect).toEqual({ workflow: 'ci.yml', event: 'push' });
      expect(parsed.ci.results[0]).toMatchObject({ status: 'wrong-event', event: 'pull_request' });
      expect(parsed.proof).toBe('incomplete');

      const file = {
        observed: { local: seen(C), origin: seen(C), mirror: seen(C) },
        ci: {
          access: 'direct',
          required: ['CI checks'],
          expect: { workflow: 'ci.yml' },
          runs: [run('9', C, [['CI checks']])],
        },
      };
      const offline = lines();
      main([...base, '--observations', 'obs.json', '--event', 'push', '--json'], {
        readFile: () => JSON.stringify(file),
        now: at,
        out: offline.write,
      });
      const replay = JSON.parse(offline.out[0]);
      expect(replay.ci.expect).toEqual({ workflow: 'ci.yml', event: 'push' });
      expect(replay.ci.results[0]).toMatchObject({ status: 'passed', runId: '9' });
    });

    it('a usage error is exit 2 and prints no receipt', () => {
      const sink = lines();
      const error = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(main(['--ticket', 'PEWORK-9'], { out: sink.write })).toBe(2);
      expect(sink.out).toEqual([]);
      expect(error).toHaveBeenCalled();
      error.mockRestore();
    });

    it('prints the readable rendering by default', () => {
      const git = (args) =>
        args[0] === 'rev-parse'
          ? { status: 0, stdout: C, stderr: '' }
          : args[0] === 'ls-remote'
            ? { status: 0, stdout: `${C}\trefs/heads/main`, stderr: '' }
            : { status: 0, stdout: '', stderr: '' };
      const sink = lines();
      main(base, { git, now: at, out: sink.write });
      expect(sink.out[0]).toContain('Delivery receipt: PEWORK-9');
      expect(sink.out[0]).toContain('delivery: delivered');
    });
  });
});
