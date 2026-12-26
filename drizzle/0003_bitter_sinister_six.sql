CREATE TABLE "asset_upload_tokens" (
	"id" text PRIMARY KEY NOT NULL,
	"token_hash" text NOT NULL,
	"space_id" text NOT NULL,
	"asset_id" text NOT NULL,
	"filename" text NOT NULL,
	"principal_type" text NOT NULL,
	"principal_id" text NOT NULL,
	"principal_name" text NOT NULL,
	"creator_user_id" text,
	"max_bytes" integer DEFAULT 10485760 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "asset_upload_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TABLE "assets" (
	"id" text PRIMARY KEY NOT NULL,
	"space_id" text NOT NULL,
	"filename" text NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"sha256" text NOT NULL,
	"storage_key" text NOT NULL,
	"uploaded_by_type" text NOT NULL,
	"uploaded_by_id" text,
	"uploaded_by_name" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "proposals" (
	"id" text PRIMARY KEY NOT NULL,
	"space_id" text NOT NULL,
	"document_id" text,
	"path" text NOT NULL,
	"title" text DEFAULT '' NOT NULL,
	"target_heading" text,
	"action" text NOT NULL,
	"base_version" integer,
	"proposed_content" text NOT NULL,
	"summary" text DEFAULT '' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"author_key_id" text,
	"author_name" text NOT NULL,
	"reviewer_id" text,
	"reviewer_name" text,
	"review_note" text,
	"merged_version" integer,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"reviewed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "write_mode" text DEFAULT 'direct' NOT NULL;--> statement-breakpoint
ALTER TABLE "asset_upload_tokens" ADD CONSTRAINT "asset_upload_tokens_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_author_key_id_api_keys_id_fk" FOREIGN KEY ("author_key_id") REFERENCES "public"."api_keys"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "proposals" ADD CONSTRAINT "proposals_reviewer_id_user_id_fk" FOREIGN KEY ("reviewer_id") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "asset_upload_tokens_space_idx" ON "asset_upload_tokens" USING btree ("space_id");--> statement-breakpoint
CREATE INDEX "asset_upload_tokens_expires_idx" ON "asset_upload_tokens" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "assets_space_created_idx" ON "assets" USING btree ("space_id","created_at");--> statement-breakpoint
CREATE INDEX "assets_space_sha256_idx" ON "assets" USING btree ("space_id","sha256");--> statement-breakpoint
CREATE INDEX "proposals_space_status_created_idx" ON "proposals" USING btree ("space_id","status","created_at");--> statement-breakpoint
CREATE INDEX "proposals_document_idx" ON "proposals" USING btree ("document_id");--> statement-breakpoint
CREATE INDEX "proposals_author_key_idx" ON "proposals" USING btree ("author_key_id");