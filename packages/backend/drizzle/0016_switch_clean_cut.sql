-- oxy:deploy-phase=pre
--
-- The switch's clean cut (ADR 0003, 2.4 and 8.2; the owner's choice): every
-- old group, key package, instance, GroupInfo, message, delivery, backup,
-- history offer, status, call and blob goes, and every account starts in the
-- new system (devices registered by `POST /v1/devices`, published by the Key
-- Transparency directory). No migration, no re-key. Only the owner's tests
-- live in these tables.
--
-- `pre`: it lands before the image that serves the new routes rolls, so no
-- device registered by the new system is ever deleted. The previous image keeps
-- serving during the rollout and tolerates empty tables (its clients see their
-- old instance gone, as after a removal).
--
-- It never runs unasked on a live database: the deploy's pre-rollout one-shot
-- runs `db:clean-cut --mode=gate` before the migrator, which refuses while this
-- migration is pending and these tables hold rows, printing the dry run (the
-- counts below). `Deploy to AWS` dispatched with `clean_cut: approve` runs the
-- migrator past it (docs/agent-rules/deployment.md, "The switch's clean cut").
-- On an empty database (tests, CI, a new environment) it deletes nothing.
--
-- Children go with their parents' CASCADE as well; each table is still named so
-- the statement says what it empties. Channels (0015), presence, settings,
-- blocks and moderation are not touched.
DELETE FROM "instance_deliveries";
--> statement-breakpoint
DELETE FROM "conversation_events";
--> statement-breakpoint
DELETE FROM "conversation_group_info";
--> statement-breakpoint
DELETE FROM "conversation_leaves";
--> statement-breakpoint
DELETE FROM "conversation_members";
--> statement-breakpoint
DELETE FROM "managed_teams";
--> statement-breakpoint
DELETE FROM "conversations";
--> statement-breakpoint
DELETE FROM "key_packages";
--> statement-breakpoint
DELETE FROM "history_offers";
--> statement-breakpoint
DELETE FROM "account_backups";
--> statement-breakpoint
DELETE FROM "client_instances";
--> statement-breakpoint
DELETE FROM "status_views";
--> statement-breakpoint
DELETE FROM "status_keys";
--> statement-breakpoint
DELETE FROM "statuses";
--> statement-breakpoint
DELETE FROM "call_participants";
--> statement-breakpoint
DELETE FROM "calls";
--> statement-breakpoint
DELETE FROM "blob_bytes";
--> statement-breakpoint
DELETE FROM "blobs";
--> statement-breakpoint
DELETE FROM "device_directory_updates";
--> statement-breakpoint
DELETE FROM "kt_epochs";
