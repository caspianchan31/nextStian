CREATE TABLE "audit_events" (
  "id" text PRIMARY KEY NOT NULL,
  "space_id" text NOT NULL,
  "actor_type" text NOT NULL,
  "actor_id" text,
  "actor_name" text DEFAULT 'system' NOT NULL,
  "event_type" text NOT NULL,
  "target_type" text NOT NULL,
  "target_id" text,
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "audit_events_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX "audit_events_space_created_idx" ON "audit_events" USING btree ("space_id","created_at");
--> statement-breakpoint
CREATE INDEX "audit_events_space_event_idx" ON "audit_events" USING btree ("space_id","event_type","created_at");
--> statement-breakpoint
CREATE INDEX "audit_events_target_idx" ON "audit_events" USING btree ("target_type","target_id");
