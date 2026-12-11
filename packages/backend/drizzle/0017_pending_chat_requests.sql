-- oxy:deploy-phase=pre
CREATE TABLE "pending_chat_requests" (
	"id" text PRIMARY KEY NOT NULL,
	"sender_account_id" text NOT NULL,
	"recipient_account_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"delivered_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "pending_chat_requests_open_pair_idx" ON "pending_chat_requests" USING btree ("sender_account_id","recipient_account_id") WHERE "pending_chat_requests"."delivered_at" is null;--> statement-breakpoint
CREATE INDEX "pending_chat_requests_open_recipient_idx" ON "pending_chat_requests" USING btree ("recipient_account_id") WHERE "pending_chat_requests"."delivered_at" is null;
