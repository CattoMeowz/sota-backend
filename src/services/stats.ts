import { and, count, desc, eq, gte, inArray, isNull, lt, ne, sql } from 'drizzle-orm';
import { db } from '../db';
import {
  museums,
  shopOrders,
  ticketOrderItems,
  ticketOrders,
  ticketTypes,
} from '../db/schema';
import { canManageMuseum } from '../lib/auth';
import { BadRequestError, ForbiddenError, NotFoundError } from '../lib/errors';
import { parseMoneyToMinorUnits } from '../lib/money';
import type { AdminStatsReportQuery } from '../lib/validation';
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
  hourly?: { hour: number; tickets_sold: number; ticket_revenue: string }[];
}

interface DailyAccumulator {
  ticketsSold: number;
  ticketOrders: number;
  ticketRevenueMinor: bigint;
  shopOrders: number;
  shopRevenueMinor: bigint;
}

const vnHourFormatter = new Intl.DateTimeFormat('en-GB', {
  timeZone: VN_TIMEZONE,
  hour: '2-digit',
  hourCycle: 'h23',
});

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

async function requireMuseumStatsAccess(
  userId: string,
  museumId: string
) {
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
}

function statsDateRange(query: AdminMuseumStatsQuery) {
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

  return { from, to, ...getVnDateRangeHalfOpenUtc(from, to) };
}

/** Overview figures and non-cancelled paid order series by order creation date in Vietnam. */
export async function getAdminMuseumStats(
  userId: string,
  museumId: string,
  query: AdminMuseumStatsQuery = {}
): Promise<AdminMuseumStatsResult> {
  await requireMuseumStatsAccess(userId, museumId);
  const { from, to, startUtc, endExclusiveUtc } = statsDateRange(query);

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
            ne(ticketOrders.status, 'cancelled'),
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
            ne(shopOrders.status, 'cancelled'),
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
  const hourly = from === to
    ? Array.from({ length: 24 }, () => ({ tickets: 0, revenue: 0n }))
    : undefined;

  for (const order of paidTicketOrders) {
    const dateKey = toDateKeyVN(order.createdAt);
    const bucket = getBucket(dateKey);
    const orderQty = ticketQtyByOrderId.get(order.id) ?? 0;
    const orderRevenue = parseMoneyToMinorUnits(order.totalAmount);

    bucket.ticketsSold += orderQty;
    bucket.ticketOrders += 1;
    bucket.ticketRevenueMinor += orderRevenue;

    if (hourly) {
      const hour = Number(vnHourFormatter.format(new Date(order.createdAt)));
      hourly[hour].tickets += orderQty;
      hourly[hour].revenue += orderRevenue;
    }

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
    ...(hourly && {
      hourly: hourly.map(({ tickets, revenue }, hour) => ({
        hour,
        tickets_sold: tickets,
        ticket_revenue: formatMinorUnits(revenue),
      })),
    }),
  };
}

export async function getAdminMuseumReport(
  userId: string,
  museumId: string,
  query: AdminStatsReportQuery
) {
  await requireMuseumStatsAccess(userId, museumId);
  const { from, to, startUtc, endExclusiveUtc } = statsDateRange(query);
  const { kind, limit, offset } = query;
  const period = { from, to, timezone: VN_TIMEZONE, limit, offset };

  if (kind === 'shop') {
    const paidDelivered = and(
      eq(shopOrders.museumId, museumId),
      eq(shopOrders.paymentStatus, 'paid'),
      eq(shopOrders.status, 'completed')
    );
    const inPeriod = and(
      paidDelivered,
      gte(shopOrders.completedAt, startUtc),
      lt(shopOrders.completedAt, endExclusiveUtc)
    );
    const date = sql<string>`to_char(timezone(${VN_TIMEZONE}, ${shopOrders.completedAt}), 'YYYY-MM-DD')`;
    const [[summary], [legacy], daily, rows] = await Promise.all([
      db.select({
        total: count(),
        revenue: sql<string>`coalesce(sum(${shopOrders.subtotal}), 0::numeric(12, 2))::text`,
      }).from(shopOrders).where(inPeriod),
      db.select({ total: count() }).from(shopOrders)
        .where(and(paidDelivered, isNull(shopOrders.completedAt))),
      db.select({
        date,
        revenue: sql<string>`sum(${shopOrders.subtotal})::text`,
      }).from(shopOrders).where(inPeriod).groupBy(sql`1`).orderBy(sql`1`),
      db.select({
        id: shopOrders.id,
        completed_at: shopOrders.completedAt,
        subtotal: shopOrders.subtotal,
        shipping_fee: shopOrders.shippingFee,
      }).from(shopOrders).where(inPeriod)
        .orderBy(desc(shopOrders.completedAt), desc(shopOrders.id))
        .limit(limit).offset(offset),
    ]);
    return {
      ...period,
      kind,
      total: Number(summary?.total ?? 0),
      revenue: summary?.revenue ?? '0.00',
      missing_delivery_date: Number(legacy?.total ?? 0),
      daily,
      rows,
    };
  }

  // Only count paid ticket orders that have not been cancelled.
  const paidInPeriod = and(
    eq(ticketOrders.museumId, museumId),
    eq(ticketOrders.paymentStatus, 'paid'),
    ne(ticketOrders.status, 'cancelled'),
    gte(ticketOrders.createdAt, startUtc),
    lt(ticketOrders.createdAt, endExclusiveUtc)
  );
  const date = sql<string>`to_char(timezone(${VN_TIMEZONE}, ${ticketOrders.createdAt}), 'YYYY-MM-DD')`;
  const [[summary], daily, by_type, rows] = await Promise.all([
    db.select({ revenue: sql<string>`coalesce(sum(${ticketOrders.totalAmount}), 0::numeric(12, 2))::text` })
      .from(ticketOrders).where(paidInPeriod),
    db.select({
      date,
      revenue: sql<string>`sum(${ticketOrders.totalAmount})::text`,
    }).from(ticketOrders).where(paidInPeriod).groupBy(sql`1`).orderBy(sql`1`),
    db.select({
      id: ticketTypes.id,
      name: ticketTypes.name,
      quantity: sql<number>`sum(${ticketOrderItems.quantity})`.mapWith(Number),
      lines: count(),
    }).from(ticketOrderItems)
      .innerJoin(ticketOrders, eq(ticketOrderItems.ticketOrderId, ticketOrders.id))
      .innerJoin(ticketTypes, eq(ticketOrderItems.ticketTypeId, ticketTypes.id))
      .where(paidInPeriod).groupBy(ticketTypes.id, ticketTypes.name)
      .orderBy(desc(sql`sum(${ticketOrderItems.quantity})`), ticketTypes.name, ticketTypes.id),
    db.select({
      id: ticketOrderItems.id,
      order_id: ticketOrders.id,
      created_at: ticketOrders.createdAt,
      ticket_type_name: ticketTypes.name,
      quantity: ticketOrderItems.quantity,
      line_total: ticketOrderItems.lineTotal,
    }).from(ticketOrderItems)
      .innerJoin(ticketOrders, eq(ticketOrderItems.ticketOrderId, ticketOrders.id))
      .innerJoin(ticketTypes, eq(ticketOrderItems.ticketTypeId, ticketTypes.id))
      .where(paidInPeriod).orderBy(desc(ticketOrders.createdAt), desc(ticketOrderItems.id))
      .limit(limit).offset(offset),
  ]);
  return {
    ...period, kind,
    total: by_type.reduce((total, type) => total + Number(type.lines), 0),
    tickets_sold: by_type.reduce((total, type) => total + Number(type.quantity), 0),
    revenue: summary?.revenue ?? '0.00', daily, by_type, rows,
  };
}
