import test from 'node:test';
import assert from 'node:assert/strict';
import { summarizeProjectEvidence } from '../summarize-project-evidence.mjs';

const packet = { citations: ['commit:abc', 'job:123'], evidence: ['untrusted data'] };
const findings = [{ text: 'Recorded job failure.', status: 'observed', refs: ['job:123'] }];
const response = (report, doneReason = 'stop') =>
  new Response(
    JSON.stringify({
      done: true,
      done_reason: doneReason,
      message: { content: JSON.stringify(report) },
    })
  );

test('one local request yields a citation-checked advisory report', async () => {
  let calls = 0;
  const report = await summarizeProjectEvidence(packet, {
    model: 'nemotron-local',
    request: async (url, opts) => {
      calls++;
      assert.equal(url, 'http://127.0.0.1:11434/api/chat');
      assert.equal(opts.redirect, 'error');
      assert.equal(JSON.parse(opts.body).messages[1].content, JSON.stringify(packet));
      return response({ findings, gaps: ['No trace.'], rerun: true });
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(report, { findings, gaps: ['No trace.'], advisory: true });
});

test('rejects cloud names and oversized or unindexed packets without inference', async () => {
  let calls = 0;
  const request = async () => {
    calls++;
  };
  await assert.rejects(summarizeProjectEvidence(packet, { model: 'deepseek:cloud', request }), /local Ollama/);
  await assert.rejects(summarizeProjectEvidence({ citations: [] }, { model: 'local', request }), /citation index/);
  await assert.rejects(
    summarizeProjectEvidence({ ...packet, excess: 'x'.repeat(49_000) }, { model: 'local', request }),
    /too large/
  );
  assert.equal(calls, 0);
});

test('rejects false citation, incomplete and oversized model output without retry', async () => {
  await assert.rejects(
    summarizeProjectEvidence(packet, {
      model: 'local',
      request: async () => response({ findings: [{ ...findings[0], refs: ['job:fake'] }], gaps: [] }),
    }),
    /invented/
  );
  await assert.rejects(
    summarizeProjectEvidence(packet, {
      model: 'local',
      request: async () => response({ findings, gaps: [] }, 'length'),
    }),
    /incomplete/
  );
  await assert.rejects(
    summarizeProjectEvidence(packet, { model: 'local', request: async () => new Response('x'.repeat(25_000)) }),
    /byte limit/
  );
});
