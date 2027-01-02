CREATE TABLE IF NOT EXISTS "direct_write_allowlist" (
  "id" text PRIMARY KEY NOT NULL,
  "credential_type" text NOT NULL,
  "credential_id" text NOT NULL,
  "owner_user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action,
  "space_id" text NOT NULL REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action,
  "target_type" text NOT NULL,
  "folder" text,
  "document_id" text REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action,
  "status" text DEFAULT 'pending' NOT NULL,
  "reason" text DEFAULT '' NOT NULL,
  "requested_by_name" text DEFAULT '' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "decided_at" timestamp with time zone,
  "decided_by_id" text REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action,
  "decided_by_name" text,
  "expires_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "direct_write_allowlist_credential_idx" ON "direct_write_allowlist" USING btree ("credential_type","credential_id","status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "direct_write_allowlist_owner_idx" ON "direct_write_allowlist" USING btree ("owner_user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "direct_write_allowlist_space_idx" ON "direct_write_allowlist" USING btree ("space_id");
