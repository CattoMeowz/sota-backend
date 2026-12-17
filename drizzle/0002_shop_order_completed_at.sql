ALTER TABLE "shop_orders" ADD COLUMN IF NOT EXISTS "completed_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "shop_orders_museum_id_completed_at_idx" ON "shop_orders" USING btree ("museum_id","completed_at" DESC NULLS LAST) WHERE "shop_orders"."completed_at" is not null;
