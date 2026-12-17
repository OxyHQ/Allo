-- oxy:deploy-phase=pre
-- Deliveries the messaging policy refuses leave the sync stream for this table until it allows them (readSync): additive.
CREATE TABLE "instance_held_deliveries" (
	"id" text PRIMARY KEY NOT NULL,
	"event_id" text NOT NULL,
	"conversation_id" text NOT NULL,
	"instance_id" text NOT NULL,
	"original_delivery_id" bigint NOT NULL,
	"reason" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
ALTER TABLE "instance_held_deliveries" ADD CONSTRAINT "instance_held_deliveries_event_id_conversation_events_id_fk" FOREIGN KEY ("event_id") REFERENCES "public"."conversation_events"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "instance_held_deliveries" ADD CONSTRAINT "instance_held_deliveries_instance_id_client_instances_id_fk" FOREIGN KEY ("instance_id") REFERENCES "public"."client_instances"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "instance_held_deliveries_event_id_instance_id_key" ON "instance_held_deliveries" USING btree ("event_id","instance_id");--> statement-breakpoint
CREATE INDEX "instance_held_deliveries_instance_id_conversation_id_idx" ON "instance_held_deliveries" USING btree ("instance_id","conversation_id","original_delivery_id");--> statement-breakpoint
CREATE INDEX "instance_held_deliveries_expires_at_idx" ON "instance_held_deliveries" USING btree ("expires_at");