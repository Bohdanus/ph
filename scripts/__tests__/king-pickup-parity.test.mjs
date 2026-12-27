import { describe, expect, it } from 'vitest';

import { run } from '../king-context.mjs';
import { reportPickup } from '../lib/king-pickup-report.mjs';

function command(...args) {
  let stdout = '';
  let stderr = '';
  const status = run(args, {
    stdout: { write: (value) => (stdout += value) },
    stderr: { write: (value) => (stderr += value) },
  });
  return { status, stdout, stderr };
}

describe('pickup parity command', () => {
  it('prints the catalog-fenced read-only comparison with an optional named card', () => {
    const report = command('--pickup-parity-sql', 'PEWORK-1684');
    expect(report).toMatchObject({ status: 0, stderr: '' });
    expect(report.stdout).toContain("m.code = 'PEWORK-1684'::text");
    expect(report.stdout).toContain('catalog_match');
    expect(report.stdout).toContain('historical_docs_only');
    expect(report.stdout).not.toMatch(/\b(select\s+(?:public\.)?pickup\(|for update)\b/i);
    expect(command('--pickup-parity-sql').stdout).toContain('m.code = null::text');
  });

  it.each(['PEWORK-0', "PEWORK-7' OR true", '', '--flag'])('rejects invalid focus %j', (code) => {
    expect(command('--pickup-parity-sql', code)).toMatchObject({ status: 2, stdout: '' });
  });

  it('preserves conservative reserve assessment for a Review dependency and a held prescreen', () => {
    const card = (code, fields = {}) => ({
      code,
      state: 'Proposed',
      attempt: 0,
      dependencies: [],
      unowned: true,
      prescreen: false,
      held: false,
      duplicate: false,
      landed: false,
      sourceVerified: true,
      ownershipVerified: true,
      workCategory: 'coding',
      ...fields,
    });
    const snapshot = {
      inventoryComplete: true,
      cards: [
        card('PEWORK-1', { state: 'Review' }),
        card('PEWORK-3', { dependencies: ['PEWORK-1'] }),
        card('PEWORK-12', { prescreen: true, held: true }),
        card('PEWORK-13'),
      ],
      sessions: [],
    };
    expect(reportPickup(snapshot).reserve).toMatchObject({
      offerable: 1,
      excluded: 3,
      unknown: 0,
      reasons: { 'dependency-open': 1, 'prescreen-hold-duplicate-or-landed': 1, 'state-or-owner': 1, verified: 1 },
    });
  });
});
