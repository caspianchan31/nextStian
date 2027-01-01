ALTER TABLE "assets" ADD COLUMN IF NOT EXISTS "pending_owner" text;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "assets_pending_owner_idx" ON "assets" USING btree ("pending_owner");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "proposal_assets" (
  "proposal_id" text NOT NULL REFERENCES "public"."proposals"("id") ON DELETE cascade ON UPDATE no action,
  "asset_id" text NOT NULL REFERENCES "public"."assets"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "proposal_assets_proposal_id_asset_id_pk" PRIMARY KEY("proposal_id","asset_id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "proposal_assets_asset_idx" ON "proposal_assets" USING btree ("asset_id");
