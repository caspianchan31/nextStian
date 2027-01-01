CREATE TABLE IF NOT EXISTS "database_views" (
  "id" text PRIMARY KEY NOT NULL,
  "space_id" text NOT NULL REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action,
  "document_id" text NOT NULL REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action,
  "name" text NOT NULL,
  "type" text DEFAULT 'table' NOT NULL,
  "config" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "position" integer DEFAULT 0 NOT NULL,
  "version" integer DEFAULT 1 NOT NULL,
  "created_by" text REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "database_views_page_idx" ON "database_views" USING btree ("space_id","document_id","position");
