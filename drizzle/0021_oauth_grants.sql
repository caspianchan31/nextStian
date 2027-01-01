CREATE TABLE IF NOT EXISTS "oauth_grants" (
  "id" text PRIMARY KEY NOT NULL,
  "client_id" text NOT NULL REFERENCES "public"."oauth_clients"("id") ON DELETE cascade ON UPDATE no action,
  "user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action,
  "requested_scopes" jsonb NOT NULL,
  "requested_path_prefixes" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "requested_write_mode" text DEFAULT 'direct' NOT NULL,
  "scopes" jsonb NOT NULL,
  "space_ids" jsonb NOT NULL,
  "path_prefixes" jsonb NOT NULL,
  "write_mode" text DEFAULT 'direct' NOT NULL,
  "expires_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  "revoked_at" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oauth_grants_user_idx" ON "oauth_grants" USING btree ("user_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oauth_grants_client_idx" ON "oauth_grants" USING btree ("client_id");
--> statement-breakpoint
ALTER TABLE "oauth_authorization_codes" ADD COLUMN IF NOT EXISTS "requested_scopes" jsonb;
--> statement-breakpoint
ALTER TABLE "oauth_authorization_codes" ADD COLUMN IF NOT EXISTS "requested_path_prefixes" jsonb;
--> statement-breakpoint
ALTER TABLE "oauth_authorization_codes" ADD COLUMN IF NOT EXISTS "requested_write_mode" text;
--> statement-breakpoint
ALTER TABLE "oauth_authorization_codes" ADD COLUMN IF NOT EXISTS "grant_expires_at" timestamp with time zone;
--> statement-breakpoint
INSERT INTO "oauth_grants" (
  "id", "client_id", "user_id", "requested_scopes", "requested_path_prefixes", "requested_write_mode",
  "scopes", "space_ids", "path_prefixes", "write_mode", "expires_at", "created_at", "updated_at", "revoked_at"
)
SELECT DISTINCT ON ("family_id")
  "family_id", "client_id", "user_id", "scopes",
  CASE
    WHEN EXISTS (
      SELECT 1 FROM jsonb_array_elements_text("path_prefixes") AS "entry"
      WHERE regexp_replace("entry", '^space:[^:]*:', '') = ''
    ) THEN '[]'::jsonb
    ELSE COALESCE(
      (SELECT jsonb_agg(DISTINCT regexp_replace("entry", '^space:[^:]*:', ''))
       FROM jsonb_array_elements_text("path_prefixes") AS "entry"),
      '[]'::jsonb
    )
  END,
  "write_mode", "scopes", "space_ids", "path_prefixes", "write_mode", NULL, "created_at", now(), "revoked_at"
FROM "oauth_refresh_tokens"
ORDER BY "family_id", "created_at" DESC
ON CONFLICT ("id") DO NOTHING;
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "public"."oauth_token_follow_grant"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
  grant_row record;
BEGIN
  SELECT "scopes", "space_ids", "path_prefixes", "write_mode", "expires_at", "revoked_at"
    INTO grant_row
    FROM "public"."oauth_grants"
    WHERE "id" = NEW."family_id"
    FOR SHARE;
  IF FOUND THEN
    NEW."scopes" := grant_row."scopes";
    NEW."space_ids" := grant_row."space_ids";
    NEW."path_prefixes" := grant_row."path_prefixes";
    NEW."write_mode" := grant_row."write_mode";
    IF grant_row."expires_at" IS NOT NULL AND NEW."expires_at" > grant_row."expires_at" THEN
      NEW."expires_at" := grant_row."expires_at";
    END IF;
    IF grant_row."revoked_at" IS NOT NULL AND NEW."revoked_at" IS NULL THEN
      NEW."revoked_at" := grant_row."revoked_at";
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "oauth_access_tokens_follow_grant" BEFORE INSERT ON "oauth_access_tokens"
  FOR EACH ROW EXECUTE FUNCTION "public"."oauth_token_follow_grant"();
--> statement-breakpoint
CREATE OR REPLACE TRIGGER "oauth_refresh_tokens_follow_grant" BEFORE INSERT ON "oauth_refresh_tokens"
  FOR EACH ROW EXECUTE FUNCTION "public"."oauth_token_follow_grant"();
