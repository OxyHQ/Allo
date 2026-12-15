-- oxy:deploy-phase=post
-- Every task writes `dm:<a>:<b>` now (0021): `conversations_dm_key_key` alone keeps one conversation per pair.
DROP INDEX IF EXISTS "conversations_dm_pair_key";
