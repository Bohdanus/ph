import { afterEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { liveTickets, ticketDirectory } from '../lib/ph-lock/queue.mjs';

// Fault-injection tests for the PEWORK-949 ticket creation path. Each case runs a small child process that patches the `fs`
// functions queue.mjs uses (node:module syncBuiltinESMExports makes the patch visible to the module's named imports) to force a
// rival creator, a link failure, a transient listing failure or a crash at an exact step. Every directory is a unique OS temporary
// directory; no real lock root is named anywhere in this file.
vi.setConfig({ testTimeout: 60_000 });

const REPO_ROOT = path.resolve(import.meta.dirname, '..', '..');
const QUEUE_MODULE = pathToFileURL(path.join(REPO_ROOT, 'scripts/lib/ph-lock/queue.mjs')).href;
const CLASS = 'e2e';
const dirs = new Set();

afterEach(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  dirs.clear();
});

function lockRoot() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'ph-lock-faults-'));
  dirs.add(dir);
  return path.join(dir, 'locks');
}

/** Runs `body` in a child after `patch`; the child prints one JSON line. */
function child(root, patch, body) {
  const source = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    const ROOT = ${JSON.stringify(root)};
    const CLASS = ${JSON.stringify(CLASS)};
    const DIR = path.join(ROOT, 'tickets', CLASS);
    const realLink = fs.linkSync;
    const realReaddir = fs.readdirSync;
    let calls = 0;
    ${patch}
    syncBuiltinESMExports();
    const { createTicket, waitForTurn, ticketDirectory } = await import(${JSON.stringify(QUEUE_MODULE)});
    ${body}
  `;
  return spawnSync(process.execPath, ['--input-type=module', '-e', source], {
    cwd: REPO_ROOT,
    env: { ...process.env },
    encoding: 'utf8',
    timeout: 60_000,
  });
}

const lastJson = (result) => {
  expect(result.status, `${result.stderr}${result.stdout}`).toBe(0);
  return JSON.parse(result.stdout.trim().split('\n').at(-1));
};
const tempFiles = (root) => readdirSync(ticketDirectory(root, CLASS)).filter((name) => name.startsWith('.tmp-'));
const ticketNames = (root) => readdirSync(ticketDirectory(root, CLASS)).filter((name) => name.endsWith('.ticket'));

describe('ticket creation under faults', () => {
  it('retries with a fresh scan each time a rival wins the number between the scan and the link', () => {
    const root = lockRoot();
    const result = child(
      root,
      `fs.linkSync = (from, to) => {
         calls += 1;
         if (calls <= 3) fs.writeFileSync(to, JSON.stringify({ rival: calls }));
         return realLink(from, to);
       };`,
      `const ticket = createTicket(ROOT, CLASS, { cmd: 'child' });
       console.log(JSON.stringify({ seq: ticket?.seq ?? null, calls }));`
    );
    expect(lastJson(result)).toEqual({ seq: 4, calls: 4 });
    expect(ticketNames(root)).toEqual([
      '000000000001.ticket',
      '000000000002.ticket',
      '000000000003.ticket',
      '000000000004.ticket',
    ]);
    for (const seq of [1, 2, 3]) {
      const file = path.join(ticketDirectory(root, CLASS), `${String(seq).padStart(12, '0')}.ticket`);
      expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ rival: seq }); // a rival's ticket is never overwritten
    }
    expect(JSON.parse(readFileSync(path.join(ticketDirectory(root, CLASS), '000000000004.ticket'), 'utf8')).cmd).toBe(
      'child'
    );
    expect(tempFiles(root)).toEqual([]);
  });

  it('gives up after exactly 500 lost races, returns nothing and leaves no temp file', () => {
    const root = lockRoot();
    const result = child(
      root,
      `fs.linkSync = (from, to) => {
         calls += 1;
         fs.writeFileSync(to, JSON.stringify({ rival: calls }));
         return realLink(from, to);
       };`,
      `const ticket = createTicket(ROOT, CLASS, { cmd: 'child' });
       console.log(JSON.stringify({ ticket, calls }));`
    );
    expect(lastJson(result)).toEqual({ ticket: null, calls: 500 });
    expect(ticketNames(root)).toHaveLength(500);
    expect(tempFiles(root)).toEqual([]);
  });

  it('does not retry a link failure that is not a lost race (hard links unsupported, permission denied)', () => {
    const root = lockRoot();
    const result = child(
      root,
      `fs.linkSync = () => {
         calls += 1;
         throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
       };`,
      `const ticket = createTicket(ROOT, CLASS, { cmd: 'child' });
       console.log(JSON.stringify({ ticket, calls }));`
    );
    expect(lastJson(result)).toEqual({ ticket: null, calls: 1 });
    expect(ticketNames(root)).toEqual([]);
    expect(tempFiles(root)).toEqual([]);
  });

  it('a creator killed between writing and linking leaves only a temp file, which the next scan sweeps', () => {
    const root = lockRoot();
    const result = child(
      root,
      `fs.linkSync = () => process.kill(process.pid, 'SIGKILL');`,
      `createTicket(ROOT, CLASS, { cmd: 'doomed' });
       console.log('not reached');`
    );
    expect(result.signal).toBe('SIGKILL');
    expect(ticketNames(root)).toEqual([]);
    const temps = tempFiles(root);
    expect(temps).toHaveLength(1);
    expect(temps[0]).toMatch(/^\.tmp-\d+-/);
    liveTickets(root, CLASS);
    expect(tempFiles(root)).toEqual([]);
  });

  it('a creator killed right after the link leaves a complete ticket plus a temp name, and both are cleaned once it is dead', () => {
    const root = lockRoot();
    const result = child(
      root,
      `fs.linkSync = (from, to) => {
         realLink(from, to);
         process.kill(process.pid, 'SIGKILL');
       };`,
      `createTicket(ROOT, CLASS, { cmd: 'doomed' });
       console.log('not reached');`
    );
    expect(result.signal).toBe('SIGKILL');
    const [name] = ticketNames(root);
    expect(name).toBe('000000000001.ticket');
    const file = path.join(ticketDirectory(root, CLASS), name);
    const record = JSON.parse(readFileSync(file, 'utf8')); // never half-written
    expect(record).toMatchObject({ seq: 1, cmd: 'doomed' });
    expect(statSync(file).nlink).toBe(2); // the temp name is still a second link to the same inode
    expect(liveTickets(root, CLASS).live).toEqual([]); // the owner is dead: ticket reaped, temp swept
    expect(ticketNames(root)).toEqual([]);
    expect(tempFiles(root)).toEqual([]);
  });

  it('leaves no file descriptor open after creating tickets (measured in its own process)', () => {
    const root = lockRoot();
    const result = child(
      root,
      '',
      `const open = () => fs.readdirSync('/dev/fd').length;
       createTicket(ROOT, CLASS, {});
       const before = open();
       for (let index = 0; index < 60; index += 1) createTicket(ROOT, CLASS, {});
       console.log(JSON.stringify({ growth: open() - before }));`
    );
    expect(lastJson(result).growth).toBeLessThanOrEqual(1);
  });

  // PROPOSED TRIPWIRE: a directory listing that fails for a moment (EMFILE under load) is read as an EMPTY queue, so a waiter
  // with a live ticket ahead of it is told it is the head and starts its keeper out of turn. The failure should instead be
  // retried (or at least not mistaken for "nobody is ahead"). Remove `.fails` once the listing failure is no longer fail-open.
  it('does not treat a failed directory listing as an empty queue', () => {
    const root = lockRoot();
    const result = child(
      root,
      `fs.readdirSync = (...args) => {
         if (globalThis.__failuresLeft > 0) {
           globalThis.__failuresLeft -= 1;
           throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
         }
         return realReaddir(...args);
       };
       globalThis.__failuresLeft = 0;`,
      `createTicket(ROOT, CLASS, { cmd: 'ahead' });
       const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
       globalThis.__failuresLeft = 2; // the sweep and the scan of the first poll
       const outcome = await waitForTurn(ROOT, CLASS, { ticket: mine }, { deadline: Date.now() + 300, pollMs: 20 });
       console.log(JSON.stringify({ outcome }));`
    );
    expect(lastJson(result)).toEqual({ outcome: 'max-wait' });
  });

  // PROPOSED TRIPWIRE: same family. A live lower ticket that cannot be read for a moment (EMFILE under load) is classified as
  // damaged ("unreadable") and IGNORED, so the waiter behind it is told it is the head. The documented fail-open is meant for
  // tickets this code could not have written; a transient errno should be retried, not ignored.
  it('does not treat a transient failure to read a live lower ticket as a damaged ticket', () => {
    const root = lockRoot();
    const result = child(
      root,
      `const realRead = fs.readFileSync;
       globalThis.__fail = 0;
       fs.readFileSync = (file, ...rest) => {
         if (globalThis.__fail > 0 && String(file).endsWith('000000000001.ticket')) {
           globalThis.__fail -= 1;
           throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
         }
         return realRead(file, ...rest);
       };`,
      `createTicket(ROOT, CLASS, { cmd: 'ahead' });
       const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
       globalThis.__fail = 1;
       const outcome = await waitForTurn(ROOT, CLASS, { ticket: mine }, { deadline: Date.now() + 300, pollMs: 20 });
       console.log(JSON.stringify({ outcome }));`
    );
    expect(lastJson(result)).toEqual({ outcome: 'max-wait' });
  });

  it('retries persistent queue I/O errors a bounded number of times before reporting unordered fallback', () => {
    const root = lockRoot();
    const result = child(
      root,
      `fs.readdirSync = (...args) => {
         if (globalThis.__broken && String(args[0]) === DIR) {
           calls += 1;
           throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
         }
         return realReaddir(...args);
       };`,
      `createTicket(ROOT, CLASS, { cmd: 'ahead' });
       const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
       const lines = [];
       globalThis.__broken = true;
       const outcome = await waitForTurn(ROOT, CLASS, { ticket: mine }, {
         pollMs: 1, log: (line) => lines.push(line)
       });
       console.log(JSON.stringify({ outcome, lines, calls }));`
    );
    expect(lastJson(result)).toEqual({
      outcome: 'unordered',
      lines: ['ticket queue: cannot read queue reliably; continuing without queue ordering'],
      calls: 6,
    });
  });

  it('recovers after a transient own-ticket read error without recreating the ticket', () => {
    const root = lockRoot();
    const result = child(
      root,
      `const realRead = fs.readFileSync;
       fs.readFileSync = (file, ...rest) => {
         if (globalThis.__broken && String(file).endsWith('000000000001.ticket')) {
           calls += 1;
           globalThis.__broken = false;
           throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
         }
         return realRead(file, ...rest);
       };`,
      `const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
       const ref = { ticket: mine };
       const lines = [];
       globalThis.__broken = true;
       const outcome = await waitForTurn(ROOT, CLASS, ref, { pollMs: 10, log: (line) => lines.push(line) });
       console.log(JSON.stringify({ outcome, lines, calls, same: ref.ticket.id === mine.id }));`
    );
    const value = lastJson(result);
    expect(value).toMatchObject({ outcome: 'head', lines: [], same: true });
    expect(value.calls).toBeGreaterThan(0);
  });

  it('does not create a ticket using an empty sequence list after a listing failure', () => {
    const root = lockRoot();
    const result = child(
      root,
      `fs.readdirSync = (...args) => {
         if (String(args[0]) === DIR) throw Object.assign(new Error('I/O'), { code: 'EIO' });
         return realReaddir(...args);
       };`,
      `const ticket = createTicket(ROOT, CLASS, { cmd: 'me' });
       console.log(JSON.stringify({ ticket }));`
    );
    expect(lastJson(result)).toEqual({ ticket: null });
    expect(ticketNames(root)).toEqual([]);
    expect(tempFiles(root)).toEqual([]);
  });
});

describe('queue read failures: review additions (PEWORK-1054)', () => {
  // removeTicket(owner) may unlink an unreadable own ticket only for the permission-style errnos; for a transient errno
  // it cannot verify the id, so it must leave the file. Non-owners never unlink an unreadable file.
  it.each([
    ['EACCES', true],
    ['EPERM', true],
    ['EMFILE', false],
    ['EIO', false],
  ])('removeTicket(owner) after a read failure with %s unlinks: %s', (code, unlinked) => {
    const root = lockRoot();
    const result = child(
      root,
      `const realRead = fs.readFileSync;
       fs.readFileSync = (file, ...rest) => {
         if (globalThis.__broken && String(file).endsWith('.ticket')) {
           throw Object.assign(new Error('read refused'), { code: ${JSON.stringify(code)} });
         }
         return realRead(file, ...rest);
       };`,
      `const { removeTicket } = await import(${JSON.stringify(QUEUE_MODULE)});
       const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
       globalThis.__broken = true;
       removeTicket(mine, { owner: true });
       globalThis.__broken = false;
       console.log(JSON.stringify({ left: fs.existsSync(mine.path) }));`
    );
    expect(lastJson(result)).toEqual({ left: !unlinked });
  });

  it('answers max-wait, with no fallback diagnostic, when the deadline has passed while the listing keeps failing', () => {
    const root = lockRoot();
    const result = child(
      root,
      `fs.readdirSync = (...args) => {
         if (globalThis.__broken && String(args[0]) === DIR) throw Object.assign(new Error('I/O'), { code: 'EIO' });
         return realReaddir(...args);
       };`,
      `createTicket(ROOT, CLASS, { cmd: 'ahead' });
       const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
       const lines = [];
       globalThis.__broken = true;
       const outcome = await waitForTurn(ROOT, CLASS, { ticket: mine }, {
         pollMs: 1, deadline: Date.now() - 1, log: (line) => lines.push(line)
       });
       console.log(JSON.stringify({ outcome, lines }));`
    );
    expect(lastJson(result)).toEqual({ outcome: 'max-wait', lines: [] });
  });

  it('sleeps pollMs between retries of a failed listing and never past the deadline (recorded delays, no clock reads)', () => {
    const root = lockRoot();
    const result = child(
      root,
      `fs.readdirSync = (...args) => {
         if (globalThis.__broken && String(args[0]) === DIR) throw Object.assign(new Error('I/O'), { code: 'EIO' });
         return realReaddir(...args);
       };
       globalThis.__delays = [];
       const realSetTimeout = globalThis.setTimeout;
       globalThis.setTimeout = (fn, delay, ...rest) => {
         globalThis.__delays.push(delay);
         return realSetTimeout(fn, 0, ...rest);
       };`,
      `createTicket(ROOT, CLASS, { cmd: 'ahead' });
       const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
       globalThis.__broken = true;
       const open = await waitForTurn(ROOT, CLASS, { ticket: mine }, { pollMs: 40, log: () => {} });
       const noDeadlineDelays = globalThis.__delays.splice(0);
       const bounded = await waitForTurn(ROOT, CLASS, { ticket: mine }, { pollMs: 40, deadline: Date.now() + 5_000, log: () => {} });
       const boundedDelays = globalThis.__delays.splice(0);
       console.log(JSON.stringify({ open, noDeadlineDelays, bounded, boundedDelays }));`
    );
    const value = lastJson(result);
    expect(value.open).toBe('unordered');
    expect(value.noDeadlineDelays).toEqual([40, 40]); // three scans, two sleeps in between
    expect(value.bounded).toBe('unordered');
    expect(value.boundedDelays).toEqual([40, 40]);
  });

  it('caps each retry sleep at the time left before the deadline', () => {
    const root = lockRoot();
    const result = child(
      root,
      `fs.readdirSync = (...args) => {
         if (globalThis.__broken && String(args[0]) === DIR) throw Object.assign(new Error('I/O'), { code: 'EIO' });
         return realReaddir(...args);
       };
       globalThis.__delays = [];
       const realSetTimeout = globalThis.setTimeout;
       globalThis.setTimeout = (fn, delay, ...rest) => {
         globalThis.__delays.push(delay);
         return realSetTimeout(fn, 0, ...rest);
       };`,
      `createTicket(ROOT, CLASS, { cmd: 'ahead' });
       const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
       globalThis.__broken = true;
       await waitForTurn(ROOT, CLASS, { ticket: mine }, { pollMs: 100_000, deadline: Date.now() + 1_000, log: () => {} });
       console.log(JSON.stringify({ delays: globalThis.__delays }));`
    );
    const { delays } = lastJson(result);
    expect(delays.length).toBeGreaterThan(0);
    for (const delay of delays) expect(delay).toBeLessThanOrEqual(1_000); // never the 100 s poll interval
  });

  it('counts only CONSECUTIVE failed scans: two failures, a good scan, two more failures still reach the head', () => {
    const root = lockRoot();
    const result = child(
      root,
      `// Every scan is two readdir calls on DIR (sweepTemps, then the sequence scan). Scans 1, 2, 4 and 5 fail; 3 and 6 work.
       let dirCalls = 0;
       fs.readdirSync = (...args) => {
         if (globalThis.__armed && String(args[0]) === DIR) {
           const scan = Math.floor(dirCalls / 2) + 1;
           dirCalls += 1;
           if (scan === 6) fs.rmSync(globalThis.__aheadPath, { force: true }); // the keeper ahead finishes
           if ([1, 2, 4, 5].includes(scan)) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
         }
         return realReaddir(...args);
       };`,
      `const ahead = createTicket(ROOT, CLASS, { cmd: 'ahead' });
       globalThis.__aheadPath = ahead.path;
       const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
       const lines = [];
       globalThis.__armed = true;
       const outcome = await waitForTurn(ROOT, CLASS, { ticket: mine }, { pollMs: 1, log: (line) => lines.push(line) });
       console.log(JSON.stringify({ outcome, lines }));`
    );
    expect(lastJson(result)).toEqual({ outcome: 'head', lines: [] });
  });

  it('keeps its place and does not fall back while an unreadable own ticket is retried and then readable again', () => {
    const root = lockRoot();
    const result = child(
      root,
      `// The own ticket is unreadable for the first TWO reads of each scan pair (liveTickets, then the re-read), twice over.
       const realRead = fs.readFileSync;
       let reads = 0;
       fs.readFileSync = (file, ...rest) => {
         if (globalThis.__armed && String(file).endsWith('000000000001.ticket')) {
           reads += 1;
           if (reads <= 4) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
         }
         return realRead(file, ...rest);
       };
       globalThis.__delays = [];
       const realSetTimeout = globalThis.setTimeout;
       globalThis.setTimeout = (fn, delay, ...rest) => {
         globalThis.__delays.push(delay);
         return realSetTimeout(fn, 0, ...rest);
       };`,
      `const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
       const ref = { ticket: mine };
       const lines = [];
       globalThis.__armed = true;
       const outcome = await waitForTurn(ROOT, CLASS, ref, { pollMs: 40, log: (line) => lines.push(line) });
       console.log(JSON.stringify({ outcome, lines, same: ref.ticket.id === mine.id, reads, delays: globalThis.__delays }));`
    );
    const value = lastJson(result);
    expect(value).toMatchObject({ outcome: 'head', lines: [], same: true });
    expect(value.reads).toBeGreaterThan(4);
    expect(value.delays).toEqual([40, 40]); // one pause per failed attempt, none once the ticket reads again
  });
  it('says so, once, when only its own ticket cannot be read, and does not recreate it', () => {
    const root = lockRoot();
    const result = child(
      root,
      `const realRead = fs.readFileSync;
       fs.readFileSync = (file, ...rest) => {
         if (String(file).endsWith('000000000001.ticket')) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
         return realRead(file, ...rest);
       };`,
      `const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
       const ref = { ticket: mine };
       const lines = [];
       const outcome = await waitForTurn(ROOT, CLASS, ref, { pollMs: 1, log: (line) => lines.push(line) });
       console.log(JSON.stringify({ outcome, lines, same: ref.ticket.id === mine.id }));`
    );
    expect(lastJson(result)).toEqual({
      outcome: 'unordered',
      lines: ['ticket queue: cannot read own ticket reliably; continuing without queue ordering'],
      same: true,
    });
    expect(ticketNames(root)).toEqual(['000000000001.ticket']);
  });

  it('answers max-wait, with no fallback diagnostic, when the deadline has passed while its own ticket cannot be read', () => {
    const root = lockRoot();
    const result = child(
      root,
      `const realRead = fs.readFileSync;
       fs.readFileSync = (file, ...rest) => {
         if (String(file).endsWith('000000000001.ticket')) throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
         return realRead(file, ...rest);
       };`,
      `const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
       const lines = [];
       const outcome = await waitForTurn(ROOT, CLASS, { ticket: mine }, {
         pollMs: 1, deadline: Date.now() - 1, log: (line) => lines.push(line)
       });
       console.log(JSON.stringify({ outcome, lines }));`
    );
    expect(lastJson(result)).toEqual({ outcome: 'max-wait', lines: [] });
  });
});

describe('owned ticket removal retries (PEWORK-1716)', () => {
  it.each([
    ['read', 'recovered', 'removed', 2, 1, false],
    ['unlink', 'recovered', 'removed', 2, 2, false],
    ['read', 'persistent', 'unresolved', 2, 0, true],
    ['unlink', 'persistent', 'unresolved', 2, 2, true],
    ['unlink', 'replaced', 'replaced', 2, 1, true],
    ['read', 'foreign', 'unresolved', 1, 0, true],
  ])('%s fault with %s ticket gives %s', (port, mode, state, expectedReads, expectedUnlinks, remains) => {
    const root = lockRoot();
    const result = child(
      root,
      `const realRead = fs.readFileSync;
         const realUnlink = fs.unlinkSync;
         let ticketPath, reads = 0, unlinks = 0;
         function fault() { throw Object.assign(new Error('descriptor limit'), { code: 'EMFILE' }); }
         fs.readFileSync = (file, ...rest) => {
           if (String(file) === ticketPath) {
             reads++;
             if (${JSON.stringify(port)} === 'read' && (reads === 1 || ${mode === 'persistent'})) fault();
           }
           return realRead(file, ...rest);
         };
         fs.unlinkSync = (file, ...rest) => {
           if (String(file) === ticketPath) {
             unlinks++;
             if (unlinks === 1 && ${mode === 'replaced'}) {
               fs.writeFileSync(file, JSON.stringify({ id: 'replacement' }));
             }
             if (${JSON.stringify(port)} === 'unlink' && (unlinks === 1 || ${mode === 'persistent'})) fault();
           }
           return realUnlink(file, ...rest);
         };`,
      `const { removeTicket } = await import(${JSON.stringify(QUEUE_MODULE)});
         const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
         ticketPath = mine.path;
         const outcome = removeTicket(mine, { owner: ${mode !== 'foreign'} });
         const left = fs.existsSync(ticketPath);
         const remainingId = left ? JSON.parse(realRead(ticketPath, 'utf8')).id : null;
         console.log(JSON.stringify({ state: outcome.state, reads, unlinks, left, remainingId }));`
    );
    const observed = lastJson(result);
    expect(observed).toMatchObject({ state, reads: expectedReads, unlinks: expectedUnlinks, left: remains });
    if (mode === 'replaced') expect(observed.remainingId).toBe('replacement');
  });
});

it('reports one unresolved ticket when acquisition cleanup exhausts its retry', () => {
  const root = lockRoot();
  const lockModule = new URL('./index.mjs', QUEUE_MODULE).href;
  const result = child(
    root,
    `const realUnlink = fs.unlinkSync;
     let attempts = 0;
     fs.unlinkSync = (file, ...rest) => {
       if (path.dirname(String(file)) === DIR && String(file).endsWith('.ticket')) {
         attempts++;
         throw Object.assign(new Error('descriptor limit'), { code: 'EMFILE' });
       }
       return realUnlink(file, ...rest);
     };`,
    `const { acquire } = await import(${JSON.stringify(lockModule)});
     const logs = [];
     const lock = await acquire(CLASS, {
       env: { ...process.env, PH_LOCK_DIR: ROOT, PH_LOCK_MAX_WAIT: '5s' },
       command: 'retirement test',
       log: (line) => logs.push(line),
     });
     const protectedSlot = lock.protected;
     await lock.release();
     const [left] = fs.readdirSync(DIR).filter((name) => name.endsWith('.ticket'));
     const id = left ? JSON.parse(fs.readFileSync(path.join(DIR, left), 'utf8')).id : null;
     console.log(JSON.stringify({ protectedSlot, attempts, id, diagnostics: logs.filter((line) => line.includes('could not confirm removal')) }));`
  );
  const observed = lastJson(result);
  expect(observed.protectedSlot).toBe(true);
  expect(observed.attempts).toBe(2);
  expect(observed.id).toEqual(expect.any(String));
  expect(observed.diagnostics).toHaveLength(1);
  expect(observed.diagnostics[0]).toContain(JSON.stringify(observed.id));
  expect(observed.diagnostics[0]).toContain(JSON.stringify(root));
  expect(observed.diagnostics[0]).toContain('EMFILE');
});
