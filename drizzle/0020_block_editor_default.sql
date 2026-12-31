ALTER TABLE "spaces" ALTER COLUMN "block_editor" SET DEFAULT true;
--> statement-breakpoint
UPDATE "spaces" SET "block_editor" = true
WHERE "block_editor" = false
  AND NOT EXISTS (
    SELECT 1 FROM "audit_events"
    WHERE "audit_events"."space_id" = "spaces"."id"
      AND "audit_events"."event_type" = 'space.updated'
      AND "audit_events"."metadata"->>'blockEditor' = 'false'
  );
