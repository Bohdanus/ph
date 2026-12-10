/**
 * Render-worker message contract (PH-07, PEWORK-86). Types and pure checks only.
 *
 * Every message carries the identity it belongs to. The client drops any response whose
 * session, document, worker generation or operation does not match a request it is still
 * waiting for, so a reply from a replaced worker or a finished operation can never be
 * published.
 *
 * Buffer ownership (see docs/implementation/ph-worker-capability-report.md):
 *  - `execute.input.pixels` is TRANSFERRED to the worker. The client transfers a private copy
 *    and never the caller's buffer, so the caller's array stays the authoritative source and a
 *    detached buffer is never anyone's backup.
 *  - The worker answers `accepted` once it holds the input. Until then the client counts the
 *    operation as unacknowledged and keeps its own copy for a resend after a restart.
 *  - `result.output.pixels` is TRANSFERRED back. The worker keeps no copy; it has nothing to
 *    publish after it sends.
 */

export const WORKER_PROTOCOL_VERSION = 1;

/** The CPU tile operations the prototype worker can run. */
export type TileOperationKind = 'invert-rgb' | 'gain-rgb';

/** Bumped whenever an operation's arithmetic changes, so cached results can be told apart. */
export const ALGORITHM_VERSIONS: Readonly<Record<TileOperationKind, number>> = Object.freeze({
  'invert-rgb': 1,
  'gain-rgb': 1,
});

/** Who a message belongs to. A response matches a request only if all of these match. */
export type MessageIdentity = Readonly<{
  sessionId: string;
  documentId: string;
  /** Increases every time the client starts a new worker; a reply from an older one is stale. */
  generation: number;
}>;

/**
 * One tile of straight-alpha RGBA float32 samples, row-major, 4 floats per pixel.
 * `width * height * 4` must equal `pixels.length`.
 */
export type TilePayload = {
  width: number;
  height: number;
  pixels: Float32Array;
};

export type TileOperation = Readonly<{ kind: 'invert-rgb' }> | Readonly<{ kind: 'gain-rgb'; gain: number }>;

export type InitializeRequest = MessageIdentity & {
  type: 'initialize';
  protocolVersion: number;
};

export type ExecuteRequest = MessageIdentity & {
  type: 'execute';
  operationId: string;
  algorithmVersion: number;
  operation: TileOperation;
  input: TilePayload;
};

export type CancelRequest = MessageIdentity & { type: 'cancel'; operationId: string };

/** The client no longer needs an operation's result (for example it timed out). */
export type ReleaseRequest = MessageIdentity & { type: 'release'; operationId: string };

export type DisposeRequest = MessageIdentity & { type: 'dispose' };

/** Asks the worker to report what its own environment offers (see backends/capabilities.ts). */
export type ProbeRequest = MessageIdentity & { type: 'probe-capabilities'; requestId: string };

export type WorkerRequest =
  InitializeRequest | ExecuteRequest | CancelRequest | ReleaseRequest | DisposeRequest | ProbeRequest;

export type WorkerErrorCode =
  | 'protocol-mismatch'
  | 'not-initialized'
  | 'wrong-identity'
  | 'invalid-request'
  | 'queue-full'
  | 'duplicate-operation'
  | 'unsupported-operation'
  | 'algorithm-mismatch'
  | 'non-finite-output'
  | 'internal';

export type ReadyResponse = MessageIdentity & { type: 'ready'; protocolVersion: number };

export type AcceptedResponse = MessageIdentity & { type: 'accepted'; operationId: string };

export type ProgressResponse = MessageIdentity & {
  type: 'progress';
  operationId: string;
  /** Rows finished so far, out of `totalRows`. */
  completedRows: number;
  totalRows: number;
};

export type ResultResponse = MessageIdentity & {
  type: 'result';
  operationId: string;
  algorithmVersion: number;
  output: TilePayload;
};

export type CancelledResponse = MessageIdentity & { type: 'cancelled'; operationId: string };

export type ErrorResponse = MessageIdentity & {
  type: 'error';
  /** Null when the error is not about one operation (for example a bad initialize). */
  operationId: string | null;
  code: WorkerErrorCode;
  message: string;
};

export type DisposedResponse = MessageIdentity & { type: 'disposed' };

/**
 * The worker's capability report. Kept as an opaque structured-clone value at this layer;
 * `parseCapabilityReport` in backends/capabilities.ts validates its shape.
 */
export type CapabilitiesResponse = MessageIdentity & { type: 'capabilities'; requestId: string; report: unknown };

export type WorkerResponse =
  | ReadyResponse
  | AcceptedResponse
  | ProgressResponse
  | ResultResponse
  | CancelledResponse
  | ErrorResponse
  | DisposedResponse
  | CapabilitiesResponse;

export class WorkerProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WorkerProtocolError';
  }
}

/** Largest tile side the prototype accepts; keeps one message well under typical limits. */
export const MAX_TILE_SIDE = 4096;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object';
}

function requireString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new WorkerProtocolError(`${field} must be a non-empty string`);
  }
  return value;
}

function requireIdentity(m: Record<string, unknown>): MessageIdentity {
  const sessionId = requireString(m.sessionId, 'sessionId');
  const documentId = requireString(m.documentId, 'documentId');
  const generation = m.generation;
  if (typeof generation !== 'number' || !Number.isSafeInteger(generation) || generation < 1) {
    throw new WorkerProtocolError('generation must be a positive safe integer');
  }
  return { sessionId, documentId, generation };
}

/**
 * Realm-independent Float32Array check: an array cloned by another realm's structuredClone (a
 * test environment, an iframe) fails `instanceof` while being a genuine Float32Array.
 */
function isFloat32Array(value: unknown): value is Float32Array {
  return ArrayBuffer.isView(value) && Object.prototype.toString.call(value) === '[object Float32Array]';
}

/** Throws unless `value` is a well-formed tile. Does not copy; the payload is used in place. */
export function assertTilePayload(value: unknown): asserts value is TilePayload {
  if (!isRecord(value)) throw new WorkerProtocolError('tile must be an object');
  const { width, height, pixels } = value;
  for (const [name, n] of [
    ['width', width],
    ['height', height],
  ] as const) {
    if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_TILE_SIDE) {
      throw new WorkerProtocolError(`tile ${name} must be an integer in 1..${MAX_TILE_SIDE}`);
    }
  }
  if (!isFloat32Array(pixels)) throw new WorkerProtocolError('tile pixels must be a Float32Array');
  // A detached buffer reads as length 0, so a transferred-away tile fails here too.
  if (pixels.length !== (width as number) * (height as number) * 4) {
    throw new WorkerProtocolError('tile pixels length must be width x height x 4');
  }
}

function parseOperation(value: unknown): TileOperation {
  if (!isRecord(value)) throw new WorkerProtocolError('operation must be an object');
  if (value.kind === 'invert-rgb') return Object.freeze({ kind: 'invert-rgb' });
  if (value.kind === 'gain-rgb') {
    const gain = value.gain;
    if (typeof gain !== 'number' || !Number.isFinite(gain)) {
      throw new WorkerProtocolError('gain must be a finite number');
    }
    return Object.freeze({ kind: 'gain-rgb', gain });
  }
  throw new WorkerProtocolError(`unknown operation kind: ${String(value.kind)}`);
}

/**
 * Validates a request as the worker receives it and returns a new object holding only the
 * known fields. The tile pixels are the received (already transferred) array, not a copy.
 */
export function parseWorkerRequest(value: unknown): WorkerRequest {
  if (!isRecord(value)) throw new WorkerProtocolError('request must be an object');
  const identity = requireIdentity(value);
  switch (value.type) {
    case 'initialize': {
      const protocolVersion = value.protocolVersion;
      if (typeof protocolVersion !== 'number') throw new WorkerProtocolError('protocolVersion must be a number');
      return { ...identity, type: 'initialize', protocolVersion };
    }
    case 'execute': {
      const operationId = requireString(value.operationId, 'operationId');
      const algorithmVersion = value.algorithmVersion;
      if (typeof algorithmVersion !== 'number' || !Number.isSafeInteger(algorithmVersion)) {
        throw new WorkerProtocolError('algorithmVersion must be a safe integer');
      }
      const operation = parseOperation(value.operation);
      assertTilePayload(value.input);
      const { width, height, pixels } = value.input;
      return {
        ...identity,
        type: 'execute',
        operationId,
        algorithmVersion,
        operation,
        input: { width, height, pixels },
      };
    }
    case 'cancel':
    case 'release':
      return { ...identity, type: value.type, operationId: requireString(value.operationId, 'operationId') };
    case 'dispose':
      return { ...identity, type: 'dispose' };
    case 'probe-capabilities':
      return { ...identity, type: 'probe-capabilities', requestId: requireString(value.requestId, 'requestId') };
    default:
      throw new WorkerProtocolError(`unknown request type: ${String(value.type)}`);
  }
}

const ERROR_CODES: readonly WorkerErrorCode[] = [
  'protocol-mismatch',
  'not-initialized',
  'wrong-identity',
  'invalid-request',
  'queue-full',
  'duplicate-operation',
  'unsupported-operation',
  'algorithm-mismatch',
  'non-finite-output',
  'internal',
];

function requireRowCount(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new WorkerProtocolError(`${field} must be a non-negative safe integer`);
  }
  return value;
}

/** Validates a response as the client receives it. Same rules as `parseWorkerRequest`. */
export function parseWorkerResponse(value: unknown): WorkerResponse {
  if (!isRecord(value)) throw new WorkerProtocolError('response must be an object');
  const identity = requireIdentity(value);
  switch (value.type) {
    case 'ready': {
      if (typeof value.protocolVersion !== 'number') {
        throw new WorkerProtocolError('protocolVersion must be a number');
      }
      return { ...identity, type: 'ready', protocolVersion: value.protocolVersion };
    }
    case 'accepted':
    case 'cancelled':
      return { ...identity, type: value.type, operationId: requireString(value.operationId, 'operationId') };
    case 'progress': {
      const completedRows = requireRowCount(value.completedRows, 'completedRows');
      const totalRows = requireRowCount(value.totalRows, 'totalRows');
      if (completedRows > totalRows) throw new WorkerProtocolError('completedRows must not exceed totalRows');
      return {
        ...identity,
        type: 'progress',
        operationId: requireString(value.operationId, 'operationId'),
        completedRows,
        totalRows,
      };
    }
    case 'result': {
      const algorithmVersion = value.algorithmVersion;
      if (typeof algorithmVersion !== 'number' || !Number.isSafeInteger(algorithmVersion)) {
        throw new WorkerProtocolError('algorithmVersion must be a safe integer');
      }
      assertTilePayload(value.output);
      const { width, height, pixels } = value.output;
      return {
        ...identity,
        type: 'result',
        operationId: requireString(value.operationId, 'operationId'),
        algorithmVersion,
        output: { width, height, pixels },
      };
    }
    case 'error': {
      const code = value.code;
      if (!ERROR_CODES.includes(code as WorkerErrorCode)) {
        throw new WorkerProtocolError(`unknown error code: ${String(code)}`);
      }
      const operationId = value.operationId === null ? null : requireString(value.operationId, 'operationId');
      if (typeof value.message !== 'string') throw new WorkerProtocolError('message must be a string');
      return { ...identity, type: 'error', operationId, code: code as WorkerErrorCode, message: value.message };
    }
    case 'disposed':
      return { ...identity, type: 'disposed' };
    case 'capabilities':
      return {
        ...identity,
        type: 'capabilities',
        requestId: requireString(value.requestId, 'requestId'),
        report: value.report,
      };
    default:
      throw new WorkerProtocolError(`unknown response type: ${String(value.type)}`);
  }
}

/** True when two identities name the same session, document and worker generation. */
export function sameIdentity(a: MessageIdentity, b: MessageIdentity): boolean {
  return a.sessionId === b.sessionId && a.documentId === b.documentId && a.generation === b.generation;
}
