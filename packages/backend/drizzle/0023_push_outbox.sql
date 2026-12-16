-- oxy:deploy-phase=pre
CREATE TABLE "push_outbox" (
	"id" text PRIMARY KEY NOT NULL,
	"post_id" text NOT NULL,
	"instance_id" text,
	"cursor" text,
	"status" text DEFAULT 'pending' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"available_at" timestamp with time zone DEFAULT now() NOT NULL,
	"lease_owner" text,
	"lease_until" timestamp with time zone,
	"last_error" text,
	"done_at" timestamp with time zone,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "push_outbox_post_id_instance_id_key" UNIQUE NULLS NOT DISTINCT("post_id","instance_id"),
	CONSTRAINT "push_outbox_status_check" CHECK ("push_outbox"."status" in ('pending', 'done', 'dead')),
	CONSTRAINT "push_outbox_attempts_check" CHECK ("push_outbox"."attempts" >= 0)
);
--> statement-breakpoint
ALTER TABLE "push_outbox" ADD CONSTRAINT "push_outbox_post_id_channel_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."channel_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "push_outbox" ADD CONSTRAINT "push_outbox_instance_id_client_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."client_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "push_outbox_status_available_at_id_idx" ON "push_outbox" USING btree ("status","available_at","id");--> statement-breakpoint
CREATE INDEX "push_outbox_expires_at_idx" ON "push_outbox" USING btree ("expires_at");