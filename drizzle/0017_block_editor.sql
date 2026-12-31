ALTER TABLE "spaces" ADD COLUMN "block_editor" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
ALTER TABLE "revisions" ADD COLUMN "block_saved" boolean DEFAULT false NOT NULL;
