-- oxy:deploy-phase=pre
-- An app message for one device of the sender's own account (history for a new device, ADR 0003, 4): nullable, additive.
ALTER TABLE "conversation_events" ADD COLUMN "target_instance_id" text;
