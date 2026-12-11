-- oxy:deploy-phase=pre
CREATE TABLE "kt_epochs" (
	"epoch" integer PRIMARY KEY NOT NULL,
	"root_hash" text NOT NULL,
	"signature" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT date_trunc('milliseconds', now()) NOT NULL
);
