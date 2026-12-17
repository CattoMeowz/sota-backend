ALTER TABLE "shop_orders" ADD COLUMN "vnpay_cart_id" uuid;--> statement-breakpoint
ALTER TABLE "shop_orders" ADD COLUMN "vnpay_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "shop_orders" ADD COLUMN "vnpay_billing_email" text;--> statement-breakpoint
ALTER TABLE "shop_orders" ADD COLUMN "vnpay_transaction_no" text;--> statement-breakpoint
ALTER TABLE "shop_orders" ADD CONSTRAINT "shop_orders_vnpay_cart_id_carts_id_fk" FOREIGN KEY ("vnpay_cart_id") REFERENCES "public"."carts"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "shop_orders" ADD CONSTRAINT "shop_orders_vnpay_cart_id_unique" UNIQUE("vnpay_cart_id");--> statement-breakpoint
ALTER TABLE "shop_orders" ADD CONSTRAINT "shop_orders_vnpay_transaction_no_unique" UNIQUE("vnpay_transaction_no");