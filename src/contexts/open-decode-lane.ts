/**
 * PEWORK-1504, PEWORK-1642: the one custody shared by File > Open and drag-and-drop, so two large images are never decoded at
 * once. The first command to take it wins, and a command that finds it taken is refused with nothing changed: it does not count
 * as a request, ask a question, open a chooser, queue, or invalidate the holder's approval.
 *
 * A command takes the custody synchronously with `reserve()`, BEFORE its first question or chooser, and carries the same
 * reservation into `enter()`, which turns it into the physical decode custody. The custody is held until the decoded image has
 * been published or refused: an `<img>` may defer its pixel decode to the `createImageBitmap` that publishing runs, so ending
 * custody at the loader's promise would let the next decode overlap it. A reservation ends exactly once in effect: when its
 * command is declined, cancelled or fails before a decode starts (`release()`), or when the decode custody it became ends.
 * Elapsed time never ends a custody: a load may be stuck and still holding its memory, so once a custody has been held for
 * `OPEN_STUCK_AFTER_MS` (counted from the hold, and again from the decode that takes it over) a refused command is only told
 * that a reload is needed.
 */
import { releaseCanvas } from '../util/release-canvas.ts';
import { StaleOwnerError } from './foreground-authority.ts';
import {
  createOpenPhysicalScope,
  openPhysicalScope,
  type OpenPhysicalScope,
  type RefusalReason,
} from './open-physical-scope.ts';
import type { ReplacementApproval } from './UnsavedChangesContext.tsx';
import type { ImageUploadResponse } from './useFile.tsx';

/** How long the custody may be held before a refused command tells the user that only its ending, or a reload, opens another. */
export const OPEN_STUCK_AFTER_MS = 60_000;

/** `overtaken`: the document changed before this file could be decoded. */
export type OpenDropReason = 'overtaken' | 'failed';

/**
 * What became of the decoded data, as the publisher knows it. `accepted`: a document holds it now, so it is never freed.
 * `refused`: the publisher opened nothing from it, so it belongs to no one and is freed. No outcome (the publisher threw, or
 * did not say) leaves it alone unless the claim's own guard was asked and refused, or the claim was never live: the command had
 * already stopped wanting the file when its decode settled.
 */
export type OpenOutcome = 'accepted' | 'refused';

/**
 * What an Open's import is given with a decoded file: bound to that exact result and to the live claim that decoded it. It can say
 * whether the result is still admitted and whether it was accepted, and nothing else: it cannot be spent by the import, only by the
 * Store at the commit that publishes the file (`beginAcceptance`). So a result is accepted when, and only when, a document was
 * published from it, and the claim settles its decoded backing by that record, not by what a caller says became of it.
 */
export interface ResultReceipt {
  /** The exact decoded result this receipt belongs to. */
  readonly data: ImageUploadResponse;
  /** The claim is live and the result has not been accepted. Asks and records nothing. */
  admits: () => boolean;
  /** The claim is live (accepted or not): the caller's authority to keep working. */
  bound: () => boolean;
  /** Whether a document was published from the result. */
  accepted: () => boolean;
}

/**
 * The Store's publication of one result. While it is open the claim cannot be taken out from under it: a `release` that arrives
 * meanwhile (a retirement callback of the outgoing document asks one) waits until the publication ends, so the data the new
 * document holds is never freed by a refusal made in the middle of taking it.
 */
interface PublicationSection {
  open: boolean;
  deferred: (() => void) | null;
}

/** What the Store holds while it publishes a result: accept it once the document that holds it is published, and close. */
export interface ResultAcceptance {
  /** The result is in a published document. True once; a closed acceptance never accepts. */
  commit: () => boolean;
  /** Ends the publication; a release that waited is made now. Safe after `commit`, and safe twice. */
  close: () => void;
}

/** The receipts a claim issued, each with the one way to open its publication: a look-alike has none, so it authorizes nothing. */
const receiptSpenders = new WeakMap<object, () => ResultAcceptance | null>();

export function isIssuedReceipt(receipt: unknown): receipt is ResultReceipt {
  return typeof receipt === 'object' && receipt !== null && receiptSpenders.has(receipt);
}

/**
 * Opens the publication of the result a receipt names, for the Store's commit of a replacement: null for anything but a receipt a
 * claim issued, while that claim is live, the result not yet accepted and no other publication of it open. Only the Store takes
 * this (a scan test pins the importers). It is opened before the outgoing document is disposed, so the claim holds through every
 * callback that disposal runs, and the acceptance is taken where the document is published.
 */
export function beginAcceptance(receipt: unknown): ResultAcceptance | null {
  if (typeof receipt !== 'object' || receipt === null) return null;
  return receiptSpenders.get(receipt)?.() ?? null;
}

/** Issues the receipt of `data` for a claim whose lifetime is `held`. Private to the lane: only a claim makes one. */
function issueResultReceipt(
  data: ImageUploadResponse,
  held: () => boolean,
  section: PublicationSection
): ResultReceipt {
  let accepted = false;
  const receipt: ResultReceipt = Object.freeze({
    data,
    bound: () => held(),
    admits: () => !accepted && held(),
    accepted: () => accepted,
  });
  receiptSpenders.set(receipt, () => {
    if (accepted || section.open || !held()) return null;
    section.open = true;
    let closed = false;
    return {
      // Past the opening check the claim cannot have been released (that waits), so what the document holds is accepted even if the
      // lane was torn down meanwhile: the result is in a document now, and must not be freed as a refused one.
      commit: () => {
        if (closed || accepted) return false;
        accepted = true;
        return true;
      },
      close: () => {
        if (closed) return;
        closed = true;
        section.open = false;
        const waiting = section.deferred;
        section.deferred = null;
        waiting?.();
      },
    };
  });
  return receipt;
}

export interface OpenClaim {
  readonly data: ImageUploadResponse;
  /** This result's receipt, for the import that accepts it. */
  readonly receipt: ResultReceipt;
  /** The approval to publish under. Once the provider is gone it neither asks anything nor allows it. */
  guard: (approval?: ReplacementApproval) => ReplacementApproval;
  /**
   * Whether the custody this claim was made under is still the one held, in the lifetime it began in, and the command still
   * wanted the file when its decode settled. It asks nothing and records nothing, so a publisher may ask it before every
   * expensive step; once it is false it stays false, and a command that had already stopped wanting the file gets a claim for
   * which it is false from the start. It is the caller's authority to keep working, which the approval's own question (asked
   * only at the point of replacement) is not.
   */
  isLive: () => boolean;
  /**
   * Ends the custody, so the next command may take it, and frees the data if the outcome says nobody holds it. Safe to call twice.
   * Asked while the Store publishes this claim's result, it waits until that publication ends, and the first one asked is the one made.
   */
  release: (outcome?: OpenOutcome) => void;
  /**
   * Runs `fn`, the publication of this claim's file, as the owner of the custody: the Store's foreground gate admits the writes `fn`
   * makes synchronously while this custody is still the one held (PEWORK-1749). A claim that is no longer live runs `fn` as anyone
   * would, so the gate refuses what it writes. `fn` must not await: the delegation ends when it returns.
   */
  runAsOwner: <T>(fn: () => T) => T;
}

/** A command's hold on the lane before it has a file: taken synchronously, before any question or chooser. */
/**
 * Runs `fn` as the publication of the command that holds `reservation`, when it is a real hold; a stand-in without the method (a test
 * double that only answers `isLive`) runs `fn` as it is. A hold that is no longer live, or has been promoted to a decode (which publishes under its claim's receipt, not this runner), throws `StaleOwnerError` and runs nothing.
 */
export function runAsReservedOwner<T>(reservation: OpenReservation, fn: () => T): T {
  return typeof reservation.runAsOwner === 'function' ? reservation.runAsOwner(fn) : fn();
}

export interface OpenReservation {
  /**
   * The hold's own lifetime, asking and recording nothing: false once it was given back, replaced, taken over and ended, or the
   * lane it was taken in was torn down (even once remounted), and never true again. A command that waits on a question, a
   * dialog or a renewal asks it before it goes on, so a hold whose lane was retired, and whose custody another command may
   * hold by now, stops instead of finishing what it began (PEMSG-7510).
   */
  isLive: () => boolean;
  /**
   * Ends the hold when no decode took it over; a no-op once one did (the claim's `release` then ends the custody) and when
   * called twice. Safe to call from every exit of the command, so none can strand the lane.
   */
  release: () => void;
  /**
   * Runs `fn` as the publication of this command while it holds (a New writes its blank document as the owner of the document it
   * reserved). Throws `StaleOwnerError`, running nothing, once the hold is not live or has been promoted to a decode: the decode
   * publishes under its claim's receipt, so a copy of this runner kept across the promotion is nobody's. The Store admits only what is
   * written inside.
   */
  runAsOwner: <T>(fn: () => T) => T;
}

export interface OpenDecodeLane {
  /**
   * Takes the custody for a command that has not chosen a file yet, or returns `null` when it is taken, and says so. Nothing
   * else changes on a refusal.
   */
  reserve: () => OpenReservation | null;
  /**
   * Resolves with the claim on this file's decoded data, or `null` when it was dropped or refused, when its hold was given back
   * or replaced while `isWanted` ran (nothing is reported then), or when the lane was unmounted before the decode ended (the
   * result is freed) or the decode stopped because the file stopped being wanted. Rejects when the decode fails in the lifetime
   * it began in. `reservation` is the command's own hold; without one the file takes the custody itself, or is refused when it
   * is taken. `isWanted` is asked before the decode starts and before each expensive step of it; once it has answered no, or
   * thrown, it is not asked again and stays a no. A decode that ran to its end is handed out as a claim whatever `isWanted` says
   * then; asked once more at that moment, a no makes it a claim that is not live (its `isLive` and guard refuse), so the
   * publisher refuses it and frees the data. Before any of that, a file is refused (`null`, its hold given back and the refusal said)
   * while memory an earlier command owned is not confirmed freed: no decoder or canvas is allocated beside it (PEMSG-7462).
   */
  enter: (file: File, isWanted: () => boolean, reservation?: OpenReservation | null) => Promise<OpenClaim | null>;
  /**
   * Whether `reservation` is this lane's live hold: taken in the lifetime that is running, with no decode yet and not given
   * back, replaced or unmounted. Anything else (a stale, forged, absent or already-entered handle) is not the custody.
   */
  holds: (reservation: OpenReservation | null | undefined) => boolean;
  /**
   * For a command that decodes by itself (Add Photo): turns its live hold into the decode custody of the file `name`, which the
   * refusal notices then name, and which unmount does not end. Returns the function that ends it, once the command's own physical
   * work has settled (idempotent), or `null` when `reservation` is not this lane's live hold (stale, forged, already begun, given
   * back, or its lifetime ended), in which case nothing changed and nothing started; also `null`, with the hold ended and the refusal
   * said, when memory an earlier command left unconfirmed keeps every producer the lane admits out (see `enter`).
   */
  begin: (reservation: OpenReservation | null | undefined, name: string) => OpenCustody | null;
  mount: () => void;
  /**
   * Ends the holds that have no decode and forgets nothing that is decoding: a read or decode already running cannot be
   * stopped, it keeps the custody until it ends and its result is discarded. The load is told (its `isWanted` turns false) and
   * stops at its next guard, before the next expensive step.
   */
  unmount: () => void;
}

interface LaneReports {
  dropped: (fileName: string, reason: OpenDropReason) => void;
  /** A command was refused because the custody is taken: `holder` is the file being decoded, or null before a file is chosen. */
  busy: (holder: string | null, stuck: boolean, reason?: RefusalReason) => void;
  /** A command took the custody of an idle lane: earlier reports are about finished business. */
  started: () => void;
  /** The custody ended, however it did: a notice that a command was refused for want of it is out of date. */
  idle: () => void;
  /**
   * A file was refused before any decode because memory an earlier command owned is not confirmed freed (PEMSG-7462). Said as a
   * stuck custody (a reload is needed) when the host has no notice of its own.
   */
  unconfirmed?: () => void;
  /**
   * A file was refused before any decode because a document gesture (a stroke, a drag, a pending edit) is open (PEWORK-1749): that
   * command was admitted first and settles first, and a decode that began beside it would have the Store refuse the commit it ends
   * with. Said as a busy custody when the host has no notice of its own.
   */
  gestureOpen?: () => void;
}

/**
 * The custody a command that does its own decode holds once `begin` turned its hold into one. Calling it ends the custody when
 * that command's work has settled. `isLive()` is the exact custody's own lifetime, asking and recording nothing: false once the
 * lane that gave it was torn down or the custody was replaced, and never true again, so the command stops at its next check
 * while the custody itself goes on until it is ended.
 */
export type OpenCustody = (() => void) & {
  isLive: () => boolean;
  /** Runs `fn`, a synchronous publication, as the owner of this custody (see `OpenClaim.runAsOwner`). */
  runAsOwner: <T>(fn: () => T) => T;
};

/**
 * What holds the custody: a command that has not chosen a file, or the decode of one. A hold is the exact handle `reserve` issued
 * (PEWORK-1752): the lane compares that object, so a copy of it, a spread of its fields or a forged look-alike is not the hold.
 */
type Custody =
  | { token: symbol; phase: 'reserved'; handle: OpenReservation; born: number }
  | { token: symbol; phase: 'decoding'; name: string };

/**
 * One try at freeing what a result that no document holds still owns. Each canvas, each side of it and each layer record is tried
 * on its own, so one that cannot be reset or read stops nothing else, and nothing is thrown: the custody and the caller's own
 * answer stand. It answers whether anything is still not confirmed freed, and pushes what threw onto `failures`.
 *
 * Confirmed means only that the step took effect where it can be read back: a canvas that reads 0 by 0, an image whose source was
 * removed without an error. It is not a measure of what the browser holds. A canvas or a layer that cannot be read at all is not
 * confirmed, and neither is one whose reset did not take.
 */
function retirePass(data: ImageUploadResponse, failures: unknown[]): boolean {
  let unconfirmed = false;
  const attempt = (step: () => boolean) => {
    try {
      if (step()) unconfirmed = true;
    } catch (error) {
      failures.push(error);
      unconfirmed = true;
    }
  };
  if ('image' in data) {
    attempt(() => {
      data.image.removeAttribute?.('src');
      return false;
    });
  } else if ('document' in data) {
    attempt(() => {
      const layers = data.document.layers;
      // Each canvas once, however many layers share it. The keys are listed first and each record is read on its own, so a record
      // that cannot be read does not hide the ones beside it.
      const seen = new Set<unknown>();
      for (const key of Object.keys(layers)) {
        attempt(() => {
          const raster = layers[key]?.bitmap as
            { getContext?: unknown; width: number; height: number } | null | undefined;
          if (!raster?.getContext || seen.has(raster)) return false;
          seen.add(raster);
          const standing = () => raster.width !== 0 || raster.height !== 0;
          // A canvas that already reads 0 by 0 has nothing left to give back, which is also what a repeated try finds.
          if (standing()) releaseCanvas(raster);
          return standing();
        });
      }
      return false;
    });
  }
  return unconfirmed;
}

/**
 * Frees the pixels of a result that no document holds. What cannot be confirmed freed is registered with the page scope as a
 * question every producer the lane admits asks before it starts (PEWORK-1747, `OpenPhysicalScope.unconfirmed`): it tries the
 * freeing again, answers yes while any of it is still not confirmed, and removes itself once it is. So a refused file whose backing
 * would not reset keeps independent Opens, drops, Add Photo and Recover out, beside the lane that refused it and a replaced
 * provider's, exactly as long as the memory is not confirmed gone, and no longer. It holds the result it cannot free, and nothing
 * of an accepted one.
 */
function discard(data: ImageUploadResponse, scope: OpenPhysicalScope) {
  const failures: unknown[] = [];
  // Enrol before executing even the first cleanup callback: another producer must not start from inside it.
  scope.retire(data, () => !retirePass(data, failures));
  if (failures.length > 0) {
    // Reporting is the last thing a hand-back does and never decides it: a console that throws must not skip what follows.
    try {
      console.error('Open: freeing a result nobody holds failed', failures);
    } catch {
      // Nothing more can be said.
    }
  }
}

export function createOpenDecodeLane(
  /** `isWanted` turns false once the lane was unmounted or the command stopped wanting the file: a decode asks it before each expensive step and stops there. */
  decode: (file: File, isWanted: () => boolean) => Promise<ImageUploadResponse>,
  reports: LaneReports,
  /**
   * What every lane of the page can see of the custodies that are physically running (see `open-physical-scope.ts`). The app's
   * provider passes the page's scope, so a provider that is replaced while its decode is still running cannot let the new one
   * start another beside it; a lane made without one has a scope of its own and behaves as it always did.
   */
  physical: OpenPhysicalScope = createOpenPhysicalScope(),
  /**
   * Whether a document gesture is open. The first command admitted owns the document: a producer starts nothing while one is, as a
   * stroke starts nothing while a decode holds the page, so the two never end in a write the Store refuses (PEWORK-1749).
   */
  gestureIsOpen: () => boolean = () => false
): OpenDecodeLane {
  /** This lane, for the scope's notices to the lanes that are not it. */
  const self = {};
  /** Undoes this lane's registrations in the scope; each ends only its own. */
  let unwatch: Array<() => void> = [];
  let mounted = true;
  /**
   * Counts unmounts. A hold or a decode belongs to the lifetime it began in: a provider that was torn down and mounted again
   * is a new one, so it never gets a claim, a current approval or a free custody from what the old one began. The physical
   * custody is still kept until the old decode has ended.
   */
  let lifetime = 0;
  const alive = (born: number) => mounted && lifetime === born;
  /** Set before any report is made, so a report that re-enters or throws finds the custody taken and cannot strand it. */
  let custody: Custody | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** The decode has been waited on for the whole bound. */
  let overdue = false;

  function stopClock() {
    clearTimeout(timer);
    timer = undefined;
    overdue = false;
  }

  /** Counts from now: a hold gets a bound of its own, and the decode that takes it over starts the count again. */
  function startClock() {
    stopClock();
    timer = setTimeout(() => {
      overdue = true;
    }, OPEN_STUCK_AFTER_MS);
  }

  /** Ends the custody the token holds; one that is no longer held (ended before, or taken by another) is left alone. */
  function end(token: symbol) {
    if (custody?.token !== token) return;
    custody = null;
    physical.release(token);
    stopClock();
    try {
      reports.idle();
    } catch (error) {
      // The custody is already free: a notice that fails strands nothing, and neither does a sink that fails.
      try {
        console.error('Open: the notice that the lane is free failed', error);
      } catch {
        // The other lanes are still told below.
      }
    }
    // Another lane of the page may have refused a command for want of this custody: it is told too, and one that fails strands nothing.
    physical.notifyIdle(self);
  }

  /**
   * The publication of the custody `token` names, for the command that holds `permitted`. A command that no longer holds it runs
   * nothing and is told so: it must not make a write as anyone would, which an idle editor admits (PEMSG-7819).
   */
  function ownerRunner(token: symbol, permitted: () => boolean, result?: object): <T>(fn: () => T) => T {
    return <T>(fn: () => T): T => {
      if (!permitted()) throw new StaleOwnerError();
      return physical.delegate(token, permitted, fn, result);
    };
  }

  /** Whether memory an earlier command owned is still not confirmed freed; each question tries once more to confirm it. */
  const memoryIsUnconfirmed = (): boolean => physical.memoryUnconfirmed();

  /** A question that cannot answer is not an answer that no gesture is open. */
  function gestureHolds(): boolean {
    try {
      return gestureIsOpen();
    } catch (error) {
      try {
        console.error('Open: the question whether a gesture is open failed', error);
      } catch {
        // The sink failed; the refusal stands.
      }
      return true;
    }
  }

  function refuseGestureOpen() {
    try {
      if (reports.gestureOpen) reports.gestureOpen();
      else reports.busy(null, false);
    } catch (error) {
      console.error('Open: the notice about a refused file failed', error);
    }
  }

  function refuseUnconfirmed() {
    try {
      if (reports.unconfirmed) reports.unconfirmed();
      else reports.busy(null, true);
    } catch (error) {
      console.error('Open: the notice about a refused file failed', error);
    }
  }

  function refuse(
    holder: string | null = custody?.phase === 'decoding' ? custody.name : null,
    reason: RefusalReason = 'open'
  ) {
    try {
      if (reason !== 'open') reports.busy(holder, overdue, reason);
      else reports.busy(holder, overdue);
    } catch (error) {
      console.error('Open: the notice about a refused command failed', error);
    }
  }

  /** The custody record when `handle` is the exact hold the lane issued, still reserved and in the lifetime it began in; else null. */
  function reservedBy(handle: OpenReservation | null | undefined) {
    return custody?.phase === 'reserved' && custody.handle === handle && alive(custody.born) ? custody : null;
  }

  function reserve(): OpenReservation | null {
    const born = lifetime;
    if (!mounted) return null;
    if (custody) {
      refuse();
      return null;
    }
    // A custody this lane does not hold is another (replaced) provider's decode that has not ended: not free, whatever this lane knows.
    const elsewhere = physical.decoding();
    if (elsewhere !== null) {
      refuse(elsewhere);
      return null;
    }
    // Another lane's hold that has not started to decode is as much a custody: its command may be asking a question or showing a
    // chooser, and a second command of another lane asking beside it is what the hold is for (PEMSG-7566).
    if (physical.hasHold()) {
      refuse(null);
      return null;
    }
    // The command admitted first owns the document (PEWORK-1749): a stroke, a drag or a pending edit that is open settles before any
    // file is asked about, so no question is put over it and nothing is half-opened beside it. A gesture that opens later, while a
    // chooser is showing, is stopped again where the hold turns into a decode.
    if (gestureHolds()) {
      refuseGestureOpen();
      return null;
    }
    // The question above ran page code that may have reserved in this lane or another, torn this lane down or begun a decode: a
    // request takes the custody only while it is still free and in the lifetime it began in, so a reentrant reservation is never
    // overwritten and never strands the one that was made first (PEWORK-1752).
    if (!alive(born)) return null;
    const token = Symbol('open-custody');
    // The scope takes the hold only while nothing holds, whatever this lane knows, and the two are one step: no code runs between.
    if (custody || !physical.hold(token)) {
      if (!custody && physical.hasUnsettledMemory() && !physical.topologyHeld() && !physical.heavyHeld()) {
        refuseUnconfirmed();
        return null;
      }
      // With no custody of a file anywhere, what refused it is a topology command (a switch, a close) that holds the page.
      refuse(
        undefined,
        custody ? 'open' : physical.topologyHeld() ? 'topology' : physical.heavyHeld() ? 'heavy' : 'open'
      );
      return null;
    }
    const handle: OpenReservation = Object.freeze({
      // The hold's own lifetime: it stays live through the decode it became, and ends with the custody.
      isLive: () => alive(born) && custody?.token === token,
      release: () => {
        if (reservedBy(handle)) end(token);
      },
      // A reservation publishes only its own command (a New writes its blank document as the owner). Once it is promoted, the
      // decode it became publishes under its claim's receipt, and this runner, which carries none, is no longer anyone's: a
      // retained copy of it would otherwise replace the document with a result nothing decoded.
      runAsOwner: ownerRunner(token, () => alive(born) && custody?.token === token && custody.phase === 'reserved'),
    });
    custody = { token, phase: 'reserved', handle, born };
    // Recorded in the scope before any report, so a report that reserves in another lane finds this hold.
    startClock();
    try {
      reports.started();
    } catch (error) {
      // The custody is already taken and is the caller's to release: a notice that fails strands nothing.
      console.error('Open: the notice about a started command failed', error);
    }
    // The notice may have ended this hold (an unmount ends every hold that has no decode, and a release ends its own) and let
    // another command take the custody: the command that asked is then not admitted, and counts and asks nothing.
    return reservedBy(handle) ? handle : null;
  }

  /**
   * `commandWanted` is the command's answer, asked once when the decode settled and never again: a command that no longer wanted
   * the file then gets a claim that is not live from the start, whose guard refuses and whose data the lane frees on release
   * unless the publisher says it accepted it; a publisher that ignores `isLive` and the guard keeps what it opened. It is frozen
   * on purpose: the import moves the revision the command's question compares, so asking it again during the import would end
   * the very import that was admitted.
   */
  function claimOn(data: ImageUploadResponse, token: symbol, born: number, commandWanted: boolean): OpenClaim {
    let released = false;
    let refused = !commandWanted;
    const held = () => commandWanted && alive(born) && custody?.token === token;
    const stillHeld = () => {
      if (held()) return true;
      refused = true;
      return false;
    };
    const section: PublicationSection = { open: false, deferred: null };
    const receipt = issueResultReceipt(data, held, section);
    function release(outcome?: OpenOutcome) {
      if (released) return;
      // The Store is publishing this result at this moment: the release is made when it has finished, so a refusal asked from a
      // callback in the middle cannot free the data the new document is taking, and the first one asked is the one that counts.
      if (section.open) {
        section.deferred ??= () => release(outcome);
        return;
      }
      released = true;
      // The custody is handed on even when freeing the refused file throws. A document that holds the data is never freed.
      try {
        // A result the receipt says was accepted is never freed, whatever the caller's outcome says (it may be inconsistent).
        if (!receipt.accepted() && (outcome === 'refused' || (outcome === undefined && refused)))
          discard(data, physical);
      } finally {
        end(token);
      }
    }
    return {
      data,
      receipt,
      isLive: held,
      guard: (approval) => ({
        isCurrent: () => stillHeld() && (approval?.isCurrent() ?? true),
        renew: async () => stillHeld() && (approval ? await approval.renew() : true) && stillHeld(),
      }),
      runAsOwner: ownerRunner(token, held, receipt),
      release,
    };
  }

  function promoteDecode(token: symbol, name: string): boolean {
    if (!physical.startDecoding(token, name)) {
      const unsettled = physical.hasUnsettledMemory();
      end(token);
      if (unsettled) refuseUnconfirmed();
      else refuse(null);
      return false;
    }
    custody = { token, phase: 'decoding', name };
    startClock();
    return true;
  }

  /**
   * Turns the command's hold into the decode of `file`. It ends only when this load, and any publication of it, has ended.
   * `wanted` is the command's own question whether this file is still wanted: asked before each expensive step of the decode, so
   * a command that was overtaken or revoked while the file was being read starts no further work, and a decode that stopped for it
   * is given no claim. That is silent, as a publisher that refused the data always was: only the question asked at the door says
   * that a file was not opened. A decode that ran to its end is handed out as a claim whatever `wanted` says by then.
   */
  async function run(file: File, token: symbol, born: number, wanted: () => boolean): Promise<OpenClaim | null> {
    if (!promoteDecode(token, file.name)) return null;
    // Set when the decoder was told to stop because of the command, not because the provider went away: whatever it then ends
    // with is its stop, not a failure of the file.
    let stoppedForCommand = false;
    const decoderMayGoOn = () => {
      if (!alive(born)) return false;
      if (wanted()) return true;
      stoppedForCommand = true;
      return false;
    };
    let data: ImageUploadResponse;
    try {
      data = await decode(file, decoderMayGoOn);
    } catch (error) {
      const current = alive(born);
      end(token);
      if (current && stoppedForCommand) {
        console.error('Open: a load that was no longer wanted ended with', error);
        return null;
      }
      if (current) {
        reports.dropped(file.name, 'failed');
        throw error;
      }
      console.error('Failed to load image:', error);
      return null;
    }
    // The command is asked once, now that the file is decoded; the question may unmount the lane, so the lifetime is read after
    // it. A decode that ran to its end is handed out even when the command stopped wanting it meanwhile, as a claim that is not
    // live: the import refuses it at its entry and its data is freed on that answer.
    const commandWanted = wanted();
    if (!alive(born)) {
      try {
        discard(data, physical);
      } finally {
        end(token);
      }
      return null;
    }
    return claimOn(data, token, born, commandWanted);
  }

  return {
    reserve,
    holds: (reservation) => reservedBy(reservation) !== null,
    begin: (reservation, name) => {
      // Only the exact handle this lane issued, still reserved: a copy of it is not the hold, and confers nothing.
      const current = reservedBy(reservation);
      if (!current) return null;
      const { token, born } = current;
      const stillHeld = () => custody === current;
      // A command that decodes by itself starts nothing beside memory an earlier command left unconfirmed: its hold is ended here
      // (the command's own release is then a no-op), the refusal is said, and `null` tells it that nothing started.
      const unconfirmed = memoryIsUnconfirmed();
      // The questions ran code of the page (a close, a report) that may have given this hold back, replaced it, torn the lane down or
      // begun this very hold (a nested begin of the same command): only the exact hold, still not begun, goes on or is refused, and
      // whatever took its place, or became of it, is left as it is, whatever the answer was.
      if (!stillHeld()) return null;
      if (unconfirmed) {
        try {
          end(token);
        } finally {
          refuseUnconfirmed();
        }
        return null;
      }
      if (gestureHolds()) {
        // The probe ran page code: a nested begin of this very hold may have promoted it, and that producer is not this call's to end.
        if (!stillHeld()) return null;
        try {
          end(token);
        } finally {
          refuseGestureOpen();
        }
        return null;
      }
      if (!stillHeld()) return null;
      if (!promoteDecode(token, name)) return null;
      const isLive = () => alive(born) && custody?.token === token;
      return Object.assign(() => end(token), {
        isLive,
        runAsOwner: ownerRunner(token, isLive),
      });
    },
    enter: (file, isWanted, reservation) => {
      if (!mounted) return Promise.resolve(null);
      const handle = reservation ?? reserve();
      if (!handle) return Promise.resolve(null);
      // Only the exact hold this command took, and still reserved, may go on: one that ended meanwhile (an unmount ends every hold
      // that has no decode, and the command may have given it back), was replaced, promoted by a nested command or is only a copy
      // of a handle starts nothing and releases nothing.
      const current = reservedBy(handle);
      if (!current) return Promise.resolve(null);
      const holds = () => custody === current;
      // Before any question or decode: the file is not read while memory an earlier command owned is not confirmed freed.
      const unconfirmed = memoryIsUnconfirmed();
      // The questions ran code of the page that may have given the hold back, replaced it, torn the lane down or begun this very hold:
      // nothing more is asked of the command and nothing is said, and what took the hold's place, or became of it, is left as it is.
      if (!holds()) return Promise.resolve(null);
      if (unconfirmed) {
        // The hold goes first (its end clears an older notice), then the refusal is said, so the notice that stays is this one.
        try {
          handle.release();
        } finally {
          refuseUnconfirmed();
        }
        return Promise.resolve(null);
      }
      if (gestureHolds()) {
        try {
          handle.release();
        } finally {
          refuseGestureOpen();
        }
        return Promise.resolve(null);
      }
      if (!holds()) return Promise.resolve(null);
      // A request that can no longer open spends no decode, and gives the custody back, whatever the question does.
      let wanted: boolean;
      try {
        wanted = isWanted();
      } catch (error) {
        handle.release();
        throw error;
      }
      // The question may have given the hold back, replaced it, unmounted the lane or entered with it: asked again, so that a
      // callback cannot start a decode over a custody that another command now holds.
      if (!holds()) return Promise.resolve(null);
      if (!wanted) {
        try {
          reports.dropped(file.name, 'overtaken');
        } finally {
          handle.release();
        }
        return Promise.resolve(null);
      }
      // Once the command stops wanting the file it never wants it again (its revision only moves on), however the question answers
      // later, and a question that throws is a no.
      let lapsed = false;
      const wantedStill = () => {
        if (lapsed) return false;
        try {
          lapsed = !isWanted();
        } catch (error) {
          console.error('Open: the question whether the file is still wanted failed', error);
          lapsed = true;
        }
        return !lapsed;
      };
      // The question may also have opened a gesture (a callback that starts a stroke or an edit as it answers): the command admitted
      // first owns the document, so the exact hold, still only reserved, is given back and nothing decodes. A hold that was
      // promoted by a nested command is not this one's to end: it was checked above and `release` ends only a reserved hold.
      if (gestureHolds()) {
        try {
          handle.release();
        } finally {
          refuseGestureOpen();
        }
        return Promise.resolve(null);
      }
      // After every question the command was asked, and immediately before the hold turns into a decode. The last question may have
      // promoted this very hold (a nested command), so the exact hold is asked once more: a second producer never starts beside it.
      if (!holds()) return Promise.resolve(null);
      return run(file, current.token, current.born, wantedStill);
    },
    mount: () => {
      mounted = true;
      unwatch.forEach((undo) => undo());
      unwatch = [
        physical.watchIdle(self, () => reports.idle()),
        // A write refused for the decode that holds the page is told as that file being opened (PEWORK-1749).
        physical.watchRefusals(self, (reason) => refuse(physical.decoding(), reason)),
      ];
    },
    unmount: () => {
      mounted = false;
      lifetime++;
      unwatch.forEach((undo) => undo());
      unwatch = [];
      // A hold with no decode is only a promise to ask; its command is told by the provider going away. A decode keeps its custody.
      if (custody?.phase === 'reserved') end(custody.token);
    },
  };
}

const heldUploads = new WeakMap<ImageUploadResponse, OpenClaim>();
/** The key of the question a result that could not be confirmed freed left with a scope: one for each result, whatever the scope. */

/** What `publishUpload` has been given: a picker request's data is published once. */
const publishedUploads = new WeakSet<ImageUploadResponse>();

/** Keeps the custody with the data a picker request resolved with, until `publishUpload` has published it. */
export function holdUpload(claim: OpenClaim) {
  heldUploads.set(claim.data, claim);
}

/** What a publisher's answer says became of the data: `true` opened it, `false` opened nothing, anything else is not known. */
export function outcomeOf(published: unknown): OpenOutcome | undefined {
  if (published === true) return 'accepted';
  if (published === false) return 'refused';
  return undefined;
}

/**
 * Failures an importer has said came before it published anything (PEWORK-1672, PEMSG-7422), keyed by the exact decoded data it
 * was importing and naming the thrown object only weakly. The data is the key, so a mark ends with the data and a long-lived
 * error object (kept by a diagnostic, or thrown again) can never keep a decoded document alive (PEMSG-7471); an error that is
 * shared or thrown again later cannot refuse another import's data; and a mark is spent when it is read.
 */
const refusedBeforePublication = new WeakMap<ImageUploadResponse, WeakRef<object>>();

/**
 * The importer's statement, made where it throws, that this failure came before anything was published: it opened nothing from
 * `data`, so `data` belongs to no one. Only the object that is thrown is marked, so the error the caller receives is the
 * original one; a failure that cannot be marked (a thrown primitive) stays not known, as does every failure that is not marked,
 * for example one after the document was published.
 */
export function markRefusedBeforePublication(error: unknown, data: ImageUploadResponse): void {
  if ((typeof error === 'object' && error !== null) || typeof error === 'function') {
    refusedBeforePublication.set(data, new WeakRef(error));
  }
}

/**
 * `outcomeOf` for a publisher that threw while publishing `data`: `refused` when the importer marked this failure as one before
 * publication of exactly this data, else not known. Reading spends the mark.
 */
export function outcomeOfFailure(error: unknown, data: ImageUploadResponse): OpenOutcome | undefined {
  const mark = refusedBeforePublication.get(data);
  refusedBeforePublication.delete(data);
  const isObject = (typeof error === 'object' && error !== null) || typeof error === 'function';
  return isObject && mark?.deref() === error ? 'refused' : undefined;
}

/**
 * Frees the decoded pixels of data that no document holds, for a command that decoded it itself and has no claim to release
 * (Recover): the same freeing a refused claim does, once per canvas, and nothing is thrown. Only for data whose import said it
 * opened nothing from it, `refused` by its answer or by a failure marked as before publication.
 */
export function discardUnpublished(data: ImageUploadResponse, scope: OpenPhysicalScope = openPhysicalScope()): void {
  discard(data, scope);
}

/**
 * Publishes what a picker request resolved with, then ends its custody, however publishing went, and frees the data when the
 * publisher says it opened nothing. Data is published once: a second publication of it is refused without publishing.
 * The publisher is given the approval guard and `isLive`, the claim's own lifetime, which it hands to the import as the
 * caller's authority so that an import whose provider is gone starts no further work (data with no claim is always live), and
 * `runAsOwner`, which the import wraps its synchronous commit in so the Store's foreground gate admits it (PEWORK-1749; data with no
 * claim runs it undelegated).
 */
export async function publishUpload<T>(
  data: ImageUploadResponse,
  publish: (
    guard: (approval?: ReplacementApproval) => ReplacementApproval | undefined,
    isLive: () => boolean,
    runAsOwner: <R>(fn: () => R) => R,
    receipt?: ResultReceipt
  ) => Promise<T>
): Promise<T> {
  if (publishedUploads.has(data)) throw new Error('This file was already published');
  publishedUploads.add(data);
  const claim = heldUploads.get(data);
  heldUploads.delete(data);
  let outcome: OpenOutcome | undefined;
  try {
    const published = await publish(
      claim ? claim.guard : (approval) => approval,
      claim ? claim.isLive : () => true,
      claim ? claim.runAsOwner : (fn) => fn(),
      claim?.receipt
    );
    outcome = outcomeOf(published);
    return published;
  } catch (error) {
    outcome = outcomeOfFailure(error, data);
    throw error;
  } finally {
    claim?.release(outcome);
  }
}
