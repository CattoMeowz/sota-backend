import 'dotenv/config';
import postgres from 'postgres';

/**
 * Strips Prisma-specific `?pgbouncer=true` query parameter if present so
 * Postgres.js does not forward it as an unknown startup parameter.
 */
export function sanitizeDatabaseUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  parsed.searchParams.delete('pgbouncer');
  return parsed.toString();
}

function databaseIdentity(rawUrl: string): string {
  const u = new URL(sanitizeDatabaseUrl(rawUrl));
  if (u.protocol !== 'postgres:' && u.protocol !== 'postgresql:') {
    throw new Error('Unsupported database URL protocol');
  }
  if (!u.hostname) {
    throw new Error('Database URL host is required');
  }
  const path = u.pathname.replace(/\/+$/, '') || '/';
  return `${u.hostname.toLowerCase()}:${u.port || '5432'}${path}`;
}

/**
 * Resolves `TEST_DATABASE_URL` exclusively for test database operations.
 * Never falls back to `DIRECT_URL` or `DATABASE_URL`. The equality guard is
 * defense-in-depth (it cannot detect the same Supabase DB reached via
 * different pooler/direct hostnames).
 */
export function resolveTestDatabaseUrl(
  envVars: NodeJS.ProcessEnv = process.env
): string {
  const raw = envVars.TEST_DATABASE_URL?.trim();
  if (!raw) {
    throw new Error(
      'TEST_DATABASE_URL is required and must point to a dedicated, disposable test database. This script never falls back to DIRECT_URL or DATABASE_URL.'
    );
  }

  let target: string;
  try {
    target = databaseIdentity(raw);
  } catch {
    throw new Error('TEST_DATABASE_URL is not a valid Postgres connection URL.');
  }

  for (const name of ['DATABASE_URL', 'DIRECT_URL'] as const) {
    const otherRaw = envVars[name]?.trim();
    if (!otherRaw) {
      continue;
    }

    let otherIdentity: string;
    try {
      otherIdentity = databaseIdentity(otherRaw);
    } catch {
      continue;
    }

    if (otherIdentity === target) {
      throw new Error(
        `TEST_DATABASE_URL points to the same database as ${name}. Refusing to bootstrap; use a dedicated test database.`
      );
    }
  }

  return sanitizeDatabaseUrl(raw);
}

/**
 * Ensures the minimal `auth.users` stub table exists on a clean Postgres
 * instance before running Drizzle migrations (`public.users.id -> auth.users.id`).
 * Always resolves and validates `TEST_DATABASE_URL` internally via
 * `resolveTestDatabaseUrl()` so callers cannot bypass URL safety checks.
 */
export async function bootstrapTestDb(
  envVars: NodeJS.ProcessEnv = process.env
): Promise<void> {
  const databaseUrl = resolveTestDatabaseUrl(envVars);
  const sql = postgres(databaseUrl, {
    max: 1,
    onnotice: () => {},
  });

  try {
    await sql`CREATE SCHEMA IF NOT EXISTS auth`;
    await sql`
      CREATE TABLE IF NOT EXISTS auth.users (
        id uuid PRIMARY KEY
      )
    `;
  } finally {
    await sql.end();
  }
}

export async function main(): Promise<void> {
  try {
    await bootstrapTestDb();
    console.log(
      '[bootstrap-test-db] Ensured auth.users schema and table on TEST_DATABASE_URL.'
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[bootstrap-test-db] Failed: ${message}`);
    process.exitCode = 1;
  }
}

if (process.env.NODE_ENV !== 'test' && require.main === module) {
  void main();
}
