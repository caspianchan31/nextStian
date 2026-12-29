CREATE TABLE IF NOT EXISTS "oauth_clients" (
  "id" text PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "redirect_uris" jsonb NOT NULL,
  "allowed_scopes" jsonb NOT NULL,
  "client_secret_hash" text,
  "created_by" text REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oauth_clients_created_by_idx" ON "oauth_clients" USING btree ("created_by");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "oauth_authorization_codes" (
  "id" text PRIMARY KEY NOT NULL,
  "code_hash" text NOT NULL UNIQUE,
  "client_id" text NOT NULL REFERENCES "public"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action,
  "user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action,
  "redirect_uri" text NOT NULL,
  "scopes" jsonb NOT NULL,
  "space_ids" jsonb NOT NULL,
  "path_prefixes" jsonb NOT NULL,
  "write_mode" text DEFAULT 'direct' NOT NULL,
  "code_challenge" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "consumed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oauth_codes_expires_idx" ON "oauth_authorization_codes" USING btree ("expires_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "oauth_access_tokens" (
  "id" text PRIMARY KEY NOT NULL,
  "token_hash" text NOT NULL UNIQUE,
  "token_prefix" text NOT NULL,
  "family_id" text NOT NULL,
  "client_id" text NOT NULL REFERENCES "public"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action,
  "user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action,
  "scopes" jsonb NOT NULL,
  "space_ids" jsonb NOT NULL,
  "path_prefixes" jsonb NOT NULL,
  "write_mode" text DEFAULT 'direct' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "last_used_at" timestamp with time zone,
  "revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oauth_access_tokens_user_idx" ON "oauth_access_tokens" USING btree ("user_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "oauth_refresh_tokens" (
  "id" text PRIMARY KEY NOT NULL,
  "token_hash" text NOT NULL UNIQUE,
  "family_id" text NOT NULL,
  "client_id" text NOT NULL REFERENCES "public"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action,
  "user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action,
  "scopes" jsonb NOT NULL,
  "space_ids" jsonb NOT NULL,
  "path_prefixes" jsonb NOT NULL,
  "write_mode" text DEFAULT 'direct' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "expires_at" timestamp with time zone NOT NULL,
  "used_at" timestamp with time zone,
  "revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oauth_refresh_tokens_family_idx" ON "oauth_refresh_tokens" USING btree ("family_id");
