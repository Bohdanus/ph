/** The evidence append shown in docs/SUPABASE-WORKFLOW.md, run as written against a disposable database. */
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

const owner = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';
const key = '33333333-3333-4333-8333-333333333333';

const here = dirname(fileURLToPath(import.meta.url));
const doc = readFileSync(join(here, '../../docs/SUPABASE-WORKFLOW.md'), 'utf8').replace(/\r\n/g, '\n');
const template = doc.split('### Appending evidence')[1]?.split('```sql\n')[1]?.split('```')[0];

function statement(overrides = {}) {
  const values = {
    'agent-uuid': owner,
    code: 'PEWORK-1',
    state: 'In progress',
    attempt: '2',
    'operation-key': key,
    'note-hex': Buffer.from("checked: it's done").toString('hex'),
    ...overrides,
  };
  return template.replace(/<([a-z-]+)>/g, (match, name) => values[name] ?? match);
}

let db;
const PGLITE_SETUP_TIMEOUT_MS = 30_000;
beforeAll(async () => {
  db = new PGlite();
  await db.exec(
    'create table public.work_items (code text primary key, owner_agent_id uuid, state text, attempt integer, evidence text)'
  );
}, PGLITE_SETUP_TIMEOUT_MS);
afterAll(async () => db.close());
beforeEach(async () => {
  await db.exec(`truncate public.work_items; insert into public.work_items values
    ('PEWORK-1', '${owner}', 'In progress', 2, 'earlier'),
    ('PEWORK-2', '${owner}', 'In progress', 2, 'untouched');`);
});

const rows = async () => (await db.query('select * from public.work_items order by code')).rows;
async function refused(sql) {
  const before = await rows();
  await expect(db.exec(sql)).rejects.toThrow(/evidence append changed 0 rows/);
  await db.exec('rollback');
  expect(await rows()).toEqual(before);
}

describe('the documented evidence append', () => {
  it('appends the note to the one named card and leaves every other row alone', async () => {
    expect(template).toBeDefined();
    await db.exec(statement());
    // Only what the statement itself committed survives this.
    await db.exec('rollback');
    expect((await rows()).map((row) => row.evidence)).toEqual([`earlier\n\n[${key}] checked: it's done`, 'untouched']);
  });

  it('starts the evidence of a card that has none', async () => {
    await db.exec("update public.work_items set evidence = null where code = 'PEWORK-1'");
    await db.exec(statement());
    expect((await rows())[0].evidence).toBe(`[${key}] checked: it's done`);
  });

  it('reports the key as present in its last result, however long the note is', async () => {
    const results = await db.exec(statement({ 'note-hex': Buffer.from('x'.repeat(500)).toString('hex') }));
    expect(results.at(-1).rows).toEqual([{ code: 'PEWORK-1', state: 'In progress', attempt: 2, appended: true }]);
  });

  it('refuses a retry with the same operation key, so a lost response cannot duplicate the note', async () => {
    await db.exec(statement());
    await refused(statement());
  });

  it.each([
    ['another owner', { 'agent-uuid': other }],
    ['a stale attempt', { attempt: '1' }],
    ['a changed state', { state: 'Proposed' }],
    ['a card that does not exist', { code: 'PEWORK-9' }],
  ])('changes nothing for %s', async (_name, overrides) => {
    await refused(statement(overrides));
  });
});
