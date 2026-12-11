/**
 * Which Oxy applications may be devices of Allo's conversations (ADR 0003, 3.1 and B6), by the application id an Oxy
 * app assertion names (Oxy's `applications.id`, which `GET /auth/oauth/client/<clientId>` answers for a public client
 * id). Public identifiers, not secrets. `ALLO_DEVICE_APPLICATION_IDS` (comma-separated) replaces the list; later the
 * list is a field of Oxy's application registry (a contract change between products).
 */
export const FIRST_PARTY_DEVICE_APPS = {
  /** Allo (client id `oxy_dk_7b2fab6623e0ac753b38319664d4f0c6bb164e5fc219f60f`). */
  allo: '6a2f851751b784a86fd0e92b',
  /** Mention (client ids `oxy_dk_ba07b16e…f2` and `oxy_dk_463c7d93…1125`, one application). */
  mention: '6a2f851751b784a86fd0e916',
} as const;

export function readFirstPartyDeviceApps(
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<string> {
  const configured = (env.ALLO_DEVICE_APPLICATION_IDS ?? '')
    .split(',')
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  return new Set(configured.length > 0 ? configured : Object.values(FIRST_PARTY_DEVICE_APPS));
}
