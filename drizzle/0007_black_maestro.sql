ALTER TABLE "ticket_orders" ADD COLUMN "vnpay_expires_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "ticket_orders" ADD COLUMN "vnpay_billing_email" text;--> statement-breakpoint
ALTER TABLE "ticket_orders" ADD COLUMN "vnpay_transaction_no" text;--> statement-breakpoint
ALTER TABLE "ticket_orders" ADD CONSTRAINT "ticket_orders_vnpay_transaction_no_unique" UNIQUE("vnpay_transaction_no");