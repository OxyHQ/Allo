/**
 * The `user_settings` wire shape, both directions.
 *
 * The table is FLAT (`privacy_show_contact_info`, `security_encryption_enabled`,
 * …) because `schema/social.ts` refuses to store four settings groups as opaque
 * `jsonb`. The API is NESTED, because that is what every client reads — `stores/appearanceStore.ts` reads
 * `appearance.primaryColor` and `profileCustomization.coverImage`,
 * `lib/privacy/api.ts` reads `privacy.showOnlineStatus`.
 *
 * So the flattening stops here. This module is the ONE place the two shapes meet:
 * {@link toUserSettingsDto} projects a row outward to its owner,
 * {@link toPublicProfileAppearanceDto} projects the part anyone may see, and
 * {@link readUserSettingsPatch} reads a request inward. Splitting them across the
 * route and the repository is how one direction gains a field the other never
 * learns about.
 *
 * ## `null` is OMITTED, not emitted
 *
 * An unset optional is `NULL` in Postgres, and `null` is a value that survives
 * `JSON.stringify`. The wire contract is that an unset optional is an ABSENT key:
 * the settings screen spreads `...mySettings.profileCustomization` straight back
 * into its next PUT, so an emitted `coverImage: null` would arrive as an explicit
 * "clear this" on every save. Omitting keeps the round trip identical.
 *
 * ## What is deliberately NOT emitted
 *
 * `_id`. Nothing in this repository reads one — not the settings screen, not the appearance store, not the privacy or cloud
 * sync clients, which key everything on `oxyUserId`. The row's real primary key
 * is emitted as `id`; inventing an `_id` alias for a value no client asks for
 * would be a compatibility shim for a reader that does not exist.
 */

import type { UserSettingsRow, UserSettingsPatch } from '../db/social/userSettingsRepository';
import { PROFILE_VISIBILITIES, THEME_MODES, WHO_CAN_MESSAGE } from '../db/schema/social';

/**
 * The nested document a client receives.
 *
 * Written out rather than derived from the row type: this is a CONTRACT with
 * shipped mobile builds, and a type that follows the table automatically would
 * let a column rename travel silently onto the wire.
 */
export interface UserSettingsDto {
  readonly id: string;
  readonly oxyUserId: string;
  readonly appearance: { themeMode: string; primaryColor?: string };
  readonly profileHeaderImage?: string;
  readonly privacy: {
    profileVisibility: string;
    showContactInfo: boolean;
    allowTags: boolean;
    allowallos: boolean;
    showOnlineStatus: boolean;
    statusViewReceipts: boolean;
    whoCanMessage: string;
    relayCalls: boolean;
    hideLikeCounts: boolean;
    hideShareCounts: boolean;
    hideReplyCounts: boolean;
    hideSaveCounts: boolean;
    hiddenWords: string[];
    restrictedUsers: string[];
  };
  readonly profileCustomization: {
    coverPhotoEnabled: boolean;
    minimalistMode: boolean;
    displayName?: string;
    coverImage?: string;
  };
  readonly security: {
    encryptionEnabled: boolean;
    peerToPeerEnabled: boolean;
  };
  readonly createdAt: Date;
  readonly updatedAt: Date;
}

/** Spread helper: `{...optional('primaryColor', value)}` contributes nothing when null. */
function optional<K extends string>(key: K, value: string | null): { [P in K]?: string } {
  return value === null
    ? ({} as { [P in K]?: string })
    : ({ [key]: value } as { [P in K]?: string });
}

/**
 * What ANOTHER account may read about a person: how their profile is drawn, and
 * nothing else.
 *
 * `GET /api/profile/settings/:userId` serves this and only this. The full
 * {@link UserSettingsDto} carries the owner's privacy lists (`hiddenWords`,
 * `restrictedUsers`), their security switches and their theme, none of which is
 * anybody else's business; it is reachable only through the owner's own routes.
 * Written out field by field, like the full document, so a column added to the
 * table cannot become public by being added to a shared shape.
 *
 * Every field is optional because a person who never saved settings has no row,
 * and the honest projection of "no row" is "no customization" — the profile
 * screen then draws the Oxy profile as it is.
 */
export interface PublicProfileAppearanceDto {
  readonly oxyUserId: string;
  readonly profileHeaderImage?: string;
  readonly profileCustomization: {
    coverPhotoEnabled?: boolean;
    minimalistMode?: boolean;
    displayName?: string;
    coverImage?: string;
  };
}

/** The profile customization group, shared by the owner's and the public projection. */
function profileCustomizationOf(row: UserSettingsRow): UserSettingsDto['profileCustomization'] {
  return {
    coverPhotoEnabled: row.profileCoverPhotoEnabled,
    minimalistMode: row.profileMinimalistMode,
    ...optional('displayName', row.profileDisplayName),
    ...optional('coverImage', row.profileCoverImage),
  };
}

/** Another account's profile appearance, from their row or from its absence. */
export function toPublicProfileAppearanceDto(
  oxyUserId: string,
  row: UserSettingsRow | null,
): PublicProfileAppearanceDto {
  if (!row) return { oxyUserId, profileCustomization: {} };
  return {
    oxyUserId: row.oxyUserId,
    ...optional('profileHeaderImage', row.profileHeaderImage),
    profileCustomization: profileCustomizationOf(row),
  };
}

/** One stored row as the API has always presented it — to its OWNER only. */
export function toUserSettingsDto(row: UserSettingsRow): UserSettingsDto {
  return {
    id: row.id,
    oxyUserId: row.oxyUserId,
    appearance: {
      themeMode: row.appearanceThemeMode,
      ...optional('primaryColor', row.appearancePrimaryColor),
    },
    ...optional('profileHeaderImage', row.profileHeaderImage),
    privacy: {
      profileVisibility: row.privacyProfileVisibility,
      showContactInfo: row.privacyShowContactInfo,
      allowTags: row.privacyAllowTags,
      allowallos: row.privacyAllowAllos,
      showOnlineStatus: row.privacyShowOnlineStatus,
      statusViewReceipts: row.privacyStatusViewReceipts,
      whoCanMessage: row.privacyWhoCanMessage,
      relayCalls: row.privacyRelayCalls,
      hideLikeCounts: row.privacyHideLikeCounts,
      hideShareCounts: row.privacyHideShareCounts,
      hideReplyCounts: row.privacyHideReplyCounts,
      hideSaveCounts: row.privacyHideSaveCounts,
      hiddenWords: row.privacyHiddenWords,
      restrictedUsers: row.privacyRestrictedUsers,
    },
    profileCustomization: profileCustomizationOf(row),
    security: {
      encryptionEnabled: row.securityEncryptionEnabled,
      peerToPeerEnabled: row.securityPeerToPeerEnabled,
    },
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** A request body is `unknown`; this is how one nested group is reached safely. */
function group(body: Record<string, unknown>, key: string): Record<string, unknown> | null {
  const value = body[key];
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function bool(source: Record<string, unknown>, key: string): boolean | undefined {
  const value = source[key];
  return typeof value === 'boolean' ? value : undefined;
}

/**
 * A string field that a client may also CLEAR by sending `null`.
 *
 * Three outcomes, and the third is the one worth naming: `undefined` leaves the
 * column alone, `null` clears it, and an empty-after-trim string ALSO clears it,
 * so a user who blanks the display-name field gets it cleared rather than set
 * to `""`.
 */
function clearableString(source: Record<string, unknown>, key: string): string | null | undefined {
  const value = source[key];
  if (value === null) return null;
  if (typeof value !== 'string') return undefined;
  return value.trim() || null;
}

/** Only strings survive: a `hiddenWords` carrying a number must not reach a `text[]`. */
function stringArray(source: Record<string, unknown>, key: string): string[] | undefined {
  const value = source[key];
  if (!Array.isArray(value)) return undefined;
  return value.filter((entry): entry is string => typeof entry === 'string');
}

function oneOf<T extends string>(
  source: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = source[key];
  return allowed.find((candidate) => candidate === value);
}

/**
 * The recognised fields of a `PUT /api/profile/settings` body, as a column patch.
 *
 * Unrecognised keys and wrongly-typed values are DROPPED rather than refused.
 * That is deliberate: several app versions are in the field at once and a newer one
 * sending a field this server does not know must not have its whole save fail.
 *
 * The result can be empty; `updateUserSettings` answers that by returning the
 * current row, exactly as the upsert did.
 */
export function readUserSettingsPatch(body: unknown): UserSettingsPatch {
  if (typeof body !== 'object' || body === null) return {};
  const root = body as Record<string, unknown>;
  const patch: UserSettingsPatch = {};

  const appearance = group(root, 'appearance');
  if (appearance) {
    const themeMode = oneOf(appearance, 'themeMode', THEME_MODES);
    if (themeMode !== undefined) patch.appearanceThemeMode = themeMode;
    const primaryColor = clearableString(appearance, 'primaryColor');
    if (primaryColor !== undefined) patch.appearancePrimaryColor = primaryColor;
  }

  if (typeof root.profileHeaderImage === 'string') {
    // Not `clearableString`: this one is assigned verbatim, so `""` stores an
    // empty string and only `""` can clear it.
    patch.profileHeaderImage = root.profileHeaderImage;
  }

  const customization = group(root, 'profileCustomization');
  if (customization) {
    const coverPhotoEnabled = bool(customization, 'coverPhotoEnabled');
    if (coverPhotoEnabled !== undefined) patch.profileCoverPhotoEnabled = coverPhotoEnabled;
    const minimalistMode = bool(customization, 'minimalistMode');
    if (minimalistMode !== undefined) patch.profileMinimalistMode = minimalistMode;
    const displayName = clearableString(customization, 'displayName');
    if (displayName !== undefined) patch.profileDisplayName = displayName;
    const coverImage = clearableString(customization, 'coverImage');
    if (coverImage !== undefined) patch.profileCoverImage = coverImage;
  }

  const privacy = group(root, 'privacy');
  if (privacy) {
    const profileVisibility = oneOf(privacy, 'profileVisibility', PROFILE_VISIBILITIES);
    if (profileVisibility !== undefined) patch.privacyProfileVisibility = profileVisibility;

    const showContactInfo = bool(privacy, 'showContactInfo');
    if (showContactInfo !== undefined) patch.privacyShowContactInfo = showContactInfo;
    const allowTags = bool(privacy, 'allowTags');
    if (allowTags !== undefined) patch.privacyAllowTags = allowTags;
    const allowallos = bool(privacy, 'allowallos');
    if (allowallos !== undefined) patch.privacyAllowAllos = allowallos;
    const showOnlineStatus = bool(privacy, 'showOnlineStatus');
    if (showOnlineStatus !== undefined) patch.privacyShowOnlineStatus = showOnlineStatus;
    const statusViewReceipts = bool(privacy, 'statusViewReceipts');
    if (statusViewReceipts !== undefined) patch.privacyStatusViewReceipts = statusViewReceipts;
    const whoCanMessage = oneOf(privacy, 'whoCanMessage', WHO_CAN_MESSAGE);
    if (whoCanMessage !== undefined) patch.privacyWhoCanMessage = whoCanMessage;
    const relayCalls = bool(privacy, 'relayCalls');
    if (relayCalls !== undefined) patch.privacyRelayCalls = relayCalls;
    const hideLikeCounts = bool(privacy, 'hideLikeCounts');
    if (hideLikeCounts !== undefined) patch.privacyHideLikeCounts = hideLikeCounts;
    const hideShareCounts = bool(privacy, 'hideShareCounts');
    if (hideShareCounts !== undefined) patch.privacyHideShareCounts = hideShareCounts;
    const hideReplyCounts = bool(privacy, 'hideReplyCounts');
    if (hideReplyCounts !== undefined) patch.privacyHideReplyCounts = hideReplyCounts;
    const hideSaveCounts = bool(privacy, 'hideSaveCounts');
    if (hideSaveCounts !== undefined) patch.privacyHideSaveCounts = hideSaveCounts;

    const hiddenWords = stringArray(privacy, 'hiddenWords');
    if (hiddenWords !== undefined) patch.privacyHiddenWords = hiddenWords;
    const restrictedUsers = stringArray(privacy, 'restrictedUsers');
    if (restrictedUsers !== undefined) patch.privacyRestrictedUsers = restrictedUsers;
  }

  const security = group(root, 'security');
  if (security) {
    const encryptionEnabled = bool(security, 'encryptionEnabled');
    if (encryptionEnabled !== undefined) patch.securityEncryptionEnabled = encryptionEnabled;
    const peerToPeerEnabled = bool(security, 'peerToPeerEnabled');
    if (peerToPeerEnabled !== undefined) patch.securityPeerToPeerEnabled = peerToPeerEnabled;
  }

  return patch;
}
