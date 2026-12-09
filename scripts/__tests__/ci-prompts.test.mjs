import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it, vi } from 'vitest';

import { PROMPTS, getPrompt, listPrompts, parsePromptOptions, placeholdersOf } from '../ci-prompts.mjs';
import { makeTempDir, removeDir } from './fixtures/ci-temp-repo.mjs';

vi.setConfig({ testTimeout: 30_000 });

const SCRIPT = join(import.meta.dirname, '..', 'ci-prompts.mjs');

function allVariables(name, value = 'v') {
  return Object.fromEntries(placeholdersOf(PROMPTS[name]).map((key) => [key, `${value}-${key}`]));
}

describe('getPrompt', () => {
  it('substitutes every occurrence of a variable', () => {
    const prompt = getPrompt('analyzeFlakiness', allVariables('analyzeFlakiness'));
    expect(prompt).toContain('**Test Name**: v-testName');
    expect(prompt).toContain('v-failureCount/v-totalRuns');
    expect(prompt).not.toMatch(/\{[A-Za-z_]\w*\}/);
  });

  it('throws, listing every missing variable, instead of leaving placeholders', () => {
    let message = '';
    try {
      getPrompt('analyzeBisectResult', { firstBadCommit: 'abc123' });
    } catch (error) {
      message = error.message;
    }
    expect(message).toContain('analyzeBisectResult');
    for (const key of placeholdersOf(PROMPTS.analyzeBisectResult).filter((k) => k !== 'firstBadCommit')) {
      expect(message).toContain(key);
    }
    expect(message).not.toContain('firstBadCommit');
    expect(message).toContain('--allow-partial');
  });

  it('keeps the placeholders only when allowPartial is set', () => {
    const prompt = getPrompt('analyzeBisectResult', { firstBadCommit: 'abc123' }, { allowPartial: true });
    expect(prompt).toContain('First Bad Commit: abc123');
    expect(prompt).toContain('{commitMessage}');
    expect(prompt).toContain('{diff}');
  });

  it('inserts values literally, without re-expanding them or reading `$` patterns', () => {
    const variables = { ...allVariables('analyzeFailure'), logs: 'cost $& and {runId} and $1', runId: '42' };
    const prompt = getPrompt('analyzeFailure', variables);
    expect(prompt).toContain('cost $& and {runId} and $1');
    expect(prompt).toContain('**Run ID**: 42');
  });

  it('accepts a value that is an empty string or a number', () => {
    const variables = { ...allVariables('analyzeFailure'), logs: '', runId: 7 };
    const prompt = getPrompt('analyzeFailure', variables);
    expect(prompt).toContain('**Run ID**: 7');
    expect(prompt).not.toContain('{logs}');
  });

  it('does not treat prose braces as placeholders', () => {
    expect(placeholdersOf(PROMPTS.generateRegressionTest)).not.toContain('unit|integration|e2e');
    expect(() => getPrompt('generateRegressionTest', allVariables('generateRegressionTest'))).not.toThrow();
  });

  it('rejects an unknown prompt, including names inherited from Object', () => {
    expect(() => getPrompt('nope', {})).toThrow(/Unknown prompt/);
    expect(() => getPrompt('toString', {})).toThrow(/Unknown prompt/);
  });

  it('lists the prompts it can fill', () => {
    expect(listPrompts()).toEqual(Object.keys(PROMPTS));
    expect(listPrompts()).toContain('analyzeFailure');
  });
});

describe('parsePromptOptions', () => {
  it('keeps everything after the first `=` in a value', () => {
    expect(parsePromptOptions(['--var', 'logs=a=b==c', '--var', 'repo=o/r']).variables).toEqual({
      logs: 'a=b==c',
      repo: 'o/r',
    });
  });

  it('reads --output and --allow-partial', () => {
    expect(parsePromptOptions(['--output', 'p.txt', '--allow-partial'])).toEqual({
      variables: {},
      outputFile: 'p.txt',
      allowPartial: true,
    });
  });

  it('rejects a --var with no key or no `=`', () => {
    expect(() => parsePromptOptions(['--var', 'novalue'])).toThrow(/key=value/);
    expect(() => parsePromptOptions(['--var', '=x'])).toThrow(/key=value/);
  });
});

describe('command line', () => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

  it('importing the module runs nothing and prints nothing', () => {
    const result = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', `await import(${JSON.stringify(pathToFileURL(SCRIPT).href)});`],
      { encoding: 'utf8' }
    );
    expect(result.stderr).toBe('');
    expect(result.stdout).toBe('');
    expect(result.status).toBe(0);
  });

  it('fails with the missing variable names', () => {
    const result = run('get', 'analyzeBisectResult', '--var', 'firstBadCommit=abc');
    expect(result.status).toBe(1);
    expect(result.stderr).toContain('missing variables');
    expect(result.stderr).toContain('commitMessage');
  });

  it('prints a partial prompt with --allow-partial', () => {
    const result = run('get', 'analyzeBisectResult', '--var', 'firstBadCommit=abc', '--allow-partial');
    expect(result.status).toBe(0);
    expect(result.stdout).toContain('First Bad Commit: abc');
  });

  it('saves a prompt to a file and keeps `=` inside a value', () => {
    const dir = makeTempDir('ph-ci-prompts-');
    try {
      const out = join(dir, 'prompt.txt');
      const vars = Object.entries(allVariables('analyzeInfrastructure')).flatMap(([k, v]) => [
        '--var',
        k === 'errorMessage' ? `${k}=exit=1` : `${k}=${v}`,
      ]);
      const result = run('save', 'analyzeInfrastructure', '--output', out, ...vars);
      expect(result.status).toBe(0);
      expect(readFileSync(out, 'utf8')).toContain('**Error Message**: exit=1');
    } finally {
      removeDir(dir);
    }
  });
});
