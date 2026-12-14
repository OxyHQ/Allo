-- oxy:deploy-phase=pre
ALTER TABLE "channel_follows" ADD COLUMN "last_read_at" timestamp with time zone DEFAULT now() NOT NULL;
