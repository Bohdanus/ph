import { describe, expect, it } from 'vitest';

import { sanitizeFailureText } from '../task-start.mjs';

const noEnv = { env: {} };
const HEX = '0123456789abcdef0123456789abcdef01234567';
const HEX2 = 'fedcba9876543210fedcba9876543210fedcba98';

describe('review gaps: every git context word keeps a commit id readable on its own', () => {
  it.each([
    'commit',
    'Commit',
    'HEAD',
    'head',
    'rev-parse',
    'sha1',
    'sha256',
    'ref',
    'refs',
    'merge',
    'Merge',
    'cherry-pick',
    'reset',
    'checkout',
    'at',
  ])('keeps a commit id readable after the word %s', (word) => {
    const text = `${word} ${HEX}`;
    expect(sanitizeFailureText(text, noEnv)).toBe(text);
  });

  it('keeps a commit id readable after an arrow, after a range and before a range', () => {
    expect(sanitizeFailureText(`x -> ${HEX}`, noEnv)).toBe(`x -> ${HEX}`);
    expect(sanitizeFailureText(`x..${HEX}`, noEnv)).toBe(`x..${HEX}`);
    expect(sanitizeFailureText(`z ${HEX}..${HEX2}`, noEnv)).toBe(`z ${HEX}..${HEX2}`);
    expect(sanitizeFailureText(`z ${HEX}...${HEX2}`, noEnv)).toBe(`z ${HEX}...${HEX2}`);
  });

  it('only reads a range after the commit id when it starts right there', () => {
    expect(sanitizeFailureText(`value ${HEX} ..abcdef1`, noEnv)).toContain('<redacted>');
    expect(sanitizeFailureText(`value ${HEX}..abcdef1`, noEnv)).toBe(`value ${HEX}..abcdef1`);
  });
});

describe('review gaps: every secret word withholds a commit id on its own', () => {
  // The word is glued to a suffix so that no other redaction rule (Bearer, NAME=value, name: value) fires first.
  it.each(['token', 'secret', 'password', 'passwd', 'pwd', 'key', 'auth', 'credential', 'login', 'bearer', 'api'])(
    'redacts a commit id after the secret word %s',
    (word) => {
      const out = sanitizeFailureText(`commit ${word}-x ${HEX}`, noEnv);
      expect(out).not.toContain(HEX);
      expect(out).toContain('<redacted>');
    }
  );
});

describe('review gaps: the two look-back windows are exact', () => {
  it('sees a secret word whose first letter is 60 characters back, and not one 61 back', () => {
    const near = sanitizeFailureText(`commit token${' '.repeat(55)}${HEX}`, noEnv);
    expect(near).not.toContain(HEX);
    const far = sanitizeFailureText(`commit token${' '.repeat(56)}${HEX}`, noEnv);
    expect(far).toBe(`commit token ${HEX}`);
  });

  it('sees a git word whose first letter is 120 characters back, and not one 121 back', () => {
    const near = sanitizeFailureText(`commit${' '.repeat(114)}${HEX}`, noEnv);
    expect(near).toBe(`commit ${HEX}`);
    const far = sanitizeFailureText(`commit${' '.repeat(115)}${HEX}`, noEnv);
    expect(far).not.toContain(HEX);
    expect(far).toContain('<redacted>');
  });
});

describe('review gaps: glued -p handling is bounded to a mysql client and keeps the flag', () => {
  it('keeps the flag in the redacted output', () => {
    expect(sanitizeFailureText('mysql -u root -phunter2xyzQ appdb', noEnv)).toBe('mysql -u root -p<redacted> appdb');
  });

  it('redacts a quoted password that contains a space, whole', () => {
    const out = sanitizeFailureText('mysql -u root -p"hunter2 xyzQ" appdb', noEnv);
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('xyzQ');
  });

  it('does not read -p inside a longer option name or before the client is named', () => {
    expect(sanitizeFailureText('mysql --skip-pager --no-defaults', noEnv)).toBe('mysql --skip-pager --no-defaults');
    expect(sanitizeFailureText('tar -pxf a.tar; mysql --version', noEnv)).toBe('tar -pxf a.tar; mysql --version');
  });

  it('only treats a whole word as the client', () => {
    expect(sanitizeFailureText('libmysql -pxf a', noEnv)).toBe('libmysql -pxf a');
    expect(sanitizeFailureText('pip install mysql-connector-python; tar -pxf a', noEnv)).toBe(
      'pip install mysql-connector-python; tar -pxf a'
    );
  });
});
