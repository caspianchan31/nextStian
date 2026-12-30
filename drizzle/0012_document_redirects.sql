CREATE TABLE IF NOT EXISTS "document_redirects" (
  "space_id" text NOT NULL REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action,
  "from_slug" text NOT NULL,
  "document_id" text NOT NULL REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "document_redirects_space_id_from_slug_pk" PRIMARY KEY("space_id","from_slug")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_redirects_document_idx" ON "document_redirects" USING btree ("document_id");
