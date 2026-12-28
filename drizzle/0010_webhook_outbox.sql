CREATE TABLE IF NOT EXISTS "webhook_outbox" (
  "id" text PRIMARY KEY NOT NULL,
  "webhook_id" text NOT NULL,
  "space_id" text NOT NULL,
  "event" text NOT NULL,
  "space_slug" text NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text,
  "actor_name" text NOT NULL,
  "data" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "attempts" integer DEFAULT 1 NOT NULL,
  "next_attempt_at" timestamp with time zone NOT NULL,
  "locked_until" timestamp with time zone,
  "last_error" text,
  "completed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "webhook_outbox_webhook_id_webhooks_id_fk" FOREIGN KEY ("webhook_id") REFERENCES "public"."webhooks"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "webhook_outbox_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "webhook_outbox_due_idx" ON "webhook_outbox" USING btree ("next_attempt_at", "locked_until");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "webhook_outbox_space_created_idx" ON "webhook_outbox" USING btree ("space_id", "created_at");
