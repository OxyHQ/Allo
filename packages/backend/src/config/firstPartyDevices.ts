/**
 * The web origins of the first-party apps (Allo's, Mention's) that run a device in a browser page (ADR 0003, 5.3): the
 * browser calls `/v1` from these, so CORS admits them (`APP_ORIGINS`). An origin here is not trust: registration still
 * needs Oxy's assertion that the page's origin is one of the app's own (`webOrigins` in Oxy's registry).
 */
export const FIRST_PARTY_DEVICE_WEB_ORIGINS = {
  allo: ['https://allo.you'],
  mention: ['https://mention.org'],
} as const;

/**
 * The dev servers of this machine's Bloom apps (`bloom dev web`). A debug build talks to a local backend (AlloSDK's
 * `ALLO_API_URL`), never to production, so only a backend outside production admits them: production's CORS lists no
 * `localhost`.
 */
export const DEV_WEB_ORIGINS = [
  'http://localhost:8140',
  'http://localhost:8141',
  'http://localhost:4350',
  'http://localhost:4317',
] as const;

/** The browser origins `/v1` and the socket admit beside the Oxy apex family: the dev servers only outside production. */
export function deviceWebOrigins(env: NodeJS.ProcessEnv = process.env): string[] {
  const origins: string[] = Object.values(FIRST_PARTY_DEVICE_WEB_ORIGINS).flat();
  return env.NODE_ENV === 'production' ? origins : [...origins, ...DEV_WEB_ORIGINS];
}
