import { OXY_API_URL } from '@oxy.so/core';

/**
 * Oxy's API for this process: `OXY_API_URL` when it is set, Oxy's production API (`OXY_API_URL` of `@oxy.so/core`)
 * when it is absent or empty. A value that is set but is not an absolute http(s) URL stops the boot with an error
 * naming it, never becomes production: a misconfigured staging or test backend would otherwise ask the real Oxy about
 * real sessions (oxy#2678 made the same rule for Oxy's own clients).
 */
export function readOxyApiUrl(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.OXY_API_URL?.trim();
  if (!configured) return OXY_API_URL;
  let parsed: URL;
  try {
    parsed = new URL(configured);
  } catch {
    throw new Error(
      `OXY_API_URL "${configured}" is not an absolute URL; set a URL, or none for ${OXY_API_URL}`,
    );
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(
      `OXY_API_URL "${configured}" is not an http(s) URL; set a URL, or none for ${OXY_API_URL}`,
    );
  }
  return configured;
}
