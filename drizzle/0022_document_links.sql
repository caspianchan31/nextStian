CREATE TABLE IF NOT EXISTS "document_link_sources" (
  "document_id" text PRIMARY KEY NOT NULL REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action,
  "space_id" text NOT NULL REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action,
  "source_hash" text NOT NULL,
  "anchors" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "truncated" boolean DEFAULT false NOT NULL,
  "indexed_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_link_sources_space_idx" ON "document_link_sources" USING btree ("space_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "document_links" (
  "source_document_id" text NOT NULL REFERENCES "public"."document_link_sources"("document_id") ON DELETE cascade ON UPDATE no action,
  "position" integer NOT NULL,
  "kind" text NOT NULL,
  "href" text NOT NULL,
  "label" text DEFAULT '' NOT NULL,
  "line" integer,
  "target_route" text,
  "target_key" text,
  "anchor" text,
  "asset_space" text,
  "asset_id" text,
  CONSTRAINT "document_links_source_document_id_position_pk" PRIMARY KEY("source_document_id","position")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "document_links_target_key_idx" ON "document_links" USING btree ("target_key");
