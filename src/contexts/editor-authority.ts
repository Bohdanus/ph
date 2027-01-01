import type { Action, HistoryPlanCommit, StoreData } from './StoreContext.tsx';
import type { DocumentSlice } from './document-slice.ts';
import { UNINITIALIZED_DOCUMENT_ID } from '../engine/workspace/store-session.ts';
import {
  openPhysicalScope,
  type HeldOperation,
  type OpenPhysicalScope,
  type OperationRefusal,
} from './open-physical-scope.ts';

type AddIntent = Readonly<{ kind: 'add'; outgoing: StoreData; incomingId: string }>;
type SwitchIntent = Readonly<{ kind: 'switch'; outgoing: StoreData; incoming: DocumentSlice }>;
type CloseIntent = Readonly<{
  kind: 'close';
  outgoing: StoreData;
  targetId: string;
  transition: 'parked' | 'last' | 'park' | Readonly<{ incoming: DocumentSlice }>;
}>;
type Intent = AddIntent | SwitchIntent | CloseIntent;
/** The writes a command that holds the page may permit for itself: a public action, or the private commit of a History plan. */
export type OperationWrite = Action | HistoryPlanCommit;
/**
 * The page held for one semantic command of this Store. `permit` is bound to this exact operation, not to whichever one holds the
 * page now: it lets the command make one write that it would otherwise be refused (the exact action object, once), only while this
 * operation is the Store's current one and it was judged ready. A command that has ended, or a retained continuation of it, can
 * issue nothing under a successor.
 */
export type EditorOperation = HeldOperation &
  Readonly<{
    permit(action: OperationWrite): boolean;
    /** Whether this exact operation is the Store's current one and was judged ready: asked, and nothing is spent or decided by it. */
    admits(): boolean;
  }>;
// What this module issued. A write that claims to be a command's own is believed only if it names one of these and that one still
// admits: a callback, or an object shaped like an operation, is none (PEWORK-1672, PEMSG-11349).
const issued = new WeakSet<object>();
/** Whether `candidate` is an operation an authority issued and it is still the current, ready one of its Store. */
export function isAdmittedOperation(candidate: unknown): candidate is EditorOperation {
  return (
    typeof candidate === 'object' &&
    candidate !== null &&
    issued.has(candidate) &&
    (candidate as EditorOperation).admits()
  );
}
/**
 * The one write of a command that holds the page, submitted: the exact action, immediately before it is dispatched. Only an admitted
 * operation gives a permit, and only once for this object; false refuses the write. Nothing outside this module gives a permit, so a
 * write that claims to be a command's own goes through here.
 */
export function submitOwnWrite(owned: EditorOperation, action: OperationWrite): boolean {
  return isAdmittedOperation(owned) && owned.permit(action);
}
/** The page held for one semantic command of this Store, or why it could not be. */
export type EditorOperationResult =
  Readonly<{ held: EditorOperation }> | Readonly<{ refused: OperationRefusal | 'unmounted' }>;
type Step =
  | { kind: 'add'; incomingId: string }
  | { kind: 'switch'; incoming: DocumentSlice; incomingId: string }
  | { kind: 'park' | 'last' }
  | { kind: 'retire'; targetId: string };
type ActiveOwner = {
  steps: readonly Step[];
  index: number;
  expected: StoreData;
  delegated?: Action;
  spent: boolean;
  completed?: Action;
};

function realId(id: string): boolean {
  return typeof id === 'string' && !!id.trim() && id !== UNINITIALIZED_DOCUMENT_ID;
}

/** A command's ordered semantic steps are fixed before it acquires the editor. No generic action grant. */
function plan(intent: Intent): readonly Step[] | null {
  const { outgoing } = intent;
  if (intent.kind === 'add')
    return realId(intent.incomingId) && intent.incomingId !== outgoing.documentId
      ? [{ kind: 'add', incomingId: intent.incomingId }]
      : null;
  if (intent.kind === 'switch')
    return realId(intent.incoming.documentId) && intent.incoming.documentId !== outgoing.documentId
      ? [{ kind: 'switch', incoming: intent.incoming, incomingId: intent.incoming.documentId }]
      : null;
  if (!realId(intent.targetId)) return null;
  const retire: Step = { kind: 'retire', targetId: intent.targetId };
  if (intent.transition === 'parked') return intent.targetId !== outgoing.documentId ? [retire] : null;
  if (intent.targetId !== outgoing.documentId) return null;
  if (intent.transition === 'last') return [{ kind: 'last' }];
  if (intent.transition === 'park') return [{ kind: 'park' }, retire];
  const { incoming } = intent.transition;
  return realId(incoming.documentId) && incoming.documentId !== outgoing.documentId
    ? [{ kind: 'switch', incoming, incomingId: incoming.documentId }, retire]
    : null;
}

function matches(step: Step | undefined, action: Action): boolean {
  if (!step) return false;
  switch (step.kind) {
    case 'add':
      return (
        action.type === 'REPLACE_DOCUMENT' &&
        action.payload.retainOutgoing === true &&
        action.payload.documentId === step.incomingId
      );
    case 'switch':
      return (
        action.type === 'SWITCH_DOCUMENT' &&
        action.payload.incoming === step.incoming &&
        action.payload.incoming.documentId === step.incomingId
      );
    case 'park':
      return action.type === 'PARK_LIVE_DOCUMENT';
    case 'last':
      return action.type === 'CLOSE_LIVE_DOCUMENT';
    case 'retire':
      return action.type === 'RELEASE_PARKED_DOCUMENT' && action.payload.documentId === step.targetId;
  }
}

function protectedTopology(action: Action): boolean {
  return (
    (action.type === 'REPLACE_DOCUMENT' && action.payload.retainOutgoing === true) ||
    action.type === 'SWITCH_DOCUMENT' ||
    action.type === 'PARK_LIVE_DOCUMENT' ||
    action.type === 'CLOSE_LIVE_DOCUMENT' ||
    action.type === 'RELEASE_PARKED_DOCUMENT'
  );
}

/** One scope per Store lifetime. Grants are exact action objects, never ambient authority.
 * Logical ownership covers preparation, acceptance and external delivery. Only the Store's
 * actual accepted result can advance a multi-step command. Physical custody has a separate
 * terminal settlement (still migrated from the existing Open lane). */
export function createEditorAuthority(readState?: () => StoreData, page: () => OpenPhysicalScope = openPhysicalScope) {
  let live = true;
  // Counts the unmounts: a command that began in one lifetime of the Store is not granted in the next.
  let lifetime = 0;
  let active: ActiveOwner | null = null;
  let workspaceOwner: unknown;
  const spentActions = new WeakMap<Action, ActiveOwner>();
  // The one operation of this Store lifetime. A hook is instantiated in several places and a closed drawer is not an unmount, so the
  // Store's authority owns it, and `unmount` ends it.
  // With the writes it has permitted for itself, by the exact action object, each once ever: given, then spent, and never given again.
  // They live and die with it.
  let operation: { readonly held: HeldOperation; readonly permits: WeakMap<OperationWrite, 'given' | 'spent'> } | null =
    null;
  // What THIS authority issued: a Store believes its own operation and no other (a genuine one of another Store is not its command).
  const issuedHere = new WeakSet<object>();

  function acquire(intent: Intent) {
    if (!live || active || (readState && readState() !== intent.outgoing)) return null;
    const steps = plan(intent);
    if (!steps) return null;
    const owner: ActiveOwner = { steps, index: 0, expected: intent.outgoing, spent: false };
    // The page is one: a topology command and an Open exclude each other in the page's own state, whichever Store they belong to.
    const scope = page();
    const allocates = steps.some((step) => step.kind === 'add' || step.kind === 'switch');
    if (!scope.beginTopology(owner, allocates ? 'allocating' : 'release-only')) return null;
    // Retirement retry can invoke a callback that changes the Store before this grant is issued.
    if (!live || active || (readState && readState() !== intent.outgoing)) {
      scope.endTopology(owner);
      return null;
    }
    active = owner;
    const current = () => live && active === owner;
    return Object.freeze({
      current,
      completed: (action: Action) => owner.completed === action,
      delegate(action: Action, state: StoreData): boolean {
        if (
          !current() ||
          owner.spent ||
          owner.delegated ||
          state !== owner.expected ||
          !matches(owner.steps[owner.index], action)
        )
          return false;
        owner.delegated = action;
        return true;
      },
      release() {
        if (active === owner) active = null;
        scope.endTopology(owner);
      },
    });
  }

  /**
   * Takes the page for one semantic command (a History command), with the page's own answers: see `holdOperation` on the scope.
   * The Store's authority owns it, so that `unmount` ends it; ending it never releases the earlier holder it may be waiting for.
   */
  function holdOperation(label: string): EditorOperationResult {
    if (!live) return { refused: 'unmounted' };
    const began = lifetime;
    // The page holds one operation at a time, in any Store, so a second one is refused there.
    const result = page().holdOperation(label);
    if ('refused' in result) return result;
    // Retrying owed memory can invoke a callback that unmounts this Store (and mounts it again) before the page returns. Nothing
    // owns the operation yet, so `unmount` could not end it: end the one just taken, and nothing else, and refuse.
    if (!live || lifetime !== began) {
      result.held.release();
      return { refused: 'unmounted' };
    }
    const mine = { held: result.held, permits: new WeakMap<OperationWrite, 'given' | 'spent'>() };
    operation = mine;
    const admits = () => live && operation === mine && mine.held.ready();
    const bound: EditorOperation = Object.freeze({
      ...result.held,
      permit(action: OperationWrite): boolean {
        // This exact operation, still the Store's current one, ready: an ended command, or a retained continuation of it, is none.
        if (!admits() || mine.permits.has(action)) return false;
        mine.permits.set(action, 'given');
        return true;
      },
      admits,
    });
    issued.add(bound);
    issuedHere.add(bound);
    return { held: bound };
  }

  /**
   * The Store's gate: whether this exact action is the one write that the command which holds the page now permitted for itself.
   * Spent by being asked. (A permit is only ever given to an operation that was ready, and a judgement is never revised.)
   */
  function takePermit(action: OperationWrite): boolean {
    const mine = operation;
    if (!live || !mine?.held.ready() || mine.permits.get(action) !== 'given') return false;
    mine.permits.set(action, 'spent');
    return true;
  }

  /**
   * Whether `candidate` is the operation THIS authority issued, and it is still the current, ready one. Only an observation: the Store
   * offers it to the hooks that must not believe a command that is not this Store's (a flush could otherwise close a draft, an overlay
   * or a preview on the word of another Store's operation).
   */
  function ownsReadyOperation(candidate: unknown): boolean {
    return (
      typeof candidate === 'object' &&
      candidate !== null &&
      issuedHere.has(candidate) &&
      (candidate as EditorOperation).admits()
    );
  }

  return {
    acquire,
    holdOperation,
    takePermit,
    ownsReadyOperation,
    /** The actual Workspace controller is owned by this Store lifetime, not a nested provider mount. */
    workspace<T>(create: () => T): T {
      if (workspaceOwner === undefined) workspaceOwner = create();
      return workspaceOwner as T;
    },
    // Whether this Store holds no topology command and none holds the page. A release callback does not make it busy: whether a
    // release-only settlement made from one may begin is the page's answer to `beginTopology` (it may, except inside the attempt of an
    // exact retirement receipt), and an owner write is refused by `admit` and the Store, not by this.
    idle: () => live && active === null && !page().topologyHeld(),
    /** Store mutation boundary, before any accepted state, allocations or retirement. A copied, stale or already-spent action
     * is not a delegation. Legacy idle non-topology actions remain until their command families are migrated. */
    admit(action: Action, state: StoreData, ownerWrite: boolean): boolean {
      const protects = protectedTopology(action);
      if (!live) return !ownerWrite && !protects;
      // No local owner: another Store's topology command may hold the page, and an independent write of this one must not land
      // beside it (PEMSG-8103), nor while a release callback of any Store executes: the page says so, not a flag of one provider.
      // The holder's own writes are the exact delegated actions, checked below.
      if (!active) return !protects && (!ownerWrite || (!page().topologyHeld() && !page().releaseExecuting()));
      if (
        protects &&
        active.delegated === action &&
        !active.spent &&
        active.expected === state &&
        matches(active.steps[active.index], action)
      ) {
        const step = active.steps[active.index];
        if ((step?.kind === 'add' || step?.kind === 'switch') && page().hasUnsettledMemory()) return false;
        active.spent = true;
        spentActions.set(action, active);
        return true;
      }
      return !ownerWrite && !protects;
    },
    /** Called only by the Store in its dispatch finally, including accepted transitions whose cleanup threw.
     * A refused first step cannot authorize its planned retirement. */
    complete(action: Action, state: StoreData, retired = false): void {
      const owner = spentActions.get(action);
      if (!owner || !owner.spent || owner.delegated !== action) return;
      const step = owner.steps[owner.index];
      if (!step) return;
      const accepted =
        step.kind === 'switch'
          ? state !== owner.expected && state.documentId === step.incomingId
          : step.kind === 'add'
            ? state !== owner.expected && state.documentId === step.incomingId
            : step.kind === 'park' || step.kind === 'last'
              ? state !== owner.expected && state.documentId === UNINITIALIZED_DOCUMENT_ID
              : retired;
      if (!accepted) return;
      spentActions.delete(action);
      owner.completed = action;
      // A completion fact survives revocation; it does not resurrect authority to delegate another step.
      if (active !== owner || !live) return;
      owner.expected = state;
      owner.index++;
      owner.spent = false;
      owner.delegated = undefined;
    },
    mount(read?: () => StoreData) {
      if (read) readState = read;
      live = true;
    },
    unmount() {
      live = false;
      lifetime++;
      if (active) page().endTopology(active);
      active = null;
      // A waiting command is ended, and told so; the earlier holder it waited for is not touched.
      operation?.held.release();
      operation = null;
    },
  };
}

export type EditorAuthority = ReturnType<typeof createEditorAuthority>;
export type EditorOwner = NonNullable<ReturnType<EditorAuthority['acquire']>>;
export type EditorIntent = Intent;
