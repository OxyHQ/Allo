-- oxy:deploy-phase=pre
CREATE TABLE "device_directory_updates" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"instance_id" text NOT NULL,
	"action" text NOT NULL,
	"application_id" text NOT NULL,
	"platform" text NOT NULL,
	"signing_public_key" text NOT NULL,
	"transfer_public_key" text NOT NULL,
	"published_epoch" integer,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "device_directory_updates_action_check" CHECK ("device_directory_updates"."action" in ('added', 'revoked'))
);
--> statement-breakpoint
ALTER TABLE "client_instances" ADD COLUMN "client_application_id" text;--> statement-breakpoint
CREATE INDEX "device_directory_updates_account_id_created_at_idx" ON "device_directory_updates" USING btree ("account_id","created_at");--> statement-breakpoint
CREATE INDEX "device_directory_updates_published_epoch_idx" ON "device_directory_updates" USING btree ("published_epoch");