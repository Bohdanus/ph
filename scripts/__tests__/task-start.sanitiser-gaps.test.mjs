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

describe('review gap: secret context after a commit-shaped value', () => {
  it('redacts the value when a secret marker follows later in the same message', () => {
    expect(sanitizeFailureText(`commit ${HEX} then token=synthetic-secret`, noEnv)).toBe(
      'commit <redacted> then token=<redacted>'
    );
  });

  it('uses the same 60-character marker-start boundary after the value', () => {
    const near = `commit ${HEX}${' '.repeat(60)}token`;
    expect(sanitizeFailureText(near, noEnv)).not.toContain(HEX);

    const far = `commit ${HEX}${' '.repeat(61)}token`;
    expect(sanitizeFailureText(far, noEnv)).toBe(`commit ${HEX} token`);
  });

  it('includes the full longest marker when it starts at the boundary', () => {
    expect(sanitizeFailureText(`commit ${HEX}${' '.repeat(60)}credential`, noEnv)).not.toContain(HEX);
  });

  it('does not treat ordinary words that contain secret substrings as secret markers', () => {
    const text = `commit ${HEX} and keyboard rapid`;
    expect(sanitizeFailureText(text, noEnv)).toBe(text);
  });
});

describe('review gap: no tail of a multi-field secret value survives', () => {
  const redactsTo = (text, expected) => {
    const out = sanitizeFailureText(text, noEnv);
    expect(out).not.toContain('SENTINEL');
    expect(out).toBe(expected);
  };

  it.each([
    ['Authorization: Bearer SENTINEL_AAA SENTINEL_BBB', 'Authorization: <redacted>'],
    ['Proxy-Authorization:\n  Bearer SENTINEL_AAA\n  SENTINEL_BBB', 'Proxy-Authorization: <redacted>'],
    [`-H 'Authorization: Bearer SENTINEL_AAA SENTINEL_BBB' x`, `-H 'Authorization: <redacted>`],
    ['AUTHORIZATION=Bearer SENTINEL_AAA SENTINEL_BBB', 'AUTHORIZATION=<redacted>'],
  ])('drops everything after an Authorization head: %j', (text, expected) => {
    redactsTo(text, expected);
  });

  it.each([
    'Cookie: a=x y; b=SENTINEL_BBB',
    'Cookie: a=1 ; b=SENTINEL_BBB',
    'Cookie: a="SENTINEL_AAA SENTINEL_BBB"; b=SENTINEL_CCC',
  ])('drops a Cookie header whose parts the pattern cannot follow: %j', (text) => {
    redactsTo(text, 'Cookie: <redacted>');
  });

  it.each([
    ['escaped quotes', String.raw`password="SENTINEL_AAA \"SENTINEL_BBB\" SENTINEL_CCC"`, 'password=<redacted>'],
    ['shell concatenation', String.raw`password='SENTINEL_AAA'\''SENTINEL_BBB'`, 'password=<redacted>'],
    ['triple quotes', 'password="""\nSENTINEL_AAA\n"""', 'password=<redacted>'],
    ['an escaped space', String.raw`password=SENTINEL_AAA\ SENTINEL_BBB`, 'password=<redacted>'],
    ['an open quote', 'password="SENTINEL_AAA SENTINEL_BBB', 'password=<redacted>'],
    ['colon form', String.raw`password: "SENTINEL_AAA \"SENTINEL_BBB\""`, 'password: <redacted>'],
    ['flag', String.raw`--password "SENTINEL_AAA \"SENTINEL_BBB\""`, '--password <redacted>'],
    ['Bearer', 'sent Bearer "SENTINEL_AAA SENTINEL_BBB"', 'sent Bearer <redacted>'],
    ['sshpass', String.raw`sshpass -p "SENTINEL_AAA \"SENTINEL_BBB\""`, 'sshpass -p <redacted>'],
    ['curl -u', 'curl -u "a:SENTINEL_AAA SENTINEL_BBB', 'curl -u <redacted>'],
    ['curl -u after the user name', 'curl -u a:"SENTINEL_AAA SENTINEL_BBB"', 'curl -u <redacted>'],
    ['JSON array', '{"password":["SENTINEL_AAA","SENTINEL_BBB"]}', '{"password":<redacted>'],
    ['hyphenated JSON name', '{"x-api-key": "SENTINEL_AAA"}', '{"x-api-key": <redacted>'],
    ['escaped JSON', String.raw`{\"password\":\"SENTINEL_AAA SENTINEL_BBB\"}`, String.raw`{\"password\":<redacted>`],
    ['a harmless stray quote', `title="x' password="SENTINEL_AAA SENTINEL_BBB"`, `title="x' password=<redacted>`],
  ])('leaves nothing of a value with %s', (_label, text, expected) => {
    redactsTo(text, expected);
  });
});

describe('review gaps: shapes an earlier parser-based attempt would have let through', () => {
  const redacted = (text) => {
    const out = sanitizeFailureText(text, noEnv);
    expect(out).not.toContain('SENTINEL');
    expect(out).not.toContain(HEX);
    expect(out).toContain('<redacted>');
  };

  it('withholds a commit id after a compound or plural secret word', () => {
    for (const word of [
      'credentials',
      'accessToken',
      'tokens',
      'secrets',
      'keys',
      'Authorization',
      'authentication',
      'oauth',
      'authtoken',
      'secretkey',
      'privatekey',
      'logins',
      'apis',
      'SSHKEY',
    ]) {
      redacted(`merge failed: invalid ${word} ${HEX}`);
    }
  });

  it('redacts text glued to an escaped empty or short value', () => {
    redacted(String.raw`password=\"\"SENTINEL_AAA`);
    redacted(String.raw`password=\"abc\"SENTINEL_AAA`);
  });

  it('redacts a header value on an unindented next line', () => {
    redacted('Authorization:\nToken SENTINEL_AAA');
    redacted('Cookie:\nsid=SENTINEL_AAA; theme=SENTINEL_BBB');
  });

  it('is not ended early by an inner quote', () => {
    redacted('Authorization: Digest username="u", response="SENTINEL_AAA"');
    redacted('"Cookie: "x",SENTINEL_AAA"');
  });

  it('does not let a backslash before a quote swallow the next name', () => {
    redacted(String.raw`PASSWORD='a\' API_KEY='x,SENTINEL_AAA'`);
  });
});

describe('review gap: ordinary diagnostics are not cut short', () => {
  it('leaves what follows a harmless option, variable or author name', () => {
    for (const [text, expected] of [
      ['mkdir -p "/tmp/x" failed: Permission denied', 'mkdir -p "<path>" failed: Permission denied'],
      ["git push -u 'origin' rejected: non-fast-forward", "git push -u 'origin' rejected: non-fast-forward"],
      [
        "NODE_ENV=test npm run build failed: Cannot find module 'vite'",
        "NODE_ENV=<redacted> npm run build failed: Cannot find module 'vite'",
      ],
      ["Author: A B; error: pathspec 'x' did not match", "Author: <redacted> B; error: pathspec 'x' did not match"],
    ]) {
      expect(sanitizeFailureText(text, noEnv)).toBe(expected);
    }
  });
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
