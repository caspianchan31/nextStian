ALTER TABLE "assets" ADD COLUMN "document_id" text;--> statement-breakpoint
ALTER TABLE "assets" ADD CONSTRAINT "assets_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "assets_space_document_idx" ON "assets" USING btree ("space_id","document_id");--> statement-breakpoint
ALTER TABLE "asset_upload_tokens" ADD COLUMN "document_id" text;--> statement-breakpoint
ALTER TABLE "asset_upload_tokens" ADD CONSTRAINT "asset_upload_tokens_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "asset_upload_tokens_space_document_idx" ON "asset_upload_tokens" USING btree ("space_id","document_id");
