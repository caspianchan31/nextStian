ALTER TABLE "revisions" ADD COLUMN IF NOT EXISTS "participants" jsonb DEFAULT '[]'::jsonb NOT NULL;
