export declare function resolveVitestMaxWorkers(options?: {
  env?: Record<string, string | undefined>;
  platform?: string;
  memoryBytes?: number;
}): number;

export declare function isTruthyCi(env?: Record<string, string | undefined>): boolean;

export declare function pushGateEnvironment(options?: {
  env?: Record<string, string | undefined>;
  platform?: string;
}): Record<string, string | undefined>;
