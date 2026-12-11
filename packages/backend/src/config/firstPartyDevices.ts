/**
 * Which Oxy applications may be devices of Allo's conversations (ADR 0003, 3.1 and B6): Allo's own apps and
 * Mention, by the application id an Oxy app assertion names. Read once at boot from `ALLO_DEVICE_APPLICATION_IDS`
 * (comma-separated). Empty means no app is listed yet, and `POST /v1/devices` refuses every registration: the owner
 * fills it with the ids from Oxy's application registry (later a field of that registry, a contract change).
 */
export function readFirstPartyDeviceApps(
  env: NodeJS.ProcessEnv = process.env,
): ReadonlySet<string> {
  return new Set(
    (env.ALLO_DEVICE_APPLICATION_IDS ?? '')
      .split(',')
      .map((id) => id.trim())
      .filter((id) => id.length > 0),
  );
}
