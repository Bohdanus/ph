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
const reconciliationTemplate = doc
  .split('#### Reconciling an unknown evidence append')[1]
  ?.split('```sql\n')[2]
  ?.split('```')[0];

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

function reconciliation(overrides = {}) {
  const values = {
    'agent-uuid': owner,
    code: 'PEWORK-1',
    state: 'In progress',
    attempt: '2',
    'operation-key': key,
    'note-hex': Buffer.from("checked: it's done").toString('hex'),
    'prior-is-null': 'false',
    'prior-evidence-hex': Buffer.from('earlier').toString('hex'),
    ...overrides,
  };
  return reconciliationTemplate.replace(/<([a-z-]+)>/g, (match, name) => values[name] ?? match);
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
const setEvidence = async (evidence, code = 'PEWORK-1') =>
  db.query('update public.work_items set evidence = $1 where code = $2', [evidence, code]);
const receipt = async (overrides = {}) => {
  const result = await db.query(reconciliation(overrides));
  return result.rows[0].receipt;
};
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
    expect((await rows()).map((row) => row.evidence)).toEqual([
      `earlier\n\n[${key}]#bytes=18# checked: it's done`,
      'untouched',
    ]);
  });

  it('starts the evidence of a card that has none', async () => {
    await db.exec("update public.work_items set evidence = null where code = 'PEWORK-1'");
    await db.exec(statement());
    expect((await rows())[0].evidence).toBe(`[${key}]#bytes=18# checked: it's done`);
  });

  it('reports the exact receipt when the note is long', async () => {
    const note = 'x'.repeat(500);
    await db.exec(statement({ 'note-hex': Buffer.from(note).toString('hex') }));
    expect(await receipt({ 'note-hex': Buffer.from(note).toString('hex') })).toBe('exact append observed');
  });

  it('refuses a retry with the same operation key, so a lost response cannot duplicate the note', async () => {
    await db.exec(statement());
    await refused(statement());
  });

  it.each([
    ['shorter', 'checked: it'],
    ['same byte-count', "checked: it's dawn"],
    ['longer', "checked: it's done with suffix"],
    ['embedded marker', `checked: it's done\n\n[${other}] tail`],
  ])('refuses a reused key with a changed %s payload and reconciles it as unknown', async (_label, note) => {
    await db.exec(statement());
    const changed = { 'note-hex': Buffer.from(note).toString('hex') };
    await refused(statement(changed));
    expect(await receipt(changed)).toBe('unknown');
  });

  it.each([
    ['another owner', { 'agent-uuid': other }],
    ['a stale attempt', { attempt: '1' }],
    ['a changed state', { state: 'Proposed' }],
    ['a card that does not exist', { code: 'PEWORK-9' }],
  ])('changes nothing for %s', async (_name, overrides) => {
    await refused(statement(overrides));
  });

  it('reconciles an exact UTF-8 note containing ordinary newlines and CRLF', async () => {
    const note = 'naïve line\r\nsecond line 🧭';
    await db.exec(statement({ 'note-hex': Buffer.from(note).toString('hex') }));
    const expectedHeader = `[${key}]#bytes=${Buffer.byteLength(note, 'utf8')}# `;
    const evidence = (await rows())[0].evidence;
    expect(evidence.slice('earlier\n\n'.length, 'earlier\n\n'.length + expectedHeader.length)).toBe(expectedHeader);
    expect(await receipt({ 'note-hex': Buffer.from(note).toString('hex') })).toBe('exact append observed');
  });

  it('reconciles an exact note containing an embedded operation-looking header', async () => {
    const note = `lead\n\n[${other}] tail`;
    await db.exec(statement({ 'note-hex': Buffer.from(note).toString('hex') }));
    expect(await receipt({ 'note-hex': Buffer.from(note).toString('hex') })).toBe('exact append observed');
  });

  it('reconciles the exact append when a distinct later record follows it', async () => {
    await db.exec(statement());
    await db.exec(statement({ 'operation-key': other, 'note-hex': Buffer.from('follow-up').toString('hex') }));
    expect(await receipt()).toBe('exact append observed');
  });

  it('keeps an exact legacy receipt when the whole old-format value is unchanged', async () => {
    await setEvidence(`earlier\n\n[${key}] checked: it's done`);
    expect(await receipt()).toBe('exact append observed');
  });

  it.each([
    ['legacy', `lead\n\n[${other}] tail`],
    ['framed', `lead\n\n[${other}]#bytes=4# tail`],
  ])('returns unknown for an exact legacy note with an embedded %s record header', async (_label, note) => {
    await setEvidence(`earlier\n\n[${key}] ${note}`);
    expect(await receipt({ 'note-hex': Buffer.from(note).toString('hex') })).toBe('unknown');
  });

  it.each([
    [
      'new framed entry mistaken for legacy text',
      async () => {
        await db.exec(statement());
        return { 'note-hex': Buffer.from("#bytes=18# checked: it's done").toString('hex') };
      },
    ],
    [
      'legacy text mistaken for a framed entry',
      async () => {
        await setEvidence(`earlier\n\n[${key}] #bytes=4# lead`);
        return { 'note-hex': Buffer.from('lead').toString('hex') };
      },
    ],
  ])('does not accept cross-format collision: %s', async (_label, prepare) => {
    const changed = await prepare();
    expect(await receipt(changed)).toBe('unknown');
  });

  it.each([
    ['shorter note', `earlier\n\n[${key}] checked: it's don`],
    ['longer note', `earlier\n\n[${key}] checked: it's done!`],
    ['note with only a matching prefix', `earlier\n\n[${key}] checked: it's done plus`],
    ['legacy marker text in another record', `earlier\n\n[${other}] mentions [${key}] checked: it's done`],
  ])('does not accept a marker when the saved payload differs: %s', async (_name, saved) => {
    await setEvidence(saved);
    expect(await receipt()).toBe('unknown');
  });

  it('does not mistake a longer same-key note for a short note followed by a later append', async () => {
    const longerNote = `lead\n\n[${other}] tail`;
    await db.exec(statement({ 'note-hex': Buffer.from(longerNote).toString('hex') }));
    expect(await receipt({ 'note-hex': Buffer.from('lead').toString('hex') })).toBe('unknown');
  });

  it('rejects a malformed later frame whose declared bytes do not cover the full text', async () => {
    await db.exec(statement());
    await setEvidence(`earlier\n\n[${key}]#bytes=18# checked: it's done\n\n[${other}]#bytes=999# follow-up`);
    expect(await receipt()).toBe('unknown');
  });

  it('rejects repeated target UUIDs and extra later frames', async () => {
    await db.exec(statement());
    await setEvidence(`earlier\n\n[${key}]#bytes=18# checked: it's done\n\n[${key}]#bytes=4# tail`);
    expect(await receipt()).toBe('unknown');

    await setEvidence(
      `earlier\n\n[${key}]#bytes=18# checked: it's done\n\n[${other}]#bytes=4# tail\n\n[${owner}]#bytes=5# third`
    );
    expect(await receipt()).toBe('unknown');
  });

  it('does not accept an exact entry if the retained old evidence was changed', async () => {
    await db.exec(statement());
    await setEvidence(`rewritten old evidence\n\n[${key}]#bytes=18# checked: it's done`);
    expect(await receipt()).toBe('unknown');
  });

  it('does not reconcile when the operation key was already in the before-image', async () => {
    const prior = `legacy text [${key}] marker`;
    await setEvidence(`${prior}\n\n[${key}]#bytes=18# checked: it's done`);
    expect(await receipt({ 'prior-evidence-hex': Buffer.from(prior).toString('hex') })).toBe('unknown');
  });

  it.each([
    ['NULL', null, 'true'],
    ['empty text', '', 'false'],
  ])('reconciles the serialized result of a %s before-image', async (_label, prior, isNull) => {
    await setEvidence(prior);
    await db.exec(statement());
    expect(
      await receipt({ 'prior-is-null': isNull, 'prior-evidence-hex': Buffer.from(prior ?? '').toString('hex') })
    ).toBe('exact append observed');
  });

  it('scopes the receipt to the named card even when another card has the same UUID', async () => {
    await db.exec(statement());
    await setEvidence(`untouched\n\n[${key}]#bytes=18# checked: it's done`, 'PEWORK-2');
    expect(await receipt()).toBe('exact append observed');
  });

  it('does not accept exact matching bytes found only on another card', async () => {
    await setEvidence(`earlier\n\n[${key}]#bytes=18# checked: it's done`, 'PEWORK-2');
    expect(await receipt()).toBe('unknown');
  });

  it.each([
    ['another card', { code: 'PEWORK-2' }],
    ['a missing card', { code: 'PEWORK-9' }],
    ['a stale owner', { 'agent-uuid': other }],
    ['a stale attempt', { attempt: '1' }],
    ['a changed state', { state: 'Proposed' }],
  ])('returns unknown for %s', async (_name, overrides) => {
    await db.exec(statement());
    expect(await receipt(overrides)).toBe('unknown');
  });
});
