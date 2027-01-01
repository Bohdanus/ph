import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';

// A real repository and an npm run, bounded by spawn cost on a loaded machine rather than by anything computed.
vi.setConfig({ testTimeout: 60_000 });

describe('king reconcile trailer grammar through real git', () => {
  it('distinguishes explicit citations from prose and body lookalikes', () => {
    const dir = mkdtempSync(join(tmpdir(), 'king-trailers-'));
    const env = {
      ...process.env,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_CONFIG_GLOBAL: join(dir, 'empty-config'),
      GIT_CONFIG_COUNT: '0',
    };
    const git = (...args) => execFileSync('git', args, { cwd: dir, env, encoding: 'utf8' }).trim();
    try {
      writeFileSync(join(dir, 'empty-config'), '');
      git('init', '-b', 'main');
      git('config', 'user.name', 'Fixture');
      git('config', 'user.email', 'fixture@example.invalid');
      git('config', 'commit.gpgsign', 'false');
      const commit = (subject, body = '') => {
        git('commit', '--allow-empty', '-m', subject, ...(body ? ['-m', body] : []));
        return git('rev-parse', 'HEAD');
      };
      const valid = commit('valid fixture', 'Ticket: PEWORK-7001, PEWORK-7002');
      const prose = commit('prose fixture', 'Ticket: not PEWORK-7003');
      const suffix = commit('suffix fixture', 'Work-Item: PEWORK-7004-extra');
      const paragraph = commit('body fixture', 'Ticket: PEWORK-7005\n\nThis paragraph follows the lookalike.');
      const subject = commit('PEWORK-7006x subject suffix');
      const negated = commit('Not related to PEWORK-7007');
      const uncited = commit('PEWORK-7008 genuinely named');
      git('update-ref', 'refs/remotes/origin/main', 'HEAD');
      git('update-ref', 'refs/remotes/mirror/main', 'HEAD');
      mkdirSync(join(dir, 'scripts'));
      cpSync(resolve('scripts/lib'), join(dir, 'scripts/lib'), { recursive: true });
      cpSync(resolve('scripts/king-reconcile-report.mjs'), join(dir, 'scripts/king-reconcile-report.mjs'));
      writeFileSync(
        join(dir, 'package.json'),
        JSON.stringify({ scripts: { 'king:reconcile-report': 'node scripts/king-reconcile-report.mjs' } })
      );
      const rows = [
        ['PEWORK-7001', valid],
        ['PEWORK-7002', valid],
        ['PEWORK-7003', prose],
        ['PEWORK-7004', suffix],
        ['PEWORK-7005', paragraph],
        ['PEWORK-7006', subject],
        ['PEWORK-7007', negated],
        ['PEWORK-7008', uncited],
        ['PEWORK-7009', valid],
      ].map(([code, sha]) => ({ code, state: 'Proposed', evidence: sha }));
      writeFileSync(join(dir, 'snapshot.json'), JSON.stringify({ rows }));
      const result = spawnSync('npm', ['run', '--silent', 'king:reconcile-report', '--', 'snapshot.json'], {
        cwd: dir,
        env,
        encoding: 'utf8',
        shell: process.platform === 'win32',
        timeout: 30000,
      });
      expect(result.status, result.stderr).toBe(0);
      const report = JSON.parse(result.stdout);
      const verdict = Object.fromEntries(report.rows.map((row) => [row.code, row.verdict]));
      expect(verdict).toMatchObject({
        'PEWORK-7001': 'landed',
        'PEWORK-7002': 'landed',
        'PEWORK-7003': 'landed-unattributed',
        'PEWORK-7004': 'landed-unattributed',
        'PEWORK-7005': 'landed-unattributed',
        'PEWORK-7006': 'landed-unattributed',
        'PEWORK-7007': 'landed-unattributed',
        'PEWORK-7008': 'landed',
        'PEWORK-7009': 'landed-unattributed',
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 45000);
});
