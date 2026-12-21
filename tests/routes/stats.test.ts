import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableName } from 'drizzle-orm';
import { createApp } from '../../src/app';

import { getDateInVN } from '../../src/lib/timezone';
import { parseMoneyToMinorUnits } from '../../src/lib/money';

interface UserProfile {
  id: string;
  displayName: string | null;
  email: string | null;
}

interface MembershipRecord {
  museumId: string;
  userId: string;
  status: 'active' | 'suspended' | 'revoked';
}

interface MuseumRecord {
  id: string;
  name: string;
  status: 'draft' | 'published' | 'archived';
}

interface TicketTypeRecord {
  id: string;
  name: string;
}

interface OrderBaseRecord {
  id: string;
  museumId: string;
  status?: 'pending' | 'confirmed' | 'used' | 'shipped' | 'completed' | 'cancelled';
  paymentStatus: 'unpaid' | 'paid' | 'failed' | 'refunded';
  totalAmount: string;
  createdAt: Date;
}

interface TicketOrderItemRecord {
  id: string;
  ticketOrderId: string;
  ticketTypeId?: string;
  quantity: number;
  lineTotal?: string;
}

interface ShopOrderRecord extends OrderBaseRecord {
  status: 'pending' | 'confirmed' | 'shipped' | 'completed' | 'cancelled';
  subtotal?: string;
  shippingFee?: string;
  completedAt?: Date | null;
}

const { mockGetUser, mockState, mockDb } = vi.hoisted(() => {
  const mockGetUser = vi.fn();

  const mockState = {
    users: new Map<string, UserProfile>(),
    userRoles: new Map<string, Set<string>>(),
    memberships: [] as MembershipRecord[],
    museums: new Map<string, MuseumRecord>(),
    ticketTypes: new Map<string, TicketTypeRecord>(),
    ticketOrders: [] as OrderBaseRecord[],
    ticketOrderItems: [] as TicketOrderItemRecord[],
    shopOrders: [] as ShopOrderRecord[],
    capturedDateBounds: [] as { table: string; gte?: unknown; lt?: unknown }[],
  };

  interface FilterConditions {
    eq: Record<string, unknown>;
    ne: Record<string, unknown>;
    in: Record<string, unknown[]>;
    gte: Record<string, unknown>;
    lt: Record<string, unknown>;
    isNull: Set<string>;
  }

  function extractFilters(
    node: unknown,
    out: FilterConditions = { eq: {}, ne: {}, in: {}, gte: {}, lt: {}, isNull: new Set() }
  ): FilterConditions {
    const chunks = (node as { queryChunks?: unknown[] } | null)?.queryChunks;
    if (!Array.isArray(chunks)) return out;

    let currentCol: string | null = null;
    let op: 'eq' | 'ne' | 'in' | 'gte' | 'lt' | null = null;

    for (const chunk of chunks) {
      if (!chunk || typeof chunk !== 'object') continue;
      const candidate = chunk as any;
      if (Array.isArray(candidate.queryChunks)) {
        extractFilters(candidate, out);
      } else if (typeof candidate.name === 'string' && candidate.table) {
        currentCol = candidate.name;
        op = null;
      } else if (Array.isArray(candidate.value)) {
        const text = candidate.value
          .filter((v: unknown) => typeof v === 'string')
          .join('')
          .toLowerCase();
        if (text.includes('is null') && currentCol) {
          out.isNull.add(currentCol);
          currentCol = null;
          op = null;
        } else if (text.includes('<>') || text.includes('!=')) op = 'ne';
        else if (text.includes('>=')) op = 'gte';
        else if (text.includes('<')) op = 'lt';
        else if (text.includes('=')) op = 'eq';
        else if (text.includes('in')) op = 'in';
      } else if (Array.isArray(candidate) && op === 'in' && currentCol) {
        out.in[currentCol] = candidate.map((p: any) => p?.value ?? p);
        currentCol = null;
        op = null;
      } else if ('encoder' in candidate && currentCol) {
        if (op === 'ne') out.ne[currentCol] = candidate.value;
        else if (op === 'gte') out.gte[currentCol] = candidate.value;
        else if (op === 'lt') out.lt[currentCol] = candidate.value;
        else out.eq[currentCol] = candidate.value;
        currentCol = null;
        op = null;
      }
    }
    return out;
  }

  function formatMinorUnits(minorUnits: bigint): string {
    const intPart = (minorUnits / 100n).toString();
    const decPart = (minorUnits % 100n).toString().padStart(2, '0');
    return `${intPart}.${decPart}`;
  }

  function sumMoney(values: string[]): string {
    let total = 0n;
    for (const v of values) {
      total += parseMoneyToMinorUnits(v);
    }
    return formatMinorUnits(total);
  }

  function toMillis(value: unknown): number | null {
    if (value instanceof Date) return value.getTime();
    if (typeof value === 'string' || typeof value === 'number') {
      const t = new Date(value).getTime();
      return Number.isNaN(t) ? null : t;
    }
    return null;
  }

  function filterOrders<T extends OrderBaseRecord>(
    rows: T[],
    filters: FilterConditions
  ): T[] {
    const mid = filters.eq.museum_id ?? filters.eq.museumId;
    const payStatus = filters.eq.payment_status ?? filters.eq.paymentStatus;
    const neStatus = filters.ne.status;
    const gteMs = toMillis(filters.gte.created_at ?? filters.gte.createdAt);
    const ltMs = toMillis(filters.lt.created_at ?? filters.lt.createdAt);

    return rows.filter((o) => {
      if (mid && o.museumId !== mid) return false;
      if (payStatus && o.paymentStatus !== payStatus) return false;
      if (neStatus !== undefined && (o.status ?? 'confirmed') === neStatus) return false;
      if (gteMs !== null && o.createdAt.getTime() < gteMs) return false;
      if (ltMs !== null && o.createdAt.getTime() >= ltMs) return false;
      return true;
    });
  }

  function filterShopOrders(
    rows: ShopOrderRecord[],
    filters: FilterConditions
  ): ShopOrderRecord[] {
    let list = filterOrders(rows, filters);
    if (filters.eq.status) {
      list = list.filter((o) => o.status === filters.eq.status);
    }
    if (filters.isNull.has('completed_at') || filters.isNull.has('completedAt')) {
      list = list.filter((o) => o.completedAt == null);
    }
    const compGteMs = toMillis(filters.gte.completed_at ?? filters.gte.completedAt);
    const compLtMs = toMillis(filters.lt.completed_at ?? filters.lt.completedAt);
    if (compGteMs !== null || compLtMs !== null) {
      list = list.filter((o) => {
        if (!o.completedAt) return false;
        const ms = o.completedAt.getTime();
        if (compGteMs !== null && ms < compGteMs) return false;
        if (compLtMs !== null && ms >= compLtMs) return false;
        return true;
      });
    }
    return list;
  }

  const handleSelectRows = (table: any, cond: any, fields?: any) => {
    let tableName = '';
    try {
      tableName = getTableName(table);
    } catch {
      tableName = '';
    }
    const filters = extractFilters(cond);

    if (tableName === 'users') {
      const idFilter = filters.eq.id;
      if (idFilter) {
        const user = mockState.users.get(String(idFilter));
        return user ? [{ id: user.id, displayName: user.displayName }] : [];
      }
      return Array.from(mockState.users.values());
    }

    if (tableName === 'user_roles') {
      const uid = filters.eq.user_id ?? filters.eq.userId;
      const rows: { userId: string; role: string }[] = [];
      for (const [id, roles] of mockState.userRoles.entries()) {
        if (!uid || id === uid) {
          for (const role of roles) rows.push({ userId: id, role });
        }
      }
      return rows;
    }

    if (tableName === 'museum_admins') {
      const uid = filters.eq.user_id ?? filters.eq.userId;
      const mid = filters.eq.museum_id ?? filters.eq.museumId;
      return mockState.memberships.filter(
        (m) =>
          (!uid || m.userId === uid) &&
          (!mid || m.museumId === mid) &&
          (!filters.eq.status || m.status === filters.eq.status)
      );
    }

    if (tableName === 'museums') {
      const id = filters.eq.id;
      if (!id) return Array.from(mockState.museums.values());
      const m = mockState.museums.get(String(id));
      return m ? [{ id: m.id }] : [];
    }

    if (tableName === 'ticket_orders') {
      const list = filterOrders(mockState.ticketOrders, filters);
      if (fields && typeof fields === 'object' && 'revenue' in fields) {
        if ('date' in fields) {
          const byDate = new Map<string, bigint>();
          for (const o of list) {
            const d = getDateInVN(o.createdAt);
            byDate.set(d, (byDate.get(d) ?? 0n) + parseMoneyToMinorUnits(o.totalAmount));
          }
          return Array.from(byDate.entries())
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([date, minor]) => ({ date, revenue: formatMinorUnits(minor) }));
        }
        return [{ revenue: sumMoney(list.map((o) => o.totalAmount)) }];
      }
      mockState.capturedDateBounds.push({
        table: 'ticket_orders',
        gte: filters.gte.created_at ?? filters.gte.createdAt,
        lt: filters.lt.created_at ?? filters.lt.createdAt,
      });
      return list.map((o) => ({
        id: o.id,
        totalAmount: o.totalAmount,
        createdAt: o.createdAt,
      }));
    }

    if (tableName === 'ticket_order_items') {
      if (fields && typeof fields === 'object' && ('lines' in fields || 'order_id' in fields)) {
        const matchingOrders = new Map(
          filterOrders(mockState.ticketOrders, filters).map((o) => [o.id, o])
        );
        const joined = mockState.ticketOrderItems
          .filter((i) => matchingOrders.has(i.ticketOrderId))
          .map((i) => {
            const order = matchingOrders.get(i.ticketOrderId)!;
            const tt = i.ticketTypeId ? mockState.ticketTypes.get(i.ticketTypeId) : undefined;
            return { item: i, order, tt };
          })
          .filter((x): x is { item: TicketOrderItemRecord; order: OrderBaseRecord; tt: TicketTypeRecord } => Boolean(x.tt));

        if ('lines' in fields) {
          const grouped = new Map<string, { id: string; name: string; quantity: number; lines: number }>();
          for (const { item, tt } of joined) {
            const entry = grouped.get(tt.id) ?? { id: tt.id, name: tt.name, quantity: 0, lines: 0 };
            entry.quantity += item.quantity;
            entry.lines += 1;
            grouped.set(tt.id, entry);
          }
          return Array.from(grouped.values()).sort(
            (a, b) => b.quantity - a.quantity || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
          );
        }

        return joined
          .sort(
            (a, b) =>
              b.order.createdAt.getTime() - a.order.createdAt.getTime() ||
              b.item.id.localeCompare(a.item.id)
          )
          .map(({ item, order, tt }) => ({
            id: item.id,
            order_id: order.id,
            created_at: order.createdAt,
            ticket_type_name: tt.name,
            quantity: item.quantity,
            line_total: item.lineTotal ?? '0.00',
          }));
      }

      const inIds = filters.in.ticket_order_id ?? filters.in.ticketOrderId;
      const list = Array.isArray(inIds)
        ? mockState.ticketOrderItems.filter((i) => inIds.includes(i.ticketOrderId))
        : mockState.ticketOrderItems;
      return list.map((i) => ({
        ticketOrderId: i.ticketOrderId,
        quantity: i.quantity,
      }));
    }

    if (tableName === 'shop_orders') {
      const list = filterShopOrders(mockState.shopOrders, filters);
      if (fields && typeof fields === 'object' && 'revenue' in fields && 'total' in fields) {
        return [{ total: list.length, revenue: sumMoney(list.map((o) => o.subtotal ?? o.totalAmount)) }];
      }
      if (fields && typeof fields === 'object' && 'date' in fields && 'revenue' in fields) {
        const byDate = new Map<string, bigint>();
        for (const o of list) {
          if (!o.completedAt) continue;
          const d = getDateInVN(o.completedAt);
          byDate.set(d, (byDate.get(d) ?? 0n) + parseMoneyToMinorUnits(o.subtotal ?? o.totalAmount));
        }
        return Array.from(byDate.entries())
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([date, minor]) => ({ date, revenue: formatMinorUnits(minor) }));
      }
      if (fields && typeof fields === 'object' && 'completed_at' in fields) {
        return [...list]
          .sort(
            (a, b) =>
              (b.completedAt?.getTime() ?? 0) - (a.completedAt?.getTime() ?? 0) ||
              b.id.localeCompare(a.id)
          )
          .map((o) => ({
            id: o.id,
            completed_at: o.completedAt ?? null,
            subtotal: o.subtotal ?? o.totalAmount,
            shipping_fee: o.shippingFee ?? '0.00',
          }));
      }
      if (fields && typeof fields === 'object' && 'total' in fields) {
        return [{ total: list.length }];
      }
      mockState.capturedDateBounds.push({
        table: 'shop_orders',
        gte: filters.gte.created_at ?? filters.gte.createdAt,
        lt: filters.lt.created_at ?? filters.lt.createdAt,
      });
      return list.map((o) => ({
        id: o.id,
        totalAmount: o.totalAmount,
        createdAt: o.createdAt,
      }));
    }

    return [];
  };

  const createQueryChain = (table: any, cond?: any, fields?: any) => {
    let currentLimit = Infinity;
    let currentOffset = 0;
    const chain: any = {
      innerJoin: vi.fn(() => chain),
      where: vi.fn((newCond: any) => createQueryChain(table, newCond, fields)),
      groupBy: vi.fn(() => chain),
      orderBy: vi.fn(() => chain),
      limit: vi.fn((n: number) => {
        currentLimit = n;
        return chain;
      }),
      offset: vi.fn((n: number) => {
        currentOffset = n;
        return chain;
      }),
      then: (resolve: any, reject?: any) => {
        const allRows = handleSelectRows(table, cond, fields);
        const sliced =
          currentLimit === Infinity
            ? allRows.slice(currentOffset)
            : allRows.slice(currentOffset, currentOffset + currentLimit);
        return Promise.resolve(sliced).then(resolve, reject);
      },
    };
    return chain;
  };

  const txObject: any = {
    select: vi.fn((fields?: any) => ({
      from: vi.fn((table: any) => createQueryChain(table, undefined, fields)),
    })),
    insert: vi.fn(() => ({
      values: vi.fn(() => ({
        onConflictDoNothing: vi.fn(async () => []),
        onConflictDoUpdate: vi.fn(async () => []),
        returning: vi.fn(async () => []),
      })),
    })),
  };

  const mockDb = {
    transaction: vi.fn(async (fn: (tx: any) => Promise<any>) => fn(txObject)),
    select: vi.fn((fields?: any) => ({
      from: vi.fn((table: any) => createQueryChain(table, undefined, fields)),
    })),
  };

  return { mockGetUser, mockState, mockDb };
});

vi.mock('../../src/db', () => ({ db: mockDb }));

vi.mock('../../src/config/supabase', () => ({
  isSupabaseConfigured: () => true,
  getSupabaseClient: () => ({ auth: { getUser: mockGetUser } }),
  supabase: { auth: { getUser: mockGetUser } },
}));

describe('Admin Museum Stats API', () => {
  const app = createApp();

  const normalUserId = '11111111-1111-4111-8111-111111111111';
  const adminUserId = '11111111-1111-4111-8111-111111111112';
  const otherAdminUserId = '11111111-1111-4111-8111-111111111113';
  const revokedAdminUserId = '11111111-1111-4111-8111-111111111114';
  const superAdminId = '11111111-1111-4111-8111-111111111115';

  const validMuseumId = '22222222-2222-4222-8222-222222222222';
  const otherMuseumId = '22222222-2222-4222-8222-222222222223';
  const missingMuseumId = '22222222-2222-4222-8222-222222222299';

  const normalToken = 'normal.jwt.token';
  const adminToken = 'admin.jwt.token';
  const otherAdminToken = 'otheradmin.jwt.token';
  const revokedAdminToken = 'revokedadmin.jwt.token';
  const superAdminToken = 'superadmin.jwt.token';

  beforeEach(() => {
    vi.clearAllMocks();

    mockState.users.clear();
    mockState.userRoles.clear();
    mockState.memberships = [];
    mockState.museums.clear();
    mockState.ticketTypes.clear();
    mockState.ticketOrders = [];
    mockState.ticketOrderItems = [];
    mockState.shopOrders = [];
    mockState.capturedDateBounds = [];

    const fixtures = [
      { id: normalUserId, name: 'Normal User', email: 'normal@example.com', role: 'normal_user', token: normalToken },
      { id: adminUserId, name: 'Museum Admin', email: 'admin@museum.com', role: 'admin_user', token: adminToken },
      { id: otherAdminUserId, name: 'Other Admin', email: 'otheradmin@museum.com', role: 'admin_user', token: otherAdminToken },
      { id: revokedAdminUserId, name: 'Revoked Admin', email: 'revoked@museum.com', role: 'admin_user', token: revokedAdminToken },
      { id: superAdminId, name: 'Super Admin', email: 'super@sota.vn', role: 'super_admin', token: superAdminToken },
    ];

    const tokenMap: Record<string, { id: string; email: string }> = {};
    for (const u of fixtures) {
      mockState.users.set(u.id, { id: u.id, displayName: u.name, email: u.email });
      mockState.userRoles.set(u.id, new Set([u.role]));
      tokenMap[u.token] = { id: u.id, email: u.email };
    }

    mockState.memberships.push(
      { museumId: validMuseumId, userId: adminUserId, status: 'active' },
      { museumId: otherMuseumId, userId: otherAdminUserId, status: 'active' },
      { museumId: validMuseumId, userId: revokedAdminUserId, status: 'revoked' }
    );

    mockState.museums.set(validMuseumId, { id: validMuseumId, name: 'War Remnants Museum', status: 'published' });
    mockState.museums.set(otherMuseumId, { id: otherMuseumId, name: 'Fine Arts Museum', status: 'published' });

    mockGetUser.mockImplementation(async (token: string) => {
      const matched = tokenMap[token];
      if (!matched) {
        return { data: { user: null }, error: new Error('Invalid token') };
      }
      return { data: { user: matched }, error: null };
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('Auth & RBAC', () => {
    it('returns 401 when Authorization header is missing', async () => {
      const res = await request(app).get(`/api/v1/admin/museums/${validMuseumId}/stats`);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('unauthorized');
    });

    it('returns 404 when museum does not exist', async () => {
      const res = await request(app)
        .get(`/api/v1/admin/museums/${missingMuseumId}/stats`)
        .set('Authorization', `Bearer ${superAdminToken}`);

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('not_found');
    });

    it('returns 403 for normal_user', async () => {
      const res = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats`)
        .set('Authorization', `Bearer ${normalToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('not_museum_admin');
    });

    it('returns 403 for admin_user of another museum', async () => {
      const res = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats`)
        .set('Authorization', `Bearer ${otherAdminToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('not_museum_admin');
    });

    it('returns 403 when museum_admin membership is revoked', async () => {
      const res = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats`)
        .set('Authorization', `Bearer ${revokedAdminToken}`);

      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('not_museum_admin');
    });

    it('allows active museum admin and super_admin', async () => {
      const adminRes = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats?from=2026-03-01&to=2026-03-01`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(adminRes.status).toBe(200);

      const superRes = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats?from=2026-03-01&to=2026-03-01`)
        .set('Authorization', `Bearer ${superAdminToken}`);
      expect(superRes.status).toBe(200);
    });
  });

  describe('Validation', () => {
    it('returns 400 validation_error for invalid museumId param', async () => {
      const res = await request(app)
        .get('/api/v1/admin/museums/not-a-uuid/stats')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    });

    it('returns 400 validation_error for invalid calendar dates', async () => {
      const res = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats?from=2026-02-30&to=2026-03-01`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    });

    it('returns 400 invalid_date_range when from > to', async () => {
      const res = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats?from=2026-03-10&to=2026-03-01`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_date_range');
    });

    it('returns 400 validation_error for invalid to date format', async () => {
      const res = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats?from=2026-03-01&to=2026/03/05`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    });
  });

  describe('Date Windows, Timezone Boundaries & Aggregation', () => {
    it('uses default 30-day VN window when from and to are omitted', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      // 2026-03-15T18:00:00Z = 2026-03-16T01:00:00+07:00 -> VN today = 2026-03-16
      vi.setSystemTime(new Date('2026-03-15T18:00:00.000Z'));

      const res = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        museum_id: validMuseumId,
        from: '2026-02-15',
        to: '2026-03-16',
        timezone: 'Asia/Ho_Chi_Minh',
        currency: 'VND',
        summary: {
          tickets_sold: 0,
          ticket_orders_paid: 0,
          ticket_revenue: '0.00',
          shop_orders_paid: 0,
          shop_revenue: '0.00',
          pending_shop_orders: 0,
        },
        daily: [],
      });
    });

    it('defaults from to 29 days before to when only to is provided, and defaults to to VN today when only from is provided', async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date('2026-06-10T10:00:00.000Z'));

      const toOnlyRes = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats?to=2026-05-30`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(toOnlyRes.status).toBe(200);
      expect(toOnlyRes.body.data.from).toBe('2026-05-01');
      expect(toOnlyRes.body.data.to).toBe('2026-05-30');
      expect(toOnlyRes.body.data.daily).toEqual([]);

      const fromOnlyRes = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats?from=2026-06-01`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(fromOnlyRes.status).toBe(200);
      expect(fromOnlyRes.body.data.from).toBe('2026-06-01');
      expect(fromOnlyRes.body.data.to).toBe('2026-06-10');
    });

    it('handles boundary years 0000 and 9999-12-31 without 500 RangeError', async () => {
      const earlyRes = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats?to=0000-01-10`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(earlyRes.status).toBe(200);
      expect(earlyRes.body.data.from).toBe('0000-01-01');
      expect(earlyRes.body.data.to).toBe('0000-01-10');
      expect(earlyRes.body.data.daily).toEqual([]);

      const lateRes = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats?from=9999-12-30&to=9999-12-31`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(lateRes.status).toBe(200);
      expect(lateRes.body.data.from).toBe('9999-12-30');
      expect(lateRes.body.data.to).toBe('9999-12-31');
      expect(lateRes.body.data.daily).toEqual([]);
    });

    it('enforces half-open VN boundaries [gte startUtc, lt endExclusiveUtc) across midnight UTC+7', async () => {
      mockState.ticketOrders.push(
        {
          id: 'to-before-from',
          museumId: validMuseumId,
          paymentStatus: 'paid',
          totalAmount: '50000.00',
          // 2026-02-28 23:59:59.999 +07:00 -> must be excluded by gte(startUtc)
          createdAt: new Date('2026-02-28T16:59:59.999Z'),
        },
        {
          id: 'to-day1-start',
          museumId: validMuseumId,
          paymentStatus: 'paid',
          totalAmount: '40000.00',
          // 2026-03-01 00:00:00.000 +07:00 -> must be included at gte(startUtc)
          createdAt: new Date('2026-02-28T17:00:00.000Z'),
        },
        {
          id: 'to-day1-end',
          museumId: validMuseumId,
          paymentStatus: 'paid',
          totalAmount: '120000.00',
          // 2026-03-01 23:59:59.999 +07:00
          createdAt: new Date('2026-03-01T16:59:59.999Z'),
        },
        {
          id: 'to-day2-start',
          museumId: validMuseumId,
          paymentStatus: 'paid',
          totalAmount: '80000.00',
          // 2026-03-02 00:00:00.000 +07:00 -> must be excluded when to=2026-03-01 by lt(endExclusiveUtc)
          createdAt: new Date('2026-03-01T17:00:00.000Z'),
        }
      );
      mockState.ticketOrderItems.push(
        { id: 'toi-prev', ticketOrderId: 'to-before-from', quantity: 5 },
        { id: 'toi-start', ticketOrderId: 'to-day1-start', quantity: 1 },
        { id: 'toi-end', ticketOrderId: 'to-day1-end', quantity: 3 },
        { id: 'toi-next', ticketOrderId: 'to-day2-start', quantity: 2 }
      );
      mockState.shopOrders.push(
        {
          id: 'so-before-from',
          museumId: validMuseumId,
          status: 'completed',
          paymentStatus: 'paid',
          totalAmount: '90000.00',
          createdAt: new Date('2026-02-28T16:59:59.999Z'),
        },
        {
          id: 'so-day1-start',
          museumId: validMuseumId,
          status: 'confirmed',
          paymentStatus: 'paid',
          totalAmount: '50000.00',
          createdAt: new Date('2026-02-28T17:00:00.000Z'),
        },
        {
          id: 'so-day1-end',
          museumId: validMuseumId,
          status: 'confirmed',
          paymentStatus: 'paid',
          totalAmount: '250000.00',
          createdAt: new Date('2026-03-01T16:59:59.999Z'),
        },
        {
          id: 'so-day2-start',
          museumId: validMuseumId,
          status: 'completed',
          paymentStatus: 'paid',
          totalAmount: '110000.00',
          createdAt: new Date('2026-03-01T17:00:00.000Z'),
        }
      );

      const singleDayRes = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats?from=2026-03-01&to=2026-03-01`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(singleDayRes.status).toBe(200);
      expect(singleDayRes.body.data.hourly).toHaveLength(24);
      expect(singleDayRes.body.data.hourly[0]).toEqual({ hour: 0, tickets_sold: 1, ticket_revenue: '40000.00' });
      expect(singleDayRes.body.data.hourly[1]).toEqual({ hour: 1, tickets_sold: 0, ticket_revenue: '0.00' });
      expect(singleDayRes.body.data.hourly[23]).toEqual({ hour: 23, tickets_sold: 3, ticket_revenue: '120000.00' });
      expect(singleDayRes.body.data.summary).toEqual({
        tickets_sold: 4,
        ticket_orders_paid: 2,
        ticket_revenue: '160000.00',
        shop_orders_paid: 2,
        shop_revenue: '300000.00',
        pending_shop_orders: 2,
      });

      // Verify exact [startUtc, endExclusiveUtc) Date bounds passed to Drizzle gte/lt filters
      expect(mockState.capturedDateBounds).toEqual([
        {
          table: 'ticket_orders',
          gte: new Date('2026-02-28T17:00:00.000Z'),
          lt: new Date('2026-03-01T17:00:00.000Z'),
        },
        {
          table: 'shop_orders',
          gte: new Date('2026-02-28T17:00:00.000Z'),
          lt: new Date('2026-03-01T17:00:00.000Z'),
        },
      ]);

      const twoDayRes = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats?from=2026-03-01&to=2026-03-02`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(twoDayRes.status).toBe(200);
      expect(twoDayRes.body.data.daily).toEqual([
        {
          date: '2026-03-01',
          tickets_sold: 4,
          ticket_orders: 2,
          ticket_revenue: '160000.00',
          shop_orders: 2,
          shop_revenue: '300000.00',
        },
        {
          date: '2026-03-02',
          tickets_sold: 2,
          ticket_orders: 1,
          ticket_revenue: '80000.00',
          shop_orders: 1,
          shop_revenue: '110000.00',
        },
      ]);
    });

    it('filters payment_status=paid, excludes cancelled orders, isolates museums, sums large VND amounts, and counts pending_shop_orders', async () => {
      mockState.ticketOrders.push(
        {
          id: 'to-paid-1',
          museumId: validMuseumId,
          status: 'confirmed',
          paymentStatus: 'paid',
          totalAmount: '9000000000.50',
          createdAt: new Date('2026-04-05T05:00:00.000Z'),
        },
        {
          id: 'to-paid-2',
          museumId: validMuseumId,
          status: 'used',
          paymentStatus: 'paid',
          totalAmount: '150000.25',
          createdAt: new Date('2026-04-05T06:00:00.000Z'),
        },
        {
          id: 'to-paid-cancelled',
          museumId: validMuseumId,
          status: 'cancelled',
          paymentStatus: 'paid',
          totalAmount: '300000.00',
          createdAt: new Date('2026-04-05T06:30:00.000Z'),
        },
        {
          id: 'to-unpaid',
          museumId: validMuseumId,
          status: 'pending',
          paymentStatus: 'unpaid',
          totalAmount: '999999.00',
          createdAt: new Date('2026-04-05T07:00:00.000Z'),
        },
        {
          id: 'to-refunded',
          museumId: validMuseumId,
          status: 'cancelled',
          paymentStatus: 'refunded',
          totalAmount: '500000.00',
          createdAt: new Date('2026-04-05T08:00:00.000Z'),
        },
        {
          id: 'to-other-museum',
          museumId: otherMuseumId,
          status: 'confirmed',
          paymentStatus: 'paid',
          totalAmount: '777777.00',
          createdAt: new Date('2026-04-05T08:00:00.000Z'),
        }
      );

      mockState.ticketOrderItems.push(
        { id: 'item-1', ticketOrderId: 'to-paid-1', quantity: 2 },
        { id: 'item-2', ticketOrderId: 'to-paid-1', quantity: 4 },
        { id: 'item-3', ticketOrderId: 'to-paid-2', quantity: 1 },
        { id: 'item-cancelled', ticketOrderId: 'to-paid-cancelled', quantity: 3 },
        { id: 'item-4', ticketOrderId: 'to-unpaid', quantity: 10 },
        { id: 'item-5', ticketOrderId: 'to-other-museum', quantity: 20 }
      );

      mockState.shopOrders.push(
        {
          id: 'so-paid-confirmed',
          museumId: validMuseumId,
          status: 'confirmed',
          paymentStatus: 'paid',
          totalAmount: '450000.00',
          createdAt: new Date('2026-04-05T10:00:00.000Z'),
        },
        {
          id: 'so-paid-cancelled',
          museumId: validMuseumId,
          status: 'cancelled',
          paymentStatus: 'paid',
          totalAmount: '100000.00',
          createdAt: new Date('2026-04-05T11:00:00.000Z'),
        },
        {
          id: 'so-unpaid-confirmed-outside-range',
          museumId: validMuseumId,
          status: 'confirmed',
          paymentStatus: 'unpaid',
          totalAmount: '200000.00',
          createdAt: new Date('2026-03-01T10:00:00.000Z'),
        },
        {
          id: 'so-other-museum',
          museumId: otherMuseumId,
          status: 'confirmed',
          paymentStatus: 'paid',
          totalAmount: '888888.00',
          createdAt: new Date('2026-04-05T10:00:00.000Z'),
        }
      );

      const res = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats?from=2026-04-05&to=2026-04-06`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data.summary).toEqual({
        tickets_sold: 7,
        ticket_orders_paid: 2,
        ticket_revenue: '9000150000.75',
        shop_orders_paid: 1,
        shop_revenue: '450000.00',
        pending_shop_orders: 2,
      });
      expect(res.body.data.daily).toEqual([
        {
          date: '2026-04-05',
          tickets_sold: 7,
          ticket_orders: 2,
          ticket_revenue: '9000150000.75',
          shop_orders: 1,
          shop_revenue: '450000.00',
        },
      ]);
    });
  });

  describe('GET /api/v1/admin/museums/:museumId/stats/report', () => {
    it('enforces auth, RBAC, and museum existence', async () => {
      const anon = await request(app).get(
        `/api/v1/admin/museums/${validMuseumId}/stats/report`
      );
      expect(anon.status).toBe(401);

      const normal = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats/report`)
        .set('Authorization', `Bearer ${normalToken}`);
      expect(normal.status).toBe(403);
      expect(normal.body.error.code).toBe('not_museum_admin');

      const otherAdmin = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats/report`)
        .set('Authorization', `Bearer ${otherAdminToken}`);
      expect(otherAdmin.status).toBe(403);
      expect(otherAdmin.body.error.code).toBe('not_museum_admin');

      const revoked = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats/report`)
        .set('Authorization', `Bearer ${revokedAdminToken}`);
      expect(revoked.status).toBe(403);

      const missing = await request(app)
        .get(`/api/v1/admin/museums/${missingMuseumId}/stats/report`)
        .set('Authorization', `Bearer ${superAdminToken}`);
      expect(missing.status).toBe(404);

      const superRes = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats/report?from=2026-04-01&to=2026-04-01`)
        .set('Authorization', `Bearer ${superAdminToken}`);
      expect(superRes.status).toBe(200);
      expect(superRes.body.data.kind).toBe('ticket');
    });

    it('validates kind, pagination bounds, and date range', async () => {
      const badKind = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats/report?kind=invalid`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(badKind.status).toBe(400);
      expect(badKind.body.error.code).toBe('validation_error');

      const badLimit = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats/report?limit=101`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(badLimit.status).toBe(400);
      expect(badLimit.body.error.code).toBe('validation_error');

      const badOffset = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats/report?offset=2147483648`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(badOffset.status).toBe(400);
      expect(badOffset.body.error.code).toBe('validation_error');

      const badRange = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats/report?from=2026-05-10&to=2026-05-01`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(badRange.status).toBe(400);
      expect(badRange.body.error.code).toBe('invalid_date_range');
    });

    it('returns ticket report breakdown, daily totals, pagination, and 0.00 when empty', async () => {
      const emptyRes = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats/report?from=2026-06-01&to=2026-06-02`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(emptyRes.status).toBe(200);
      expect(emptyRes.body.data).toEqual({
        kind: 'ticket',
        from: '2026-06-01',
        to: '2026-06-02',
        timezone: 'Asia/Ho_Chi_Minh',
        limit: 24,
        offset: 0,
        total: 0,
        tickets_sold: 0,
        revenue: '0.00',
        daily: [],
        by_type: [],
        rows: [],
      });

      const adultType = { id: 'tt-adult', name: 'Adult' };
      const childType = { id: 'tt-child', name: 'Child' };
      mockState.ticketTypes.set(adultType.id, adultType);
      mockState.ticketTypes.set(childType.id, childType);

      mockState.ticketOrders.push(
        {
          id: 'to-1',
          museumId: validMuseumId,
          status: 'confirmed',
          paymentStatus: 'paid',
          totalAmount: '250000.00',
          createdAt: new Date('2026-06-01T03:00:00.000Z'), // 10:00 VN
        },
        {
          id: 'to-2',
          museumId: validMuseumId,
          status: 'used',
          paymentStatus: 'paid',
          totalAmount: '100000.00',
          createdAt: new Date('2026-06-01T17:00:00.000Z'), // 2026-06-02 00:00 VN
        },
        {
          id: 'to-cancelled',
          museumId: validMuseumId,
          status: 'cancelled',
          paymentStatus: 'paid',
          totalAmount: '400000.00',
          createdAt: new Date('2026-06-01T05:00:00.000Z'),
        },
        {
          id: 'to-unpaid',
          museumId: validMuseumId,
          status: 'pending',
          paymentStatus: 'unpaid',
          totalAmount: '999000.00',
          createdAt: new Date('2026-06-01T04:00:00.000Z'),
        },
        {
          id: 'to-other',
          museumId: otherMuseumId,
          status: 'confirmed',
          paymentStatus: 'paid',
          totalAmount: '500000.00',
          createdAt: new Date('2026-06-01T04:00:00.000Z'),
        }
      );

      mockState.ticketOrderItems.push(
        { id: 'toi-1', ticketOrderId: 'to-1', ticketTypeId: adultType.id, quantity: 2, lineTotal: '200000.00' },
        { id: 'toi-2', ticketOrderId: 'to-1', ticketTypeId: childType.id, quantity: 1, lineTotal: '50000.00' },
        { id: 'toi-3', ticketOrderId: 'to-2', ticketTypeId: adultType.id, quantity: 1, lineTotal: '100000.00' },
        { id: 'toi-cancelled', ticketOrderId: 'to-cancelled', ticketTypeId: adultType.id, quantity: 4, lineTotal: '400000.00' },
        { id: 'toi-unpaid', ticketOrderId: 'to-unpaid', ticketTypeId: adultType.id, quantity: 9, lineTotal: '999000.00' },
        { id: 'toi-other', ticketOrderId: 'to-other', ticketTypeId: adultType.id, quantity: 5, lineTotal: '500000.00' }
      );

      const res = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats/report?kind=ticket&from=2026-06-01&to=2026-06-02&limit=2&offset=1`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        kind: 'ticket',
        from: '2026-06-01',
        to: '2026-06-02',
        timezone: 'Asia/Ho_Chi_Minh',
        limit: 2,
        offset: 1,
        total: 3,
        tickets_sold: 4,
        revenue: '350000.00',
        daily: [
          { date: '2026-06-01', revenue: '250000.00' },
          { date: '2026-06-02', revenue: '100000.00' },
        ],
        by_type: [
          { id: 'tt-adult', name: 'Adult', quantity: 3, lines: 2 },
          { id: 'tt-child', name: 'Child', quantity: 1, lines: 1 },
        ],
      });
      expect(res.body.data.rows).toHaveLength(2);
      expect(res.body.data.rows.map((r: any) => r.id)).toEqual(['toi-2', 'toi-1']);
    });

    it('returns delivered shop report by completed_at, counts missing_delivery_date, and returns 0.00 when empty', async () => {
      const emptyRes = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats/report?kind=shop&from=2026-07-01&to=2026-07-02`)
        .set('Authorization', `Bearer ${adminToken}`);
      expect(emptyRes.status).toBe(200);
      expect(emptyRes.body.data).toEqual({
        kind: 'shop',
        from: '2026-07-01',
        to: '2026-07-02',
        timezone: 'Asia/Ho_Chi_Minh',
        limit: 24,
        offset: 0,
        total: 0,
        revenue: '0.00',
        missing_delivery_date: 0,
        daily: [],
        rows: [],
      });

      mockState.shopOrders.push(
        {
          id: 'so-1',
          museumId: validMuseumId,
          status: 'completed',
          paymentStatus: 'paid',
          subtotal: '120000.00',
          shippingFee: '30000.00',
          totalAmount: '150000.00',
          createdAt: new Date('2026-06-28T05:00:00.000Z'),
          completedAt: new Date('2026-07-01T16:59:59.999Z'), // 2026-07-01 23:59:59 VN
        },
        {
          id: 'so-2',
          museumId: validMuseumId,
          status: 'completed',
          paymentStatus: 'paid',
          subtotal: '80000.00',
          shippingFee: '30000.00',
          totalAmount: '110000.00',
          createdAt: new Date('2026-06-29T05:00:00.000Z'),
          completedAt: new Date('2026-07-01T17:00:00.000Z'), // 2026-07-02 00:00:00 VN
        },
        {
          id: 'so-legacy-null',
          museumId: validMuseumId,
          status: 'completed',
          paymentStatus: 'paid',
          subtotal: '50000.00',
          shippingFee: '30000.00',
          totalAmount: '80000.00',
          createdAt: new Date('2026-05-01T05:00:00.000Z'),
          completedAt: null,
        },
        {
          id: 'so-shipped-not-completed',
          museumId: validMuseumId,
          status: 'shipped',
          paymentStatus: 'paid',
          subtotal: '99000.00',
          shippingFee: '30000.00',
          totalAmount: '129000.00',
          createdAt: new Date('2026-07-01T05:00:00.000Z'),
          completedAt: new Date('2026-07-01T08:00:00.000Z'),
        },
        {
          id: 'so-other-museum',
          museumId: otherMuseumId,
          status: 'completed',
          paymentStatus: 'paid',
          subtotal: '400000.00',
          shippingFee: '30000.00',
          totalAmount: '430000.00',
          createdAt: new Date('2026-07-01T05:00:00.000Z'),
          completedAt: new Date('2026-07-01T08:00:00.000Z'),
        }
      );

      const res = await request(app)
        .get(`/api/v1/admin/museums/${validMuseumId}/stats/report?kind=shop&from=2026-07-01&to=2026-07-02&limit=1&offset=0`)
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        kind: 'shop',
        from: '2026-07-01',
        to: '2026-07-02',
        timezone: 'Asia/Ho_Chi_Minh',
        limit: 1,
        offset: 0,
        total: 2,
        revenue: '200000.00',
        missing_delivery_date: 1,
        daily: [
          { date: '2026-07-01', revenue: '120000.00' },
          { date: '2026-07-02', revenue: '80000.00' },
        ],
      });
      expect(res.body.data.rows).toEqual([
        {
          id: 'so-2',
          completed_at: '2026-07-01T17:00:00.000Z',
          subtotal: '80000.00',
          shipping_fee: '30000.00',
        },
      ]);
    });
  });
});
