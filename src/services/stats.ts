import { and, count, eq, gte, inArray, lt } from 'drizzle-orm';
import { db } from '../db';
import {
  museums,
  shopOrders,
  ticketOrderItems,
  ticketOrders,
} from '../db/schema';
import { canManageMuseum } from '../lib/auth';
import { BadRequestError, ForbiddenError, NotFoundError } from '../lib/errors';
import { parseMoneyToMinorUnits } from '../lib/money';
import {
  getDateInVN,
  getDefaultStatsDateRangeVN,
  getVnDateRangeHalfOpenUtc,
  shiftVnDate,
  VN_TIMEZONE,
} from '../lib/timezone';

export interface AdminMuseumStatsQuery {
  from?: string;
  to?: string;
}

export interface AdminMuseumDailyStats {
  date: string;
  tickets_sold: number;
  ticket_orders: number;
  ticket_revenue: string;
  shop_orders: number;
  shop_revenue: string;
}

export interface AdminMuseumStatsSummary {
  tickets_sold: number;
  ticket_orders_paid: number;
  ticket_revenue: string;
  shop_orders_paid: number;
  shop_revenue: string;
  pending_shop_orders: number;
}

export interface AdminMuseumStatsResult {
  museum_id: string;
  from: string;
  to: string;
  timezone: typeof VN_TIMEZONE;
  currency: 'VND';
  summary: AdminMuseumStatsSummary;
  daily: AdminMuseumDailyStats[];
}

interface DailyAccumulator {
  ticketsSold: number;
  ticketOrders: number;
  ticketRevenueMinor: bigint;
  shopOrders: number;
  shopRevenueMinor: bigint;
}

function formatMinorUnits(minorUnits: bigint): string {
  const intPart = (minorUnits / 100n).toString();
  const decPart = (minorUnits % 100n).toString().padStart(2, '0');
  return `${intPart}.${decPart}`;
}

function createEmptyDailyBucket(): DailyAccumulator {
  return {
    ticketsSold: 0,
    ticketOrders: 0,
    ticketRevenueMinor: 0n,
    shopOrders: 0,
    shopRevenueMinor: 0n,
  };
}

function toDateKeyVN(value: Date | string): string {
  const date = value instanceof Date ? value : new Date(value);
  return getDateInVN(date);
}

/**
 * Computes paid ticket/shop revenue, ticket counts, and pending shop order KPI
 * for a museum over an inclusive `Asia/Ho_Chi_Minh` date range.
 */
export async function getAdminMuseumStats(
  userId: string,
  museumId: string,
  query: AdminMuseumStatsQuery = {}
): Promise<AdminMuseumStatsResult> {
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

  const defaultRange = getDefaultStatsDateRangeVN();
  const to = query.to ?? defaultRange.to;
  const from =
    query.from ??
    (query.to
      ? query.to < '0000-01-30'
        ? '0000-01-01'
        : shiftVnDate(query.to, -29)
      : defaultRange.from);

  if (from > to) {
    throw new BadRequestError(
      'from date must be on or before to date',
      'invalid_date_range'
    );
  }

  const { startUtc, endExclusiveUtc } = getVnDateRangeHalfOpenUtc(from, to);

  const [paidTicketOrders, paidShopOrders, pendingShopCountRows] =
    await Promise.all([
      db
        .select({
          id: ticketOrders.id,
          totalAmount: ticketOrders.totalAmount,
          createdAt: ticketOrders.createdAt,
        })
        .from(ticketOrders)
        .where(
          and(
            eq(ticketOrders.museumId, museumId),
            eq(ticketOrders.paymentStatus, 'paid'),
            gte(ticketOrders.createdAt, startUtc),
            lt(ticketOrders.createdAt, endExclusiveUtc)
          )
        ),
      db
        .select({
          id: shopOrders.id,
          totalAmount: shopOrders.totalAmount,
          createdAt: shopOrders.createdAt,
        })
        .from(shopOrders)
        .where(
          and(
            eq(shopOrders.museumId, museumId),
            eq(shopOrders.paymentStatus, 'paid'),
            gte(shopOrders.createdAt, startUtc),
            lt(shopOrders.createdAt, endExclusiveUtc)
          )
        ),
      db
        .select({ total: count() })
        .from(shopOrders)
        .where(
          and(
            eq(shopOrders.museumId, museumId),
            eq(shopOrders.status, 'confirmed')
          )
        ),
    ]);

  const ticketItemRows =
    paidTicketOrders.length > 0
      ? await db
          .select({
            ticketOrderId: ticketOrderItems.ticketOrderId,
            quantity: ticketOrderItems.quantity,
          })
          .from(ticketOrderItems)
          .where(
            inArray(
              ticketOrderItems.ticketOrderId,
              paidTicketOrders.map((order) => order.id)
            )
          )
      : [];

  const ticketQtyByOrderId = new Map<string, number>();
  for (const item of ticketItemRows) {
    ticketQtyByOrderId.set(
      item.ticketOrderId,
      (ticketQtyByOrderId.get(item.ticketOrderId) ?? 0) + item.quantity
    );
  }

  const dailyMap = new Map<string, DailyAccumulator>();
  const getBucket = (dateKey: string): DailyAccumulator => {
    let bucket = dailyMap.get(dateKey);
    if (!bucket) {
      bucket = createEmptyDailyBucket();
      dailyMap.set(dateKey, bucket);
    }
    return bucket;
  };

  let totalTicketsSold = 0;
  let totalTicketRevenueMinor = 0n;

  for (const order of paidTicketOrders) {
    const dateKey = toDateKeyVN(order.createdAt);
    const bucket = getBucket(dateKey);
    const orderQty = ticketQtyByOrderId.get(order.id) ?? 0;
    const orderRevenue = parseMoneyToMinorUnits(order.totalAmount);

    bucket.ticketsSold += orderQty;
    bucket.ticketOrders += 1;
    bucket.ticketRevenueMinor += orderRevenue;

    totalTicketsSold += orderQty;
    totalTicketRevenueMinor += orderRevenue;
  }

  let totalShopRevenueMinor = 0n;

  for (const order of paidShopOrders) {
    const dateKey = toDateKeyVN(order.createdAt);
    const bucket = getBucket(dateKey);
    const orderRevenue = parseMoneyToMinorUnits(order.totalAmount);

    bucket.shopOrders += 1;
    bucket.shopRevenueMinor += orderRevenue;

    totalShopRevenueMinor += orderRevenue;
  }

  const daily: AdminMuseumDailyStats[] = Array.from(dailyMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, bucket]) => ({
      date,
      tickets_sold: bucket.ticketsSold,
      ticket_orders: bucket.ticketOrders,
      ticket_revenue: formatMinorUnits(bucket.ticketRevenueMinor),
      shop_orders: bucket.shopOrders,
      shop_revenue: formatMinorUnits(bucket.shopRevenueMinor),
    }));

  const pendingShopOrders = Number(pendingShopCountRows[0]?.total ?? 0);

  return {
    museum_id: museumId,
    from,
    to,
    timezone: VN_TIMEZONE,
    currency: 'VND',
    summary: {
      tickets_sold: totalTicketsSold,
      ticket_orders_paid: paidTicketOrders.length,
      ticket_revenue: formatMinorUnits(totalTicketRevenueMinor),
      shop_orders_paid: paidShopOrders.length,
      shop_revenue: formatMinorUnits(totalShopRevenueMinor),
      pending_shop_orders: pendingShopOrders,
    },
    daily,
  };
}
