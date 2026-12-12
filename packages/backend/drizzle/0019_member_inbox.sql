-- oxy:deploy-phase=pre
ALTER TABLE "conversation_members" ADD COLUMN "inbox" text DEFAULT 'accepted' NOT NULL;--> statement-breakpoint
ALTER TABLE "conversation_members" ADD CONSTRAINT "conversation_members_inbox_check" CHECK ("conversation_members"."inbox" in ('accepted', 'request'));
