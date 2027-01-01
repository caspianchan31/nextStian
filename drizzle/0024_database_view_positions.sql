CREATE TABLE IF NOT EXISTS "database_view_positions" (
  "view_id" text NOT NULL REFERENCES "public"."database_views"("id") ON DELETE cascade ON UPDATE no action,
  "space_id" text NOT NULL REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action,
  "document_id" text NOT NULL REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action,
  "position" text NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "database_view_positions_view_id_document_id_pk" PRIMARY KEY("view_id","document_id")
);
