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
           throw Object.assign(new Error('too many open files'), { code: 'EMFILE' });
         }
         return realRead(file, ...rest);
       };`,
      `const mine = createTicket(ROOT, CLASS, { cmd: 'me' });
       const ref = { ticket: mine };
       const lines = [];
       globalThis.__broken = true;
       setTimeout(() => { globalThis.__broken = false; }, 5);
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
