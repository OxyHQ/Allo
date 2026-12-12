-- oxy:deploy-phase=pre
ALTER TABLE "user_settings" ADD COLUMN "privacy_who_can_message" text DEFAULT 'everyone' NOT NULL;--> statement-breakpoint
ALTER TABLE "user_settings" ADD CONSTRAINT "user_settings_privacy_who_can_message_check" CHECK ("user_settings"."privacy_who_can_message" in ('everyone', 'following', 'nobody'));
