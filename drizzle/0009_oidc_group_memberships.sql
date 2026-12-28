ALTER TABLE "user" ADD COLUMN IF NOT EXISTS "oidc_groups" jsonb DEFAULT '[]'::jsonb NOT NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "oidc_group_memberships" (
  "user_id" text NOT NULL,
  "space_id" text NOT NULL,
  "group_name" text NOT NULL,
  "role" text NOT NULL,
  "created_member" boolean DEFAULT false NOT NULL,
  "updated_at" timestamp with time zone DEFAULT now() NOT NULL,
  CONSTRAINT "oidc_group_memberships_pk" PRIMARY KEY("user_id","space_id","group_name"),
  CONSTRAINT "oidc_group_memberships_user_id_user_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."user"("id") ON DELETE cascade ON UPDATE no action,
  CONSTRAINT "oidc_group_memberships_space_id_spaces_id_fk" FOREIGN KEY ("space_id") REFERENCES "public"."spaces"("id") ON DELETE cascade ON UPDATE no action
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "oidc_group_memberships_user_idx" ON "oidc_group_memberships" USING btree ("user_id");
