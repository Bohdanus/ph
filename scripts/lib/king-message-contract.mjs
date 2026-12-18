const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MESSAGE_CODE = /^PEMSG-[1-9][0-9]*$/;
const MESSAGE_TYPES = new Set(['UPDATE', 'REQUEST', 'BLOCKER', 'PROPOSAL', 'HANDOFF', 'DISCOVERY']);
const DESTINATION_KINDS = new Set(['agent', 'pool', 'broadcast']);
const RECEIPT_FIELDS = Object.freeze([
  ['dedupe_key', 'p_dedupe_key'],
  ['from_agent_id', 'p_from'],
  ['to_kind', 'p_to_kind'],
  ['to_agent_id', 'p_to_agent'],
  ['to_pool', 'p_to_pool'],
  ['kind', 'p_type'],
  ['subject', 'p_subject'],
  ['body', 'p_body'],
  ['work_item_code', 'p_work_item_code'],
  ['reply_to_code', 'p_reply_to_code'],
  ['pickup', 'p_pickup'],
]);

function assertRecord(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
}

function assertUuid(value, label) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new TypeError(`${label} must be a UUID.`);
  return value.toLowerCase();
}

function assertOptionalText(value, label) {
  if (value !== null && value !== undefined && typeof value !== 'string') {
    throw new TypeError(`${label} must be text or null.`);
  }
  return value ?? null;
}

function assertNonEmptyText(value, label, maxChars = Infinity) {
  if (typeof value !== 'string' || value.trim() === '' || Array.from(value).length > maxChars) {
    throw new TypeError(`${label} must be non-empty text of at most ${maxChars} characters.`);
  }
  return value;
}

function receiptDifferences(row, expected) {
  return RECEIPT_FIELDS.filter(([column]) => row[column] !== expected[column]).map(([column]) => column);
}

function classifyReceipt(row, expected, source) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const code = typeof row.code === 'string' && MESSAGE_CODE.test(row.code) ? row.code : null;
  if (code === null) return { status: 'conflict', code: null, mismatches: ['code'] };

  const mismatches = receiptDifferences(row, expected);
  if (mismatches.length > 0) return { status: 'conflict', code, mismatches };

  return { status: 'confirmed', code, source, contentAcknowledged: false };
}

/**
 * Validate and map one message to the named arguments of public.post_message_once.
 * authenticatedAgentId must come from the approved authenticated runtime.
 * This helper validates payloads and receipts. It does not authenticate a caller
 * or provide a Supabase transport.
 */
export function prepareKingMessageRequest(authenticatedAgentId, input) {
  assertRecord(input, 'message request');
  const allowedFields = new Set([
    'dedupeKey',
    'toKind',
    'toAgentId',
    'toPool',
    'kind',
    'subject',
    'body',
    'workItemCode',
    'replyToCode',
    'pickup',
  ]);
  for (const key of Reflect.ownKeys(input)) {
    if (typeof key !== 'string' || !allowedFields.has(key)) {
      throw new TypeError(`Unknown message request field: ${String(key)}.`);
    }
  }
  const from = assertUuid(authenticatedAgentId, 'authenticatedAgentId');
  const dedupeKey = assertNonEmptyText(input.dedupeKey, 'dedupeKey');
  const dedupeLength = Array.from(dedupeKey).length;
  if (dedupeLength < 8 || dedupeLength > 200) {
    throw new TypeError('dedupeKey must contain 8 to 200 characters.');
  }

  if (!DESTINATION_KINDS.has(input.toKind)) {
    throw new TypeError('toKind must be exactly agent, pool, or broadcast.');
  }
  if (!MESSAGE_TYPES.has(input.kind)) {
    const suggestedKind = typeof input.kind === 'string' ? input.kind.toUpperCase() : null;
    const suggestion = suggestedKind && MESSAGE_TYPES.has(suggestedKind) ? ` Use ${suggestedKind}.` : '';
    throw new TypeError(`kind must be one of ${[...MESSAGE_TYPES].join(', ')}.${suggestion}`);
  }

  const toAgent = input.toAgentId == null ? null : assertUuid(input.toAgentId, 'toAgentId');
  const toPool = assertOptionalText(input.toPool, 'toPool');
  if (input.toKind === 'agent' && (toAgent === null || toPool !== null)) {
    throw new TypeError('An agent destination requires toAgentId and forbids toPool.');
  }
  if (input.toKind === 'pool' && (toPool === null || toPool.trim() === '' || toAgent !== null)) {
    throw new TypeError('A pool destination requires toPool and forbids toAgentId.');
  }
  if (input.toKind === 'broadcast' && (toAgent !== null || toPool !== null)) {
    throw new TypeError('A broadcast destination forbids both toAgentId and toPool.');
  }

  const subject = assertNonEmptyText(input.subject, 'subject', 300);
  const body = input.body === undefined ? '' : input.body;
  if (typeof body !== 'string') throw new TypeError('body must be text.');
  const workItemCode = assertOptionalText(input.workItemCode, 'workItemCode');
  const replyToCode = assertOptionalText(input.replyToCode, 'replyToCode');
  if (replyToCode !== null && !MESSAGE_CODE.test(replyToCode)) {
    throw new TypeError('replyToCode must be a PEMSG code or null.');
  }
  const pickup = assertOptionalText(input.pickup, 'pickup');

  const expected = Object.freeze({
    dedupe_key: dedupeKey,
    from_agent_id: from,
    to_kind: input.toKind,
    to_agent_id: toAgent,
    to_pool: toPool,
    kind: input.kind,
    subject,
    body,
    work_item_code: workItemCode,
    reply_to_code: replyToCode,
    pickup,
  });
  const rpcArgs = Object.freeze({
    p_dedupe_key: dedupeKey,
    p_from: from,
    p_to_kind: input.toKind,
    p_to_agent: toAgent,
    p_to_pool: toPool,
    p_type: input.kind,
    p_subject: subject,
    p_body: body,
    p_work_item_code: workItemCode,
    p_reply_to_code: replyToCode,
    p_pickup: pickup,
  });

  return Object.freeze({ expected, rpcArgs });
}

/**
 * Call post_message_once once, then verify every stored payload field. If its
 * response is lost, look up the same dedupe key once. Never post a new key or
 * report content acknowledgment from a message-created receipt.
 *
 * postOnce(args) must resolve to one messages row or throw. lookupByDedupeKey(key)
 * must resolve to one row or null. Both callbacks are injected by an approved
 * transport; this module does not open a database connection.
 */
export async function postKingMessageOnce({ authenticatedAgentId, message, postOnce, lookupByDedupeKey }) {
  if (typeof postOnce !== 'function') throw new TypeError('postOnce must be a function.');
  if (typeof lookupByDedupeKey !== 'function') throw new TypeError('lookupByDedupeKey must be a function.');
  const { expected, rpcArgs } = prepareKingMessageRequest(authenticatedAgentId, message);

  try {
    const responseRow = await postOnce(rpcArgs);
    const responseReceipt = classifyReceipt(responseRow, expected, 'post-response');
    if (responseReceipt?.status === 'confirmed' || responseReceipt?.status === 'conflict') return responseReceipt;
  } catch {
    // The request may have committed before the transport lost its response.
  }

  let storedRow;
  try {
    storedRow = await lookupByDedupeKey(expected.dedupe_key);
  } catch {
    return { status: 'unknown', reason: 'post-outcome-unreadable' };
  }
  const storedReceipt = classifyReceipt(storedRow, expected, 'dedupe-readback');
  return storedReceipt ?? { status: 'unknown', reason: 'message-row-not-found' };
}
