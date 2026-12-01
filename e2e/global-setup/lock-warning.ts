import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { isCi } from '../../scripts/lib/ci-flag.mjs';

export type RawPlaywrightInvocationOptions = {
  env?: Record<string, string | undefined>;
  cwd?: string;
  log?: (message: string) => void;
  now?: () => Date;
};

export function recordRawPlaywrightInvocation({
  env = process.env,
  cwd = process.cwd(),
  log = console.warn,
  now = () => new Date(),
}: RawPlaywrightInvocationOptions = {}) {
  if (isCi(env) || env.PH_E2E_LOCK_HELD === '1') return { recorded: false, reason: 'protected-by-ci-or-wrapper' };

  const record = {
    pid: process.pid,
    lock: { status: 'unprotected', reason: 'raw-playwright' },
    startedAt: now().toISOString(),
    cwd,
  };
  const directory = path.join(cwd, '.kilo');
  const target = path.join(directory, `e2e-raw-lock-warning-${process.pid}.json`);
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(target, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
  } catch (error) {
    log(
      `[global-setup] could not record raw Playwright lock status: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  log(
    '[global-setup] WARNING: raw Playwright invocation has no e2e/heavy lock; lock status recorded as unprotected. Use npm run test:e2e for serialized runs.'
  );
  return { recorded: true, path: target, record };
}

export function recordRawPlaywrightUiInvocation({
  argv = process.argv,
  ...options
}: RawPlaywrightInvocationOptions & { argv?: string[] } = {}) {
  if (!argv.includes('--ui')) return { recorded: false, reason: 'not-ui-mode' };
  return recordRawPlaywrightInvocation(options);
}
