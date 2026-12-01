const SUPPORTED_PLATFORMS = new Set(['darwin', 'linux']);

export const MINIMUM_GIT_VERSION = Object.freeze([2, 38, 0]);

export function evaluatePlatform({ platform = process.platform, env = process.env } = {}) {
  if (platform === 'win32') {
    if (env.PH_ALLOW_WIN32 === '1') {
      return {
        supported: true,
        bypassed: true,
        message: '[ph-platform] WARNING: PH_ALLOW_WIN32=1 bypasses the unsupported Windows-native orchestration guard.',
      };
    }
    return {
      supported: false,
      bypassed: false,
      message:
        'Windows-native orchestration is unsupported. Use WSL2 with the checkout under the Linux filesystem (for example, /home/<user>/src/ph). Set PH_ALLOW_WIN32=1 only for a deliberate temporary bypass.',
    };
  }

  if (!SUPPORTED_PLATFORMS.has(platform)) {
    return {
      supported: false,
      bypassed: false,
      message: 'Orchestration is supported on macOS and Linux/WSL2; detected ' + platform + '.',
    };
  }

  return { supported: true, bypassed: false, message: null };
}

export function assertSupportedPlatform(options = {}) {
  const result = evaluatePlatform(options);
  if (!result.supported) throw new Error(result.message);
  if (result.bypassed) (options.log ?? console.warn)(result.message);
  return result;
}

export function parseGitVersion(output) {
  const match = String(output ?? '').match(/\bgit version (\d+)\.(\d+)(?:\.(\d+))?/i);
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3] ?? 0)];
}

export function versionAtLeast(actual, minimum = MINIMUM_GIT_VERSION) {
  if (!Array.isArray(actual) || actual.length < 2 || !Array.isArray(minimum)) return false;
  for (let index = 0; index < Math.max(actual.length, minimum.length); index += 1) {
    const left = Number(actual[index] ?? 0);
    const right = Number(minimum[index] ?? 0);
    if (left > right) return true;
    if (left < right) return false;
  }
  return true;
}
