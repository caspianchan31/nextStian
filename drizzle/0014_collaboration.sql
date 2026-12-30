CREATE TABLE IF NOT EXISTS "comment_threads" (
  "id" text PRIMARY KEY NOT NULL,
  "space_id" text NOT NULL REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action,
  "document_id" text NOT NULL REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action,
  "status" text DEFAULT 'open' NOT NULL,
  "status_seq" integer DEFAULT 0 NOT NULL,
  "page_version" integer NOT NULL,
  "created_by" text,
  "resolved_by_name" text,
  "resolved_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comment_threads_page_idx" ON "comment_threads" USING btree ("space_id","document_id","created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "comments" (
  "id" text PRIMARY KEY NOT NULL,
  "thread_id" text NOT NULL REFERENCES "public"."comment_threads"("id") ON DELETE cascade ON UPDATE no action,
  "space_id" text NOT NULL REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action,
  "author_id" text NOT NULL,
  "author_name" text NOT NULL,
  "body" text NOT NULL,
  "mentions" jsonb DEFAULT '[]'::jsonb NOT NULL,
  "request_id" text NOT NULL,
  "deleted_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "comments_author_request_uidx" ON "comments" USING btree ("author_id","request_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "comments_thread_idx" ON "comments" USING btree ("thread_id","created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "review_bundles" (
  "id" text PRIMARY KEY NOT NULL,
  "space_id" text NOT NULL REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action,
  "title" text NOT NULL,
  "note" text DEFAULT '' NOT NULL,
  "status" text DEFAULT 'open' NOT NULL,
  "status_seq" integer DEFAULT 0 NOT NULL,
  "created_by" text NOT NULL,
  "created_by_name" text NOT NULL,
  "request_id" text NOT NULL,
  "closed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "review_bundles_creator_request_uidx" ON "review_bundles" USING btree ("created_by","request_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_bundles_space_idx" ON "review_bundles" USING btree ("space_id","created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "review_items" (
  "id" text PRIMARY KEY NOT NULL,
  "bundle_id" text NOT NULL REFERENCES "public"."review_bundles"("id") ON DELETE cascade ON UPDATE no action,
  "position" integer NOT NULL,
  "document_id" text REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action,
  "proposal_id" text REFERENCES "public"."proposals"("id") ON DELETE cascade ON UPDATE no action,
  "from_version" integer,
  "to_version" integer
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_items_bundle_idx" ON "review_items" USING btree ("bundle_id","position");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_items_document_idx" ON "review_items" USING btree ("document_id");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_items_proposal_idx" ON "review_items" USING btree ("proposal_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "review_reviewers" (
  "bundle_id" text NOT NULL REFERENCES "public"."review_bundles"("id") ON DELETE cascade ON UPDATE no action,
  "user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action,
  "status" text DEFAULT 'pending' NOT NULL,
  "request_seq" integer DEFAULT 1 NOT NULL,
  "note" text DEFAULT '' NOT NULL,
  "decided_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "review_reviewers_bundle_id_user_id_pk" PRIMARY KEY("bundle_id","user_id")
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "review_events" (
  "id" text PRIMARY KEY NOT NULL,
  "space_id" text NOT NULL REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action,
  "document_id" text,
  "bundle_id" text,
  "thread_id" text,
  "event_type" text NOT NULL,
  "actor_id" text,
  "actor_name" text NOT NULL,
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "review_events_space_idx" ON "review_events" USING btree ("space_id","created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "notifications" (
  "id" text PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action,
  "space_id" text NOT NULL REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action,
  "type" text NOT NULL,
  "source_id" text NOT NULL,
  "actor_name" text DEFAULT '' NOT NULL,
  "metadata" jsonb DEFAULT '{}'::jsonb NOT NULL,
  "dedupe_key" text NOT NULL,
  "read_at" timestamp with time zone,
  "revoked_at" timestamp with time zone,
  "dismissed_at" timestamp with time zone,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "notifications_user_dedupe_uidx" ON "notifications" USING btree ("user_id","dedupe_key");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "notifications_user_created_idx" ON "notifications" USING btree ("user_id","created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "collaboration_settings" (
  "space_id" text PRIMARY KEY NOT NULL REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action,
  "retention_days" integer,
  "updated_by_name" text NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
