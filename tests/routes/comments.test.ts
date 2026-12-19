import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getTableName } from 'drizzle-orm';
import type { AppRole } from '../../src/lib/auth';

type MuseumStatus = 'draft' | 'published' | 'archived';
type CommentStatus = 'visible' | 'hidden' | 'deleted';
type MembershipStatus = 'active' | 'suspended' | 'revoked';

interface UserRecord {
  id: string;
  displayName: string | null;
  phone: string | null;
}

interface MembershipRecord {
  museumId: string;
  userId: string;
  status: MembershipStatus;
}

interface MuseumRecord {
  id: string;
  name: string;
  slug: string;
  status: MuseumStatus;
}

interface CommentRecord {
  id: string;
  museumId: string;
  userId: string;
  parentId: string | null;
  rootId: string | null;
  depth: number;
  content: string | null;
  status: CommentStatus;
  editedAt: Date | null;
  deletedAt: Date | null;
  moderatedBy: string | null;
  moderatedAt: Date | null;
  moderationReason: string | null;
  createdAt: Date;
  updatedAt: Date;
}

interface OrderByClause {
  column: string;
  direction: 'asc' | 'desc';
}

const { mockGetUser, mockState, mockDb } = vi.hoisted(() => {
  const mockGetUser = vi.fn();

  const mockState = {
    users: new Map<string, UserRecord>(),
    userRoles: new Map<string, Set<AppRole>>(),
    memberships: [] as MembershipRecord[],
    museums: [] as MuseumRecord[],
    comments: [] as CommentRecord[],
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

  interface ParsedFilters {
    eq: Array<{ table: string; col: string; value: unknown }>;
    in: Array<{ table: string; col: string; values: unknown[] }>;
    isNull: Array<{ table: string; col: string }>;
    hasVisibleOrExistsDescendant: boolean;
  }

  function extractFilters(
    node: unknown,
    out: ParsedFilters = {
      eq: [],
      in: [],
      isNull: [],
      hasVisibleOrExistsDescendant: false,
    },
    inOrBranch = false
  ): ParsedFilters {
    if (!node || typeof node !== 'object') return out;
    const chunks = (node as { queryChunks?: unknown[] }).queryChunks;
    if (!Array.isArray(chunks)) return out;

    const rawText = chunks
      .flatMap((c: any) => (Array.isArray(c?.value) ? c.value : []))
      .filter((v: unknown) => typeof v === 'string')
      .join(' ')
      .toLowerCase();

    if (rawText.includes('exists')) {
      out.hasVisibleOrExistsDescendant = true;
      return out;
    }

    const isOrNode = rawText.includes(' or ');
    let currentTable = '';
    let currentCol: string | null = null;
    let isIn = false;

    for (const chunk of chunks) {
      if (!chunk || typeof chunk !== 'object') continue;
      const candidate = chunk as any;
      if (Array.isArray(candidate.queryChunks)) {
        extractFilters(candidate, out, inOrBranch || isOrNode);
      } else if (typeof candidate.name === 'string' && candidate.table) {
        currentCol = candidate.name;
        currentTable = resolveTableName(candidate.table);
        isIn = false;
      } else if (Array.isArray(candidate.value)) {
        const txt = candidate.value
          .filter((v: unknown) => typeof v === 'string')
          .join('')
          .toLowerCase();
        if (txt.includes('is null') && currentCol) {
          out.isNull.push({ table: currentTable, col: currentCol });
          currentCol = null;
        } else if (txt.includes('in')) {
          isIn = true;
        }
      } else if (Array.isArray(candidate) && isIn && currentCol) {
        if (!inOrBranch && !isOrNode) {
          out.in.push({
            table: currentTable,
            col: currentCol,
            values: candidate.map((p: any) => p?.value ?? p),
          });
        }
        currentCol = null;
        isIn = false;
      } else if ('encoder' in candidate && currentCol) {
        if (!inOrBranch && !isOrNode) {
          out.eq.push({
            table: currentTable,
            col: currentCol,
            value: candidate.value,
          });
        }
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

  function commentSqlMap(c: CommentRecord): Record<string, unknown> {
    const user = mockState.users.get(c.userId);
    const museum = mockState.museums.find((m) => m.id === c.museumId);
    return {
      'museum_comments.id': c.id,
      'museum_comments.museum_id': c.museumId,
      'museum_comments.user_id': c.userId,
      'museum_comments.parent_id': c.parentId,
      'museum_comments.root_id': c.rootId,
      'museum_comments.depth': c.depth,
      'museum_comments.content': c.content,
      'museum_comments.status': c.status,
      'museum_comments.edited_at': c.editedAt,
      'museum_comments.deleted_at': c.deletedAt,
      'museum_comments.moderated_by': c.moderatedBy,
      'museum_comments.moderated_at': c.moderatedAt,
      'museum_comments.moderation_reason': c.moderationReason,
      'museum_comments.created_at': c.createdAt,
      'museum_comments.updated_at': c.updatedAt,
      'users.id': user?.id ?? c.userId,
      'users.display_name': user?.displayName ?? null,
      'users.phone': user?.phone ?? null,
      'museums.id': museum?.id ?? c.museumId,
      'museums.name': museum?.name ?? '',
      'museums.slug': museum?.slug ?? '',
      'museums.status': museum?.status ?? null,
    };
  }

  function projectFields(
    fields: Record<string, any> | undefined,
    sqlMap: Record<string, unknown>,
    fallback: Record<string, unknown>
  ): Record<string, unknown> {
    if (!fields) return { ...fallback };
    const out: Record<string, unknown> = {};
    for (const [key, expr] of Object.entries(fields)) {
      if (expr && typeof expr === 'object' && typeof expr.name === 'string' && expr.table) {
        const tName = resolveTableName(expr.table);
        out[key] = sqlMap[`${tName}.${expr.name}`];
      }
    }
    return out;
  }

  const createSelectFn = () =>
    vi.fn((fields?: Record<string, any>) => {
      const createChain = (
        tableName: string,
        opts: {
          joinedTables: Set<string>;
          filters: ParsedFilters;
          orderBy: OrderByClause[];
          limit: number;
          offset: number;
        }
      ) => {
        const execute = () => {
          if (tableName === 'museums') {
            let rows = [...mockState.museums];
            for (const f of opts.filters.eq) {
              if (f.col === 'id') rows = rows.filter((m) => m.id === f.value);
              if (f.col === 'status') rows = rows.filter((m) => m.status === f.value);
            }
            return rows.slice(opts.offset, opts.offset + opts.limit).map((m) =>
              projectFields(
                fields,
                {
                  'museums.id': m.id,
                  'museums.name': m.name,
                  'museums.slug': m.slug,
                  'museums.status': m.status,
                },
                m as unknown as Record<string, unknown>
              )
            );
          }

          if (tableName === 'users') {
            let rows = Array.from(mockState.users.values());
            for (const f of opts.filters.eq) {
              if (f.col === 'id') rows = rows.filter((u) => u.id === f.value);
            }
            return rows.slice(opts.offset, opts.offset + opts.limit).map((u) =>
              projectFields(
                fields,
                {
                  'users.id': u.id,
                  'users.display_name': u.displayName,
                  'users.phone': u.phone,
                },
                u as unknown as Record<string, unknown>
              )
            );
          }

          if (tableName === 'user_roles') {
            let rows: Array<{ userId: string; role: AppRole }> = [];
            for (const [uid, roleSet] of mockState.userRoles.entries()) {
              for (const role of roleSet) {
                rows.push({ userId: uid, role });
              }
            }
            for (const f of opts.filters.eq) {
              if (f.col === 'user_id') rows = rows.filter((r) => r.userId === f.value);
              if (f.col === 'role') rows = rows.filter((r) => r.role === f.value);
            }
            return rows.slice(opts.offset, opts.offset + opts.limit);
          }

          if (tableName === 'museum_admins') {
            let rows = [...mockState.memberships];
            for (const f of opts.filters.eq) {
              if (f.col === 'museum_id') rows = rows.filter((m) => m.museumId === f.value);
              if (f.col === 'user_id') rows = rows.filter((m) => m.userId === f.value);
              if (f.col === 'status') rows = rows.filter((m) => m.status === f.value);
            }
            return rows.slice(opts.offset, opts.offset + opts.limit);
          }

          if (tableName === 'museum_comments') {
            let rows = [...mockState.comments];

            if (opts.joinedTables.has('museums')) {
              rows = rows.filter((c) => mockState.museums.some((m) => m.id === c.museumId));
            }
            if (opts.joinedTables.has('users')) {
              rows = rows.filter((c) => mockState.users.has(c.userId));
            }

            for (const f of opts.filters.eq) {
              const map = (c: CommentRecord) => commentSqlMap(c)[`${f.table}.${f.col}`];
              rows = rows.filter((c) => map(c) === f.value);
            }
            for (const f of opts.filters.in) {
              const map = (c: CommentRecord) => commentSqlMap(c)[`${f.table}.${f.col}`];
              rows = rows.filter((c) => f.values.includes(map(c)));
            }
            for (const f of opts.filters.isNull) {
              const map = (c: CommentRecord) => commentSqlMap(c)[`${f.table}.${f.col}`];
              rows = rows.filter((c) => map(c) === null);
            }
            if (opts.filters.hasVisibleOrExistsDescendant) {
              rows = rows.filter(
                (c) =>
                  c.status === 'visible' ||
                  mockState.comments.some((d) => d.rootId === c.id && d.status === 'visible')
              );
            }

            if (fields && 'total' in fields) {
              return [{ total: rows.length }];
            }

            if (opts.orderBy.length > 0) {
              rows.sort((a, b) => {
                const aMap = commentSqlMap(a);
                const bMap = commentSqlMap(b);
                for (const clause of opts.orderBy) {
                  const aVal: any = aMap[`museum_comments.${clause.column}`];
                  const bVal: any = bMap[`museum_comments.${clause.column}`];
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
              .map((c) =>
                projectFields(fields, commentSqlMap(c), c as unknown as Record<string, unknown>)
              );
          }

          return [];
        };

        const promise = Promise.resolve().then(execute);
        return Object.assign(promise, {
          innerJoin: vi.fn((joinTable: any, _on: unknown) => {
            const nextJoined = new Set(opts.joinedTables);
            nextJoined.add(resolveTableName(joinTable));
            return createChain(tableName, { ...opts, joinedTables: nextJoined });
          }),
          where: vi.fn((cond: unknown) =>
            createChain(tableName, { ...opts, filters: extractFilters(cond) })
          ),
          orderBy: vi.fn((...clauses: unknown[]) =>
            createChain(tableName, { ...opts, orderBy: extractOrderBy(clauses) })
          ),
          for: vi.fn((_lock: string) => createChain(tableName, opts)),
          limit: vi.fn((n: number) => createChain(tableName, { ...opts, limit: n })),
          offset: vi.fn((o: number) => createChain(tableName, { ...opts, offset: o })),
        });
      };

      return {
        from: vi.fn((table: any) =>
          createChain(resolveTableName(table), {
            joinedTables: new Set<string>(),
            filters: {
              eq: [],
              in: [],
              isNull: [],
              hasVisibleOrExistsDescendant: false,
            },
            orderBy: [],
            limit: Infinity,
            offset: 0,
          })
        ),
      };
    });

  const createInsertFn = () =>
    vi.fn((table: any) => {
      const tableName = resolveTableName(table);
      return {
        values: vi.fn((val: any) => ({
          onConflictDoNothing: vi.fn(async () => {
            if (tableName === 'users' && val.id) {
              if (!mockState.users.has(val.id)) {
                mockState.users.set(val.id, {
                  id: val.id,
                  displayName: null,
                  phone: null,
                });
              }
            }
            if (tableName === 'user_roles' && val.userId && val.role) {
              const roles = mockState.userRoles.get(val.userId) ?? new Set<AppRole>();
              roles.add(val.role);
              mockState.userRoles.set(val.userId, roles);
            }
          }),
          returning: vi.fn(async () => {
            if (tableName !== 'museum_comments') return [];
            const now = new Date();
            const created: CommentRecord = {
              id: val.id ?? randomUUID(),
              museumId: val.museumId,
              userId: val.userId,
              parentId: val.parentId ?? null,
              rootId: val.rootId ?? null,
              depth: val.depth ?? 0,
              content: val.content ?? null,
              status: val.status ?? 'visible',
              editedAt: val.editedAt ?? null,
              deletedAt: val.deletedAt ?? null,
              moderatedBy: val.moderatedBy ?? null,
              moderatedAt: val.moderatedAt ?? null,
              moderationReason: val.moderationReason ?? null,
              createdAt: val.createdAt ?? now,
              updatedAt: val.updatedAt ?? now,
            };
            mockState.comments.push(created);
            return [{ ...created }];
          }),
        })),
      };
    });

  const createUpdateFn = () =>
    vi.fn((table: any) => {
      const tableName = resolveTableName(table);
      return {
        set: vi.fn((values: Record<string, unknown>) => ({
          where: vi.fn((cond: unknown) => {
            const filters = extractFilters(cond);
            const targetId = filters.eq.find((f) => f.col === 'id')?.value;

            const applyUpdate = () => {
              if (tableName !== 'museum_comments') return [];
              const target = mockState.comments.find((c) => c.id === targetId);
              if (!target) return [];
              if ('content' in values) target.content = values.content as string | null;
              if ('status' in values) target.status = values.status as CommentStatus;
              if ('editedAt' in values) target.editedAt = values.editedAt as Date | null;
              if ('deletedAt' in values) target.deletedAt = values.deletedAt as Date | null;
              if ('moderatedBy' in values)
                target.moderatedBy = values.moderatedBy as string | null;
              if ('moderatedAt' in values)
                target.moderatedAt = values.moderatedAt as Date | null;
              if ('moderationReason' in values)
                target.moderationReason = values.moderationReason as string | null;
              if (values.updatedAt instanceof Date) target.updatedAt = values.updatedAt;
              return [{ ...target }];
            };

            let updatedRows: CommentRecord[] | null = null;
            const ensureUpdated = () => {
              if (updatedRows === null) {
                updatedRows = applyUpdate();
              }
              return updatedRows;
            };

            const promise = Promise.resolve().then(() => ensureUpdated());
            return Object.assign(promise, {
              returning: vi.fn(async () => ensureUpdated()),
            });
          }),
        })),
      };
    });

  const mockDb: any = {
    select: createSelectFn(),
    insert: createInsertFn(),
    update: createUpdateFn(),
    transaction: vi.fn(async (fn: (tx: any) => Promise<any>) => {
      return fn({
        select: mockDb.select,
        insert: mockDb.insert,
        update: mockDb.update,
      });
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
import { buildPublicCommentTree } from '../../src/services/comments';

const app = createApp();

describe('buildPublicCommentTree (pure tree assembly, redaction, and DFS pruning)', () => {
  const museumId = '11111111-1111-4111-8111-111111111111';
  const baseDate = new Date('2026-06-01T10:00:00Z');

  function rawRow(
    overrides: Partial<{
      id: string;
      parent_id: string | null;
      root_id: string | null;
      depth: number;
      status: CommentStatus;
      user_id: string;
      author_display_name: string | null;
      content: string | null;
      edited_at: Date | null;
      created_at: Date;
      updated_at: Date;
    }>
  ) {
    return {
      id: overrides.id ?? randomUUID(),
      museum_id: museumId,
      parent_id: overrides.parent_id ?? null,
      root_id: overrides.root_id ?? null,
      depth: overrides.depth ?? 0,
      status: overrides.status ?? 'visible',
      user_id: overrides.user_id ?? 'user-1',
      author_display_name:
        overrides.author_display_name !== undefined ? overrides.author_display_name : 'Alice',
      content: overrides.content !== undefined ? overrides.content : 'Hello',
      edited_at: overrides.edited_at ?? null,
      created_at: overrides.created_at ?? baseDate,
      updated_at: overrides.updated_at ?? baseDate,
    };
  }

  it('assembles nested replies up to depth 5 while preserving visible fields and edited_at', () => {
    const editedAt = new Date('2026-06-01T12:00:00Z');
    const r0 = rawRow({ id: 'c0', depth: 0, author_display_name: null, content: 'Root', edited_at: editedAt });
    const r1 = rawRow({ id: 'c1', parent_id: 'c0', root_id: 'c0', depth: 1, content: 'D1' });
    const r2 = rawRow({ id: 'c2', parent_id: 'c1', root_id: 'c0', depth: 2, content: 'D2' });
    const r3 = rawRow({ id: 'c3', parent_id: 'c2', root_id: 'c0', depth: 3, content: 'D3' });
    const r4 = rawRow({ id: 'c4', parent_id: 'c3', root_id: 'c0', depth: 4, content: 'D4' });
    const r5 = rawRow({ id: 'c5', parent_id: 'c4', root_id: 'c0', depth: 5, content: 'D5' });

    const tree = buildPublicCommentTree([r0], [r1, r2, r3, r4, r5]);
    expect(tree).toHaveLength(1);
    expect(tree[0].author_display_name).toBeNull();
    expect(tree[0].edited_at).toEqual(editedAt);
    expect(
      tree[0].replies[0].replies[0].replies[0].replies[0].replies[0]
    ).toMatchObject({ id: 'c5', depth: 5, content: 'D5', replies: [] });
  });

  it('redacts non-visible ancestors with visible descendants and prunes empty tombstone branches', () => {
    const rootDeleted = rawRow({
      id: 'root',
      status: 'deleted',
      content: null,
      user_id: 'u-root',
      author_display_name: 'Secret Author',
      edited_at: new Date('2026-06-01T11:00:00Z'),
    });
    const hiddenMid = rawRow({
      id: 'mid-hidden',
      parent_id: 'root',
      root_id: 'root',
      depth: 1,
      status: 'hidden',
      content: 'Hidden spam text',
      user_id: 'u-spam',
      author_display_name: 'Spammer',
      edited_at: new Date('2026-06-01T11:30:00Z'),
    });
    const visibleLeaf = rawRow({
      id: 'leaf-visible',
      parent_id: 'mid-hidden',
      root_id: 'root',
      depth: 2,
      status: 'visible',
      content: 'Still visible reply',
      user_id: 'u-good',
      author_display_name: 'Bob',
    });
    const deadBranchHidden = rawRow({
      id: 'dead-hidden',
      parent_id: 'root',
      root_id: 'root',
      depth: 1,
      status: 'hidden',
      content: 'Should be pruned',
    });
    const deadBranchLeafDeleted = rawRow({
      id: 'dead-leaf-deleted',
      parent_id: 'dead-hidden',
      root_id: 'root',
      depth: 2,
      status: 'deleted',
      content: null,
    });
    const emptyDeletedRoot = rawRow({
      id: 'empty-root',
      status: 'deleted',
      content: null,
    });

    const tree = buildPublicCommentTree(
      [rootDeleted, emptyDeletedRoot],
      [hiddenMid, visibleLeaf, deadBranchHidden, deadBranchLeafDeleted]
    );

    expect(tree).toHaveLength(1);
    expect(tree[0]).toMatchObject({
      id: 'root',
      status: 'deleted',
      user_id: null,
      author_display_name: null,
      content: null,
      edited_at: null,
    });
    expect(tree[0].replies).toHaveLength(1);
    expect(tree[0].replies[0]).toMatchObject({
      id: 'mid-hidden',
      status: 'hidden',
      user_id: null,
      author_display_name: null,
      content: null,
      edited_at: null,
    });
    expect(tree[0].replies[0].replies).toHaveLength(1);
    expect(tree[0].replies[0].replies[0]).toMatchObject({
      id: 'leaf-visible',
      status: 'visible',
      user_id: 'u-good',
      author_display_name: 'Bob',
      content: 'Still visible reply',
    });
  });
});

describe('Museum Comments Routes (/api/v1)', () => {
  const museumAId = '11111111-1111-4111-8111-111111111111';
  const museumBId = '22222222-2222-4222-8222-222222222222';
  const museumDraftId = '33333333-3333-4333-8333-333333333333';
  const museumArchivedId = '44444444-4444-4444-8444-444444444444';
  const missingMuseumId = '99999999-9999-4999-8999-999999999999';

  const user1Id = 'aaaa1111-1111-4111-8111-111111111111';
  const user2Id = 'aaaa2222-2222-4222-8222-222222222222';
  const adminAId = 'aaaa3333-3333-4333-8333-333333333333';
  const adminUnassignedId = 'aaaa4444-4444-4444-8444-444444444444';
  const superAdminId = 'aaaa5555-5555-4555-8555-555555555555';

  function seedUser(id: string, displayName: string | null = 'Visitor', phone = '+84901234567') {
    mockState.users.set(id, { id, displayName, phone });
  }

  function authAs(
    userId: string,
    roles: AppRole[] = ['normal_user'],
    displayName: string | null = 'Visitor'
  ) {
    mockGetUser.mockResolvedValueOnce({
      data: { user: { id: userId, email: `${userId.slice(0, 8)}@test.local` } },
      error: null,
    });
    if (!mockState.users.has(userId)) {
      seedUser(userId, displayName);
    }
    mockState.userRoles.set(userId, new Set(roles));
  }

  function makeComment(overrides: Partial<CommentRecord> & { museumId: string; userId: string }): CommentRecord {
    const now = overrides.createdAt ?? new Date('2026-06-01T10:00:00Z');
    return {
      id: overrides.id ?? randomUUID(),
      museumId: overrides.museumId,
      userId: overrides.userId,
      parentId: overrides.parentId ?? null,
      rootId: overrides.rootId ?? null,
      depth: overrides.depth ?? 0,
      content: overrides.content !== undefined ? overrides.content : 'Great museum!',
      status: overrides.status ?? 'visible',
      editedAt: overrides.editedAt ?? null,
      deletedAt: overrides.deletedAt ?? null,
      moderatedBy: overrides.moderatedBy ?? null,
      moderatedAt: overrides.moderatedAt ?? null,
      moderationReason: overrides.moderationReason ?? null,
      createdAt: now,
      updatedAt: overrides.updatedAt ?? now,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockGetUser.mockReset();
    mockState.users.clear();
    mockState.userRoles.clear();
    mockState.memberships = [
      { museumId: museumAId, userId: adminAId, status: 'active' },
      { museumId: museumDraftId, userId: adminAId, status: 'active' },
    ];
    mockState.museums = [
      { id: museumAId, name: 'Museum A', slug: 'museum-a', status: 'published' },
      { id: museumBId, name: 'Museum B', slug: 'museum-b', status: 'published' },
      { id: museumDraftId, name: 'Draft Museum', slug: 'draft-museum', status: 'draft' },
      { id: museumArchivedId, name: 'Archived Museum', slug: 'archived-museum', status: 'archived' },
    ];
    mockState.comments = [];
    seedUser(user1Id, 'Alice', '+84900000001');
    seedUser(user2Id, null, '+84900000002');
    seedUser(adminAId, 'Admin A', '+84900000003');
    seedUser(adminUnassignedId, 'Other Admin', '+84900000004');
    seedUser(superAdminId, 'Super Admin', '+84900000005');
  });

  describe('GET /api/v1/museums/:museumId/comments', () => {
    it('returns nested trees with redacted tombstones, pruned empty tombstones, sorting, pagination, and no PII leak', async () => {
      const rootOld = makeComment({
        id: '10000000-0000-4000-8000-000000000001',
        museumId: museumAId,
        userId: user1Id,
        content: 'Oldest visible root',
        createdAt: new Date('2026-06-01T08:00:00Z'),
      });
      const rootDeletedWithReply = makeComment({
        id: '10000000-0000-4000-8000-000000000002',
        museumId: museumAId,
        userId: user1Id,
        content: null,
        status: 'deleted',
        deletedAt: new Date('2026-06-01T09:30:00Z'),
        createdAt: new Date('2026-06-01T09:00:00Z'),
      });
      const replyToDeleted = makeComment({
        id: '10000000-0000-4000-8000-000000000003',
        museumId: museumAId,
        userId: user2Id,
        parentId: rootDeletedWithReply.id,
        rootId: rootDeletedWithReply.id,
        depth: 1,
        content: 'Reply by user with null display_name',
        createdAt: new Date('2026-06-01T09:15:00Z'),
      });
      const rootHiddenNoReplies = makeComment({
        id: '10000000-0000-4000-8000-000000000004',
        museumId: museumAId,
        userId: user1Id,
        content: 'Hidden root with no replies',
        status: 'hidden',
        createdAt: new Date('2026-06-01T10:00:00Z'),
      });
      mockState.comments.push(rootOld, rootDeletedWithReply, replyToDeleted, rootHiddenNoReplies);

      const newestRes = await request(app).get(`/api/v1/museums/${museumAId}/comments`);
      expect(newestRes.status).toBe(200);
      expect(newestRes.body.pagination).toEqual({ limit: 24, offset: 0, total: 2 });
      expect(newestRes.body.data).toHaveLength(2);
      expect(newestRes.body.data[0]).toMatchObject({
        id: rootDeletedWithReply.id,
        status: 'deleted',
        user_id: null,
        author_display_name: null,
        content: null,
        edited_at: null,
      });
      expect(newestRes.body.data[0].replies).toHaveLength(1);
      expect(newestRes.body.data[0].replies[0]).toMatchObject({
        id: replyToDeleted.id,
        user_id: user2Id,
        author_display_name: null,
        content: 'Reply by user with null display_name',
      });
      expect(newestRes.body.data[0].replies[0]).not.toHaveProperty('phone');
      expect(newestRes.body.data[0].replies[0]).not.toHaveProperty('email');
      expect(newestRes.body.data[1].id).toBe(rootOld.id);

      const oldestPaged = await request(app).get(
        `/api/v1/museums/${museumAId}/comments?sort=oldest&limit=1&offset=0`
      );
      expect(oldestPaged.status).toBe(200);
      expect(oldestPaged.body.pagination).toEqual({ limit: 1, offset: 0, total: 2 });
      expect(oldestPaged.body.data).toHaveLength(1);
      expect(oldestPaged.body.data[0].id).toBe(rootOld.id);
    });

    it('returns 404 not_found for draft, archived, and missing museums', async () => {
      for (const id of [museumDraftId, museumArchivedId, missingMuseumId]) {
        const res = await request(app).get(`/api/v1/museums/${id}/comments`);
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('not_found');
      }
    });
  });

  describe('POST /api/v1/museums/:museumId/comments', () => {
    it('returns 401 unauthorized for anonymous caller', async () => {
      const res = await request(app)
        .post(`/api/v1/museums/${museumAId}/comments`)
        .send({ content: 'Hello' });
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('unauthorized');
    });

    it('creates top-level comment and nested replies up to depth 5, rejecting depth > 5 with 400 max_reply_depth_exceeded', async () => {
      authAs(user1Id);
      const rootRes = await request(app)
        .post(`/api/v1/museums/${museumAId}/comments`)
        .set('Authorization', 'Bearer token-u1')
        .send({ content: '  Top-level comment  ' });

      expect(rootRes.status).toBe(201);
      expect(rootRes.body.data).toMatchObject({
        museum_id: museumAId,
        parent_id: null,
        root_id: null,
        depth: 0,
        user_id: user1Id,
        author_display_name: 'Alice',
        content: 'Top-level comment',
        status: 'visible',
        edited_at: null,
      });

      const rootId = rootRes.body.data.id;
      let parentId = rootId;

      for (let expectedDepth = 1; expectedDepth <= 5; expectedDepth += 1) {
        authAs(user2Id);
        const replyRes = await request(app)
          .post(`/api/v1/museums/${museumAId}/comments`)
          .set('Authorization', 'Bearer token-u2')
          .send({ content: `Reply depth ${expectedDepth}`, parent_id: parentId });

        expect(replyRes.status).toBe(201);
        expect(replyRes.body.data).toMatchObject({
          parent_id: parentId,
          root_id: rootId,
          depth: expectedDepth,
          author_display_name: null,
        });
        parentId = replyRes.body.data.id;
      }

      authAs(user1Id);
      const tooDeepRes = await request(app)
        .post(`/api/v1/museums/${museumAId}/comments`)
        .set('Authorization', 'Bearer token-u1')
        .send({ content: 'Depth 6 rejected', parent_id: parentId });

      expect(tooDeepRes.status).toBe(400);
      expect(tooDeepRes.body.error.code).toBe('max_reply_depth_exceeded');
    });

    it('rejects cross-museum, hidden, deleted, and non-existent parent comments with 404 parent_comment_not_found', async () => {
      const otherMuseumComment = makeComment({ museumId: museumBId, userId: user1Id });
      const hiddenParent = makeComment({ museumId: museumAId, userId: user1Id, status: 'hidden' });
      const deletedParent = makeComment({
        museumId: museumAId,
        userId: user1Id,
        status: 'deleted',
        content: null,
        deletedAt: new Date(),
      });
      mockState.comments.push(otherMuseumComment, hiddenParent, deletedParent);

      for (const badParentId of [
        otherMuseumComment.id,
        hiddenParent.id,
        deletedParent.id,
        '88888888-8888-4888-8888-888888888888',
      ]) {
        authAs(user1Id);
        const res = await request(app)
          .post(`/api/v1/museums/${museumAId}/comments`)
          .set('Authorization', 'Bearer token-u1')
          .send({ content: 'Invalid parent reply', parent_id: badParentId });

        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('parent_comment_not_found');
      }
    });

    it('returns 404 for draft/archived/missing museum and 400 validation_error on invalid body', async () => {
      for (const id of [museumDraftId, museumArchivedId, missingMuseumId]) {
        authAs(user1Id);
        const res = await request(app)
          .post(`/api/v1/museums/${id}/comments`)
          .set('Authorization', 'Bearer token-u1')
          .send({ content: 'Should fail' });
        expect(res.status).toBe(404);
        expect(res.body.error.code).toBe('not_found');
      }

      authAs(user1Id);
      const invalidRes = await request(app)
        .post(`/api/v1/museums/${museumAId}/comments`)
        .set('Authorization', 'Bearer token-u1')
        .send({ content: '   ', status: 'visible' });
      expect(invalidRes.status).toBe(400);
      expect(invalidRes.body.error.code).toBe('validation_error');
    });
  });

  describe('GET /api/v1/me/comments', () => {
    it('returns 401 for anonymous caller', async () => {
      const res = await request(app).get('/api/v1/me/comments');
      expect(res.status).toBe(401);
    });

    it('returns own visible & hidden comments on published museums only, omitting deleted comments, draft museums, and moderation metadata', async () => {
      const visibleA = makeComment({
        museumId: museumAId,
        userId: user1Id,
        content: 'My visible A',
        createdAt: new Date('2026-06-01T10:00:00Z'),
      });
      const hiddenB = makeComment({
        museumId: museumBId,
        userId: user1Id,
        content: 'My hidden B',
        status: 'hidden',
        moderatedBy: adminAId,
        moderatedAt: new Date('2026-06-02T10:00:00Z'),
        moderationReason: 'Off-topic',
        createdAt: new Date('2026-06-02T10:00:00Z'),
      });
      const deletedA = makeComment({
        museumId: museumAId,
        userId: user1Id,
        content: null,
        status: 'deleted',
        deletedAt: new Date('2026-06-03T10:00:00Z'),
        createdAt: new Date('2026-06-03T10:00:00Z'),
      });
      const draftComment = makeComment({
        museumId: museumDraftId,
        userId: user1Id,
        content: 'On draft museum',
        createdAt: new Date('2026-06-04T10:00:00Z'),
      });
      const otherUsersComment = makeComment({
        museumId: museumAId,
        userId: user2Id,
        content: 'Not mine',
      });
      mockState.comments.push(visibleA, hiddenB, deletedA, draftComment, otherUsersComment);

      authAs(user1Id);
      const res = await request(app)
        .get('/api/v1/me/comments')
        .set('Authorization', 'Bearer token-u1');

      expect(res.status).toBe(200);
      expect(res.body.pagination).toEqual({ limit: 24, offset: 0, total: 2 });
      expect(res.body.data).toHaveLength(2);
      expect(res.body.data[0]).toMatchObject({
        id: hiddenB.id,
        status: 'hidden',
        museum_name: 'Museum B',
        museum_slug: 'museum-b',
      });
      expect(res.body.data[0]).not.toHaveProperty('moderated_by');
      expect(res.body.data[0]).not.toHaveProperty('moderated_at');
      expect(res.body.data[0]).not.toHaveProperty('moderation_reason');
      expect(res.body.data[0]).not.toHaveProperty('deleted_at');
      expect(res.body.data[1].id).toBe(visibleA.id);

      authAs(user1Id);
      const filtered = await request(app)
        .get(`/api/v1/me/comments?museum_id=${museumAId}`)
        .set('Authorization', 'Bearer token-u1');
      expect(filtered.status).toBe(200);
      expect(filtered.body.data.map((c: any) => c.id)).toEqual([visibleA.id]);
    });
  });

  describe('PATCH /api/v1/comments/:id and DELETE /api/v1/comments/:id', () => {
    it('allows author to edit own visible comment and sets edited_at', async () => {
      const comment = makeComment({ museumId: museumAId, userId: user1Id, content: 'Initial' });
      mockState.comments.push(comment);

      authAs(user1Id);
      const res = await request(app)
        .patch(`/api/v1/comments/${comment.id}`)
        .set('Authorization', 'Bearer token-u1')
        .send({ content: '  Edited text  ' });

      expect(res.status).toBe(200);
      expect(res.body.data.content).toBe('Edited text');
      expect(res.body.data.edited_at).not.toBeNull();
    });

    it('enforces check order on PATCH: 404 missing/deleted/draft -> 403 forbidden non-owner -> 403 comment_hidden', async () => {
      const deletedComment = makeComment({
        museumId: museumAId,
        userId: user1Id,
        status: 'deleted',
        content: null,
        deletedAt: new Date(),
      });
      const draftOtherHidden = makeComment({
        museumId: museumDraftId,
        userId: user2Id,
        status: 'hidden',
        content: 'Hidden on draft',
      });
      const otherUsersVisible = makeComment({
        museumId: museumAId,
        userId: user2Id,
        status: 'visible',
        content: 'Other user comment',
      });
      const ownHidden = makeComment({
        museumId: museumAId,
        userId: user1Id,
        status: 'hidden',
        content: 'Moderated comment',
      });
      mockState.comments.push(deletedComment, draftOtherHidden, otherUsersVisible, ownHidden);

      // 1. Missing -> 404
      authAs(user1Id);
      const missingRes = await request(app)
        .patch('/api/v1/comments/88888888-8888-4888-8888-888888888888')
        .set('Authorization', 'Bearer token-u1')
        .send({ content: 'Edit' });
      expect(missingRes.status).toBe(404);
      expect(missingRes.body.error.code).toBe('not_found');

      // 1b. Deleted -> 404
      authAs(user1Id);
      const deletedRes = await request(app)
        .patch(`/api/v1/comments/${deletedComment.id}`)
        .set('Authorization', 'Bearer token-u1')
        .send({ content: 'Edit' });
      expect(deletedRes.status).toBe(404);
      expect(deletedRes.body.error.code).toBe('not_found');

      // 1c. Draft museum (takes precedence over non-owner & hidden!) -> 404
      authAs(user1Id);
      const draftRes = await request(app)
        .patch(`/api/v1/comments/${draftOtherHidden.id}`)
        .set('Authorization', 'Bearer token-u1')
        .send({ content: 'Edit' });
      expect(draftRes.status).toBe(404);
      expect(draftRes.body.error.code).toBe('not_found');

      // 2. Non-owner on published museum -> 403 forbidden
      authAs(user1Id);
      const nonOwnerRes = await request(app)
        .patch(`/api/v1/comments/${otherUsersVisible.id}`)
        .set('Authorization', 'Bearer token-u1')
        .send({ content: 'Steal edit' });
      expect(nonOwnerRes.status).toBe(403);
      expect(nonOwnerRes.body.error.code).toBe('forbidden');

      // 3. Own hidden comment -> 403 comment_hidden
      authAs(user1Id);
      const hiddenRes = await request(app)
        .patch(`/api/v1/comments/${ownHidden.id}`)
        .set('Authorization', 'Bearer token-u1')
        .send({ content: 'Bypass moderation' });
      expect(hiddenRes.status).toBe(403);
      expect(hiddenRes.body.error.code).toBe('comment_hidden');
    });

    it('soft-tombstones own comment on DELETE preserving child replies and edited_at, and enforces check order', async () => {
      const editedAt = new Date('2026-06-01T11:00:00Z');
      const root = makeComment({
        museumId: museumAId,
        userId: user1Id,
        content: 'Will be deleted',
        editedAt,
      });
      const reply = makeComment({
        museumId: museumAId,
        userId: user2Id,
        parentId: root.id,
        rootId: root.id,
        depth: 1,
        content: 'Child stays alive',
      });
      const ownHidden = makeComment({
        museumId: museumAId,
        userId: user1Id,
        status: 'hidden',
      });
      const draftComment = makeComment({
        museumId: museumDraftId,
        userId: user2Id,
        status: 'hidden',
      });
      mockState.comments.push(root, reply, ownHidden, draftComment);

      // Non-owner -> 403 forbidden
      authAs(user2Id);
      const nonOwnerDel = await request(app)
        .delete(`/api/v1/comments/${root.id}`)
        .set('Authorization', 'Bearer token-u2');
      expect(nonOwnerDel.status).toBe(403);
      expect(nonOwnerDel.body.error.code).toBe('forbidden');

      // Draft museum -> 404 not_found (before ownership/hidden)
      authAs(user1Id);
      const draftDel = await request(app)
        .delete(`/api/v1/comments/${draftComment.id}`)
        .set('Authorization', 'Bearer token-u1');
      expect(draftDel.status).toBe(404);
      expect(draftDel.body.error.code).toBe('not_found');

      // Own hidden -> 403 comment_hidden
      authAs(user1Id);
      const hiddenDel = await request(app)
        .delete(`/api/v1/comments/${ownHidden.id}`)
        .set('Authorization', 'Bearer token-u1');
      expect(hiddenDel.status).toBe(403);
      expect(hiddenDel.body.error.code).toBe('comment_hidden');

      // Author deletes own visible comment -> 200 { id, deleted: true }
      authAs(user1Id);
      const delRes = await request(app)
        .delete(`/api/v1/comments/${root.id}`)
        .set('Authorization', 'Bearer token-u1');
      expect(delRes.status).toBe(200);
      expect(delRes.body).toEqual({ data: { id: root.id, deleted: true } });

      expect(root.status).toBe('deleted');
      expect(root.content).toBeNull();
      expect(root.deletedAt).toBeInstanceOf(Date);
      expect(root.editedAt).toEqual(editedAt);
      expect(mockState.comments.find((c) => c.id === reply.id)?.status).toBe('visible');

      // Repeat DELETE -> 404 not_found
      authAs(user1Id);
      const repeatDel = await request(app)
        .delete(`/api/v1/comments/${root.id}`)
        .set('Authorization', 'Bearer token-u1');
      expect(repeatDel.status).toBe(404);
      expect(repeatDel.body.error.code).toBe('not_found');
    });
  });

  describe('Admin Comment Moderation Routes (/api/v1/admin/...)', () => {
    it('enforces RBAC on GET /admin/museums/:museumId/comments including immediate revocation and draft museums', async () => {
      const cVisible = makeComment({
        museumId: museumAId,
        userId: user1Id,
        content: 'Visible',
        createdAt: new Date('2026-06-01T10:00:00Z'),
      });
      const cHidden = makeComment({
        museumId: museumAId,
        userId: user1Id,
        parentId: cVisible.id,
        rootId: cVisible.id,
        depth: 1,
        content: 'Hidden reply',
        status: 'hidden',
        moderatedBy: adminAId,
        moderatedAt: new Date('2026-06-01T11:00:00Z'),
        moderationReason: 'Abusive',
        createdAt: new Date('2026-06-01T10:30:00Z'),
      });
      const cDeleted = makeComment({
        museumId: museumAId,
        userId: user2Id,
        content: null,
        status: 'deleted',
        deletedAt: new Date('2026-06-01T12:00:00Z'),
        createdAt: new Date('2026-06-01T11:00:00Z'),
      });
      const cDraftMuseum = makeComment({
        museumId: museumDraftId,
        userId: user1Id,
        content: 'On draft museum',
      });
      mockState.comments.push(cVisible, cHidden, cDeleted, cDraftMuseum);

      // anon -> 401
      const anonRes = await request(app).get(`/api/v1/admin/museums/${museumAId}/comments`);
      expect(anonRes.status).toBe(401);

      // normal_user -> 403 not_museum_admin
      authAs(user1Id, ['normal_user']);
      const normalRes = await request(app)
        .get(`/api/v1/admin/museums/${museumAId}/comments`)
        .set('Authorization', 'Bearer token-u1');
      expect(normalRes.status).toBe(403);
      expect(normalRes.body.error.code).toBe('not_museum_admin');

      // unassigned admin_user -> 403 not_museum_admin
      authAs(adminUnassignedId, ['normal_user', 'admin_user']);
      const unassignedRes = await request(app)
        .get(`/api/v1/admin/museums/${museumAId}/comments`)
        .set('Authorization', 'Bearer token-unassigned');
      expect(unassignedRes.status).toBe(403);
      expect(unassignedRes.body.error.code).toBe('not_museum_admin');

      // active admin_user on Museum A -> 200 with all statuses & moderation metadata
      authAs(adminAId, ['normal_user', 'admin_user']);
      const adminRes = await request(app)
        .get(`/api/v1/admin/museums/${museumAId}/comments`)
        .set('Authorization', 'Bearer token-adminA');
      expect(adminRes.status).toBe(200);
      expect(adminRes.body.pagination.total).toBe(3);
      expect(adminRes.body.data.map((c: any) => c.status)).toEqual([
        'deleted',
        'hidden',
        'visible',
      ]);

      // status & parent_id filters
      authAs(adminAId, ['normal_user', 'admin_user']);
      const filteredRes = await request(app)
        .get(`/api/v1/admin/museums/${museumAId}/comments?status=hidden&parent_id=${cVisible.id}`)
        .set('Authorization', 'Bearer token-adminA');
      expect(filteredRes.status).toBe(200);
      expect(filteredRes.body.data).toHaveLength(1);
      expect(filteredRes.body.data[0]).toMatchObject({
        id: cHidden.id,
        moderated_by: adminAId,
        moderation_reason: 'Abusive',
      });

      // Works on draft museum for active admin
      authAs(adminAId, ['normal_user', 'admin_user']);
      const draftAdminRes = await request(app)
        .get(`/api/v1/admin/museums/${museumDraftId}/comments`)
        .set('Authorization', 'Bearer token-adminA');
      expect(draftAdminRes.status).toBe(200);
      expect(draftAdminRes.body.data).toHaveLength(1);

      // Immediate revocation -> next request returns 403 not_museum_admin
      mockState.memberships[0].status = 'revoked';
      authAs(adminAId, ['normal_user', 'admin_user']);
      const revokedRes = await request(app)
        .get(`/api/v1/admin/museums/${museumAId}/comments`)
        .set('Authorization', 'Bearer token-adminA');
      expect(revokedRes.status).toBe(403);
      expect(revokedRes.body.error.code).toBe('not_museum_admin');

      // Suspended membership also blocked immediately
      mockState.memberships[0].status = 'suspended';
      authAs(adminAId, ['normal_user', 'admin_user']);
      const suspendedRes = await request(app)
        .get(`/api/v1/admin/museums/${museumAId}/comments`)
        .set('Authorization', 'Bearer token-adminA');
      expect(suspendedRes.status).toBe(403);
      expect(suspendedRes.body.error.code).toBe('not_museum_admin');

      // super_admin can inspect any museum without museum_admins row
      authAs(superAdminId, ['normal_user', 'super_admin']);
      const superRes = await request(app)
        .get(`/api/v1/admin/museums/${museumDraftId}/comments`)
        .set('Authorization', 'Bearer token-super');
      expect(superRes.status).toBe(200);
      expect(superRes.body.data).toHaveLength(1);

      // Missing museum -> 404
      authAs(superAdminId, ['normal_user', 'super_admin']);
      const missingRes = await request(app)
        .get(`/api/v1/admin/museums/${missingMuseumId}/comments`)
        .set('Authorization', 'Bearer token-super');
      expect(missingRes.status).toBe(404);
      expect(missingRes.body.error.code).toBe('not_found');
    });

    it('moderates comments (hide/restore), preserves content & edited_at, rejects deleted comments & invalid restore reasons, and enforces revocation', async () => {
      const originalEditedAt = new Date('2026-06-01T10:30:00Z');
      const target = makeComment({
        museumId: museumAId,
        userId: user1Id,
        content: 'Original user text',
        editedAt: originalEditedAt,
      });
      const deletedTarget = makeComment({
        museumId: museumAId,
        userId: user1Id,
        content: null,
        status: 'deleted',
        deletedAt: new Date(),
      });
      mockState.comments.push(target, deletedTarget);

      // Active admin hides comment with reason
      authAs(adminAId, ['normal_user', 'admin_user']);
      const hideRes = await request(app)
        .patch(`/api/v1/admin/comments/${target.id}`)
        .set('Authorization', 'Bearer token-adminA')
        .send({ status: 'hidden', moderation_reason: '  Violates policy  ' });

      expect(hideRes.status).toBe(200);
      expect(hideRes.body.data).toMatchObject({
        id: target.id,
        status: 'hidden',
        content: 'Original user text',
        moderated_by: adminAId,
        moderation_reason: 'Violates policy',
      });
      expect(hideRes.body.data.moderated_at).not.toBeNull();
      expect(new Date(hideRes.body.data.edited_at)).toEqual(originalEditedAt);

      // Reject non-null moderation_reason when restoring to visible
      authAs(adminAId, ['normal_user', 'admin_user']);
      const badRestoreRes = await request(app)
        .patch(`/api/v1/admin/comments/${target.id}`)
        .set('Authorization', 'Bearer token-adminA')
        .send({ status: 'visible', moderation_reason: 'Should fail' });
      expect(badRestoreRes.status).toBe(400);
      expect(badRestoreRes.body.error.code).toBe('validation_error');

      // Restore clears moderation fields and leaves content & edited_at untouched
      authAs(superAdminId, ['normal_user', 'super_admin']);
      const restoreRes = await request(app)
        .patch(`/api/v1/admin/comments/${target.id}`)
        .set('Authorization', 'Bearer token-super')
        .send({ status: 'visible' });

      expect(restoreRes.status).toBe(200);
      expect(restoreRes.body.data).toMatchObject({
        id: target.id,
        status: 'visible',
        content: 'Original user text',
        moderated_by: null,
        moderated_at: null,
        moderation_reason: null,
      });
      expect(new Date(restoreRes.body.data.edited_at)).toEqual(originalEditedAt);

      // Moderating deleted comment -> 400 comment_deleted
      authAs(adminAId, ['normal_user', 'admin_user']);
      const deletedModRes = await request(app)
        .patch(`/api/v1/admin/comments/${deletedTarget.id}`)
        .set('Authorization', 'Bearer token-adminA')
        .send({ status: 'hidden', moderation_reason: 'Too late' });
      expect(deletedModRes.status).toBe(400);
      expect(deletedModRes.body.error.code).toBe('comment_deleted');

      // Revoking admin_user immediately blocks moderation
      mockState.memberships[0].status = 'revoked';
      authAs(adminAId, ['normal_user', 'admin_user']);
      const revokedModRes = await request(app)
        .patch(`/api/v1/admin/comments/${target.id}`)
        .set('Authorization', 'Bearer token-adminA')
        .send({ status: 'hidden' });
      expect(revokedModRes.status).toBe(403);
      expect(revokedModRes.body.error.code).toBe('not_museum_admin');

      // Missing comment -> 404
      authAs(superAdminId, ['normal_user', 'super_admin']);
      const missingRes = await request(app)
        .patch('/api/v1/admin/comments/88888888-8888-4888-8888-888888888888')
        .set('Authorization', 'Bearer token-super')
        .send({ status: 'hidden' });
      expect(missingRes.status).toBe(404);
      expect(missingRes.body.error.code).toBe('not_found');
    });
  });
});
