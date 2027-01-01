import type {
  CaptureReceipt,
  createRecoveryWriterIssuer,
  RecoveryOpening,
} from './keyed-recovery-capture-writer.prototype.ts';

/**
 * What the editor's accepting owner announces, only after the whole Store and Workspace transaction has committed.
 * Nothing is inferred from which document is active, or from pixels: the owner states what happened.
 */
export type LifetimeEvent<Source> =
  /**
   * A document was created, opened, imported or recovered, and is the active one. One that is already unsaved, as
   * File > New and a recovery are, gets `changed` right after.
   */
  | { kind: 'born'; document: RecoveryOpening<Source> }
  /** Another open document, or none, is on screen. The one left is parked: nothing of it is deleted. */
  | { kind: 'activated'; lifetime: object | null }
  /**
   * A state that is not on disk was accepted for this document. Also to be announced when a state can be pinned
   * again after `pinAccepted` answered null: only this, or a return to the document, brings the capture back.
   */
  | { kind: 'changed'; lifetime: object }
  /**
   * Nothing of this document is unsaved any more: a manual Save wrote exactly the current accepted state, or a
   * cancelled draft restored the saved one. A Save of an older state is not announced. The announcer decides this,
   * where `APPLY_SAVE_RECEIPT` marks a document saved, and in order with `changed`.
   */
  | { kind: 'clean'; lifetime: object }
  /** The document is gone, closed or discarded, whether or not it was the active one. A cancelled close is nothing. */
  | { kind: 'closed'; lifetime: object }
  /** A destructive Open or New put another document in this one's place. */
  | { kind: 'replaced'; lifetime: object; by: RecoveryOpening<Source> };

export type RecoveryProblem = {
  lifetime: object;
  step: 'event' | 'begin' | 'capture' | 'write' | 'discard';
  outcome: unknown;
};

type Issuer<Source> = ReturnType<typeof createRecoveryWriterIssuer<Source>>;
/** One recovery row. A document turning clean ends it, and the next change starts another. */
type Row<Source> = { writer: ReturnType<Issuer<Source>['open']>; begun: boolean; writing: boolean };
type OpenDocument<Source> = {
  opening: RecoveryOpening<Source>;
  row: Row<Source> | null;
  /** An accepted change that no capture has started for. */
  due: boolean;
  failed: boolean;
};

/**
 * Test-only qualification of the owner that has to stand between accepted document events and the per-document
 * recovery writers. It adds two rules to those writers: only `closed`, `replaced` and `clean` remove a copy, and one
 * editor has one capture running at a time, for the active document. A parked document is not captured in the
 * background, and at most one later capture is owed, taken from whatever is accepted when its turn comes.
 *
 * Left to the integration: a removal that fails is reported and not retried, so its copy stays; and binding a
 * recovered document to the row it was offered from is the writer's `recover`, which no event here reaches.
 */
export function createRecoveryLifetimes<Source>(issuer: Issuer<Source>, report: (problem: RecoveryProblem) => void) {
  const documents = new Map<object, OpenDocument<Source>>();
  const everBorn = new WeakSet<object>();
  let active: object | null = null;
  /** Held until the encoder has physically finished, also for a document closed meanwhile. */
  let capturing = false;

  function complain(document: OpenDocument<Source>, step: RecoveryProblem['step'], outcome: unknown) {
    try {
      report({ lifetime: document.opening.lifetime, step, outcome });
    } catch {
      // A failing observer changes nothing that was accepted.
    }
  }

  function startRow(document: OpenDocument<Source>) {
    const token = {};
    const { lifetime, pinAccepted } = document.opening;
    const opening: RecoveryOpening<Source> = {
      lifetime: token,
      pinAccepted: () => {
        const pinned = pinAccepted();
        // A foreign pin keeps its own lifetime, so the writer refuses it and releases it.
        if (pinned?.lifetime !== lifetime) return pinned;
        // Read through and released on the owner's object, which may be more than a plain record.
        return {
          lifetime: token,
          get metadata() {
            return pinned.metadata;
          },
          get source() {
            return pinned.source;
          },
          release: () => pinned.release(),
        };
      },
    };
    let writer: Row<Source>['writer'];
    try {
      writer = issuer.open(opening);
    } catch (cause) {
      document.failed = document.due;
      complain(document, 'begin', cause);
      return;
    }
    const row: Row<Source> = { writer, begun: false, writing: false };
    document.row = row;
    // Queued: an accepted commit never waits for storage, and a close accepted meanwhile creates no row at all.
    queueMicrotask(async () => {
      const created = await writer.begin();
      if (document.row !== row) return;
      if (created.status === 'ok') {
        row.begun = true;
        produce();
        return;
      }
      // The address is spent. The next accepted change takes a new one.
      document.row = null;
      // Only an unsaved document owes another try: a clean one must not get a copy by being returned to.
      document.failed = document.due;
      void writer.retain();
      complain(document, 'begin', created);
    });
  }

  /** Removes the row after whatever was already started on it. */
  function endRow(document: OpenDocument<Source>) {
    const row = document.row;
    document.row = null;
    if (!row) return;
    void row.writer.close().then((removed) => {
      if (removed && removed.status !== 'ok') complain(document, 'discard', removed);
    });
  }

  function produce() {
    if (capturing || active === null) return;
    const document = documents.get(active);
    const row = document?.row;
    if (!document?.due || !row?.begun || row.writing) return;
    document.due = false;
    document.failed = false;
    capturing = true;
    void row.writer.capture().then((result) => {
      capturing = false;
      if (document.row === row) {
        if (result.status === 'captured') write(document, row, result.receipt);
        else fail(document, 'capture', result);
      }
      produce();
    });
  }

  /** An immutable capture is written whether or not its document is still the active one. */
  function write(document: OpenDocument<Source>, row: Row<Source>, receipt: CaptureReceipt) {
    row.writing = true;
    void row.writer.submit(receipt).then((result) => {
      row.writing = false;
      if (document.row === row && result.status !== 'ok') fail(document, 'write', result);
      produce();
    });
  }

  /** Nothing is retried by itself: the next accepted change, or a return to the document, tries again. */
  function fail(document: OpenDocument<Source>, step: 'capture' | 'write', outcome: unknown) {
    document.failed = true;
    complain(document, step, outcome);
  }

  function owe(document: OpenDocument<Source>) {
    document.due = true;
    document.failed = false;
    if (!document.row) startRow(document);
  }

  function birth(opening: RecoveryOpening<Source>) {
    const document: OpenDocument<Source> = { opening, row: null, due: false, failed: false };
    if (everBorn.has(opening.lifetime)) {
      complain(document, 'event', new Error('A document is born once'));
      return;
    }
    everBorn.add(opening.lifetime);
    documents.set(opening.lifetime, document);
    active = opening.lifetime;
    startRow(document);
  }

  function end(lifetime: object) {
    const document = documents.get(lifetime);
    if (!document) return;
    documents.delete(lifetime);
    if (active === lifetime) active = null;
    endRow(document);
  }

  function apply(event: LifetimeEvent<Source>) {
    if (event.kind === 'born') return birth(event.document);
    if (event.kind === 'closed') return end(event.lifetime);
    if (event.kind === 'replaced') {
      end(event.lifetime);
      return birth(event.by);
    }
    if (event.kind === 'activated') {
      // Late work of a closed document must not leave the live one uncaptured, so nothing is taken from it.
      if (event.lifetime && !documents.has(event.lifetime)) return;
      active = event.lifetime;
    }
    const document = event.lifetime ? documents.get(event.lifetime) : undefined;
    // An event for a document that is gone does nothing, so late work cannot bring its copy back.
    if (!document) return;
    if (event.kind === 'changed') owe(document);
    else if (event.kind === 'activated') {
      if (document.failed) owe(document);
    } else {
      document.due = false;
      document.failed = false;
      endRow(document);
    }
  }

  return {
    /** Never throws and never waits: what it is told has already happened. */
    accept(event: LifetimeEvent<Source>) {
      apply(event);
      queueMicrotask(produce);
    },
    /** Where a document's copy is, so that a test can read storage. */
    addressOf: (lifetime: object) => documents.get(lifetime)?.row?.writer.address ?? null,
  };
}
