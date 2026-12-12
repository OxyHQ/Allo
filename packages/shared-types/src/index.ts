/**
 * `@allo/shared-types`: the v1 wire contract of the Allo platform, as zod
 * schemas with their inferred types. The backend validates requests with
 * them; the SDK types its calls and parses answers with the same ones.
 *
 * `docs/platform/api-v1.md` is the route-by-route reference.
 */

// Primitives, error shape, base64url codec
export * from './common';

// Client instances and enrollment
export * from './instances';

// Devices of the new system: registered by the Oxy session and an app assertion (ADR 0003)
export * from './devices';

// Request signing headers and message
export * from './requestSigning';

// MLS key packages
export * from './keyPackages';

// Conversations, members, leaves
export * from './conversations';

// The event log and event submission
export * from './events';

// The stored GroupInfo a leafless member joins from (external commit)
export * from './groupInfo';

// The delivery stream, cursors and socket events
// Calls: the state machine the server runs, and nothing about the media.
export * from './calls';

// Status updates: one ciphertext, a key sealed per device, 24 hours.
export * from './statuses';

// Channels: an Oxy account publishes, people follow and react (ADR 0004)
export * from './channels';

// Presence: who has a device connected, and the rules about who may ask.
export * from './presence';
export * from './sync';
export * from './pendingChats';
export * from './chatPrivacy';

// Encrypted blobs
export * from './blobs';

// The E2EE application-message envelope (plaintext before MLS)
export * from './appMessage';

// The E2EE history archive: payload, chunking, manifest and sealing constants
export * from './archive';

// History offers between instances of one account
export * from './historyOffers';

// Encrypted account backups unlocked by a recovery phrase
export * from './backups';

// Legacy transport envelope + pagination, still used by the directory routes
export * from './api';

// People directory DTOs (the Oxy lookups, projected)
export * from './directory';
