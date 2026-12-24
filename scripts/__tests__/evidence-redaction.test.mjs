import { describe, expect, it } from 'vitest';
import { redactEvidence } from '../lib/evidence-redaction.mjs';

describe('redactEvidence', () => {
  it('redacts common token, authorization, JWT, and key-value credential forms', () => {
    const githubPat = 'github_pat_' + '1'.repeat(24);
    const classicToken = 'ghp_' + '2'.repeat(24);
    const oauthToken = 'gho_' + '3'.repeat(24);
    const userToken = 'ghu_' + '4'.repeat(24);
    const serverToken = 'ghs_' + '5'.repeat(24);
    const refreshToken = 'ghr_' + '6'.repeat(24);
    const jwt = 'eyJhbGci.eyJzdWI.signature123';
    const paddedJwt = 'eyJhbGci=.eyJzdWI=.signature123==';
    const invalidPaddedJwt = 'eyJ=abc.eyJ=def.ghi';
    const directJwe = 'eyJhbGciOiJkaXIiLCJlbmMiOiJBMTI4R0NNIn0..iv123.ciphertext123.tag123';
    const encryptedJwe = 'eyJhbGciOiJSU0EtT0FFUCIsImVuYyI6IkEyNTZHQ00ifQ.encryptedKey.iv123.ciphertext123.tag123';
    const passphrase = 'phrase with spaces';
    const bearerPassphrase = 'bearer phrase with spaces';
    const basicAuthorization = 'dXNlcjpwYXNz';
    const apiAuthorization = 'sk-live-example';
    const nestedSecret = 'nested-secret';
    const secrets = [
      githubPat,
      classicToken,
      oauthToken,
      userToken,
      serverToken,
      refreshToken,
      'bearer-secret',
      'standalone-bearer-secret',
      'standalone multi-word passphrase',
      'basic-secret',
      basicAuthorization,
      apiAuthorization,
      'oauth-secret',
      'digest-secret',
      'api-key-header-secret',
      'custom-scheme-secret',
      'secret-signature',
      'assignment-signature',
      'token123',
      'diagnostic-token-value',
      'comma,secret,phrase',
      passphrase,
      bearerPassphrase,
      'x-api-key-value',
      'github-token-secret-value',
      'x-github-token-secret-value',
      nestedSecret,
      jwt,
      paddedJwt,
      directJwe,
      encryptedJwe,
      'malformed-tail-secret',
      'api-key-secret',
      'access-token-secret',
      'refresh-token-secret',
      'client-secret-value',
      'password-value',
      'semicolon-secret-value',
      'pw-secret',
      'secret-value',
      'token-value',
      'primary-secret',
      'secondary-secret',
      'secondary phrase with spaces',
    ];
    const input = [
      githubPat,
      classicToken,
      oauthToken,
      userToken,
      serverToken,
      refreshToken,
      'Authorization: Bearer bearer-secret',
      'authorization: token oauth-secret',
      'Authorization: Basic basic-secret',
      `{"Authorization":"Basic ${basicAuthorization}"}`,
      'Authorization: Digest digest-secret',
      'Authorization: ApiKey api-key-header-secret',
      'Authorization: Api-Key api-key-header-secret',
      'Authorization: CustomScheme custom-scheme-secret',
      'Authorization: CustomScheme key=public, signature=secret-signature',
      'Authorization=CustomScheme key=public, signature=assignment-signature',
      'Authorization: Required permissions: actions: read',
      'Authorization: missing required permissions: actions: read',
      'Authorization: missing required permissions: actions: read, token=diagnostic-token-value',
      'Authorization=missing required permissions: actions: read',
      'Authorization: insufficient permissions: actions: write',
      'Authorization: access denied: missing permission actions: write',
      'Authorization: access denied for this resource',
      'Authorization: permission denied for repository contents: write',
      'Authorization: denied by policy due to missing scope',
      'Authorization: access denied because the workflow token lacks actions:write',
      '{"Authorization":{"scheme":"ApiKey","credential":"nested-secret"}}',
      '{"Authorization":{"scheme":"Bearer","credential":"credential \\"with quotes\\""}}',
      'Authorization: Bearer bearer-secret, user=alice',
      'Authorization: Bearer primary-secret, ApiKey secondary-secret',
      'Authorization: Bearer primary-secret, Custom secondary-secret',
      'Authorization: Basic primary-secret, ApiKey secondary-secret',
      'Authorization: Bearer "primary-secret", ApiKey secondary-secret',
      'Authorization: Bearer primary-secret, user=alice ApiKey secondary-secret',
      'Authorization: Bearer primary-secret, and ApiKey secondary-secret',
      'Authorization: Bearer primary-secret, Custom=secondary-secret',
      'Authorization: Bearer primary-secret, Custom secondary phrase with spaces',
      'Authorization: Bearer bearer phrase with spaces, user=alice',
      'Bearer standalone-bearer-secret',
      `Bearer "${bearerPassphrase}"`,
      'Bearer standalone multi-word passphrase',
      'Bearer token123 user=alice',
      'Error: invalid Bearer token: expired because scope is missing',
      'x-api-key: x-api-key-value',
      'GITHUB_TOKEN=github-token-secret-value',
      'x-github-token: x-github-token-secret-value',
      `Authorization=Basic ${basicAuthorization}`,
      `Authorization=ApiKey ${apiAuthorization}`,
      'jwt=' + jwt,
      paddedJwt,
      invalidPaddedJwt,
      directJwe,
      encryptedJwe,
      'api_key=api-key-secret',
      'access-token=access-token-secret',
      'refresh_token=refresh-token-secret',
      'client_secret=client-secret-value',
      'password=password-value',
      `password=${passphrase}`,
      'password=comma,secret,phrase',
      'password=first;semicolon-secret-value',
      'password=first; token=second',
      'password=pw-secret, user=alice',
      'password=pw-secret; user=alice',
      `{"password":"${passphrase}"}`,
      `secret = { "key": "${nestedSecret}" }`,
      'secret=secret-value',
      'token=token-value',
      '{"Authorization":{"credential":["inside"},"tail":"malformed-tail-secret"}',
      'FAIL: preserve evidence after malformed authorization line',
    ].join('\n');

    const redacted = redactEvidence(input);

    for (const secret of secrets) expect(redacted).not.toContain(secret);
    expect(redacted).toBe(
      [
        '[REDACTED_TOKEN]',
        '[REDACTED_TOKEN]',
        '[REDACTED_TOKEN]',
        '[REDACTED_TOKEN]',
        '[REDACTED_TOKEN]',
        '[REDACTED_TOKEN]',
        'Authorization: Bearer [REDACTED]',
        'authorization: token [REDACTED]',
        'Authorization: Basic [REDACTED]',
        '{"Authorization":"[REDACTED]"}',
        'Authorization: Digest [REDACTED]',
        'Authorization: ApiKey [REDACTED]',
        'Authorization: Api-Key [REDACTED]',
        'Authorization: CustomScheme [REDACTED]',
        'Authorization: CustomScheme [REDACTED]',
        'Authorization=CustomScheme [REDACTED]',
        'Authorization: Required permissions: actions: read',
        'Authorization: missing required permissions: actions: read',
        'Authorization: missing required permissions: actions: read, token=[REDACTED]',
        'Authorization=missing required permissions: actions: read',
        'Authorization: insufficient permissions: actions: write',
        'Authorization: access denied: missing permission actions: write',
        'Authorization: access denied for this resource',
        'Authorization: permission denied for repository contents: write',
        'Authorization: denied by policy due to missing scope',
        'Authorization: access denied because the workflow token lacks actions:write',
        '{"Authorization":"[REDACTED]"}',
        '{"Authorization":"[REDACTED]"}',
        'Authorization: Bearer [REDACTED], user=alice',
        'Authorization: Bearer [REDACTED], ApiKey [REDACTED]',
        'Authorization: Bearer [REDACTED], Custom [REDACTED]',
        'Authorization: Basic [REDACTED], ApiKey [REDACTED]',
        'Authorization: Bearer "[REDACTED]", ApiKey [REDACTED]',
        'Authorization: Bearer [REDACTED], user=alice [REDACTED]',
        'Authorization: Bearer [REDACTED], and [REDACTED]',
        'Authorization: Bearer [REDACTED], Custom=[REDACTED]',
        'Authorization: Bearer [REDACTED], Custom [REDACTED]',
        'Authorization: Bearer [REDACTED], user=alice',
        'Bearer [REDACTED]',
        'Bearer "[REDACTED]"',
        'Bearer [REDACTED]',
        'Bearer [REDACTED] user=alice',
        'Error: invalid Bearer [REDACTED]: expired because scope is missing',
        'x-api-key: [REDACTED]',
        'GITHUB_TOKEN=[REDACTED]',
        'x-github-token: [REDACTED]',
        'Authorization=[REDACTED]',
        'Authorization=[REDACTED]',
        'jwt=[REDACTED_JWT]',
        '[REDACTED_JWT]',
        invalidPaddedJwt,
        '[REDACTED_JWE]',
        '[REDACTED_JWE]',
        'api_key=[REDACTED]',
        'access-token=[REDACTED]',
        'refresh_token=[REDACTED]',
        'client_secret=[REDACTED]',
        'password=[REDACTED]',
        'password=[REDACTED]',
        'password=[REDACTED]',
        'password=[REDACTED]',
        'password=[REDACTED]; token=[REDACTED]',
        'password=[REDACTED], user=alice',
        'password=[REDACTED]; user=alice',
        '{"password":"[REDACTED]"}',
        'secret = [REDACTED]',
        'secret=[REDACTED]',
        'token=[REDACTED]',
        '{"Authorization":"[REDACTED]"',
        'FAIL: preserve evidence after malformed authorization line',
      ].join('\n')
    );
    expect(redactEvidence(redacted)).toBe(redacted);
  });

  it('redacts AWS access-key credentials in assignments, structured values, and multiline logs', () => {
    const accessKeyId = 'AKIAIOSFODNN7EXAMPLE';
    const secretAccessKey = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY';
    const assignments = redactEvidence(`AWS_ACCESS_KEY_ID=${accessKeyId}\nAWS_SECRET_ACCESS_KEY=${secretAccessKey}`);
    const structured = redactEvidence(`{"aws_secret_access_key":"${secretAccessKey}"}`);
    const multiline = redactEvidence(
      `AWS_SECRET_ACCESS_KEY=first-secret-line\ncontinued-secret\nFAIL: later error details`
    );

    expect(assignments).toBe('AWS_ACCESS_KEY_ID=[REDACTED]\nAWS_SECRET_ACCESS_KEY=[REDACTED]');
    expect(structured).toBe('{"aws_secret_access_key":"[REDACTED]"}');
    expect(multiline).toBe('AWS_SECRET_ACCESS_KEY=[REDACTED]\nFAIL: later error details');
    expect(redactEvidence(assignments)).toBe(assignments);
  });

  it.each([
    '{"Authorization":{"credential":"nested-secret"\nFAIL: later assertion details',
    '{"Authorization":{\n  "credential":"nested-secret"\nFAIL: later assertion details',
  ])('redacts malformed authorization values without hiding the next CI log line', (input) => {
    const redacted = redactEvidence(input);

    expect(redacted).not.toContain('nested-secret');
    expect(redacted).toBe('{"Authorization":"[REDACTED]"\nFAIL: later assertion details');
  });

  it('fails closed when an unterminated quoted authorization value crosses a log line', () => {
    const input = '{"Authorization":"Bearer primary-secret\nFAIL: secondary-secret';

    const redacted = redactEvidence(input);

    expect(redacted).not.toContain('primary-secret');
    expect(redacted).not.toContain('secondary-secret');
    expect(redacted).toBe('{"Authorization":"[REDACTED]"');
  });

  it.each(['password', 'proxy-authorization', 'x-amz-security-token', 'credential'])(
    'redacts multiline structured values assigned to %s',
    (key) => {
      const input = `${key}={\n  "credential": "nested-parent-secret"\n}`;

      const redacted = redactEvidence(input);

      expect(redacted).not.toContain('nested-parent-secret');
      expect(redacted).toBe(`${key}=[REDACTED]`);
      expect(redactEvidence(redacted)).toBe(redacted);
    }
  );

  it('preserves the next log entry after an unterminated structured secret value', () => {
    const input = 'password={\n  "credential": "nested-parent-secret"\nFAIL: later assertion details';

    const redacted = redactEvidence(input);

    expect(redacted).not.toContain('nested-parent-secret');
    expect(redacted).toBe('password=[REDACTED]\nFAIL: later assertion details');
  });

  it('redacts multiline bare values through a log boundary and preserves the failure entry', () => {
    const input = 'password=first line\nsecond line with secret\nFAIL: later assertion details';

    const redacted = redactEvidence(input);

    expect(redacted).not.toContain('second line with secret');
    expect(redacted).toBe('password=[REDACTED]\nFAIL: later assertion details');
    expect(redactEvidence(redacted)).toBe(redacted);
  });

  it('stops a multiline bare value at a new key-value record', () => {
    const input = 'password=first line\nsecret=second-secret\nFAIL: later assertion details';

    const redacted = redactEvidence(input);

    expect(redacted).not.toContain('second-secret');
    expect(redacted).toBe('password=[REDACTED]\nsecret=[REDACTED]\nFAIL: later assertion details');
  });

  it('does not trust a redaction marker when a credential suffix follows it', () => {
    const redacted = redactEvidence('password=[REDACTED]suffix-secret');

    expect(redacted).not.toContain('suffix-secret');
    expect(redacted).toBe('password=[REDACTED]');
    expect(redactEvidence(redacted)).toBe(redacted);
  });

  it.each(['proxy-authorization', 'www-authenticate', 'x-amz-security-token'])(
    'redacts %s header and assignment values',
    (key) => {
      const secret = key === 'proxy-authorization' ? 'Basic dXNlcjpwYXNz' : 'example-secret-token';

      expect(redactEvidence(`${key}: ${secret}`)).toBe(`${key}: [REDACTED]`);
      expect(redactEvidence(`${key}=${secret}`)).toBe(`${key}=[REDACTED]`);
    }
  );
});

describe('redactEvidence for headers, URLs and private keys', () => {
  const basic = Buffer.from('ci-user:SENTINEL-password').toString('base64');
  const begin = (label) => `-----BEGIN ${label}PRIVATE KEY-----`;
  const end = (label) => `-----END ${label}PRIVATE KEY-----`;

  const expectClean = (input, expected) => {
    const output = redactEvidence(input);
    expect(output).toBe(expected);
    expect(redactEvidence(output)).toBe(expected);
  };

  it('redacts every Cookie and Set-Cookie value, in header, quoted and array form', () => {
    expectClean(
      'Cookie: sid=SENTINEL1; csrf="SENTINEL2"\r\nError: request failed',
      'Cookie: [REDACTED]\r\nError: request failed'
    );
    expectClean(
      '< SET-COOKIE: session=SENTINEL3; Path=/; HttpOnly\nstatus 500',
      '< SET-COOKIE: [REDACTED]\nstatus 500'
    );
    expectClean(
      '{"set-cookie": "sid=SENTINEL4; Secure", "status": 500}',
      '{"set-cookie": "[REDACTED]", "status": 500}'
    );
    expectClean(
      '{"set-cookie": ["a=SENTINEL5", "b=SENTINEL6"], "status": 500}',
      '{"set-cookie": [REDACTED], "status": 500}'
    );
  });

  it('keeps prose that only mentions a cookie', () => {
    expectClean('cookie: not found', 'cookie: not found');
    expectClean('Failed to parse cookie: unexpected end of input', 'Failed to parse cookie: unexpected end of input');
  });

  it('redacts URL userinfo but keeps the host, path and ordinary URLs', () => {
    expectClean(
      'fetch https://ci:SENTINEL7@example.test:8443/a/b?c=1 failed',
      'fetch https://[REDACTED]@example.test:8443/a/b?c=1 failed'
    );
    expectClean('postgres://admin:p@SENTINEL8@db.test/app', 'postgres://[REDACTED]@db.test/app');
    expectClean('https://SENTINEL9@example.test/', 'https://[REDACTED]@example.test/');
    expectClean('ssh://git@example.test/repo.git', 'ssh://git@example.test/repo.git');
    expectClean('at http://localhost:5173/@vite/client:12:3', 'at http://localhost:5173/@vite/client:12:3');
  });

  it('redacts a standalone Basic credential and leaves the word basic alone', () => {
    expectClean(`sent Basic ${basic} upstream`, 'sent Basic [REDACTED] upstream');
    expectClean('basic rendering failed', 'basic rendering failed');
    expectClean('Basic configuration loaded', 'Basic configuration loaded');
  });

  it('redacts complete and truncated PEM private keys without erasing the following error', () => {
    const body = 'SENTINEL0123456789';
    for (const label of ['', 'RSA ', 'OPENSSH ', 'ENCRYPTED ']) {
      expectClean(`${begin(label)}\n${body}\nAbC=\n${end(label)}\nError: boom`, '[REDACTED]\nError: boom');
    }
    expectClean(`${begin('')}\\n${body}\\n${end('')} trailing`, '[REDACTED] trailing');
    expectClean(`${begin('')}\nProc-Type: 4,ENCRYPTED\n\n${body}\nError: cut off`, '[REDACTED]\nError: cut off');
    expectClean(
      `2026-12-24T10:00:00Z ${begin('')}\n2026-12-24T10:00:00Z ${body}\n2026-12-24T10:00:01Z FAIL a test`,
      '2026-12-24T10:00:00Z [REDACTED]\n2026-12-24T10:00:01Z FAIL a test'
    );
    expectClean(`${begin('')}\n${body}`, '[REDACTED]');
    expectClean(
      `${begin('')}\n${body}\nError: first\n${begin('')}\n${body}\n${end('')}\nError: second`,
      '[REDACTED]\nError: first\n[REDACTED]\nError: second'
    );
  });

  it('keeps a one-word log line that follows a truncated key', () => {
    for (const word of ['Killed', 'Failed', 'done', 'TIMEOUT']) {
      expectClean(`${begin('')}\nSENTINEL0123456789\n${word}`, `[REDACTED]\n${word}`);
    }
  });

  it('stays linear on a long unbroken line', () => {
    const long = 'a.'.repeat(100_000);
    const started = performance.now();
    redactEvidence(`cookie: ${long}`);
    redactEvidence('cookie: ["'.repeat(20_000));
    expect(performance.now() - started).toBeLessThan(5_000);
  });
});
