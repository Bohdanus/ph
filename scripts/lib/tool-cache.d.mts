export declare const TOOL_CACHE_DIRNAME: string;

export declare function toolCachePaths(root: string): {
  base: string;
  vite: string;
  vitestModules: string;
  tsc: string;
};
