import test from 'node:test';
import assert from 'node:assert/strict';
import { collect, summarize } from '../king-archaeology.mjs';

const packet = {
  ticket: { code: 'PEWORK-8' },
  messages: [{ ref: 'PEMSG-1' }, { ref: 'PEMSG-2' }],
  events: [{ ref: 'EVENT-7' }],
  decisions: [{ ref: 'PEDEC-1' }],
};
const options = { model: 'nemotron-local', question: 'Where did this stall?' };

test('binds exact ticket and bounded lookahead in a read-only transaction', async () => {
  const calls = [];
  const client = {
    query: async (...args) => {
      calls.push(args);
      if (args[1]) return { rows: [{ packet: structuredClone(packet) }] };
    },
  };
  const out = await collect(client, 'PEWORK-8', 1);
  assert.match(calls[0][0], /READ ONLY$/);
  assert.deepEqual(calls[3][1], ['PEWORK-8', 2]);
  assert.match(calls[3][0], /where code = \$1/);
  assert.equal(calls.at(-1)[0], 'ROLLBACK');
  assert.deepEqual(out.messages, [{ ref: 'PEMSG-2' }]);
  assert.deepEqual(out.truncated, { messages: true, events: false, decisions: false });
  await assert.rejects(collect(client, "PEWORK-8' OR 1=1", 1));
  assert.equal(calls.length, 5);
});

test('rolls back after a failed evidence read', async () => {
  const calls = [];
  await assert.rejects(
    collect(
      {
        query: async (sql, params) => {
          calls.push(sql);
          if (params) throw new Error('test failure');
        },
      },
      'PEWORK-8',
      1
    ),
    /test failure/
  );
  assert.equal(calls.at(-1), 'ROLLBACK');
});

const respond = (report) =>
  new Response(
    JSON.stringify({
      done: true,
      done_reason: 'stop',
      message: { content: JSON.stringify(report) },
    })
  );

test('sends one bounded request to loopback and accepts supplied refs only', async () => {
  const findings = [{ text: 'A hold was reported.', status: 'recorded', refs: ['PEMSG-2', 'EVENT-7'] }];
  let calls = 0;
  const report = await summarize(packet, {
    ...options,
    request: async (url, init) => {
      calls++;
      assert.equal(url, 'http://127.0.0.1:11434/api/chat');
      assert.equal(init.redirect, 'error');
      assert.equal(JSON.parse(init.body).options.num_predict, 1000);
      return respond({ findings, gaps: ['No main receipt.'], commands: ['ignored'] });
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(report, { findings, gaps: ['No main receipt.'] });
});

test('refuses invented citations, cloud tags, oversized packets and failed model calls', async () => {
  await assert.rejects(
    summarize(packet, {
      ...options,
      request: async () =>
        respond({ findings: [{ text: 'Not proven.', status: 'inference', refs: ['PEMSG-99'] }], gaps: [] }),
    }),
    /invented citation/
  );
  let calls = 0;
  const request = async () => {
    calls++;
    return new Response('unavailable', { status: 503 });
  };
  await assert.rejects(summarize(packet, { ...options, model: 'model:cloud', request }), /local Ollama/);
  await assert.rejects(summarize({ ...packet, excess: 'x'.repeat(49_000) }, { ...options, request }), /too large/);
  assert.equal(calls, 0);
  await assert.rejects(summarize(packet, { ...options, request }), /no remote or paid fallback/);
  assert.equal(calls, 1);
  await assert.rejects(
    summarize(packet, { ...options, request: async () => new Response('x'.repeat(25_000)) }),
    /response too large/
  );
});
