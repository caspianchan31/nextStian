ALTER TABLE "space_members" RENAME TO "space_member_grants";
--> statement-breakpoint
ALTER TABLE "space_member_grants" ADD COLUMN "source" text DEFAULT 'manual' NOT NULL;
--> statement-breakpoint
ALTER TABLE "space_member_grants" ADD COLUMN "expires_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "space_member_grants" ADD CONSTRAINT "space_member_grants_owner_no_expiry" CHECK ("role" <> 'owner' OR "expires_at" IS NULL);
--> statement-breakpoint
UPDATE "space_member_grants" AS m SET "source" = 'oidc' WHERE EXISTS (SELECT 1 FROM "oidc_group_memberships" AS o WHERE o."user_id" = m."user_id" AND o."space_id" = m."space_id" AND o."role" = m."role" AND o."created_member");
--> statement-breakpoint
CREATE VIEW "space_members" AS SELECT * FROM "space_member_grants" WHERE "expires_at" IS NULL OR "expires_at" > now();
--> statement-breakpoint
ALTER TABLE "document_permissions" RENAME TO "document_permission_grants";
--> statement-breakpoint
ALTER TABLE "document_permission_grants" ADD COLUMN "expires_at" timestamp with time zone;
--> statement-breakpoint
CREATE VIEW "document_permissions" AS SELECT * FROM "document_permission_grants" WHERE "expires_at" IS NULL OR "expires_at" > now();
--> statement-breakpoint
ALTER TABLE "api_keys" ADD COLUMN "rotated_at" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "audit_events" ALTER COLUMN "space_id" DROP NOT NULL;
--> statement-breakpoint
CREATE TABLE "access_reviews" (
  "id" text PRIMARY KEY NOT NULL,
  "space_id" text NOT NULL REFERENCES "public"."spaces"("id") ON DELETE cascade,
  "status" text DEFAULT 'open' NOT NULL,
  "created_by_name" text NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "completed_by_name" text,
  "completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE UNIQUE INDEX "access_reviews_one_open_uidx" ON "access_reviews" USING btree ("space_id") WHERE "status" = 'open';
--> statement-breakpoint
CREATE INDEX "access_reviews_space_idx" ON "access_reviews" USING btree ("space_id","created_at");
--> statement-breakpoint
CREATE TABLE "access_review_items" (
  "id" text PRIMARY KEY NOT NULL,
  "review_id" text NOT NULL REFERENCES "public"."access_reviews"("id") ON DELETE cascade,
  "kind" text NOT NULL,
  "subject_type" text NOT NULL,
  "subject_id" text NOT NULL,
  "subject_name" text NOT NULL,
  "document_id" text,
  "page_title" text,
  "role" text NOT NULL,
  "source" text,
  "expires_at" timestamp with time zone,
  "grant_state" text,
  "owner_name" text,
  "last_used_at" timestamp with time zone,
  "decision" text,
  "outcome" text
);
--> statement-breakpoint
CREATE INDEX "access_review_items_review_idx" ON "access_review_items" USING btree ("review_id");
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "drop_lapsed_space_member_grant"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "public"."space_member_grants" WHERE "space_id" = NEW."space_id" AND "user_id" = NEW."user_id" AND "expires_at" <= now();
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "space_member_grants_drop_lapsed" BEFORE INSERT ON "space_member_grants" FOR EACH ROW EXECUTE FUNCTION "drop_lapsed_space_member_grant"();
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "drop_lapsed_document_permission_grant"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM "public"."document_permission_grants" WHERE "space_id" = NEW."space_id" AND "document_id" = NEW."document_id" AND "subject_type" = NEW."subject_type" AND "subject_id" = NEW."subject_id" AND "expires_at" <= now();
  RETURN NEW;
END $$;
--> statement-breakpoint
CREATE TRIGGER "document_permission_grants_drop_lapsed" BEFORE INSERT ON "document_permission_grants" FOR EACH ROW EXECUTE FUNCTION "drop_lapsed_document_permission_grant"();
