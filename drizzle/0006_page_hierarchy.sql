ALTER TABLE "documents" ADD COLUMN "parent_id" text;--> statement-breakpoint
ALTER TABLE "documents" ADD CONSTRAINT "documents_parent_id_documents_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "documents_space_parent_idx" ON "documents" USING btree ("space_id","parent_id");