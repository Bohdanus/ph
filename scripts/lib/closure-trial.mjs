/**
 * PEWORK-79 shadow report. Evaluate supplied receipts without changing a card or
 * deciding whether it may close. These observations are not authenticated here.
 * Missing historical evidence remains unknown. A withdrawal stays effective
 * until an explicit, later approval names the withdrawal it supersedes.
 */
import { DELIVERY_RECEIPT_SCHEMA, isFullSha } from './delivery-receipt.mjs';

const positive = (value) => Number.isSafeInteger(value) && value > 0;
const text = (value) => typeof value === 'string' && value.trim().length > 0;

export function trialClosure(code, observation) {
  const result = (status, next, receipts = []) => ({ reportOnly: true, status, next, receipts });
  if (!observation || !positive(observation.attempt)) return result('unknown', 'identify the exact attempt');
  const { attempt, candidate, currentAttempt } = observation;
  if (!positive(currentAttempt)) return result('unknown', 'verify the current attempt');
  if (currentAttempt > attempt) return result('superseded', 'use the current attempt and its receipts');
  if (currentAttempt < attempt) return result('unknown', 'verify the reported future attempt against history');
  if (!isFullSha(candidate)) return result('unknown', 'identify the exact candidate');
  if (!isFullSha(observation.currentCandidate)) return result('unknown', 'verify the current candidate');
  if (observation.currentCandidate !== candidate)
    return result('superseded', 'use the current candidate and its receipts');
  if (!text(observation.author) || !['A', 'B', 'C'].includes(observation.risk))
    return result('unknown', 'verify the author and applicable risk policy');

  const reviews = Array.isArray(observation.reviews) ? observation.reviews : [];
  const relevant = reviews.filter((r) => r && r.ticket === code && r.attempt === attempt && r.candidate === candidate);
  if (
    relevant.some(
      (r) =>
        !text(r.id) ||
        !text(r.actor) ||
        r.authority !== 'verified' ||
        !positive(r.sequence) ||
        !['approved', 'withdrawn'].includes(r.decision)
    )
  ) {
    return result('unknown', 'verify the identity, authority and order of matching review receipts');
  }
  const withdrawals = relevant.filter((r) => r.decision === 'withdrawn');
  const approvals = relevant.filter(
    (r) => r.decision === 'approved' && (observation.risk !== 'C' || r.actor !== observation.author)
  );
  const uniqueIds = new Set(relevant.map((r) => r.id));
  if (uniqueIds.size !== relevant.length) return result('unknown', 'resolve conflicting review receipt identities');
  // An approval must explicitly supersede every withdrawal for this exact artifact.
  const approval = approvals.find((r) =>
    withdrawals.every((w) => r.sequence > w.sequence && Array.isArray(r.supersedes) && r.supersedes.includes(w.id))
  );
  if (withdrawals.length && !approval) {
    return result(
      'withdrawn',
      'obtain a fresh authorized decision for this candidate',
      withdrawals.map((r) => r.id)
    );
  }
  if (!approval) return result('unknown', 'obtain an attributable review receipt');

  const coverage = observation.riskCoverage;
  if (
    observation.risk === 'C' &&
    (!coverage ||
      coverage.authority !== 'verified' ||
      !text(coverage.id) ||
      coverage.ticket !== code ||
      coverage.attempt !== attempt ||
      coverage.candidate !== candidate ||
      !Array.isArray(coverage.checks) ||
      !coverage.checks.length ||
      !coverage.checks.every(text))
  )
    return result('unknown', 'verify named CI coverage of the critical invariant');

  const delivery = observation.delivery;
  if (
    !delivery ||
    delivery.schema !== DELIVERY_RECEIPT_SCHEMA ||
    delivery.ticket !== code ||
    delivery.attempt !== attempt ||
    delivery.candidate !== candidate
  ) {
    return result('unknown', 'obtain the matching delivery receipt', [approval.id]);
  }
  if (
    delivery.proof !== 'delivered-and-proven' ||
    !Array.isArray(delivery.ci?.results) ||
    !delivery.ci.results.length ||
    delivery.ci.results.some((r) => r?.status !== 'passed') ||
    !['origin', 'mirror'].every((name) =>
      ['at-candidate', 'contains-candidate'].includes(delivery.endpoints?.[name]?.state)
    )
  ) {
    const missing = Array.isArray(delivery.missing) ? delivery.missing.find((m) => text(m?.next)) : null;
    return result('incomplete', missing?.next ?? 'verify origin, mirror and named applicable CI', [approval.id]);
  }
  if (delivery.ci.results.some((r) => r.newerFailedRun)) {
    return result('unknown', 'classify the newer failure of a named result', [approval.id]);
  }
  if (
    observation.risk === 'C' &&
    !coverage.checks.every((name) => delivery.ci.results.some((r) => r.name === name && r.status === 'passed'))
  ) {
    return result('unknown', 'obtain passing results for the verified critical checks', [coverage.id, approval.id]);
  }
  return result('observed-complete', 'review supplied receipts under the existing closure policy', [
    ...withdrawals.map((r) => r.id),
    ...(observation.risk === 'C' ? [coverage.id] : []),
    approval.id,
  ]);
}
