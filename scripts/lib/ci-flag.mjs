export function isCi(env = process.env) {
  return env.CI === 'true' || env.CI === '1';
}
