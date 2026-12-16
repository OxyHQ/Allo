import { pgTable, text, boolean, index, uniqueIndex } from 'drizzle-orm/pg-core';
import { conversations } from './conversations';
/** Only resource references, account ids and operation state; never housing or message content. */
export const managedTeams = pgTable(
  'managed_teams',
  {
    id: text()
      .primaryKey()
      .references(() => conversations.id, { onDelete: 'cascade' }),
    /** The product whose record owns the team's policy (`homiio`); with `sourceReference`, the team's address (`allo.you/team/<source>/<ref>`). */
    source: text().notNull().default('homiio'),
    sourceReference: text().notNull(),
    readCapabilityHash: text().notNull(),
    operationId: text().notNull(),
    frozen: boolean().notNull().default(true),
    targetAccountIds: text().array().notNull(),
  },
  (t) => [
    uniqueIndex('managed_teams_capability_key').on(t.readCapabilityHash),
    index('managed_teams_source_idx').on(t.source, t.sourceReference),
  ],
);
