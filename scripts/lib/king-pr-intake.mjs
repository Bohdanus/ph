// PEWORK-1532: a bounded, read-only report over an authorized, normalized snapshot.
// No API calls, Git commands, ticket creation, or ownership inference from prose.
// Snapshot contract: root repository + optional numeric ID; three explicit completeness flags;
// originTip/mirrorTip exact pinned SHAs; normalized open PRs; cards with explicit verified custody;
// mappings [{number, code, role: 'parent'|'child', headSha}]; evidence rows keyed by number.
// PR: {repository, repositoryId?, number, state: 'open', headSha, headRepository, baseSha,
// baseRef, draft, updatedAt, kind}; kind is an upstream assertion, not a title heuristic.
// Card: {code, state, attempt, owner, custody: 'active'|'released'|'unknown'|'unowned'}.
// Evidence: {number, observedHeadSha, ancestry?, delivery?, lead?}.
// Ancestry: {headSha, originTip, mirrorTip, origin, mirror}, where headSha is the exact
// examined commit (replacement commit for delivery.ancestry), and origin/mirror are
// classifyCandidate results pinned independently, including checkedTip for absent.
// Delivery: {headSha, commitSha, kind:'delivered'|'superseded', scopeVerified,
// pairedVerified, scopeReceipt, reviewReceipt, ciReceipt, equivalenceReceipt?, ancestry}.
// Lead: {headSha, parentCode, scope, scopeVerified, sourceVerified, ownershipVerified,
// overlap:'none', scopeReceipt, ownershipReceipt, changedPaths: string[] | null}.
// Receipts must be checked by the upstream acquirer; this classifier doesn't verify their
// content, or prove that a later main commit kept the pixels or implementation.
// See scripts/king-pr-intake.mjs --help for the acquisition and exit-code contract.
export const REPOSITORY = 'bohdanus/ph';
export const MAX_PR_REPORT_ROWS = 2000;
const CODE = /^PEWORK-(?:[1-9][0-9]{0,15}|R7)$/;
const STATES = new Set(['Proposed', 'Claimed', 'In progress', 'Blocked', 'Review', 'Ready for publication', 'Done']);
const KINDS = new Set(['implementation', 'dependency', 'experimental', 'unknown']);
const OWNER_STATES = new Set(['Claimed', 'In progress', 'Ready for publication']);
const REQUIRED_EVIDENCE = Object.freeze([
  'Recheck exact current PR head, changed paths and surviving scope on canonical main.',
  'Confirm shared-path custody, dependencies, and an atomic King claim.',
  'Run focused tests and independent review; publish through paired origin/mirror and named CI.',
]);
const DRAFT_REVIEW_EVIDENCE = Object.freeze([
  'Recheck exact current draft head, changed paths and surviving scope on canonical main.',
  'Confirm shared-path custody, dependencies, and an atomic King review claim.',
  'Review and qualify this exact draft; report findings and request explicit readiness before any delivery action.',
]);
const compare = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(label + ' must be an object.');
  return value;
}
function list(value, label, max = MAX_PR_REPORT_ROWS) {
  if (!Array.isArray(value) || value.length > max) throw new TypeError(label + ' must be a bounded array.');
  return value;
}
function singleLine(value) {
  return !value.includes('\0') && !value.includes('\r') && !value.includes('\n');
}
function text(value, label, max = 512) {
  if (typeof value !== 'string' || value.length === 0 || value.length > max || !value.trim() || !singleLine(value)) {
    throw new TypeError('Invalid ' + label + '.');
  }
  return value;
}
function sha(value, label) {
  if (typeof value !== 'string' || !/^[0-9a-f]{40}$/i.test(value)) throw new TypeError('Invalid ' + label + '.');
  return value.toLowerCase();
}
export function optionalSha(value, label) {
  return value == null ? null : sha(value, label);
}
function number(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) throw new TypeError('Invalid ' + label + '.');
  return value;
}
function code(value) {
  if (typeof value !== 'string' || !CODE.test(value)) throw new TypeError('Invalid King code.');
  return value;
}
function repo(value) {
  const name = text(value, 'repository', 200).toLowerCase();
  if (!/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(name)) throw new TypeError('Invalid repository name.');
  return name;
}
function timestamp(value) {
  const stamp = text(value, 'updatedAt', 40);
  if (
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:\d\d)$/.test(stamp) ||
    !Number.isFinite(Date.parse(stamp))
  ) {
    throw new TypeError('Invalid updatedAt.');
  }
  const [year, month, day] = stamp.slice(0, 10).split('-').map(Number);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]) throw new TypeError('Invalid updatedAt.');
  return new Date(stamp).toISOString();
}
function boolean(value, label) {
  if (typeof value !== 'boolean') throw new TypeError('Invalid ' + label + '.');
  return value;
}

export function normalizePr(raw, repositoryId) {
  const pr = object(raw, 'pull request');
  if (repo(pr.repository) !== REPOSITORY || (repositoryId !== null && pr.repositoryId !== repositoryId)) {
    throw new TypeError('Pull request outside the authorized repository.');
  }
  if (pr.state !== 'open' || !KINDS.has(pr.kind)) throw new TypeError('Expected open pull request with explicit kind.');
  return {
    number: number(pr.number, 'PR number'),
    headSha: sha(pr.headSha, 'head SHA'),
    headRepository: pr.headRepository == null ? null : repo(pr.headRepository),
    baseSha: sha(pr.baseSha, 'base SHA'),
    baseRef: text(pr.baseRef, 'base ref'),
    draft: boolean(pr.draft, 'draft'),
    updatedAt: timestamp(pr.updatedAt),
    kind: pr.kind,
  };
}

// Use the existing reconcile-report classifyCandidate result, once against each
// pinned SHA (refs=[tip]). Missing, reverted or otherwise inconclusive results
// do not prove absence. A report by itself never proves surviving scope.
function containment(result, commit, tip) {
  if (
    !result ||
    !commit ||
    !tip ||
    typeof result.commit !== 'string' ||
    result.commit.toLowerCase() !== commit ||
    !Array.isArray(result.landedOn)
  ) {
    return 'unknown';
  }
  if (result.revertedBy || typeof result.token !== 'string' || result.token.toLowerCase() !== commit) return 'unknown';
  if (result.classification === 'landed' && result.landedOn.length === 1 && result.landedOn[0] === tip)
    return 'contained';
  if (result.classification === 'on-branch-only' && result.landedOn.length === 0) {
    // An absence result contains no ref name: require an explicit pinned-tip receipt.
    return result.checkedTip === tip ? 'absent' : 'unknown';
  }
  return 'unknown';
}
function exactPair(receipt, commit, originTip, mirrorTip) {
  if (!receipt || receipt.headSha !== commit || receipt.originTip !== originTip || receipt.mirrorTip !== mirrorTip) {
    return { origin: 'unknown', mirror: 'unknown' };
  }
  return {
    origin: containment(receipt.origin, commit, originTip),
    mirror: containment(receipt.mirror, commit, mirrorTip),
  };
}
function isReceipt(value) {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 512 && singleLine(value);
}
export function exactDelivery(evidence, pr, originTip, mirrorTip) {
  const proof = evidence?.delivery;
  if (!proof || proof.headSha !== pr.headSha || !['delivered', 'superseded'].includes(proof.kind)) return null;
  if (
    !/^[0-9a-f]{40}$/.test(proof.commitSha ?? '') ||
    !isReceipt(proof.scopeReceipt) ||
    !isReceipt(proof.reviewReceipt) ||
    !isReceipt(proof.ciReceipt) ||
    proof.scopeVerified !== true ||
    proof.pairedVerified !== true
  )
    return null;
  // A cherry-pick or replacement needs independently verified equivalence/supersession,
  // not a similar title or Git ancestry of a different SHA.
  const requiresEquivalence = proof.kind === 'superseded' || proof.commitSha !== pr.headSha;
  if (requiresEquivalence && !isReceipt(proof.equivalenceReceipt)) return null;
  const pair = exactPair(proof.ancestry, proof.commitSha, originTip, mirrorTip);
  return pair.origin === 'contained' && pair.mirror === 'contained'
    ? {
        kind: proof.kind,
        headSha: proof.headSha,
        commitSha: proof.commitSha,
        scopeReceipt: proof.scopeReceipt,
        reviewReceipt: proof.reviewReceipt,
        ciReceipt: proof.ciReceipt,
        equivalenceReceipt: requiresEquivalence ? proof.equivalenceReceipt : null,
        ancestry: { originTip, mirrorTip, ...pair },
      }
    : null;
}

function cardIndex(cards) {
  const result = new Map();
  for (const raw of list(cards, 'cards')) {
    const card = object(raw, 'card');
    const key = code(card.code);
    if (
      result.has(key) ||
      !STATES.has(card.state) ||
      !Number.isSafeInteger(card.attempt) ||
      card.attempt < 0 ||
      !['active', 'released', 'unknown', 'unowned'].includes(card.custody)
    ) {
      throw new TypeError('Invalid or duplicate King card.');
    }
    const owner = card.owner == null ? null : text(card.owner, 'owner', 128);
    result.set(key, { code: key, state: card.state, attempt: card.attempt, owner, custody: card.custody });
  }
  return result;
}
function mappingIndex(mappings, cards) {
  const byPr = new Map();
  const keys = new Set();
  for (const raw of list(mappings, 'mappings')) {
    const mapping = object(raw, 'mapping');
    const prNumber = number(mapping.number, 'mapping number');
    const cardCode = code(mapping.code);
    if (!['parent', 'child'].includes(mapping.role)) throw new TypeError('Invalid mapping role.');
    const key = prNumber + ':' + cardCode;
    if (keys.has(key)) throw new TypeError('Duplicate PR/card mapping.');
    keys.add(key);
    const entries = byPr.get(prNumber) ?? [];
    entries.push({
      code: cardCode,
      role: mapping.role,
      headSha: optionalSha(mapping.headSha, 'mapped head SHA'),
      card: cards.get(cardCode) ?? null,
    });
    byPr.set(prNumber, entries);
  }
  for (const entries of byPr.values()) entries.sort((a, b) => compare(a.code, b.code));
  return byPr;
}
function evidenceIndex(rows) {
  const result = new Map();
  for (const raw of list(rows, 'evidence')) {
    const row = object(raw, 'evidence row');
    const key = number(row.number, 'evidence number');
    if (result.has(key)) throw new TypeError('Duplicate PR evidence.');
    result.set(key, row);
  }
  return result;
}
function leadFor(pr, evidence, mappings) {
  const lead = evidence?.lead;
  if (
    !lead ||
    lead.headSha !== pr.headSha ||
    lead.scopeVerified !== true ||
    lead.sourceVerified !== true ||
    lead.ownershipVerified !== true ||
    lead.overlap !== 'none' ||
    !isReceipt(lead.scopeReceipt) ||
    !isReceipt(lead.ownershipReceipt)
  )
    return null;
  if (!mappings.some((item) => item.role === 'parent' && item.code === lead.parentCode && item.card)) return null;
  const scope = text(lead.scope, 'delivery scope', 1000);
  const changedPaths =
    lead.changedPaths == null
      ? null
      : list(lead.changedPaths, 'changed paths', 256).map((path) => text(path, 'changed path'));
  return {
    parentCode: lead.parentCode,
    // Stable across head changes, so an existing child should be refreshed rather than duplicated.
    deliveryKey: REPOSITORY + '#' + pr.number + ':' + lead.parentCode,
    scope,
    changedPaths: changedPaths === null ? null : [...new Set(changedPaths)].sort(compare),
    scopeReceipt: lead.scopeReceipt,
    ownershipReceipt: lead.ownershipReceipt,
    requiredEvidence: REQUIRED_EVIDENCE,
  };
}

/** A complete snapshot is necessary but never sufficient for an actionable lead. */
export function classifyOpenPullRequests(snapshot) {
  object(snapshot, 'snapshot');
  if (repo(snapshot.repository) !== REPOSITORY)
    throw new TypeError('Only the authorized mirror repository is supported.');
  const repositoryId = snapshot.repositoryId == null ? null : number(snapshot.repositoryId, 'repository ID');
  const originTip = optionalSha(snapshot.originTip, 'origin main tip');
  const mirrorTip = optionalSha(snapshot.mirrorTip, 'mirror main tip');
  const complete = [
    boolean(snapshot.prInventoryComplete, 'PR inventory completeness'),
    boolean(snapshot.kingInventoryComplete, 'King inventory completeness'),
    boolean(snapshot.mappingInventoryComplete, 'mapping completeness'),
  ].every(Boolean);
  const byNumber = new Map();
  const conflicts = new Map();
  for (const raw of list(snapshot.prs, 'PRs')) {
    const pr = normalizePr(raw, repositoryId);
    const previous = byNumber.get(pr.number);
    if (!previous) byNumber.set(pr.number, pr);
    else if (JSON.stringify(previous) !== JSON.stringify(pr)) {
      const heads = conflicts.get(pr.number) ?? new Set([previous.headSha]);
      heads.add(pr.headSha);
      conflicts.set(pr.number, heads);
    }
  }
  const cards = cardIndex(snapshot.cards);
  const mappings = mappingIndex(snapshot.mappings, cards);
  const evidence = evidenceIndex(snapshot.evidence);
  const inventoryComplete = complete && conflicts.size === 0;
  const refsPaired = originTip !== null && originTip === mirrorTip;
  const rows = [];
  for (const pr of [...byNumber.values()].sort((a, b) => a.number - b.number)) {
    const key = REPOSITORY + '#' + pr.number;
    const known = mappings.get(pr.number) ?? [];
    const receipt = evidence.get(pr.number);
    const conflict = conflicts.get(pr.number);
    const row = {
      key,
      url: 'https://github.com/' + REPOSITORY + '/pull/' + pr.number,
      ...pr,
      version: key + '@' + pr.headSha,
      mappings: known,
      ancestry: exactPair(receipt?.ancestry, pr.headSha, originTip, mirrorTip),
    };
    const set = (disposition, reason, extra = {}) => rows.push({ ...row, disposition, reason, ...extra });
    if (conflict) {
      set('incomplete-access', 'conflicting-pr-records', {
        headSha: null,
        version: null,
        headRepository: null,
        baseSha: null,
        baseRef: null,
        draft: null,
        updatedAt: null,
        kind: 'unknown',
        ancestry: { origin: 'unknown', mirror: 'unknown' },
        conflictingHeads: [...conflict].sort(compare),
      });
    } else if (!inventoryComplete || !originTip || !mirrorTip) {
      set('incomplete-access', 'inventory-or-ref-unavailable');
    } else if (
      known.some(
        (item) =>
          !item.card ||
          item.card.custody === 'unknown' ||
          (item.card.custody === 'unowned' && item.card.owner !== null) ||
          (item.card.custody === 'active' && item.card.owner === null)
      )
    ) {
      set('needs-evidence', 'unknown-card-custody');
    } else if (
      known.some((item) => item.headSha !== null && item.headSha !== pr.headSha) ||
      (receipt && receipt.observedHeadSha !== pr.headSha)
    ) {
      set('needs-evidence', 'head-changed');
    } else if (known.some((item) => OWNER_STATES.has(item.card.state) || item.card.custody === 'active')) {
      set('tracked', 'active-owner');
    } else {
      const delivered = refsPaired && exactDelivery(receipt, pr, originTip, mirrorTip);
      if (delivered) set('known-delivered-or-superseded', delivered.kind, { delivery: delivered });
      else if (known.some((item) => item.role === 'child')) set('tracked', 'existing-child');
      else if (receipt?.delivery) set('needs-evidence', 'delivery-proof-incomplete');
      else if (pr.kind === 'dependency' || pr.kind === 'experimental') set('separate', pr.kind);
      else if (pr.kind !== 'implementation') set('needs-evidence', 'kind-unknown');
      else if (!pr.headRepository || pr.baseRef !== 'main') set('needs-evidence', 'head-or-target-unavailable');
      else if (!refsPaired) set('needs-evidence', 'paired-refs-differ');
      else if (row.ancestry.origin !== 'absent' || row.ancestry.mirror !== 'absent') {
        set('needs-evidence', 'ancestry-or-surviving-scope-unproved');
      } else {
        const lead = leadFor(pr, receipt, known);
        if (lead && pr.draft) {
          set('actionable-draft-review-lead', 'verified-bounded-draft-review', {
            reviewLead: { ...lead, requiredEvidence: DRAFT_REVIEW_EVIDENCE },
          });
        } else if (lead) set('actionable-unowned-lead', 'verified-bounded-scope', { lead });
        else set('needs-evidence', 'scope-or-ownership-unproved');
      }
    }
  }
  const counts = {};
  for (const row of rows) counts[row.disposition] = (counts[row.disposition] ?? 0) + 1;
  return { repository: REPOSITORY, repositoryId, inventoryComplete, refsPaired, originTip, mirrorTip, counts, rows };
}
