ALTER TABLE "assets" ADD COLUMN IF NOT EXISTS "page_purged_at" timestamp with time zone;
