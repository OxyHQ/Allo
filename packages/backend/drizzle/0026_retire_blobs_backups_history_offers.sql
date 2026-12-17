-- oxy:deploy-phase=post
--
-- Retires Allo's blob store, the account backup and history offers with the
-- routes that used them (`/v1/blobs`, `/v1/accounts/me/backup`,
-- `/v1/instances/…/history-offers`): no client has called them since
-- 2026-12-11. AlloSDK's attachments are Oxy files (ADR 0005) and a new device
-- gets its history from the engine's in-group sync, so nothing names a blob.
--
-- `post`: the image that stops reading and writing these lands first; the one
-- still serving during the rollout keeps them until it is gone. The `blob_ids`
-- columns default to `{}`, so the new image's inserts that omit them are valid
-- in between.
DROP TABLE "blob_bytes" CASCADE;--> statement-breakpoint
DROP TABLE "blobs" CASCADE;--> statement-breakpoint
DROP TABLE "account_backups" CASCADE;--> statement-breakpoint
DROP TABLE "history_offers" CASCADE;--> statement-breakpoint
DROP INDEX "conversation_events_blob_ids_gin_idx";--> statement-breakpoint
ALTER TABLE "conversation_events" DROP COLUMN "blob_ids";--> statement-breakpoint
ALTER TABLE "statuses" DROP COLUMN "blob_ids";
