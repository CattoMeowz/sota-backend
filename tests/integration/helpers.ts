import { randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Express } from 'express';
import { sql } from 'drizzle-orm';
import { vi } from 'vitest';
import { resolveTestDatabaseUrl } from '../../scripts/bootstrap-test-db';
import type { closeDb as closeDbFn, db as dbInstance } from '../../src/db';
import type * as schemaTypes from '../../src/db/schema';
import type { AppRole } from '../../src/lib/auth';

export interface MockAuthUser {
  id: string;
  email: string;
  token: string;
}

export interface IntegrationContext {
  app: Express;
  db: typeof dbInstance;
  closeDb: typeof closeDbFn;
  schema: typeof schemaTypes;
  tokens: Map<string, { id: string; email: string }>;
}

let cachedContext: IntegrationContext | null = null;
let initPromise: Promise<IntegrationContext> | null = null;
const mockStorageObjects = new Map<string, Buffer>();

/**
 * Lazily initializes Express and Drizzle against the validated `TEST_DATABASE_URL`.
 * Safe to import in unit-only runs where DB environment variables are unset.
 */
export async function initIntegrationContext(): Promise<IntegrationContext> {
  if (cachedContext) return cachedContext;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    process.env.DATABASE_URL = resolveTestDatabaseUrl();

    const tokens = new Map<string, { id: string; email: string }>();
    const mockSupabaseAuth = {
      auth: {
        getUser: vi.fn(async (token: string) => {
          const user = tokens.get(token);
          if (!user) {
            return { data: { user: null }, error: { message: 'Invalid token' } };
          }
          return { data: { user: { id: user.id, email: user.email } }, error: null };
        }),
      },
    };
    const mockStorageClient = {
      storage: {
        from: vi.fn((bucket: string) => ({
          upload: vi.fn(async (path: string, data: Buffer | Uint8Array) => {
            mockStorageObjects.set(`${bucket}/${path}`, Buffer.from(data));
            return { data: { path }, error: null };
          }),
          download: vi.fn(async (path: string) => {
            const bytes = mockStorageObjects.get(`${bucket}/${path}`);
            if (!bytes) {
              return {
                data: null,
                error: { statusCode: '404', message: 'Object not found' },
              };
            }
            return { data: new Blob([new Uint8Array(bytes)]), error: null };
          }),
          remove: vi.fn(async (paths: string[]) => {
            for (const path of paths) {
              mockStorageObjects.delete(`${bucket}/${path}`);
            }
            return { data: [], error: null };
          }),
          list: vi.fn(
            async (
              folder: string,
              opts?: { limit?: number; search?: string }
            ) => {
              const prefix = `${bucket}/${folder}/`;
              const items: Array<{ name: string; metadata: { size: number } }> =
                [];
              for (const [key, bytes] of mockStorageObjects.entries()) {
                if (!key.startsWith(prefix)) continue;
                const rest = key.slice(prefix.length);
                if (rest.includes('/')) continue;
                if (opts?.search && !rest.includes(opts.search)) continue;
                items.push({ name: rest, metadata: { size: bytes.length } });
              }
              return {
                data: items.slice(0, opts?.limit ?? 1000),
                error: null,
              };
            }
          ),
          getPublicUrl: vi.fn((path: string) => ({
            data: { publicUrl: `https://storage.test/${bucket}/${path}` },
          })),
        })),
      },
    } as unknown as SupabaseClient;

    vi.resetModules();
    vi.doMock('../../src/config/supabase', () => ({
      isSupabaseConfigured: () => true,
      supabase: mockSupabaseAuth,
      getSupabaseClient: () => mockSupabaseAuth,
    }));

    const [{ createApp }, { db, closeDb }, schema, { setStorageClient }] =
      await Promise.all([
        import('../../src/app'),
        import('../../src/db'),
        import('../../src/db/schema'),
        import('../../src/lib/storage'),
      ]);

    setStorageClient(mockStorageClient);
    cachedContext = { app: createApp(), db, closeDb, schema, tokens };
    return cachedContext;
  })();

  try {
    return await initPromise;
  } catch (err) {
    initPromise = null;
    throw err;
  }
}

/** Closes the integration DB pool and clears cached test context. */
export async function teardownIntegrationContext(): Promise<void> {
  if (!cachedContext) return;
  const { closeDb, tokens } = cachedContext;
  tokens.clear();
  cachedContext = null;
  initPromise = null;
  await closeDb();
}

function requireContext(): IntegrationContext {
  if (!cachedContext) {
    throw new Error(
      'Integration context is not initialized. Call initIntegrationContext() first.'
    );
  }
  return cachedContext;
}

/** Truncates all domain tables + `auth.users` and resets `invoice_seq`. */
export async function resetTestDatabase(): Promise<void> {
  const { db, tokens } = requireContext();
  tokens.clear();
  mockStorageObjects.clear();

  await db.execute(sql`
    TRUNCATE TABLE
      public.ticket_invoices, public.ticket_order_items, public.ticket_orders,
      public.shop_invoices, public.shop_order_items, public.shop_orders,
      public.cart_items, public.carts, public.media_assets,
      public.comment_reactions, public.community_inbox_reads,
      public.museum_comments, public.museum_ratings,
      public.ticket_types, public.souvenir_products, public.artifacts,
      public.museum_admins, public.museums, public.user_roles, public.users,
      auth.users
    RESTART IDENTITY CASCADE
  `);
  await db.execute(sql`ALTER SEQUENCE public.invoice_seq RESTART WITH 1`);
}

/** Inserts an `auth.users` row and registers a bearer token in the mock auth map. */
export async function seedAuthUser(
  options: { id?: string; email?: string; token?: string } = {}
): Promise<MockAuthUser> {
  const { db, tokens } = requireContext();
  const id = options.id ?? randomUUID();
  const email = options.email ?? `user-${id.slice(0, 8)}@test.local`;
  const token = options.token ?? `token-${id}`;

  await db.execute(
    sql`INSERT INTO auth.users (id) VALUES (${id}::uuid) ON CONFLICT (id) DO NOTHING`
  );
  tokens.set(token, { id, email });
  return { id, email, token };
}

/** Idempotently provisions a `public.users` profile and `normal_user` role. */
export async function seedPublicUser(
  userId: string,
  options: { displayName?: string | null; phone?: string | null } = {}
): Promise<void> {
  const { db, schema } = requireContext();
  await db
    .insert(schema.users)
    .values({
      id: userId,
      displayName: options.displayName ?? null,
      phone: options.phone ?? null,
    })
    .onConflictDoNothing();
  await db
    .insert(schema.userRoles)
    .values({ userId, role: 'normal_user' })
    .onConflictDoNothing();
}

/** Grants an `AppRole` to a user (provisioning `public.users` first if missing). */
export async function grantRole(userId: string, role: AppRole): Promise<void> {
  const { db, schema } = requireContext();
  await seedPublicUser(userId);
  await db.insert(schema.userRoles).values({ userId, role }).onConflictDoNothing();
}

/** Upserts a `museum_admins` membership row and ensures the `admin_user` role. */
export async function assignMuseumAdmin(
  museumId: string,
  userId: string,
  status: 'active' | 'suspended' | 'revoked' = 'active',
  assignedBy?: string | null
): Promise<void> {
  const { db, schema } = requireContext();
  await grantRole(userId, 'admin_user');
  await db
    .insert(schema.museumAdmins)
    .values({
      museumId,
      userId,
      status,
      assignedBy: assignedBy ?? null,
      revokedAt: status === 'revoked' ? new Date() : null,
    })
    .onConflictDoUpdate({
      target: [schema.museumAdmins.museumId, schema.museumAdmins.userId],
      set: { status, revokedAt: status === 'revoked' ? new Date() : null },
    });
}

/** Inserts a `museums` row (defaults to `published`). */
export async function seedMuseum(
  overrides: Partial<typeof schemaTypes.museums.$inferInsert> = {}
) {
  const { db, schema } = requireContext();
  const suffix = randomUUID().slice(0, 8);
  const [row] = await db
    .insert(schema.museums)
    .values({
      name: `Test Museum ${suffix}`,
      slug: `test-museum-${suffix}`,
      status: 'published',
      ...overrides,
    })
    .returning();
  return row;
}

/** Inserts a `ticket_types` row for the given museum. */
export async function seedTicketType(
  museumId: string,
  overrides: Partial<typeof schemaTypes.ticketTypes.$inferInsert> = {}
) {
  const { db, schema } = requireContext();
  const [row] = await db
    .insert(schema.ticketTypes)
    .values({
      museumId,
      name: `Standard Ticket ${randomUUID().slice(0, 6)}`,
      price: '100000.00',
      currency: 'VND',
      isAvailable: true,
      ...overrides,
    })
    .returning();
  return row;
}

/** Inserts a `souvenir_products` row for the given museum (defaults to `published`, stock 10). */
export async function seedProduct(
  museumId: string,
  overrides: Partial<typeof schemaTypes.souvenirProducts.$inferInsert> = {}
) {
  const { db, schema } = requireContext();
  const [row] = await db
    .insert(schema.souvenirProducts)
    .values({
      museumId,
      name: `Souvenir ${randomUUID().slice(0, 6)}`,
      price: '50000.00',
      currency: 'VND',
      stockQuantity: 10,
      status: 'published',
      ...overrides,
    })
    .returning();
  return row;
}

/** Inserts an `artifacts` row for the given museum (defaults to `published`). */
export async function seedArtifact(
  museumId: string,
  overrides: Partial<typeof schemaTypes.artifacts.$inferInsert> = {}
) {
  const { db, schema } = requireContext();
  const [row] = await db
    .insert(schema.artifacts)
    .values({
      museumId,
      name: `Artifact ${randomUUID().slice(0, 6)}`,
      status: 'published',
      ...overrides,
    })
    .returning();
  return row;
}

/** Inserts a `media_assets` row linked to an artifact or souvenir. */
export async function seedMediaAsset(
  museumId: string,
  entityType: 'artifact' | 'souvenir',
  entityId: string,
  overrides: Partial<typeof schemaTypes.mediaAssets.$inferInsert> = {}
) {
  const { db, schema } = requireContext();
  const suffix = randomUUID().slice(0, 8);
  const [row] = await db
    .insert(schema.mediaAssets)
    .values({
      museumId,
      entityType,
      entityId,
      mediaType: 'image',
      storageBucket: entityType === 'artifact' ? 'museum-media' : 'souvenir-media',
      storagePath: `${museumId}/${entityType}/${entityId}/${suffix}.png`,
      mimeType: 'image/png',
      sortOrder: 0,
      isPrimary: false,
      ...overrides,
    })
    .returning();
  return row;
}

/** Inserts a `museum_ratings` row for the given museum and user (ensures `public.users` exists). */
export async function seedRating(
  museumId: string,
  userId: string,
  overrides: Partial<typeof schemaTypes.museumRatings.$inferInsert> = {}
) {
  const { db, schema } = requireContext();
  await seedPublicUser(userId);
  const [row] = await db
    .insert(schema.museumRatings)
    .values({
      museumId,
      userId,
      rating: 5,
      ...overrides,
    })
    .returning();
  return row;
}

/** Inserts a `museum_comments` row for the given museum and user (ensures `public.users` exists). */
export async function seedComment(
  museumId: string,
  userId: string,
  overrides: Partial<typeof schemaTypes.museumComments.$inferInsert> = {}
) {
  const { db, schema } = requireContext();
  await seedPublicUser(userId);
  const [row] = await db
    .insert(schema.museumComments)
    .values({
      museumId,
      userId,
      parentId: null,
      rootId: null,
      depth: 0,
      content: `Comment ${randomUUID().slice(0, 6)}`,
      status: 'visible',
      ...overrides,
    })
    .returning();
  return row;
}
