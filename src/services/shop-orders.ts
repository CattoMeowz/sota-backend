import { and, asc, count, desc, eq, inArray, isNotNull, lte, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  cartItems,
  carts,
  museums,
  shopInvoices,
  shopOrderItems,
  shopOrders,
  souvenirProducts,
  users,
} from '../db/schema';
import { canManageMuseum } from '../lib/auth';
import { BadRequestError, ForbiddenError, NotFoundError } from '../lib/errors';
import { nextInvoiceNumber } from '../lib/invoice';
import { formatMinorUnitsAsMoney, parseMoneyToMinorUnits } from '../lib/money';
import type { verifyVnpayIpn } from '../lib/vnpay';

export const FLAT_SHIPPING_FEE = '30000.00';

export interface CheckoutCartInput {
  cartId: string;
  userId: string;
  userEmail?: string | null;
  shipping_name: string;
  shipping_phone: string;
  shipping_address: string;
  shipping_city?: string | null;
}

export interface FormattedShopOrderItem {
  id: string;
  order_id: string;
  orderId: string;
  product_id: string;
  productId: string;
  product_name: string;
  productName: string;
  unit_price: string;
  unitPrice: string;
  quantity: number;
  line_total: string;
  lineTotal: string;
  created_at: Date;
  createdAt: Date;
  updated_at: Date;
  updatedAt: Date;
}

export interface FormattedShopOrder {
  id: string;
  user_id: string;
  userId: string;
  museum_id: string;
  museumId: string;
  status: string;
  payment_status: string;
  paymentStatus: string;
  payment_method: 'simulation' | 'vnpay_sandbox';
  payment_expires_at: Date | null;
  subtotal: string;
  shipping_fee: string;
  shippingFee: string;
  total_amount: string;
  totalAmount: string;
  currency: string;
  shipping_name: string;
  shippingName: string;
  shipping_phone: string;
  shippingPhone: string;
  shipping_address: string;
  shippingAddress: string;
  shipping_city: string | null;
  shippingCity: string | null;
  completed_at: Date | null;
  completedAt: Date | null;
  created_at: Date;
  createdAt: Date;
  updated_at: Date;
  updatedAt: Date;
  items: FormattedShopOrderItem[];
}

export interface FormattedShopInvoice {
  id: string;
  order_id: string;
  orderId: string;
  invoice_number: string;
  invoiceNumber: string;
  issued_at: Date;
  issuedAt: Date;
  billing_name: string;
  billingName: string;
  billing_email: string;
  billingEmail: string;
  total_amount: string;
  totalAmount: string;
  currency: string;
}

export interface CheckoutCartResult {
  order: FormattedShopOrder;
  items: FormattedShopOrderItem[];
  invoice: FormattedShopInvoice;
}

function formatShopOrderItem(item: any): FormattedShopOrderItem {
  return {
    id: item.id,
    order_id: item.orderId ?? item.order_id,
    orderId: item.orderId ?? item.order_id,
    product_id: item.productId ?? item.product_id,
    productId: item.productId ?? item.product_id,
    product_name: item.productName ?? item.product_name,
    productName: item.productName ?? item.product_name,
    unit_price: item.unitPrice ?? item.unit_price,
    unitPrice: item.unitPrice ?? item.unit_price,
    quantity: item.quantity,
    line_total: item.lineTotal ?? item.line_total,
    lineTotal: item.lineTotal ?? item.line_total,
    created_at: item.createdAt ?? item.created_at,
    createdAt: item.createdAt ?? item.created_at,
    updated_at: item.updatedAt ?? item.updated_at,
    updatedAt: item.updatedAt ?? item.updated_at,
  };
}

function formatShopOrder(
  order: any,
  items: FormattedShopOrderItem[] = []
): FormattedShopOrder {
  return {
    id: order.id,
    user_id: order.userId ?? order.user_id,
    userId: order.userId ?? order.user_id,
    museum_id: order.museumId ?? order.museum_id,
    museumId: order.museumId ?? order.museum_id,
    status: order.status,
    payment_status: order.paymentStatus ?? order.payment_status,
    paymentStatus: order.paymentStatus ?? order.payment_status,
    payment_method: order.vnpayCartId ? 'vnpay_sandbox' : 'simulation',
    payment_expires_at: order.vnpayExpiresAt ?? null,
    subtotal: order.subtotal,
    shipping_fee: order.shippingFee ?? order.shipping_fee,
    shippingFee: order.shippingFee ?? order.shipping_fee,
    total_amount: order.totalAmount ?? order.total_amount,
    totalAmount: order.totalAmount ?? order.total_amount,
    currency: order.currency,
    shipping_name: order.shippingName ?? order.shipping_name,
    shippingName: order.shippingName ?? order.shipping_name,
    shipping_phone: order.shippingPhone ?? order.shipping_phone,
    shippingPhone: order.shippingPhone ?? order.shipping_phone,
    shipping_address: order.shippingAddress ?? order.shipping_address,
    shippingAddress: order.shippingAddress ?? order.shipping_address,
    shipping_city: order.shippingCity ?? order.shipping_city ?? null,
    shippingCity: order.shippingCity ?? order.shipping_city ?? null,
    completed_at: order.completedAt ?? order.completed_at ?? null,
    completedAt: order.completedAt ?? order.completed_at ?? null,
    created_at: order.createdAt ?? order.created_at,
    createdAt: order.createdAt ?? order.created_at,
    updated_at: order.updatedAt ?? order.updated_at,
    updatedAt: order.updatedAt ?? order.updated_at,
    items,
  };
}

function formatShopInvoice(invoice: any): FormattedShopInvoice {
  return {
    id: invoice.id,
    order_id: invoice.orderId ?? invoice.order_id,
    orderId: invoice.orderId ?? invoice.order_id,
    invoice_number: invoice.invoiceNumber ?? invoice.invoice_number,
    invoiceNumber: invoice.invoiceNumber ?? invoice.invoice_number,
    issued_at: invoice.issuedAt ?? invoice.issued_at,
    issuedAt: invoice.issuedAt ?? invoice.issued_at,
    billing_name: invoice.billingName ?? invoice.billing_name,
    billingName: invoice.billingName ?? invoice.billing_name,
    billing_email: invoice.billingEmail ?? invoice.billing_email,
    billingEmail: invoice.billingEmail ?? invoice.billing_email,
    total_amount: invoice.totalAmount ?? invoice.total_amount,
    totalAmount: invoice.totalAmount ?? invoice.total_amount,
    currency: invoice.currency,
  };
}

/**
 * Executes cart checkout in a single database transaction.
 */
export async function checkoutCart(input: CheckoutCartInput): Promise<CheckoutCartResult> {
  const { order, items, invoice } = await prepareCheckout(input);
  if (!invoice) throw new Error('Simulation checkout did not issue an invoice');
  return { order, items, invoice };
}

export async function prepareVnpayCheckout(input: CheckoutCartInput, payment: { expiresAt: Date; expectedAmount: bigint }) {
  const { order } = await prepareCheckout(input, payment);
  return order;
}

async function prepareCheckout(
  input: CheckoutCartInput,
  payment?: { expiresAt: Date; expectedAmount: bigint },
) {
  const {
    cartId,
    userId,
    userEmail,
    shipping_name,
    shipping_phone,
    shipping_address,
    shipping_city,
  } = input;

  // Release expired VNPay holds in a separate transaction before checkout locks products.
  const [cartMeta] = await db
    .select({
      userId: carts.userId,
      museumId: carts.museumId,
      status: carts.status,
    })
    .from(carts)
    .where(eq(carts.id, cartId))
    .limit(1);

  if (cartMeta && cartMeta.userId === userId && cartMeta.status === 'active') {
    await db.transaction((tx) =>
      releaseExpiredVnpayOrders(tx, { museumId: cartMeta.museumId })
    );
  }

  return await db.transaction(async (tx) => {
    // 1. Lock cart
    const [cart] = await tx
      .select()
      .from(carts)
      .where(eq(carts.id, cartId))
      .for('update')
      .limit(1);

    if (!cart) {
      throw new NotFoundError('Cart not found', 'cart_not_found');
    }
    if (cart.userId !== userId) {
      throw new ForbiddenError('Forbidden', 'forbidden');
    }
    if (cart.status !== 'active') {
      if (payment && cart.status === 'converted') {
        const [existing] = await tx.select().from(shopOrders).where(eq(shopOrders.vnpayCartId, cart.id)).limit(1);
        if (existing && existing.status === 'pending' && existing.vnpayExpiresAt && existing.vnpayExpiresAt > new Date() &&
            parseMoneyToMinorUnits(existing.totalAmount) === payment.expectedAmount) {
          return { order: formatShopOrder(existing), items: [], invoice: null };
        }
      }
      throw new BadRequestError('Cart is not active', 'cart_not_active');
    }

    // 2. Lock cart items
    const items = await tx
      .select()
      .from(cartItems)
      .where(eq(cartItems.cartId, cartId))
      .orderBy(asc(cartItems.id))
      .for('update');

    if (items.length === 0) {
      throw new BadRequestError('Cart is empty', 'cart_empty');
    }

    // 3. Lock products ordered by ID to prevent deadlock
    const productIds = items.map((i) => i.productId).sort();
    const products = await tx
      .select()
      .from(souvenirProducts)
      .where(inArray(souvenirProducts.id, productIds))
      .orderBy(asc(souvenirProducts.id))
      .for('update');

    // 4. Validate museum is published
    const [museum] = await tx
      .select()
      .from(museums)
      .where(eq(museums.id, cart.museumId))
      .for('share')
      .limit(1);

    if (!museum || museum.status !== 'published') {
      throw new BadRequestError(
        'Museum or product unavailable',
        'product_unavailable'
      );
    }

    // 5. Re-check each item
    let subtotalMinorUnits = 0n;
    const orderItemValues = items.map((item) => {
      const product = products.find((p) => p.id === item.productId);
      if (!product || product.status !== 'published') {
        throw new BadRequestError(
          `Product ${item.productId} is unavailable`,
          'product_unavailable'
        );
      }
      if (product.museumId !== cart.museumId) {
        throw new BadRequestError(
          `Product ${item.productId} is unavailable`,
          'product_unavailable'
        );
      }
      if (product.stockQuantity < item.quantity) {
        throw new BadRequestError(
          `Product ${product.name} is out of stock`,
          'out_of_stock'
        );
      }

      subtotalMinorUnits +=
        parseMoneyToMinorUnits(product.price) * BigInt(item.quantity);

      return {
        productId: item.productId,
        productName: product.name,
        unitPrice: product.price,
        quantity: item.quantity,
      };
    });

    const subtotal = formatMinorUnitsAsMoney(subtotalMinorUnits);
    const shippingFee = FLAT_SHIPPING_FEE;
    const totalMinorUnits = subtotalMinorUnits + parseMoneyToMinorUnits(shippingFee);
    if (payment && payment.expectedAmount !== totalMinorUnits) {
      throw new BadRequestError('Cart total changed', 'price_changed');
    }
    const calculatedTotalAmount = formatMinorUnitsAsMoney(totalMinorUnits);

    // Reserve stock for VNPay orders; simulation orders complete immediately.
    for (const item of items) {
      const updated = await tx
        .update(souvenirProducts)
        .set({ stockQuantity: sql`stock_quantity - ${item.quantity}` })
        .where(
          and(
            eq(souvenirProducts.id, item.productId),
            sql`stock_quantity >= ${item.quantity}`
          )
        )
        .returning({ id: souvenirProducts.id });

      if (!updated.length) {
        throw new BadRequestError('Out of stock (concurrent)', 'out_of_stock');
      }
    }

    // 8. Create shop order
    const [order] = await tx
      .insert(shopOrders)
      .values({
        userId,
        museumId: cart.museumId,
        status: payment ? 'pending' : 'confirmed',
        paymentStatus: payment ? 'unpaid' : 'paid',
        ...(payment ? { vnpayCartId: cart.id, vnpayExpiresAt: payment.expiresAt, vnpayBillingEmail: userEmail ?? '' } : {}),
        subtotal,
        shippingFee,
        currency: 'VND',
        shippingName: shipping_name,
        shippingPhone: shipping_phone,
        shippingAddress: shipping_address,
        shippingCity: shipping_city ?? null,
      })
      .returning();

    // 9. Insert shop order items
    const insertedItems = await tx
      .insert(shopOrderItems)
      .values(
        orderItemValues.map((v) => ({
          orderId: order.id,
          productId: v.productId,
          productName: v.productName,
          unitPrice: v.unitPrice,
          quantity: v.quantity,
        }))
      )
      .returning();

    const invoice = payment ? null : await issueInvoice(tx, {
      orderId: order.id, userId, fallbackName: shipping_name, email: userEmail ?? '',
      total: order.totalAmount ?? calculatedTotalAmount,
    });

    // 11. Mark cart converted
    await tx
      .update(carts)
      .set({ status: 'converted' })
      .where(eq(carts.id, cartId));

    const formattedItems = insertedItems.map(formatShopOrderItem);
    const formattedOrder = formatShopOrder(order, formattedItems);
    const formattedInvoice = invoice ? formatShopInvoice(invoice) : null;

    return {
      order: formattedOrder,
      items: formattedItems,
      invoice: formattedInvoice,
    };
  });
}

type DbTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

function isExpiredPendingVnpay(
  order: {
    status: string;
    paymentStatus: string;
    vnpayCartId: string | null;
    vnpayExpiresAt: Date | null;
  },
  now = new Date()
) {
  return (
    order.status === 'pending' &&
    order.paymentStatus === 'unpaid' &&
    Boolean(order.vnpayCartId) &&
    Boolean(order.vnpayExpiresAt) &&
    order.vnpayExpiresAt! <= now
  );
}

async function restoreOrdersStock(tx: DbTransaction, orderIds: string[]) {
  if (orderIds.length === 0) return;

  const items = await tx
    .select()
    .from(shopOrderItems)
    .where(inArray(shopOrderItems.orderId, orderIds))
    .orderBy(asc(shopOrderItems.productId))
    .for('update');

  const qtyByProduct = new Map<string, number>();
  for (const item of items) {
    qtyByProduct.set(
      item.productId,
      (qtyByProduct.get(item.productId) ?? 0) + item.quantity
    );
  }

  const sortedEntries = [...qtyByProduct.entries()].sort(([a], [b]) =>
    a.localeCompare(b)
  );
  for (const [productId, quantity] of sortedEntries) {
    await tx
      .update(souvenirProducts)
      .set({ stockQuantity: sql`stock_quantity + ${quantity}` })
      .where(eq(souvenirProducts.id, productId));
  }
}

// shortcut: lazy release on checkout/read instead of a background worker; add a scheduled sweep if public stock reads must reflect expired holds without checkout traffic
async function releaseExpiredVnpayOrders(
  tx: DbTransaction,
  filter: { museumId?: string; orderId?: string; orderIds?: string[] },
  now = new Date()
) {
  if (filter.orderIds && filter.orderIds.length === 0) return;

  const conditions = [
    eq(shopOrders.status, 'pending'),
    eq(shopOrders.paymentStatus, 'unpaid'),
    isNotNull(shopOrders.vnpayCartId),
    lte(shopOrders.vnpayExpiresAt, now),
  ];
  if (filter.museumId) conditions.push(eq(shopOrders.museumId, filter.museumId));
  if (filter.orderId) conditions.push(eq(shopOrders.id, filter.orderId));
  if (filter.orderIds) conditions.push(inArray(shopOrders.id, filter.orderIds));

  const expired = await tx
    .select({ id: shopOrders.id })
    .from(shopOrders)
    .where(and(...conditions))
    .orderBy(asc(shopOrders.id))
    .for('update');

  const releasedIds: string[] = [];
  for (const order of expired) {
    const [updated] = await tx
      .update(shopOrders)
      .set({ status: 'cancelled', paymentStatus: 'failed' })
      .where(
        and(
          eq(shopOrders.id, order.id),
          eq(shopOrders.status, 'pending'),
          eq(shopOrders.paymentStatus, 'unpaid')
        )
      )
      .returning({ id: shopOrders.id });
    if (updated) {
      releasedIds.push(order.id);
    }
  }

  await restoreOrdersStock(tx, releasedIds);
}

async function releaseExpiredFromRows<
  T extends {
    id: string;
    status: string;
    paymentStatus: string;
    vnpayCartId: string | null;
    vnpayExpiresAt: Date | null;
  },
>(rows: T[]): Promise<T[]> {
  const expiredIds = rows.filter((row) => isExpiredPendingVnpay(row)).map((row) => row.id);
  if (expiredIds.length === 0) return rows;

  await db.transaction((tx) =>
    releaseExpiredVnpayOrders(tx, { orderIds: expiredIds })
  );

  const refreshed = await db
    .select()
    .from(shopOrders)
    .where(inArray(shopOrders.id, expiredIds));
  const byId = new Map(refreshed.map((row) => [row.id, row]));
  return rows.map((row) => (byId.get(row.id) as T | undefined) ?? row);
}

async function issueInvoice(
  tx: DbTransaction,
  input: { orderId: string; userId: string; fallbackName: string; email: string; total: string },
) {
  const invoiceNumber = await nextInvoiceNumber('SHP', tx);
  const [profile] = await tx.select({ displayName: users.displayName }).from(users)
    .where(eq(users.id, input.userId)).limit(1);
  const [invoice] = await tx.insert(shopInvoices).values({
    orderId: input.orderId,
    invoiceNumber,
    billingName: profile?.displayName || input.fallbackName || 'Customer',
    billingEmail: input.email,
    totalAmount: input.total,
    currency: 'VND',
  }).returning();
  return invoice;
}

export async function applyVnpayIpn(event: NonNullable<ReturnType<typeof verifyVnpayIpn>>) {
  return db.transaction(async (tx) => {
    const [order] = await tx.select().from(shopOrders)
      .where(eq(shopOrders.id, event.orderId)).for('update').limit(1);
    if (!order?.vnpayCartId) return '01';
    if (parseMoneyToMinorUnits(order.totalAmount) !== event.amount) return '04';
    if (order.paymentStatus !== 'unpaid' || order.status !== 'pending') return '02';
    if (!event.paid && (event.status === '00' || (event.status !== '02' && !['11', '24'].includes(event.response)))) return '99';
    if (event.paid) {
      await tx.update(shopOrders).set({
        status: 'confirmed', paymentStatus: 'paid', vnpayTransactionNo: event.transactionNo,
      }).where(eq(shopOrders.id, order.id));
      await issueInvoice(tx, {
        orderId: order.id, userId: order.userId, fallbackName: order.shippingName,
        email: order.vnpayBillingEmail ?? '', total: order.totalAmount,
      });
    } else {
      await restoreOrdersStock(tx, [order.id]);
      await tx.update(shopOrders).set({ status: 'cancelled', paymentStatus: 'failed' })
        .where(eq(shopOrders.id, order.id));
    }
    return '00';
  });
}


/**
 * Returns a paginated list of shop orders belonging to the user.
 */
export async function listUserShopOrders(
  userId: string,
  limit: number,
  offset: number
): Promise<{ orders: FormattedShopOrder[]; total: number }> {
  const [{ total }] = await db
    .select({ total: count() })
    .from(shopOrders)
    .where(eq(shopOrders.userId, userId));

  const rows = await releaseExpiredFromRows(
    await db
      .select()
      .from(shopOrders)
      .where(eq(shopOrders.userId, userId))
      .orderBy(desc(shopOrders.createdAt))
      .limit(limit)
      .offset(offset)
  );

  // Fetch only the current member's page in one query, including cancelled purchases.
  const byOrder = new Map<string, FormattedShopOrderItem[]>();
  if (rows.length) {
    const lines = await db.select().from(shopOrderItems)
      .where(inArray(shopOrderItems.orderId, rows.map(row => row.id)))
      .orderBy(asc(shopOrderItems.createdAt), asc(shopOrderItems.id));
    for (const line of lines) {
      const group = byOrder.get(line.orderId) ?? [];
      group.push(formatShopOrderItem(line));
      byOrder.set(line.orderId, group);
    }
  }

  return {
    orders: rows.map((row) => formatShopOrder(row, byOrder.get(row.id))),
    total: Number(total),
  };
}

/**
 * Returns detail of a shop order with items and invoice.
 * Accessible by order owner or authorized museum admin.
 */
export async function getShopOrderById(
  userId: string,
  orderId: string
): Promise<{
  order: FormattedShopOrder;
  items: FormattedShopOrderItem[];
  invoice: FormattedShopInvoice | null;
}> {
  let [order] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, orderId))
    .limit(1);

  if (!order) {
    throw new NotFoundError('Shop order not found', 'order_not_found');
  }

  const isOwner = order.userId === userId;
  const isAdmin = !isOwner && (await canManageMuseum(userId, order.museumId));
  if (!isOwner && !isAdmin) {
    throw new ForbiddenError('Access denied', 'not_owner_or_admin');
  }

  if (isExpiredPendingVnpay(order)) {
    await db.transaction((tx) => releaseExpiredVnpayOrders(tx, { orderId }));
    const [refreshed] = await db
      .select()
      .from(shopOrders)
      .where(eq(shopOrders.id, orderId))
      .limit(1);
    if (refreshed) order = refreshed;
  }

  const itemRows = await db
    .select()
    .from(shopOrderItems)
    .where(eq(shopOrderItems.orderId, orderId));

  const [invoiceRow] = await db
    .select()
    .from(shopInvoices)
    .where(eq(shopInvoices.orderId, orderId))
    .limit(1);

  const formattedItems = itemRows.map(formatShopOrderItem);
  const formattedOrder = formatShopOrder(order, formattedItems);
  const formattedInvoice = invoiceRow ? formatShopInvoice(invoiceRow) : null;

  return {
    order: formattedOrder,
    items: formattedItems,
    invoice: formattedInvoice,
  };
}

/**
 * Cancels a confirmed simulation order or a pending/unpaid VNPay order and restores
 * product inventory in a single transaction. Paid VNPay orders cannot be cancelled.
 */
export async function cancelShopOrder(
  userId: string,
  orderId: string
): Promise<FormattedShopOrder> {
  return await db.transaction(async (tx) => {
    const [order] = await tx
      .select()
      .from(shopOrders)
      .where(eq(shopOrders.id, orderId))
      .for('update')
      .limit(1);

    if (!order) {
      throw new NotFoundError('Shop order not found', 'order_not_found');
    }

    const isOwner = order.userId === userId;
    const isAdmin = !isOwner && (await canManageMuseum(userId, order.museumId));
    if (!isOwner && !isAdmin) {
      throw new ForbiddenError('Access denied', 'not_owner_or_admin');
    }

    if (order.status === 'shipped') {
      throw new BadRequestError('Order has already been shipped', 'already_shipped');
    }

    const isPendingVnpay =
      Boolean(order.vnpayCartId) &&
      order.status === 'pending' &&
      order.paymentStatus === 'unpaid';
    const isConfirmedSimulation = !order.vnpayCartId && order.status === 'confirmed';

    if (!isPendingVnpay && !isConfirmedSimulation) {
      throw new BadRequestError('Order is not cancellable', 'order_not_cancellable');
    }

    const expectedStatus = isPendingVnpay ? 'pending' : 'confirmed';
    const [updated] = await tx
      .update(shopOrders)
      .set(
        isPendingVnpay
          ? { status: 'cancelled', paymentStatus: 'failed' }
          : { status: 'cancelled' }
      )
      .where(
        and(
          eq(shopOrders.id, orderId),
          eq(shopOrders.status, expectedStatus),
          ...(isPendingVnpay ? [eq(shopOrders.paymentStatus, 'unpaid')] : [])
        )
      )
      .returning();

    if (!updated) {
      throw new BadRequestError('Order is not cancellable', 'order_not_cancellable');
    }

    await restoreOrdersStock(tx, [orderId]);

    return formatShopOrder(updated);
  });
}

/**
 * Lists shop orders for a managed museum with optional status filtering.
 */
export async function listAdminMuseumShopOrders(
  userId: string,
  museumId: string,
  options: {
    limit: number;
    offset: number;
    status?: string;
  }
): Promise<{ orders: FormattedShopOrder[]; total: number }> {
  const [museum] = await db
    .select({ id: museums.id })
    .from(museums)
    .where(eq(museums.id, museumId))
    .limit(1);

  if (!museum) {
    throw new NotFoundError('Museum not found');
  }

  const allowed = await canManageMuseum(userId, museumId);
  if (!allowed) {
    throw new ForbiddenError('Museum admin access required', 'not_museum_admin');
  }

  if (
    !options.status ||
    options.status === 'pending' ||
    options.status === 'cancelled'
  ) {
    await db.transaction((tx) => releaseExpiredVnpayOrders(tx, { museumId }));
  }

  const conditions = [eq(shopOrders.museumId, museumId)];
  if (options.status) {
    conditions.push(eq(shopOrders.status, options.status as any));
  }

  const [{ total }] = await db
    .select({ total: count() })
    .from(shopOrders)
    .where(and(...conditions));

  const rows = await db
    .select()
    .from(shopOrders)
    .where(and(...conditions))
    .orderBy(desc(shopOrders.createdAt))
    .limit(options.limit)
    .offset(options.offset);

  return {
    orders: rows.map((row) => formatShopOrder(row)),
    total: Number(total),
  };
}

/**
 * Updates fulfillment status of a shop order: confirmed -> shipped -> completed.
 * Sets `completed_at` when transitioning to `completed`.
 */
export async function updateShopOrderFulfillment(
  userId: string,
  orderId: string,
  newStatus: 'shipped' | 'completed'
): Promise<FormattedShopOrder> {
  const [order] = await db
    .select()
    .from(shopOrders)
    .where(eq(shopOrders.id, orderId))
    .limit(1);

  if (!order) {
    throw new NotFoundError('Shop order not found', 'order_not_found');
  }

  const allowed = await canManageMuseum(userId, order.museumId);
  if (!allowed) {
    throw new ForbiddenError('Museum admin access required', 'not_museum_admin');
  }

  const validFrom = newStatus === 'shipped' ? 'confirmed' : 'shipped';
  if (order.status !== validFrom) {
    throw new BadRequestError(
      `Invalid fulfillment status transition from ${order.status} to ${newStatus}`,
      'invalid_transition'
    );
  }

  const updateValues =
    newStatus === 'completed'
      ? { status: newStatus, completedAt: new Date() }
      : { status: newStatus };

  const [updated] = await db
    .update(shopOrders)
    .set(updateValues)
    .where(and(eq(shopOrders.id, orderId), eq(shopOrders.status, validFrom)))
    .returning();

  if (!updated) {
    throw new BadRequestError(
      'Invalid fulfillment status transition',
      'invalid_transition'
    );
  }

  return formatShopOrder(updated);
}
