-- oxy:deploy-phase=pre
CREATE TABLE "channel_follows" (
	"id" text PRIMARY KEY NOT NULL,
	"channel_id" text NOT NULL,
	"account_id" text NOT NULL,
	"state" text NOT NULL,
	"muted" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "channel_follows_state_check" CHECK ("channel_follows"."state" in ('following', 'requested'))
);
--> statement-breakpoint
CREATE TABLE "channel_post_reactions" (
	"id" text PRIMARY KEY NOT NULL,
	"post_id" text NOT NULL,
	"account_id" text NOT NULL,
	"emoji" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
--> statement-breakpoint
CREATE TABLE "channel_posts" (
	"id" text PRIMARY KEY NOT NULL,
	"channel_id" text NOT NULL,
	"written_by_account_id" text NOT NULL,
	"text" text DEFAULT '' NOT NULL,
	"media" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"state" text DEFAULT 'live' NOT NULL,
	"published_at" timestamp with time zone NOT NULL,
	"edited_at" timestamp with time zone,
	"source_ref" text,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "channel_posts_state_check" CHECK ("channel_posts"."state" in ('live', 'deleted'))
);
--> statement-breakpoint
CREATE TABLE "channels" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_account_id" text NOT NULL,
	"handle" text NOT NULL,
	"name" text NOT NULL,
	"description" text DEFAULT '' NOT NULL,
	"avatar_url" text,
	"kind" text NOT NULL,
	"state" text DEFAULT 'live' NOT NULL,
	"conversation_id" text,
	"follower_count" integer DEFAULT 0 NOT NULL,
	"last_post_at" timestamp with time zone,
	"created_by_account_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL,
	CONSTRAINT "channels_kind_check" CHECK ("channels"."kind" in ('standard', 'private')),
	CONSTRAINT "channels_state_check" CHECK ("channels"."state" in ('live', 'deleted')),
	CONSTRAINT "channels_handle_check" CHECK ("channels"."handle" ~ '^[a-z0-9_]{3,32}$'),
	CONSTRAINT "channels_conversation_check" CHECK (("channels"."kind" = 'private') = ("channels"."conversation_id" is not null)),
	CONSTRAINT "channels_follower_count_check" CHECK ("channels"."follower_count" >= 0)
);
--> statement-breakpoint
ALTER TABLE "channel_follows" ADD CONSTRAINT "channel_follows_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_post_reactions" ADD CONSTRAINT "channel_post_reactions_post_id_channel_posts_id_fk" FOREIGN KEY ("post_id") REFERENCES "public"."channel_posts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "channel_posts" ADD CONSTRAINT "channel_posts_channel_id_channels_id_fk" FOREIGN KEY ("channel_id") REFERENCES "public"."channels"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "channel_follows_channel_id_account_id_key" ON "channel_follows" USING btree ("channel_id","account_id");--> statement-breakpoint
CREATE INDEX "channel_follows_account_id_idx" ON "channel_follows" USING btree ("account_id");--> statement-breakpoint
CREATE INDEX "channel_follows_channel_id_state_idx" ON "channel_follows" USING btree ("channel_id","state","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_post_reactions_post_id_account_id_key" ON "channel_post_reactions" USING btree ("post_id","account_id");--> statement-breakpoint
CREATE INDEX "channel_post_reactions_post_id_emoji_idx" ON "channel_post_reactions" USING btree ("post_id","emoji");--> statement-breakpoint
CREATE UNIQUE INDEX "channel_posts_channel_id_source_ref_key" ON "channel_posts" USING btree ("channel_id","source_ref");--> statement-breakpoint
CREATE INDEX "channel_posts_channel_id_published_at_idx" ON "channel_posts" USING btree ("channel_id","published_at","id");--> statement-breakpoint
CREATE UNIQUE INDEX "channels_handle_key" ON "channels" USING btree ("handle");--> statement-breakpoint
CREATE UNIQUE INDEX "channels_conversation_id_key" ON "channels" USING btree ("conversation_id");--> statement-breakpoint
CREATE INDEX "channels_owner_account_id_idx" ON "channels" USING btree ("owner_account_id");--> statement-breakpoint
CREATE INDEX "channels_discover_idx" ON "channels" USING btree ("kind","state","follower_count");--> statement-breakpoint
-- Widens the kinds with `channel` (ADR 0004): every existing row still passes, so this stays `pre`.
ALTER TABLE "conversations" DROP CONSTRAINT "conversations_kind_check";--> statement-breakpoint
ALTER TABLE "conversations" ADD CONSTRAINT "conversations_kind_check" CHECK ("conversations"."kind" in ('dm', 'group', 'channel'));