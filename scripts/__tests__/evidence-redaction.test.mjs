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
      'comma,secret,phrase',
      passphrase,
      bearerPassphrase,
      'x-api-key-value',
      nestedSecret,
      jwt,
      'api-key-secret',
      'access-token-secret',
      'refresh-token-secret',
      'client-secret-value',
      'password-value',
      'pw-secret',
      'secret-value',
      'token-value',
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
      'Authorization=missing required permissions: actions: read',
      'Authorization: insufficient permissions: actions: write',
      'Authorization: access denied: missing permission actions: write',
      'Authorization: access denied for this resource',
      'Authorization: permission denied for repository contents: write',
      'Authorization: denied by policy due to missing scope',
      'Authorization: access denied because the workflow token lacks actions:write',
      '{"Authorization":{"scheme":"ApiKey","credential":"nested-secret"}}',
      'Authorization: Bearer bearer-secret, user=alice',
      'Authorization: Bearer bearer phrase with spaces, user=alice',
      'Bearer standalone-bearer-secret',
      `Bearer "${bearerPassphrase}"`,
      'Bearer token123 user=alice',
      'Error: invalid Bearer token: expired because scope is missing',
      'x-api-key: x-api-key-value',
      `Authorization=Basic ${basicAuthorization}`,
      `Authorization=ApiKey ${apiAuthorization}`,
      'jwt=' + jwt,
      'api_key=api-key-secret',
      'access-token=access-token-secret',
      'refresh_token=refresh-token-secret',
      'client_secret=client-secret-value',
      'password=password-value',
      `password=${passphrase}`,
      'password=comma,secret,phrase',
      'password=pw-secret, user=alice',
      `{"password":"${passphrase}"}`,
      `secret = { "key": "${nestedSecret}" }`,
      'secret=secret-value',
      'token=token-value',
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
        'Authorization=missing required permissions: actions: read',
        'Authorization: insufficient permissions: actions: write',
        'Authorization: access denied: missing permission actions: write',
        'Authorization: access denied for this resource',
        'Authorization: permission denied for repository contents: write',
        'Authorization: denied by policy due to missing scope',
        'Authorization: access denied because the workflow token lacks actions:write',
        '{"Authorization":"[REDACTED]"}',
        'Authorization: Bearer [REDACTED], user=alice',
        'Authorization: Bearer [REDACTED], user=alice',
        'Bearer [REDACTED]',
        'Bearer "[REDACTED]"',
        'Bearer [REDACTED] user=alice',
        'Error: invalid Bearer [REDACTED]: expired because scope is missing',
        'x-api-key: [REDACTED]',
        'Authorization=[REDACTED]',
        'Authorization=[REDACTED]',
        'jwt=[REDACTED_JWT]',
        'api_key=[REDACTED]',
        'access-token=[REDACTED]',
        'refresh_token=[REDACTED]',
        'client_secret=[REDACTED]',
        'password=[REDACTED]',
        'password=[REDACTED]',
        'password=[REDACTED]',
        'password=[REDACTED], user=alice',
        '{"password":"[REDACTED]"}',
        'secret = [REDACTED]',
        'secret=[REDACTED]',
        'token=[REDACTED]',
      ].join('\n')
    );
  });
});
