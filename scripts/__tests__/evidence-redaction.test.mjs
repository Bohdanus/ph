import { describe, expect, it } from 'vitest';
import { redactEvidence } from '../lib/evidence-redaction.mjs';

describe('redactEvidence', () => {
  it('redacts common token, authorization, JWT, and key-value credential forms', () => {
    const githubPat = 'github_pat_' + '1'.repeat(24);
    const classicToken = 'ghp_' + '2'.repeat(24);
    const jwt = 'eyJhbGci.eyJzdWI.signature123';
    const secrets = [
      githubPat,
      classicToken,
      'bearer-secret',
      'oauth-secret',
      jwt,
      'api-key-secret',
      'access-token-secret',
      'refresh-token-secret',
      'client-secret-value',
      'password-value',
      'secret-value',
      'token-value',
    ];
    const input = [
      githubPat,
      classicToken,
      'Authorization: Bearer bearer-secret',
      'authorization: token oauth-secret',
      'jwt=' + jwt,
      'api_key=api-key-secret',
      'access-token=access-token-secret',
      'refresh_token=refresh-token-secret',
      'client_secret=client-secret-value',
      'password=password-value',
      'secret=secret-value',
      'token=token-value',
    ].join(' ');

    const redacted = redactEvidence(input);

    for (const secret of secrets) expect(redacted).not.toContain(secret);
    expect(redacted).toBe(
      '[REDACTED_TOKEN] [REDACTED_TOKEN] Authorization: Bearer [REDACTED] authorization: token [REDACTED] ' +
        'jwt=[REDACTED_JWT] api_key=[REDACTED] access-token=[REDACTED] refresh_token=[REDACTED] ' +
        'client_secret=[REDACTED] password=[REDACTED] secret=[REDACTED] token=[REDACTED]'
    );
  });
});
