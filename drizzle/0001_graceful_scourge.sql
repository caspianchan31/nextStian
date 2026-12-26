ALTER TABLE "spaces" ADD COLUMN "seeded_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "user" ADD COLUMN "disabled_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "documents_space_lower_stem_live_uidx" ON "documents" USING btree ("space_id",lower(regexp_replace("path", '\.(mdx|md)$', '', 'i'))) WHERE "documents"."deleted_at" IS NULL;