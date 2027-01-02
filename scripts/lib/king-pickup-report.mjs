// Read-only analysis of a locally supplied, redacted snapshot. Evidence is asserted by
// the caller; this module cannot authenticate it or authorize a claim.
const CODE = /^PEWORK-[1-9][0-9]{0,15}$/;
const STATES = new Set(['Proposed', 'Claimed', 'In progress', 'Blocked', 'Review', 'Done']);
const MAX_ROWS = 2000;
const FLOOR = 10;
const TARGET = 25;
// The kind of work a card asks for, as the caller's authorized classification gives it; nothing here reads it from a
// title or a label. `coding` includes tests and docs, `research` reference work, `decision` anything waiting on one or
// deferred, `delivery` publication, review and recovery. `unknown`, or no category at all, is a card nobody classified.
const WORK = ['coding', 'research', 'decision', 'delivery', 'unknown'];
const FLAGS = ['unowned', 'prescreen', 'held', 'duplicate', 'landed', 'sourceVerified', 'ownershipVerified'];

function object(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new TypeError(label + ' must be an object.');
  return value;
}

function rows(value, label, max = MAX_ROWS) {
  if (!Array.isArray(value) || value.length > max) throw new TypeError(label + ' must be a bounded array.');
  return value;
}

function count(value, label) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 0) throw new TypeError(label + ' must be a nonnegative safe integer.');
  return value;
}

function add(a, b) {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) throw new RangeError('Usage total exceeds safe integer range.');
  return sum;
}

/** `publicationBlockers: []` is the verdict of public.dependency_publication_blockers; anything else is unproven. */
const isPublished = (card) => Array.isArray(card.publicationBlockers) && card.publicationBlockers.length === 0;

function inventory(snapshot) {
  const complete = snapshot.inventoryComplete === true;
  const cards = rows(snapshot.cards, 'cards');
  const byCode = new Map();
  let edges = 0;
  for (const card of cards) {
    object(card, 'card');
    if (typeof card.code !== 'string' || !CODE.test(card.code) || !STATES.has(card.state) || byCode.has(card.code)) {
      throw new TypeError('Invalid or duplicate card identity or state.');
    }
    if (
      !Array.isArray(card.dependencies) ||
      card.dependencies.length > MAX_ROWS ||
      card.dependencies.some((code) => typeof code !== 'string' || !CODE.test(code)) ||
      new Set(card.dependencies).size !== card.dependencies.length ||
      card.dependencies.includes(card.code)
    ) {
      throw new TypeError('Invalid card dependencies.');
    }
    for (const flag of FLAGS) {
      if (card[flag] != null && typeof card[flag] !== 'boolean') throw new TypeError('Invalid card flag.');
    }
    if (card.workCategory != null && !WORK.includes(card.workCategory)) {
      throw new TypeError('Invalid card work category.');
    }
    count(card.attempt, 'attempt');
    edges += card.dependencies.length;
    if (edges > 20_000) throw new RangeError('Dependency count exceeds the report limit.');
    byCode.set(card.code, card);
  }
  const counts = { offerable: 0, excluded: 0, unknown: 0 };
  const reasons = {};
  const byCategory = { coding: 0, research: 0, decision: 0, delivery: 0, unknown: 0 };
  for (const card of cards) {
    let reason;
    let category = 'excluded';
    if (card.state !== 'Proposed' || card.unowned === false) reason = 'state-or-owner';
    else if (card.attempt != null && card.attempt > 0) reason = 'retry-needs-receipt';
    else if (card.prescreen === true || card.held === true || card.duplicate === true || card.landed === true) {
      reason = 'prescreen-hold-duplicate-or-landed';
    } else if (card.dependencies.length > 0 && !isPublished(card)) {
      // PEWORK-2222: only the database verdict releases a dependency. A prerequisite's Done state does not.
      reason = card.dependencies.some((code) => byCode.has(code) && byCode.get(code).state !== 'Done')
        ? 'dependency-open'
        : 'dependency-unpublished';
    } else if (
      card.attempt !== 0 ||
      card.unowned !== true ||
      card.prescreen !== false ||
      card.held !== false ||
      card.duplicate !== false ||
      card.landed !== false ||
      card.sourceVerified !== true ||
      card.ownershipVerified !== true ||
      card.dependencies.some((code) => !byCode.has(code))
    ) {
      category = 'unknown';
      reason = 'evidence-incomplete';
    } else {
      category = 'offerable';
      reason = 'verified';
    }
    counts[category]++;
    reasons[reason] = (reasons[reason] ?? 0) + 1;
    if (category === 'offerable') byCategory[card.workCategory ?? 'unknown']++;
  }
  const known = complete && counts.unknown === 0;
  // An offerable card nobody has classified could be either, so the coding reserve is then unknown, not smaller.
  const codingKnown = known && byCategory.unknown === 0;
  return {
    ...counts,
    totalOfferable: known ? counts.offerable : null,
    floor: FLOOR,
    target: TARGET,
    floorMet: known ? counts.offerable >= FLOOR : null,
    targetMet: known ? counts.offerable >= TARGET : null,
    inventoryComplete: complete,
    reasons,
    practical: {
      byCategory,
      totalOfferable: codingKnown ? byCategory.coding : null,
      floorMet: codingKnown ? byCategory.coding >= FLOOR : null,
      targetMet: codingKnown ? byCategory.coding >= TARGET : null,
    },
  };
}

// Events are ordered, redacted receipts. Only events before the first edit count.
// Input tokens include cached tokens; cached tokens are a subset, never added twice.
function sessionUsage(raw) {
  const session = object(raw, 'session');
  const events = rows(session.events, 'events', 10000);
  let firstEdit = false;
  let calls = 0;
  let input = 0;
  let output = 0;
  let cached = 0;
  let inputKnown = true;
  let outputKnown = true;
  let cachedKnown = true;
  for (const event of events) {
    object(event, 'event');
    if (event.kind === 'edit') {
      firstEdit = true;
      break;
    }
    if (event.kind !== 'call') throw new TypeError('Expected call or edit event.');
    const i = count(event.inputTokens, 'inputTokens');
    const o = count(event.outputTokens, 'outputTokens');
    const c = count(event.cachedInputTokens, 'cachedInputTokens');
    if (i !== null && c !== null && c > i) throw new TypeError('Cached tokens exceed input tokens.');
    calls++;
    if (i === null) inputKnown = false;
    else input = add(input, i);
    if (o === null) outputKnown = false;
    else output = add(output, o);
    if (c === null || i === null) cachedKnown = false;
    else cached = add(cached, c);
  }
  const complete = session.complete === true && firstEdit;
  return {
    calls: complete ? calls : null,
    inputTokens: complete && inputKnown ? input : null,
    outputTokens: complete && outputKnown ? output : null,
    cachedInputTokens: complete && cachedKnown ? cached : null,
  };
}

export function reportPickup(raw) {
  const snapshot = object(raw, 'snapshot');
  const reserve = inventory(snapshot);
  const rawSessions = rows(snapshot.sessions, 'sessions', 1000);
  let eventCount = 0;
  for (const session of rawSessions) {
    object(session, 'session');
    eventCount += rows(session.events, 'events', 10_000).length;
    if (eventCount > 20_000) throw new RangeError('Event count exceeds the report limit.');
  }
  const sessions = rawSessions.map(sessionUsage);
  const usage = {};
  for (const field of ['calls', 'inputTokens', 'outputTokens', 'cachedInputTokens']) {
    const known = sessions.filter((s) => s[field] !== null);
    usage[field] = {
      knownSessions: known.length,
      unknownSessions: sessions.length - known.length,
      total:
        known.length === sessions.length && sessions.length > 0 ? known.reduce((n, s) => add(n, s[field]), 0) : null,
    };
  }
  return { version: 1, reserve, usage };
}
