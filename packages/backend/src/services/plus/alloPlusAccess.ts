/**
 * Allo Plus, read from Oxy's product-access ledger — the way Mention's backend
 * reads Mention Plus (`mentionPlusAccess.ts`): product `allo`, capability
 * `plus` (`@oxy.so/contracts` products/plus), on Oxy's
 * `GET /v1/products/allo/access/:accountId/service-grants`, acting for the
 * person on what Oxy's first-party registry declares for Allo
 * (`oxy:product-access` read, ADR 0066). No session is forwarded and nothing
 * the client sends participates: the account is the verified session's.
 *
 * Allo Plus unlocks Original upload quality. A chat's photos and videos are
 * sealed on the device (MLS) before they reach Allo, so this server cannot see
 * what quality a blob was encoded at: the app reads this answer
 * (`GET /api/plus`) to decide whether it may send Original, and any limit the
 * server later holds for Plus asks here.
 */
import { subjectProductGrantSnapshotSchema } from '@oxy.so/contracts';
import { OxyApiError } from '@oxy.so/core';
import type { ActingFor, OxyServer } from '@oxy.so/core/server';

export const ALLO_PLUS_PRODUCT_ID = 'allo';
export const ALLO_PLUS_CAPABILITY = 'plus';

/** What `hasAlloPlus` asks Oxy through: the one `OxyServer`, or a test double. */
export type AlloPlusReader = Pick<OxyServer, 'actingFor'>;

/**
 * Whether the ledger grants `subject` Allo Plus now. A refusal Oxy gives as
 * "no access" (403, or its concealing 404) is `false`; anything else (an
 * outage, an unconfigured product) throws, so a caller never reads a failure
 * as a grant and decides itself what an outage means.
 */
export async function hasAlloPlus(subject: ActingFor, reader: AlloPlusReader): Promise<boolean> {
  const accountId = subject.accountId;
  const path = `/v1/products/${ALLO_PLUS_PRODUCT_ID}/access/${encodeURIComponent(accountId)}/service-grants`;
  let reply: unknown;
  try {
    reply = await reader.actingFor(subject).request<unknown>('GET', path);
  } catch (error) {
    if (
      error instanceof OxyApiError &&
      (error.status === 403 ||
        (error.status === 404 &&
          error.code === 'NOT_FOUND' &&
          error.message === 'Product access is unavailable'))
    ) {
      return false;
    }
    throw error;
  }
  const { access } = subjectProductGrantSnapshotSchema.parse(reply);
  if (access.subjectAccountId !== accountId || access.productId !== ALLO_PLUS_PRODUCT_ID) {
    throw new Error('Allo Plus entitlement attribution differs');
  }
  return access.capabilities.some(
    ({ key, grantIds }) => key === ALLO_PLUS_CAPABILITY && grantIds.length > 0,
  );
}
