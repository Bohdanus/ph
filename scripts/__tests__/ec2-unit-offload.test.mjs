import { describe, expect, it } from 'vitest';
import { createRemoteInvocation, parseArgs, parseDuration } from '../ec2-unit-offload.mjs';

describe('EC2 unit offload arguments', () => {
  it('parses explicit refs and preserves a zero wait timeout', () => {
    expect(parseArgs(['--commit', 'main', '--timeout', '0'])).toEqual({
      help: false,
      ref: 'main',
      timeoutMs: 0,
    });
  });

  it('rejects lock bypasses, missing values, and unknown options', () => {
    expect(() => parseArgs(['--no-lock'])).toThrow('Unknown or duplicate argument');
    expect(() => parseArgs(['--commit'])).toThrow('--commit requires one ref');
    expect(() => parseArgs(['--timeout', 'nope'])).toThrow('--timeout requires milliseconds');
    expect(() => parseArgs(['--commit', 'main', 'other'])).toThrow('Unknown or duplicate argument');
  });

  it('parses lease units and rejects malformed or unsafe values', () => {
    expect(parseDuration('30s')).toBe(30_000);
    expect(parseDuration('2.5m')).toBe(150_000);
    expect(parseDuration('1x')).toBeNull();
    expect(parseDuration('999999999999999999h')).toBeNull();
  });
});

describe('EC2 remote invocation', () => {
  it('passes only a full SHA and unique run id as arguments to a fixed stdin script', () => {
    const invocation = createRemoteInvocation('a'.repeat(40), '12345678-1234-1234-1234-123456789abc');
    expect(invocation.command).toEqual([
      'ssh',
      '-T',
      'e2e',
      'bash',
      '-s',
      '--',
      'a'.repeat(40),
      '12345678-1234-1234-1234-123456789abc',
    ]);
    expect(invocation.input).toContain('git -C "$root" worktree add --detach "$worktree" "$commit"');
    expect(invocation.input).toContain('created=1');
    expect(invocation.input).toContain('npm run --silent test:meta');
    expect(invocation.input).toContain('npm run --silent test -- --silent');
    expect(invocation.input).toContain('npm run --silent test:performance');
    expect(invocation.input).not.toContain('npm run gate:push');
    expect(invocation.input).toContain('trap cleanup EXIT');
    expect(invocation.input).toContain("trap 'exit 143' TERM");
    expect(invocation.input).not.toContain('git reset --hard');
    expect(invocation.input).not.toContain('rm -rf');
  });

  it('rejects malformed remote arguments before constructing a command', () => {
    expect(() => createRemoteInvocation('abc', '12345678-1234-1234-1234-123456789abc')).toThrow(
      'Invalid remote invocation'
    );
  });
});
