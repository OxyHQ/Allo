-- oxy:deploy-phase=pre
-- A managed team names its source (the product whose record owns its policy) beside the reference: additive, every row so far is Homiio's.
ALTER TABLE "managed_teams" ADD COLUMN "source" text DEFAULT 'homiio' NOT NULL;--> statement-breakpoint
CREATE INDEX "managed_teams_source_idx" ON "managed_teams" USING btree ("source","source_reference");
