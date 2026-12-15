-- oxy:deploy-phase=pre
-- One 1:1 conversation per pair of people, whichever app started it (ADR 0003, decision log 2026-12-15): the DM key
-- stops naming the app (`<app>:<a>:<b>` becomes `dm:<a>:<b>`). While old and new tasks overlap in the rollout, both key
-- shapes live side by side; this unique index on the pair (the 2nd and 3rd parts of either shape) keeps one conversation
-- per pair through that window. 0022 drops it once every task writes the new shape. The table is small (production
-- counted 0 duplicate pairs on 2026-12-15): if two DMs of one pair existed, the index would fail and nothing would change.
CREATE UNIQUE INDEX IF NOT EXISTS "conversations_dm_pair_key" ON "conversations" (split_part("dm_key", ':', 2), split_part("dm_key", ':', 3)) WHERE "kind" = 'dm';
--> statement-breakpoint
UPDATE "conversations" SET "dm_key" = 'dm:' || split_part("dm_key", ':', 2) || ':' || split_part("dm_key", ':', 3) WHERE "kind" = 'dm' AND "dm_key" NOT LIKE 'dm:%';
