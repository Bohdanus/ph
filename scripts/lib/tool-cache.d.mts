export declare const TOOL_CACHE_DIRNAME: string;

export declare const NO_INSTALL_FINGERPRINT: string;

export declare function installFingerprint(start: string): string;

export declare function toolCachePaths(
  root: string,
  options?: { fingerprint?: string }
): {
  base: string;
  fingerprint: string;
  vite: string;
  vitestModules: string;
  tsc: string;
};
