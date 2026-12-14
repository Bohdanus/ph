const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MESSAGE_CODE = /^PEMSG-[1-9][0-9]*$/;
const MAX_BODY_CHARS = 4_096;

export const KING_AGENT_CLIENT_VERSION = 1;

function assertRecord(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object.`);
  }
}

function assertUuid(value, label) {
  if (typeof value !== 'string' || !UUID.test(value)) throw new TypeError(`${label} must be a UUID.`);
  return value.toLowerCase();
}

function assertNonEmptyString(value, label, maxChars = Infinity) {
  if (typeof value !== 'string' || value.trim() === '' || Array.from(value).length > maxChars) {
    throw new TypeError(`${label} must be a non-empty string of at most ${maxChars} characters.`);
  }
  return value;
}

function assertIdentity(value, label) {
  assertRecord(value, label);
  return {
    agentId: assertUuid(value.agentId, `${label}.agentId`),
    handle: assertNonEmptyString(value.handle, `${label}.handle`, 180),
  };
}

function assertRuntime(runtime) {
  assertRecord(runtime, 'runtime');
  for (const method of ['getAuthenticatedIdentity', 'readSavedIdentity', 'writeSavedIdentity']) {
    if (typeof runtime[method] !== 'function') {
      throw new TypeError(`runtime.${method} must be a function supplied by the approved runtime.`);
    }
  }
}

function assertTransport(transport) {
  assertRecord(transport, 'transport');
  for (const method of ['registerAgent', 'postMessage', 'readDirectInbox']) {
    if (typeof transport[method] !== 'function') {
      throw new TypeError(`transport.${method} must be a function supplied by the approved King client.`);
    }
  }
}

function assertRegistrationReceipt(value, identity) {
  assertRecord(value, 'registration receipt');
  if (assertUuid(value.agentId, 'registration receipt.agentId') !== identity.agentId) {
    throw new Error('King registration returned an identity different from the authenticated runtime.');
  }
  if (value.handle !== identity.handle) throw new Error('King registration returned a different handle.');
  if (typeof value.alreadyRegistered !== 'boolean') {
    throw new TypeError('registration receipt.alreadyRegistered must be boolean.');
  }
  return Object.freeze({
    agentId: identity.agentId,
    handle: identity.handle,
    alreadyRegistered: value.alreadyRegistered,
    receiptCode: value.receiptCode ?? null,
  });
}

function assertMessageReceipt(value) {
  assertRecord(value, 'message receipt');
  if (typeof value.code !== 'string' || !MESSAGE_CODE.test(value.code)) {
    throw new TypeError('message receipt.code must be a PEMSG code.');
  }
  return Object.freeze({ code: value.code, createdAt: value.createdAt ?? null });
}

async function loadBoundIdentity(runtime) {
  const authenticated = assertIdentity(await runtime.getAuthenticatedIdentity(), 'runtime authenticated identity');
  const saved = await runtime.readSavedIdentity();
  if (saved == null) return authenticated;

  const savedIdentity = assertIdentity(saved, 'runtime saved identity');
  if (savedIdentity.agentId !== authenticated.agentId || savedIdentity.handle !== authenticated.handle) {
    throw new Error('saved King identity does not match the authenticated runtime identity.');
  }
  return authenticated;
}

/**
 * Build the narrow King registration/message boundary.
 *
 * The approved runtime is the only source of identity. This module deliberately
 * has no network/database dependency and accepts no actor UUID, token, or
 * credentials from callers. The transport must be supplied by an authenticated
 * King client that binds its session to the runtime identity outside this API.
 */
export function createKingAgentClient({ runtime, transport }) {
  assertRuntime(runtime);
  assertTransport(transport);
  let registrationPromise = null;

  async function register() {
    const identity = await loadBoundIdentity(runtime);
    const saved = await runtime.readSavedIdentity();
    if (saved == null) await runtime.writeSavedIdentity(identity);

    const receipt = await transport.registerAgent({
      agentId: identity.agentId,
      handle: identity.handle,
      idempotencyKey: `king-agent-register:v${KING_AGENT_CLIENT_VERSION}:${identity.agentId}`,
    });
    return assertRegistrationReceipt(receipt, identity);
  }

  async function ensureRegistered() {
    if (registrationPromise === null) {
      registrationPromise = register().catch((error) => {
        registrationPromise = null;
        throw error;
      });
    }
    return registrationPromise;
  }

  return Object.freeze({
    async register() {
      return ensureRegistered();
    },

    async sendHello({ body }) {
      const messageBody = assertNonEmptyString(body, 'Hello body', MAX_BODY_CHARS);
      const identity = await ensureRegistered();
      const receipt = await transport.postMessage({
        fromAgentId: identity.agentId,
        to: 'dot',
        kind: 'DISCOVERY',
        subject: `Hello from ${identity.handle}`,
        body: messageBody,
        idempotencyKey: `king-agent-hello:v${KING_AGENT_CLIENT_VERSION}:${identity.agentId}`,
      });
      return assertMessageReceipt(receipt);
    },

    async readDirectInbox({ afterCode = null } = {}) {
      const identity = await ensureRegistered();
      if (afterCode !== null && (typeof afterCode !== 'string' || !MESSAGE_CODE.test(afterCode))) {
        throw new TypeError('afterCode must be a PEMSG code or null.');
      }
      const rows = await transport.readDirectInbox({ agentId: identity.agentId, afterCode });
      if (!Array.isArray(rows)) throw new TypeError('King inbox response must be an array.');
      return rows.map((row) => {
        assertRecord(row, 'King inbox row');
        if (assertUuid(row.toAgentId, 'King inbox row.toAgentId') !== identity.agentId) {
          throw new Error('King inbox returned a message for a different agent.');
        }
        return Object.freeze({ ...row });
      });
    },
  });
}
