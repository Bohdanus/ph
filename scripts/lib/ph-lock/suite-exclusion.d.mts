export declare function assertSuiteSlotHeld(options: {
  what: string;
  use: string;
  small?: string;
  env?: Record<string, string | undefined>;
  platform?: string;
  cwd?: string;
  check?: (options: { env: Record<string, string | undefined>; cwd: string }) => { held: boolean; reason?: string };
}): { exempt: boolean };
