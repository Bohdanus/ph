// Adapt an already authenticated PostgreSQL pool. Session verification is supplied
// by the host; a caller-asserted UUID or app.actor is not authentication.
// verifySession must authenticate the session and revalidate the supplied policy
// binding against the current authorization policy in this transaction snapshot.
export function createKingReadTransport({ pool, verifySession }) {
  if (typeof pool?.connect !== 'function' || typeof verifySession !== 'function') {
    throw new TypeError('An authenticated pool and session verifier are required');
  }
  return Object.freeze({
    async withReadTransaction({ actorId, scopeBinding, statementTimeoutMs }, read) {
      if (!Number.isInteger(statementTimeoutMs) || statementTimeoutMs < 1 || statementTimeoutMs > 2000) {
        throw new RangeError('Invalid statement timeout');
      }
      const client = await pool.connect();
      let started = false;
      try {
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
        started = true;
        await client.query("SELECT pg_catalog.set_config('statement_timeout', $1, true)", [String(statementTimeoutMs)]);
        await client.query("SELECT pg_catalog.set_config('TimeZone', 'UTC', true)");
        if ((await verifySession(client, actorId, scopeBinding)) !== true)
          throw new Error('Authenticated session unavailable');
        const result = await read(Object.freeze({ query: (sql, params) => client.query(sql, params) }));
        await client.query('COMMIT');
        started = false;
        return result;
      } catch (error) {
        if (started) await client.query('ROLLBACK').catch(() => {});
        throw error;
      } finally {
        client.release();
      }
    },
  });
}
