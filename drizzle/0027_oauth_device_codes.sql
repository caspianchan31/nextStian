CREATE TABLE IF NOT EXISTS "oauth_device_codes" (
  "id" text PRIMARY KEY NOT NULL,
  "device_code_hash" text NOT NULL,
  "user_code_hash" text NOT NULL,
  "client_id" text NOT NULL REFERENCES "public"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action,
  "requested_scopes" jsonb NOT NULL,
  "requested_path_prefixes" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "requested_write_mode" text DEFAULT 'direct' NOT NULL,
  "status" text DEFAULT 'pending' NOT NULL,
  "user_id" text REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action,
  "scopes" jsonb,
  "space_ids" jsonb,
  "path_prefixes" jsonb,
  "write_mode" text,
  "grant_expires_at" timestamp with time zone,
  "request_ip" text,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "last_polled_at" timestamp with time zone,
  "decided_at" timestamp with time zone,
  CONSTRAINT "oauth_device_codes_device_code_hash_unique" UNIQUE("device_code_hash"),
  CONSTRAINT "oauth_device_codes_user_code_hash_unique" UNIQUE("user_code_hash")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oauth_device_codes_expires_idx" ON "oauth_device_codes" USING btree ("expires_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oauth_device_codes_client_idx" ON "oauth_device_codes" USING btree ("client_id");
