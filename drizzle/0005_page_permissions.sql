CREATE TABLE "document_permissions" (
	"space_id" text NOT NULL,
	"document_id" text NOT NULL,
	"subject_type" text NOT NULL,
	"subject_id" text NOT NULL,
	"role" text NOT NULL,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "document_permissions_space_id_document_id_subject_type_subject_id_pk" PRIMARY KEY("space_id","document_id","subject_type","subject_id")
);
--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "access_mode" text DEFAULT 'inherit' NOT NULL;--> statement-breakpoint
ALTER TABLE "document_permissions" ADD CONSTRAINT "document_permissions_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_permissions" ADD CONSTRAINT "document_permissions_document_id_documents_id_fk" FOREIGN KEY ("document_id") REFERENCES "public"."documents"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "document_permissions" ADD CONSTRAINT "document_permissions_created_by_user_id_fk" FOREIGN KEY ("created_by") REFERENCES "public"."user"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "document_permissions_document_idx" ON "document_permissions" USING btree ("space_id","document_id");--> statement-breakpoint
CREATE INDEX "document_permissions_subject_idx" ON "document_permissions" USING btree ("subject_type","subject_id");