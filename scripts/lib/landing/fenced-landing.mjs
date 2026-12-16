import { isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { confirmAdmission, createFenceHook, createGitReader, normalizeClaim } from './attempt-fence.mjs';

/**
 * The runtime owns identity, the original claim pins and the authoritative held list.
 * No actor, handoff or empty hold list is inferred from CLI arguments.
 */
export async function prepareLandingFence({ authority, pins, cwd, chatId }) {
  if (
    !authority ||
    typeof authority.loadClaim !== 'function' ||
    typeof authority.read !== 'function' ||
    typeof authority.held !== 'function'
  )
    throw new Error('an approved landing authority is required');
  const raw = await authority.loadClaim({ branch: pins.branch, incoming: pins.incomingSha, chatId });
  const claim = normalizeClaim(raw);
  if (
    !claim.claimEventId ||
    !claim.expectedCandidate ||
    claim.expectedCandidate !== pins.incomingSha ||
    claim.incoming !== pins.incomingSha ||
    claim.handoff !== null
  ) {
    throw new Error(
      'landing authority must supply the original claim event and reviewed candidate; handoffs require a verified authority'
    );
  }
  let decision;
  const beforeCompareAndSwap = createFenceHook({
    claim,
    king: authority,
    git: createGitReader({ cwd, requireHeldObjects: true }),
    held: async () => {
      const entries = await authority.held();
      if (!Array.isArray(entries)) throw new Error('the authoritative held list is unavailable');
      return entries;
    },
    onDecision: (result) => {
      decision = result;
    },
  });
  return {
    beforeCompareAndSwap,
    async confirm() {
      if (!decision?.admit) throw new Error('no admitted landing to confirm');
      return confirmAdmission({ decision, king: authority });
    },
  };
}

export async function loadLandingAuthority(modulePath, context) {
  if (!modulePath || !isAbsolute(modulePath))
    throw new Error('PH_LANDING_FENCE_ADAPTER must be an absolute approved runtime module path');
  const adapter = await import(pathToFileURL(modulePath).href);
  if (typeof adapter.createLandingAuthority !== 'function')
    throw new Error('landing authority adapter is missing its factory');
  return adapter.createLandingAuthority(context);
}

/** A ref may have advanced even when a later CAS follow-up failed. Always confirm that case. */
export async function confirmFencedOutcome(result, fence) {
  if (!fence || (result.status !== 'landed' && result.landed !== true)) return { exitCode: result.exitCode };
  let confirmation;
  try {
    confirmation = await fence.confirm();
  } catch {
    confirmation = { status: 'unconfirmed' };
  }
  return {
    exitCode: confirmation.status === 'confirmed' && result.status === 'landed' ? result.exitCode : 2,
    confirmation,
  };
}
