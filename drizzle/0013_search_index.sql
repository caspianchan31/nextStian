CREATE TABLE IF NOT EXISTS "document_search_index" (
  "document_id" text PRIMARY KEY NOT NULL REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action,
  "space_id" text NOT NULL REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action,
  "source_hash" text NOT NULL,
  "tsv" tsvector NOT NULL,
  "sections" jsonb NOT NULL,
  "truncated" boolean DEFAULT false NOT NULL,
  "indexed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_search_index_tsv_idx" ON "document_search_index" USING gin ("tsv");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_search_index_space_idx" ON "document_search_index" USING btree ("space_id");
