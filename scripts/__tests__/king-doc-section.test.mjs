import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_BYTES,
  DocSectionError,
  EXIT_CODES,
  extractMarkdownSection,
  parseMarkdownHeadings,
  readMarkdownFile,
  run,
} from '../king-doc-section.mjs';

describe('parseMarkdownHeadings', () => {
  it('finds ATX and Setext headings outside fenced code blocks', () => {
    const headings = parseMarkdownHeadings(
      ['# Main', '```md', '# fenced heading', '```', '~~~', '## also fenced', '~~~', 'Child', '-----', '### End'].join(
        '\n'
      )
    );
    expect(headings.map(({ text, level, line }) => ({ text, level, line }))).toEqual([
      { text: 'Main', level: 1, line: 1 },
      { text: 'Child', level: 2, line: 8 },
      { text: 'End', level: 3, line: 10 },
    ]);
  });

  it('normalizes inline heading markup for text selectors and anchors', () => {
    expect(parseMarkdownHeadings('# **The [quick](https://example.test) fox** &amp; dog')[0]).toMatchObject({
      text: 'The quick fox & dog',
      anchor: 'the-quick-fox--dog',
    });
  });

  it('keeps code span punctuation literal and renders reference image alt text', () => {
    expect(parseMarkdownHeadings('# `**x**` and `__y__` and ![alt][asset]')[0]).toMatchObject({
      text: '**x** and __y__ and alt',
      anchor: 'x-and-__y__-and-alt',
    });
  });

  it('preserves escaped emphasis punctuation', () => {
    expect(parseMarkdownHeadings(String.raw`# \*\*x\*\* and \__y\__`)[0].text).toBe('**x** and __y__');
  });

  it('preserves literal underscores and tildes while removing paired emphasis markers', () => {
    expect(
      parseMarkdownHeadings('# foo_bar and ~literal~ with __strong__ text and текст_слово and \\*literal\\*')[0]
    ).toMatchObject({
      text: 'foo_bar and ~literal~ with strong text and текст_слово and *literal*',
      anchor: 'foo_bar-and-literal-with-strong-text-and-текст_слово-and-literal',
    });
    expect(parseMarkdownHeadings('# 😀 Go—Now')[0].anchor).toBe('-gonow');
  });

  it('preserves angle brackets in plain text and skips headings inside HTML blocks', () => {
    const headings = parseMarkdownHeadings(
      [
        '# a < b and c > d',
        '<!--',
        '# ignored comment heading',
        '-->',
        '<pre>',
        '## ignored pre heading',
        '</pre>',
        '<![CDATA[',
        'payload > still inside CDATA',
        '## ignored CDATA heading',
        ']]>',
        '<my-widget>',
        '### ignored custom-tag heading',
        '</my-widget>',
        '',
        '# Visible',
      ].join('\n')
    );
    expect(headings.map(({ text }) => text)).toEqual(['a < b and c > d', 'Visible']);
  });

  it('does not interpret a thematic break as a Setext heading title', () => {
    expect(parseMarkdownHeadings('---\n---\n# Real heading').map(({ text }) => text)).toEqual(['Real heading']);
  });
});

describe('extractMarkdownSection', () => {
  it('includes subordinate headings and ends at the next heading of equal or higher level', () => {
    const markdown = [
      '# Start',
      'top',
      '## Child',
      'child',
      '### Grandchild',
      'grandchild',
      '## Sibling',
      'sibling',
      '# Next',
      'next',
    ].join('\n');
    expect(extractMarkdownSection(markdown, 'Start').text).toBe(
      '# Start\ntop\n## Child\nchild\n### Grandchild\ngrandchild\n## Sibling\nsibling\n'
    );
    expect(extractMarkdownSection(markdown, 'Child').text).toBe('## Child\nchild\n### Grandchild\ngrandchild\n');
  });

  it('reports repeated text as ambiguous and resolves an exact duplicate anchor', () => {
    const markdown = '# Repeat\nfirst\n# Repeat\nsecond\n# Repeat-1\ncollision\n# Repeat\nthird\n';
    try {
      extractMarkdownSection(markdown, 'Repeat');
      throw new Error('expected duplicate heading to be rejected');
    } catch (error) {
      expect(error).toBeInstanceOf(DocSectionError);
      expect(error.code).toBe('AMBIGUOUS');
      expect(error.details.candidates.map(({ line, anchor }) => ({ line, anchor }))).toEqual([
        { line: 1, anchor: 'repeat' },
        { line: 3, anchor: 'repeat-1' },
        { line: 7, anchor: 'repeat-2' },
      ]);
    }
    expect(extractMarkdownSection(markdown, '#repeat-1').text).toBe('# Repeat\nsecond\n');
    expect(extractMarkdownSection(markdown, '#repeat-1-1').text).toBe('# Repeat-1\ncollision\n');
    expect(extractMarkdownSection(markdown, '#repeat-2').text).toBe('# Repeat\nthird\n');
  });

  it('distinguishes a missing heading', () => {
    expect(() => extractMarkdownSection('# Present\n', 'Absent')).toThrowError(
      expect.objectContaining({ code: 'NOT_FOUND' })
    );
  });

  it('normalizes CRLF input and reports a complete next source line when capped', () => {
    const markdown = `# Intro\r\n${'some text\r\n'.repeat(30)}# Next\r\nend`;
    const result = extractMarkdownSection(markdown, 'Intro', { maxBytes: 100 });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(100);
    expect(result.text).toContain('[TRUNCATED: next source line 8]');
    expect(result.text).not.toContain('\r');

    const laterHeading = extractMarkdownSection(`before\n# Intro\n${'some text\n'.repeat(30)}`, 'Intro', {
      maxBytes: 100,
    });
    expect(laterHeading.text).toContain('[TRUNCATED: next source line 9]');
  });

  it('truncates inside a long multibyte heading only at a UTF-8 character boundary', () => {
    const heading = `Title ${'界🙂é'.repeat(100)}`;
    const result = extractMarkdownSection(`before\n# ${heading}\nbody\n`, heading, { maxBytes: 160 });
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.text, 'utf8')).toBeLessThanOrEqual(160);
    expect(Buffer.from(result.text, 'utf8').toString('utf8')).toBe(result.text);
    expect(result.text).toContain('[TRUNCATED: source line 2 continues after ');
    expect(result.text).toContain('UTF-8 bytes]');
    expect(result.text).not.toContain('\uFFFD');

    const smallCap = extractMarkdownSection(`# ${heading}\nbody\n`, heading, { maxBytes: 64 });
    expect(smallCap.truncated).toBe(true);
    expect(Buffer.byteLength(smallCap.text, 'utf8')).toBeLessThanOrEqual(64);
    expect(smallCap.text).toContain('[TRUNCATED: source line 1 continues after ');
  });

  it('uses the 3072-byte default', () => {
    expect(DEFAULT_MAX_BYTES).toBe(3072);
  });
});

describe('readMarkdownFile', () => {
  let root;
  let outside;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'king-doc-section-'));
    outside = mkdtempSync(path.join(os.tmpdir(), 'king-doc-outside-'));
    mkdirSync(path.join(root, 'docs'));
    writeFileSync(path.join(root, 'docs', 'guide.md'), '# Guide\n');
    writeFileSync(path.join(outside, 'secret.md'), '# Secret\n');
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  it('reads repository-relative Markdown and rejects absolute, traversal, and non-Markdown paths', () => {
    expect(readMarkdownFile(root, 'docs/guide.md')).toBe('# Guide\n');
    for (const invalid of [
      path.join(root, 'docs', 'guide.md'),
      '../outside/secret.md',
      'docs/../secret.md',
      'package.json',
    ]) {
      expect(() => readMarkdownFile(root, invalid)).toThrowError(expect.objectContaining({ code: 'READ_ERROR' }));
    }
  });

  it('rejects a symlink that points outside the repository', () => {
    symlinkSync(path.join(outside, 'secret.md'), path.join(root, 'docs', 'external.md'));
    expect(() => readMarkdownFile(root, 'docs/external.md')).toThrowError(/symlinked Markdown paths/);
  });

  it('rejects a symlinked parent directory', () => {
    symlinkSync(outside, path.join(root, 'outside-link'));
    expect(() => readMarkdownFile(root, 'outside-link/secret.md')).toThrowError(/symlinked Markdown paths/);
  });
});

describe('CLI contract', () => {
  const invoke = (args, root) => {
    let stdout = '';
    let stderr = '';
    const code = run(
      args,
      { stdout: { write: (text) => (stdout += text) }, stderr: { write: (text) => (stderr += text) } },
      root
    );
    return { code, stdout, stderr };
  };

  let root;
  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'king-doc-cli-'));
    writeFileSync(path.join(root, 'guide.md'), '# Repeat\nA\n# Repeat\nB\n');
  });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('returns distinct exit codes for ambiguous and missing headings', () => {
    expect(invoke(['guide.md', 'Repeat'], root)).toMatchObject({ code: EXIT_CODES.AMBIGUOUS });
    expect(invoke(['guide.md', 'Absent'], root)).toMatchObject({ code: EXIT_CODES.NOT_FOUND });
  });

  it('returns usage errors when options appear in positional arguments', () => {
    expect(invoke(['--max-bytes', '100'], root)).toMatchObject({ code: EXIT_CODES.USAGE });
    expect(invoke(['guide.md', '--help'], root)).toMatchObject({ code: EXIT_CODES.USAGE });
  });

  it('prints only the requested section for an exact anchor', () => {
    expect(invoke(['guide.md', '#repeat-1'], root)).toMatchObject({
      code: EXIT_CODES.OK,
      stdout: '# Repeat\nB\n',
      stderr: '',
    });
  });

  it('marks a capped CLI result with its continuation line', () => {
    writeFileSync(path.join(root, 'guide.md'), `# Repeat\n${'A long source line\n'.repeat(20)}# After\n`);
    const result = invoke(['guide.md', 'Repeat', '--max-bytes', '100'], root);
    expect(result.code).toBe(EXIT_CODES.OK);
    expect(result.stderr).toBe('');
    expect(Buffer.byteLength(result.stdout, 'utf8')).toBeLessThanOrEqual(100);
    expect(result.stdout).toContain('[TRUNCATED: next source line ');
    expect(result.stdout).not.toContain('# After');
  });
});
