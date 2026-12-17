import { sql, type SQL } from 'drizzle-orm';
import { check, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import {
  currencyCheck,
  currencyColumn,
  moneyColumn,
  timestamps,
} from './_helpers';
import { paymentStatusEnum, shopOrderStatusEnum } from './enums';
import { museums } from './museums';
import { users } from './users';
import { carts } from './carts';

export const shopOrders = pgTable(
  'shop_orders',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'restrict' }),
    museumId: uuid('museum_id')
      .notNull()
      .references(() => museums.id, { onDelete: 'restrict' }),
    status: shopOrderStatusEnum('status').default('pending').notNull(),
    paymentStatus: paymentStatusEnum('payment_status')
      .default('unpaid')
      .notNull(),
    vnpayCartId: uuid('vnpay_cart_id').unique().references(() => carts.id, { onDelete: 'restrict' }),
    vnpayExpiresAt: timestamp('vnpay_expires_at', { withTimezone: true }),
    vnpayBillingEmail: text('vnpay_billing_email'),
    vnpayTransactionNo: text('vnpay_transaction_no').unique(),
    subtotal: moneyColumn('subtotal').notNull(),
    shippingFee: moneyColumn('shipping_fee').default('0').notNull(),
    totalAmount: moneyColumn('total_amount')
      .generatedAlwaysAs((): SQL => sql`subtotal + shipping_fee`)
      .notNull(),
    currency: currencyColumn(),
    shippingName: text('shipping_name').notNull(),
    shippingPhone: text('shipping_phone').notNull(),
    shippingAddress: text('shipping_address').notNull(),
    shippingCity: text('shipping_city'),
    completedAt: timestamp('completed_at', { withTimezone: true }),
    ...timestamps(),
  },
  (t) => [
    check('shop_orders_subtotal_check', sql`${t.subtotal} >= 0`),
    check('shop_orders_shipping_fee_check', sql`${t.shippingFee} >= 0`),
    currencyCheck('shop_orders', t.currency),
    index('shop_orders_user_id_created_at_idx').on(
      t.userId,
      t.createdAt.desc()
    ),
    index('shop_orders_museum_id_completed_at_idx')
      .on(t.museumId, t.completedAt.desc())
      .where(sql`${t.completedAt} is not null`),
    index('shop_orders_museum_id_created_at_idx').on(
      t.museumId,
      t.createdAt.desc()
    ),
  ]
).enableRLS();
