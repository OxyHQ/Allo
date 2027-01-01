export class InvalidStateError extends Error {}
export class NotFoundError extends Error {}
// Do not print SDP, media credentials, room tickets or user identities.
export function describeError(error: unknown) {
  return error instanceof Error ? error.name : 'unavailable';
}
const warn = (message: string, _detail?: unknown) => console.warn('Allo call', message);
export const logger = { warn, error: warn, debug: (_message: string, _detail?: unknown) => {} };
