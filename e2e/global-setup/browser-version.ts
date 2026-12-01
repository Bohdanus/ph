export interface BrowserVersionSession {
  version(): string;
  close(): Promise<void>;
}

export async function inspectLaunchedBrowserVersion(options: {
  launch: () => Promise<BrowserVersionSession>;
  expectedVersion: string;
  enforceExpectedVersion: boolean;
  log: (message: string) => void;
}): Promise<string> {
  const browser = await options.launch();
  try {
    const version = browser.version();
    const expected = options.enforceExpectedVersion
      ? ` (expected Chrome for Testing ${options.expectedVersion})`
      : ' (explicit local browser channel override)';
    options.log(`[global-setup] Browser version ${version}${expected}`);
    if (options.enforceExpectedVersion && version !== options.expectedVersion) {
      throw new Error(`Expected Chrome for Testing ${options.expectedVersion}, launched ${version}`);
    }
    return version;
  } finally {
    await browser.close();
  }
}
