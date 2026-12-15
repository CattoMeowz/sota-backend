import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableName } from 'drizzle-orm';
import { createApp } from '../../src/app';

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

interface OrderBaseRecord {
  id: string;
  museumId: string;
  paymentStatus: 'unpaid' | 'paid' | 'failed' | 'refunded';
  totalAmount: string;
  createdAt: Date;
}

interface TicketOrderItemRecord {
  id: string;
  ticketOrderId: string;
  quantity: number;
}

interface ShopOrderRecord extends OrderBaseRecord {
  status: 'confirmed' | 'cancelled';
}

const { mockGetUser, mockState, mockDb } = vi.hoisted(() => {
  const mockGetUser = vi.fn();

  const mockState = {
    users: new Map<string, UserProfile>(),
    userRoles: new Map<string, Set<string>>(),
    memberships: [] as MembershipRecord[],
    museums: new Map<string, MuseumRecord>(),
    ticketOrders: [] as OrderBaseRecord[],
    ticketOrderItems: [] as TicketOrderItemRecord[],
    shopOrders: [] as ShopOrderRecord[],
  };

  interface FilterConditions {
    eq: Record<string, unknown>;
    in: Record<string, unknown[]>;
    gte: Record<string, unknown>;
    lt: Record<string, unknown>;
  }

  function extractFilters(
    node: unknown,
    out: FilterConditions = { eq: {}, in: {}, gte: {}, lt: {} }
  ): FilterConditions {
    const chunks = (node as { queryChunks?: unknown[] } | null)?.queryChunks;
    if (!Array.isArray(chunks)) return out;

    let currentCol: string | null = null;
    let op: 'eq' | 'in' | 'gte' | 'lt' | null = null;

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
          .join('');
        if (text.includes('>=')) op = 'gte';
        else if (text.includes('<')) op = 'lt';
        else if (text.includes('=')) op = 'eq';
        else if (text.includes('in')) op = 'in';
      } else if (Array.isArray(candidate) && op === 'in' && currentCol) {
        out.in[currentCol] = candidate.map((p: any) => p?.value ?? p);
        currentCol = null;
        op = null;
      } else if ('encoder' in candidate && currentCol) {
        if (op === 'gte') out.gte[currentCol] = candidate.value;
        else if (op === 'lt') out.lt[currentCol] = candidate.value;
        else out.eq[currentCol] = candidate.value;
        currentCol = null;
        op = null;
      }
    }
    return out;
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
    const gteMs = toMillis(filters.gte.created_at ?? filters.gte.createdAt);
    const ltMs = toMillis(filters.lt.created_at ?? filters.lt.createdAt);

    return rows.filter((o) => {
      if (mid && o.museumId !== mid) return false;
      if (payStatus && o.paymentStatus !== payStatus) return false;
      if (gteMs !== null && o.createdAt.getTime() < gteMs) return false;
      if (ltMs !== null && o.createdAt.getTime() >= ltMs) return false;
      return true;
    });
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
      return filterOrders(mockState.ticketOrders, filters).map((o) => ({
        id: o.id,
        totalAmount: o.totalAmount,
        createdAt: o.createdAt,
      }));
    }

    if (tableName === 'ticket_order_items') {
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
      let list = filterOrders(mockState.shopOrders, filters);
      if (filters.eq.status) {
        list = list.filter((o) => o.status === filters.eq.status);
      }
      if (fields && typeof fields === 'object' && 'total' in fields) {
        return [{ total: list.length }];
      }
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
    const chain: any = {
      where: vi.fn((newCond: any) => createQueryChain(table, newCond, fields)),
      limit: vi.fn((n: number) => {
        currentLimit = n;
        return chain;
      }),
      then: (resolve: any, reject?: any) => {
        const rows = handleSelectRows(table, cond, fields).slice(0, currentLimit);
        return Promise.resolve(rows).then(resolve, reject);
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
    mockState.ticketOrders = [];
    mockState.ticketOrderItems = [];
    mockState.shopOrders = [];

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
});
