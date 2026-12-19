import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableName } from 'drizzle-orm';
import type { AppRole } from '../../src/lib/auth';

type MuseumStatus = 'draft' | 'published' | 'archived';

interface MuseumRecord {
  id: string;
  name: string;
  slug: string;
  status: MuseumStatus;
}

interface RatingRecord {
  id: string;
  museumId: string;
  userId: string;
  rating: number;
  createdAt: Date;
  updatedAt: Date;
}

interface MembershipRecord {
  museumId: string;
  userId: string;
  status: 'active' | 'suspended' | 'revoked';
}

interface OrderByClause {
  column: string;
  direction: 'asc' | 'desc';
}

const { mockGetUser, mockState, mockDb } = vi.hoisted(() => {
  const mockGetUser = vi.fn();

  const mockState = {
    users: new Set<string>(),
    userRoles: new Map<string, Set<AppRole>>(),
    memberships: [] as MembershipRecord[],
    museums: [] as MuseumRecord[],
    ratings: [] as RatingRecord[],
  };

  function resolveTableName(table: any): string {
    if (!table || typeof table !== 'object') return '';
    const drizzleName = table[Symbol.for('drizzle:Name')];
    if (typeof drizzleName === 'string') return drizzleName;
    try {
      return getTableName(table);
    } catch {
      return '';
    }
  }

  interface QualifiedFilter {
    table: string;
    col: string;
    op: 'eq' | 'in';
    value: unknown;
  }

  function extractFilters(node: unknown, out: QualifiedFilter[] = []): QualifiedFilter[] {
    if (!node || typeof node !== 'object') return out;
    const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
    if (!Array.isArray(chunks)) return out;

    let currentTable = '';
    let currentCol: string | null = null;
    let isIn = false;

    for (const chunk of chunks) {
      if (!chunk || typeof chunk !== 'object') continue;
      const candidate = chunk as any;
      if (Array.isArray(candidate.queryChunks)) {
        extractFilters(candidate, out);
      } else if (typeof candidate.name === 'string' && candidate.table) {
        currentCol = candidate.name;
        currentTable = resolveTableName(candidate.table);
        isIn = false;
      } else if (
        Array.isArray(candidate.value) &&
        candidate.value.some((v: unknown) => typeof v === 'string' && v.toLowerCase().includes('in'))
      ) {
        isIn = true;
      } else if (Array.isArray(candidate) && isIn && currentCol) {
        out.push({
          table: currentTable,
          col: currentCol,
          op: 'in',
          value: candidate.map((p: any) => p?.value ?? p),
        });
        currentCol = null;
        isIn = false;
      } else if ('encoder' in candidate && currentCol) {
        out.push({
          table: currentTable,
          col: currentCol,
          op: 'eq',
          value: candidate.value,
        });
        currentCol = null;
      }
    }

    return out;
  }

  function extractOrderBy(clauses: unknown[]): OrderByClause[] {
    const result: OrderByClause[] = [];
    for (const clause of clauses) {
      if (!clause || typeof clause !== 'object') continue;
      const chunks = (clause as { queryChunks?: unknown[] }).queryChunks;
      if (!Array.isArray(chunks)) continue;

      let colName: string | null = null;
      let direction: 'asc' | 'desc' = 'asc';

      for (const chunk of chunks) {
        if (!chunk || typeof chunk !== 'object') continue;
        const c = chunk as { name?: string; value?: unknown };
        if (typeof c.name === 'string') {
          colName = c.name;
        } else if (
          Array.isArray(c.value) &&
          c.value.some((v) => typeof v === 'string' && v.toLowerCase().includes('desc'))
        ) {
          direction = 'desc';
        } else if (
          Array.isArray(c.value) &&
          c.value.some((v) => typeof v === 'string' && v.toLowerCase().includes('asc'))
        ) {
          direction = 'asc';
        }
      }

      if (colName) {
        result.push({ column: colName, direction });
      }
    }
    return result;
  }

  function toRatingDto(row: RatingRecord) {
    return {
      id: row.id,
      museum_id: row.museumId,
      user_id: row.userId,
      rating: row.rating,
      created_at: row.createdAt,
      updated_at: row.updatedAt,
    };
  }

  const mockDb = {
    transaction: vi.fn(async (fn: (tx: any) => Promise<any>) => {
      return fn({
        insert: vi.fn((_table: unknown) => ({
          values: vi.fn((val: any) => ({
            onConflictDoNothing: vi.fn(async () => {
              if (val.id) mockState.users.add(val.id);
              if (val.userId && val.role) {
                const roles = mockState.userRoles.get(val.userId) ?? new Set<AppRole>();
                roles.add(val.role);
                mockState.userRoles.set(val.userId, roles);
              }
            }),
          })),
        })),
      });
    }),
    select: vi.fn((fields: Record<string, unknown>) => {
      const createChain = (
        tableName: string,
        opts: {
          joinedMuseums: boolean;
          filters: QualifiedFilter[];
          orderBy: OrderByClause[];
          limit: number;
          offset: number;
          groupBy: string | null;
        }
      ) => {
        const execute = () => {
          if (tableName === 'museums') {
            let rows = [...mockState.museums];
            for (const f of opts.filters) {
              if (f.col === 'id' && f.op === 'eq') rows = rows.filter((m) => m.id === f.value);
              if (f.col === 'status' && f.op === 'eq') rows = rows.filter((m) => m.status === f.value);
            }
            return rows.slice(opts.offset, opts.offset + opts.limit);
          }

          if (tableName === 'museum_ratings') {
            let rows = mockState.ratings.map((r) => {
              const museum = mockState.museums.find((m) => m.id === r.museumId);
              return {
                ...toRatingDto(r),
                _museumStatus: museum?.status,
                museum_name: museum?.name ?? '',
                museum_slug: museum?.slug ?? '',
                _hasMuseum: Boolean(museum),
              };
            });

            if (opts.joinedMuseums) {
              rows = rows.filter((r) => r._hasMuseum);
            }

            for (const f of opts.filters) {
              if (f.table === 'museums' && f.col === 'status' && f.op === 'eq') {
                rows = rows.filter((r) => r._museumStatus === f.value);
              } else if (f.col === 'museum_id' && f.op === 'eq') {
                rows = rows.filter((r) => r.museum_id === f.value);
              } else if (f.col === 'museum_id' && f.op === 'in') {
                rows = rows.filter((r) => (f.value as unknown[]).includes(r.museum_id));
              } else if (f.col === 'user_id' && f.op === 'eq') {
                rows = rows.filter((r) => r.user_id === f.value);
              }
            }

            if (opts.groupBy === 'rating') {
              const counts = new Map<number, number>();
              for (const row of rows) {
                counts.set(row.rating, (counts.get(row.rating) ?? 0) + 1);
              }
              return Array.from(counts.entries()).map(([rating, cnt]) => ({
                rating,
                count: cnt,
              }));
            }

            if (opts.groupBy === 'museum_id') {
              const grouped = new Map<
                string,
                { museum_id: string; rating_count: number; rating_sum: number }
              >();
              for (const row of rows) {
                const cur = grouped.get(row.museum_id) ?? {
                  museum_id: row.museum_id,
                  rating_count: 0,
                  rating_sum: 0,
                };
                cur.rating_count += 1;
                cur.rating_sum += row.rating;
                grouped.set(row.museum_id, cur);
              }
              return Array.from(grouped.values());
            }

            if ('total' in fields) {
              return [{ total: rows.length }];
            }

            if (opts.orderBy.length > 0) {
              rows.sort((a: any, b: any) => {
                for (const clause of opts.orderBy) {
                  const aVal = a[clause.column];
                  const bVal = b[clause.column];
                  if (aVal === bVal) continue;
                  if (aVal instanceof Date && bVal instanceof Date) {
                    const diff = aVal.getTime() - bVal.getTime();
                    if (diff !== 0) return clause.direction === 'desc' ? -diff : diff;
                    continue;
                  }
                  if (aVal < bVal) return clause.direction === 'desc' ? 1 : -1;
                  if (aVal > bVal) return clause.direction === 'desc' ? -1 : 1;
                }
                return 0;
              });
            }

            return rows
              .slice(opts.offset, opts.offset + opts.limit)
              .map(({ _museumStatus, _hasMuseum, ...rest }) => rest);
          }

          return [];
        };

        const promise = Promise.resolve().then(execute);
        return Object.assign(promise, {
          innerJoin: vi.fn((joinTable: any, _on: unknown) => {
            const joinName = resolveTableName(joinTable);
            return createChain(tableName, {
              ...opts,
              joinedMuseums: opts.joinedMuseums || joinName === 'museums',
            });
          }),
          where: vi.fn((cond: unknown) =>
            createChain(tableName, { ...opts, filters: extractFilters(cond) })
          ),
          orderBy: vi.fn((...clauses: unknown[]) =>
            createChain(tableName, { ...opts, orderBy: extractOrderBy(clauses) })
          ),
          limit: vi.fn((n: number) => createChain(tableName, { ...opts, limit: n })),
          offset: vi.fn((o: number) => createChain(tableName, { ...opts, offset: o })),
          groupBy: vi.fn((col: any) =>
            createChain(tableName, {
              ...opts,
              groupBy: typeof col?.name === 'string' ? col.name : null,
            })
          ),
        });
      };

      return {
        from: vi.fn((table: any) =>
          createChain(resolveTableName(table), {
            joinedMuseums: false,
            filters: [],
            orderBy: [],
            limit: Infinity,
            offset: 0,
            groupBy: null,
          })
        ),
      };
    }),
    insert: vi.fn((table: any) => {
      const tableName = resolveTableName(table);
      return {
        values: vi.fn((val: any) => ({
          onConflictDoUpdate: vi.fn((cfg: { set: Record<string, unknown> }) => ({
            returning: vi.fn(async () => {
              if (tableName !== 'museum_ratings') return [];
              const existing = mockState.ratings.find(
                (r) => r.museumId === val.museumId && r.userId === val.userId
              );
              if (existing) {
                if (typeof cfg.set.rating === 'number') existing.rating = cfg.set.rating;
                if (cfg.set.updatedAt instanceof Date) existing.updatedAt = cfg.set.updatedAt;
                return [toRatingDto(existing)];
              }
              const now = new Date();
              const created: RatingRecord = {
                id: val.id ?? randomUUID(),
                museumId: val.museumId,
                userId: val.userId,
                rating: val.rating,
                createdAt: val.createdAt ?? now,
                updatedAt: val.updatedAt ?? now,
              };
              mockState.ratings.push(created);
              return [toRatingDto(created)];
            }),
          })),
        })),
      };
    }),
    delete: vi.fn((table: any) => {
      const tableName = resolveTableName(table);
      return {
        where: vi.fn((cond: unknown) => {
          const filters = extractFilters(cond);
          return {
            returning: vi.fn(async () => {
              if (tableName !== 'museum_ratings') return [];
              const museumId = filters.find((f) => f.col === 'museum_id')?.value;
              const userId = filters.find((f) => f.col === 'user_id')?.value;
              const idx = mockState.ratings.findIndex(
                (r) => r.museumId === museumId && r.userId === userId
              );
              if (idx === -1) return [];
              const [removed] = mockState.ratings.splice(idx, 1);
              return [{ id: removed.id }];
            }),
          };
        }),
      };
    }),
  };

  return { mockGetUser, mockState, mockDb };
});

vi.mock('../../src/db', () => ({
  db: mockDb,
}));

vi.mock('../../src/config/supabase', () => ({
  getSupabaseClient: () => ({
    auth: {
      getUser: mockGetUser,
    },
  }),
}));

import { createApp } from '../../src/app';

const app = createApp();

describe('Museum Ratings Routes (/api/v1)', () => {
  const museumPubId = '11111111-1111-4111-8111-111111111111';
  const museumPub2Id = '22222222-2222-4222-8222-222222222222';
  const museumDraftId = '33333333-3333-4333-8333-333333333333';
  const museumArchivedId = '44444444-4444-4444-8444-444444444444';
  const missingMuseumId = '99999999-9999-4999-8999-999999999999';

  const normalUserId = 'aaaa1111-1111-4111-8111-111111111111';
  const otherUserId = 'aaaa2222-2222-4222-8222-222222222222';
  const adminUserId = 'aaaa3333-3333-4333-8333-333333333333';
  const superAdminId = 'aaaa4444-4444-4444-8444-444444444444';

  function authAs(userId: string, roles: AppRole[] = ['normal_user']) {
    mockGetUser.mockResolvedValueOnce({
      data: { user: { id: userId, email: `${userId.slice(0, 8)}@test.local` } },
      error: null,
    });
    mockState.users.add(userId);
    mockState.userRoles.set(userId, new Set(roles));
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetUser.mockReset();
    mockState.users.clear();
    mockState.userRoles.clear();
    mockState.memberships = [];
    mockState.museums = [
      { id: museumPubId, name: 'Natural History', slug: 'natural-history', status: 'published' },
      { id: museumPub2Id, name: 'Air and Space', slug: 'air-and-space', status: 'published' },
      { id: museumDraftId, name: 'Draft Museum', slug: 'draft-museum', status: 'draft' },
      { id: museumArchivedId, name: 'Archived Museum', slug: 'archived-museum', status: 'archived' },
    ];
    mockState.ratings = [];
  });

  describe('GET /api/v1/museums/:museumId/rating-summary', () => {
    it('returns empty 0-rating summary publicly for a published museum with no ratings', async () => {
      const res = await request(app).get(`/api/v1/museums/${museumPubId}/rating-summary`);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        data: {
          museum_id: museumPubId,
          average_rating: null,
          rating_count: 0,
          rating_breakdown: { '1': 0, '2': 0, '3': 0, '4': 0, '5': 0 },
        },
      });
    });

    it('computes accurate 2-decimal rounded average and star breakdown scoped to the museum', async () => {
      const now = new Date('2026-06-01T10:00:00Z');
      mockState.ratings.push(
        { id: randomUUID(), museumId: museumPubId, userId: normalUserId, rating: 5, createdAt: now, updatedAt: now },
        { id: randomUUID(), museumId: museumPubId, userId: otherUserId, rating: 4, createdAt: now, updatedAt: now },
        { id: randomUUID(), museumId: museumPubId, userId: adminUserId, rating: 4, createdAt: now, updatedAt: now },
        { id: randomUUID(), museumId: museumPub2Id, userId: superAdminId, rating: 1, createdAt: now, updatedAt: now }
      );

      const res = await request(app).get(`/api/v1/museums/${museumPubId}/rating-summary`);

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({
        museum_id: museumPubId,
        average_rating: 4.33,
        rating_count: 3,
        rating_breakdown: { '1': 0, '2': 0, '3': 0, '4': 2, '5': 1 },
      });
    });

    it('returns 404 not_found for draft, archived, and non-existent museums', async () => {
      for (const id of [museumDraftId, museumArchivedId, missingMuseumId]) {
        const res = await request(app).get(`/api/v1/museums/${id}/rating-summary`);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('not_found');
      }
    });

    it('returns 400 validation_error for invalid museumId UUID', async () => {
      const res = await request(app).get('/api/v1/museums/not-a-uuid/rating-summary');
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    });
  });

  describe('PUT /api/v1/museums/:museumId/rating', () => {
    it('returns 401 unauthorized for anonymous caller', async () => {
      const res = await request(app)
        .put(`/api/v1/museums/${museumPubId}/rating`)
        .send({ rating: 5 });

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('unauthorized');
    });

    it('creates a rating and idempotently updates it on repeat PUT across normal_user, admin_user, and super_admin', async () => {
      authAs(normalUserId, ['normal_user']);
      const createRes = await request(app)
        .put(`/api/v1/museums/${museumPubId}/rating`)
        .set('Authorization', 'Bearer token-normal')
        .send({ rating: 4 });

      expect(createRes.status).toBe(200);
      expect(createRes.body.data).toMatchObject({
        museum_id: museumPubId,
        user_id: normalUserId,
        rating: 4,
      });
      const createdId = createRes.body.data.id;

      authAs(normalUserId, ['normal_user']);
      const updateRes = await request(app)
        .put(`/api/v1/museums/${museumPubId}/rating`)
        .set('Authorization', 'Bearer token-normal')
        .send({ rating: 5 });

      expect(updateRes.status).toBe(200);
      expect(updateRes.body.data.id).toBe(createdId);
      expect(updateRes.body.data.rating).toBe(5);
      expect(mockState.ratings).toHaveLength(1);

      authAs(adminUserId, ['normal_user', 'admin_user']);
      const adminRes = await request(app)
        .put(`/api/v1/museums/${museumPubId}/rating`)
        .set('Authorization', 'Bearer token-admin')
        .send({ rating: 3 });
      expect(adminRes.status).toBe(200);

      authAs(superAdminId, ['normal_user', 'super_admin']);
      const superRes = await request(app)
        .put(`/api/v1/museums/${museumPubId}/rating`)
        .set('Authorization', 'Bearer token-super')
        .send({ rating: 4 });
      expect(superRes.status).toBe(200);

      const summaryRes = await request(app).get(`/api/v1/museums/${museumPubId}/rating-summary`);
      expect(summaryRes.status).toBe(200);
      expect(summaryRes.body.data).toEqual({
        museum_id: museumPubId,
        average_rating: 4,
        rating_count: 3,
        rating_breakdown: { '1': 0, '2': 0, '3': 1, '4': 1, '5': 1 },
      });
    });

    it('returns 404 not_found when rating a draft, archived, or non-existent museum', async () => {
      for (const id of [museumDraftId, museumArchivedId, missingMuseumId]) {
        authAs(normalUserId);
        const res = await request(app)
          .put(`/api/v1/museums/${id}/rating`)
          .set('Authorization', 'Bearer token-normal')
          .send({ rating: 5 });

        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('not_found');
      }
    });

    it('returns 400 validation_error on out-of-range, non-integer, or extra body fields', async () => {
      for (const payload of [
        { rating: 0 },
        { rating: 6 },
        { rating: 4.5 },
        { rating: '5' },
        { rating: 5, user_id: otherUserId },
        {},
      ]) {
        authAs(normalUserId);
        const res = await request(app)
          .put(`/api/v1/museums/${museumPubId}/rating`)
          .set('Authorization', 'Bearer token-normal')
          .send(payload);

        expect(res.status).toBe(400);
        expect(res.body.error.code).toBe('validation_error');
      }
    });

    it('returns 400 invalid_json on malformed JSON body', async () => {
      authAs(normalUserId);
      const res = await request(app)
        .put(`/api/v1/museums/${museumPubId}/rating`)
        .set('Authorization', 'Bearer token-normal')
        .set('Content-Type', 'application/json')
        .send('{"rating":');

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('invalid_json');
    });
  });

  describe('DELETE /api/v1/museums/:museumId/rating', () => {
    it('returns 401 unauthorized for anonymous caller', async () => {
      const res = await request(app).delete(`/api/v1/museums/${museumPubId}/rating`);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('unauthorized');
    });

    it('deletes only the caller own rating and returns 200 { id, deleted: true }', async () => {
      const now = new Date('2026-06-01T10:00:00Z');
      const ownRatingId = 'bbbb1111-1111-4111-8111-111111111111';
      const otherRatingId = 'bbbb2222-2222-4222-8222-222222222222';
      mockState.ratings.push(
        { id: ownRatingId, museumId: museumPubId, userId: normalUserId, rating: 5, createdAt: now, updatedAt: now },
        { id: otherRatingId, museumId: museumPubId, userId: otherUserId, rating: 2, createdAt: now, updatedAt: now }
      );

      authAs(normalUserId);
      const delRes = await request(app)
        .delete(`/api/v1/museums/${museumPubId}/rating`)
        .set('Authorization', 'Bearer token-normal');

      expect(delRes.status).toBe(200);
      expect(delRes.body).toEqual({
        data: { id: ownRatingId, deleted: true },
      });
      expect(mockState.ratings.map((r) => r.id)).toEqual([otherRatingId]);

      const summaryRes = await request(app).get(`/api/v1/museums/${museumPubId}/rating-summary`);
      expect(summaryRes.body.data.average_rating).toBe(2);
      expect(summaryRes.body.data.rating_count).toBe(1);
    });

    it('returns 404 when caller has no rating or museum is draft/archived/missing', async () => {
      authAs(normalUserId);
      const noRatingRes = await request(app)
        .delete(`/api/v1/museums/${museumPubId}/rating`)
        .set('Authorization', 'Bearer token-normal');
      expect(noRatingRes.status).toBe(404);
      expect(noRatingRes.body.error.code).toBe('not_found');

      const now = new Date('2026-06-01T10:00:00Z');
      mockState.ratings.push(
        { id: randomUUID(), museumId: museumDraftId, userId: normalUserId, rating: 5, createdAt: now, updatedAt: now },
        { id: randomUUID(), museumId: museumArchivedId, userId: normalUserId, rating: 4, createdAt: now, updatedAt: now }
      );

      for (const id of [museumDraftId, museumArchivedId, missingMuseumId]) {
        authAs(normalUserId);
        const res = await request(app)
          .delete(`/api/v1/museums/${id}/rating`)
          .set('Authorization', 'Bearer token-normal');
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('not_found');
      }
    });
  });

  describe('GET /api/v1/me/ratings', () => {
    it('returns 401 unauthorized for anonymous caller', async () => {
      const res = await request(app).get('/api/v1/me/ratings');
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('unauthorized');
    });

    it('returns only caller own ratings for published museums ordered by updated_at DESC, supports ?museum_id and pagination', async () => {
      mockState.ratings.push(
        {
          id: 'cccc1111-1111-4111-8111-111111111111',
          museumId: museumPubId,
          userId: normalUserId,
          rating: 4,
          createdAt: new Date('2026-06-01T10:00:00Z'),
          updatedAt: new Date('2026-06-01T10:00:00Z'),
        },
        {
          id: 'cccc2222-2222-4222-8222-222222222222',
          museumId: museumPub2Id,
          userId: normalUserId,
          rating: 5,
          createdAt: new Date('2026-06-02T10:00:00Z'),
          updatedAt: new Date('2026-06-03T10:00:00Z'),
        },
        {
          id: 'cccc3333-3333-4333-8333-333333333333',
          museumId: museumDraftId,
          userId: normalUserId,
          rating: 3,
          createdAt: new Date('2026-06-04T10:00:00Z'),
          updatedAt: new Date('2026-06-04T10:00:00Z'),
        },
        {
          id: 'cccc4444-4444-4444-8444-444444444444',
          museumId: museumArchivedId,
          userId: normalUserId,
          rating: 2,
          createdAt: new Date('2026-06-05T10:00:00Z'),
          updatedAt: new Date('2026-06-05T10:00:00Z'),
        },
        {
          id: 'cccc5555-5555-4555-8555-555555555555',
          museumId: museumPubId,
          userId: otherUserId,
          rating: 1,
          createdAt: new Date('2026-06-06T10:00:00Z'),
          updatedAt: new Date('2026-06-06T10:00:00Z'),
        }
      );

      authAs(normalUserId);
      const listRes = await request(app)
        .get('/api/v1/me/ratings')
        .set('Authorization', 'Bearer token-normal');

      expect(listRes.status).toBe(200);
      expect(listRes.body.pagination).toEqual({ limit: 24, offset: 0, total: 2 });
      expect(listRes.body.data).toHaveLength(2);
      expect(listRes.body.data[0]).toMatchObject({
        museum_id: museumPub2Id,
        museum_name: 'Air and Space',
        museum_slug: 'air-and-space',
        rating: 5,
      });
      expect(listRes.body.data[1]).toMatchObject({
        museum_id: museumPubId,
        museum_name: 'Natural History',
        museum_slug: 'natural-history',
        rating: 4,
      });

      authAs(normalUserId);
      const filteredRes = await request(app)
        .get(`/api/v1/me/ratings?museum_id=${museumPubId}`)
        .set('Authorization', 'Bearer token-normal');

      expect(filteredRes.status).toBe(200);
      expect(filteredRes.body.pagination.total).toBe(1);
      expect(filteredRes.body.data).toHaveLength(1);
      expect(filteredRes.body.data[0].museum_id).toBe(museumPubId);

      authAs(normalUserId);
      const draftFilteredRes = await request(app)
        .get(`/api/v1/me/ratings?museum_id=${museumDraftId}`)
        .set('Authorization', 'Bearer token-normal');

      expect(draftFilteredRes.status).toBe(200);
      expect(draftFilteredRes.body.data).toEqual([]);
      expect(draftFilteredRes.body.pagination.total).toBe(0);

      authAs(normalUserId);
      const pagedRes = await request(app)
        .get('/api/v1/me/ratings?limit=1&offset=1')
        .set('Authorization', 'Bearer token-normal');
      expect(pagedRes.status).toBe(200);
      expect(pagedRes.body.pagination).toEqual({ limit: 1, offset: 1, total: 2 });
      expect(pagedRes.body.data).toHaveLength(1);
      expect(pagedRes.body.data[0].museum_id).toBe(museumPubId);
    });

    it('returns 400 validation_error on invalid ?museum_id or pagination', async () => {
      authAs(normalUserId);
      const res = await request(app)
        .get('/api/v1/me/ratings?museum_id=bad-uuid&limit=0')
        .set('Authorization', 'Bearer token-normal');

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('validation_error');
    });
  });
});
