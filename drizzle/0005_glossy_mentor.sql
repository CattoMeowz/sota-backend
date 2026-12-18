CREATE TYPE "public"."comment_status" AS ENUM('visible', 'hidden', 'deleted');--> statement-breakpoint
CREATE TABLE "museum_ratings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"museum_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"rating" smallint NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "museum_ratings_rating_check" CHECK ("museum_ratings"."rating" >= 1 AND "museum_ratings"."rating" <= 5)
);
--> statement-breakpoint
ALTER TABLE "museum_ratings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE TABLE "museum_comments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"museum_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"parent_id" uuid,
	"root_id" uuid,
	"depth" smallint DEFAULT 0 NOT NULL,
	"content" text,
	"status" "comment_status" DEFAULT 'visible' NOT NULL,
	"edited_at" timestamp with time zone,
	"deleted_at" timestamp with time zone,
	"moderated_by" uuid,
	"moderated_at" timestamp with time zone,
	"moderation_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "museum_comments_depth_check" CHECK ("museum_comments"."depth" >= 0 AND "museum_comments"."depth" <= 5),
	CONSTRAINT "museum_comments_tree_consistency_check" CHECK (("museum_comments"."depth" = 0 AND "museum_comments"."parent_id" IS NULL AND "museum_comments"."root_id" IS NULL) OR ("museum_comments"."depth" > 0 AND "museum_comments"."parent_id" IS NOT NULL AND "museum_comments"."root_id" IS NOT NULL)),
	CONSTRAINT "museum_comments_no_self_parent_check" CHECK ("museum_comments"."parent_id" IS NULL OR "museum_comments"."parent_id" <> "museum_comments"."id"),
	CONSTRAINT "museum_comments_content_check" CHECK (("museum_comments"."status" = 'deleted' AND "museum_comments"."content" IS NULL AND "museum_comments"."deleted_at" IS NOT NULL) OR ("museum_comments"."status" <> 'deleted' AND "museum_comments"."content" IS NOT NULL AND "museum_comments"."deleted_at" IS NULL AND char_length(btrim("museum_comments"."content")) > 0 AND char_length("museum_comments"."content") <= 2000)),
	CONSTRAINT "museum_comments_moderation_reason_check" CHECK ("museum_comments"."moderation_reason" IS NULL OR (char_length(btrim("museum_comments"."moderation_reason")) > 0 AND char_length("museum_comments"."moderation_reason") <= 500))
);
--> statement-breakpoint
ALTER TABLE "museum_comments" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "museum_ratings" ADD CONSTRAINT "museum_ratings_museum_id_museums_id_fk" FOREIGN KEY ("museum_id") REFERENCES "public"."museums"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum_ratings" ADD CONSTRAINT "museum_ratings_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum_comments" ADD CONSTRAINT "museum_comments_museum_id_museums_id_fk" FOREIGN KEY ("museum_id") REFERENCES "public"."museums"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum_comments" ADD CONSTRAINT "museum_comments_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum_comments" ADD CONSTRAINT "museum_comments_parent_id_museum_comments_id_fk" FOREIGN KEY ("parent_id") REFERENCES "public"."museum_comments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum_comments" ADD CONSTRAINT "museum_comments_root_id_museum_comments_id_fk" FOREIGN KEY ("root_id") REFERENCES "public"."museum_comments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "museum_comments" ADD CONSTRAINT "museum_comments_moderated_by_users_id_fk" FOREIGN KEY ("moderated_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "museum_ratings_museum_id_user_id_uidx" ON "museum_ratings" USING btree ("museum_id","user_id");--> statement-breakpoint
CREATE INDEX "museum_ratings_museum_id_rating_idx" ON "museum_ratings" USING btree ("museum_id","rating");--> statement-breakpoint
CREATE INDEX "museum_ratings_user_id_updated_at_idx" ON "museum_ratings" USING btree ("user_id","updated_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "museum_comments_museum_id_top_level_created_at_idx" ON "museum_comments" USING btree ("museum_id","created_at" DESC NULLS LAST,"id") WHERE "museum_comments"."parent_id" IS NULL;--> statement-breakpoint
CREATE INDEX "museum_comments_root_id_created_at_idx" ON "museum_comments" USING btree ("root_id","created_at","id") WHERE "museum_comments"."root_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "museum_comments_root_id_visible_idx" ON "museum_comments" USING btree ("root_id") WHERE "museum_comments"."root_id" IS NOT NULL AND "museum_comments"."status" = 'visible';--> statement-breakpoint
CREATE INDEX "museum_comments_parent_id_idx" ON "museum_comments" USING btree ("parent_id") WHERE "museum_comments"."parent_id" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "museum_comments_museum_id_status_created_at_idx" ON "museum_comments" USING btree ("museum_id","status","created_at" DESC NULLS LAST);--> statement-breakpoint
CREATE INDEX "museum_comments_user_id_created_at_idx" ON "museum_comments" USING btree ("user_id","created_at" DESC NULLS LAST);