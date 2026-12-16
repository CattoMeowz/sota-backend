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

/**
 * Resolves the target test database connection URL in safe priority order:
 * `TEST_DATABASE_URL` -> `DIRECT_URL` -> `DATABASE_URL`.
 */
export function resolveBootstrapDatabaseUrl(
  envVars: NodeJS.ProcessEnv = process.env
): string {
  const raw =
    envVars.TEST_DATABASE_URL?.trim() ||
    envVars.DIRECT_URL?.trim() ||
    envVars.DATABASE_URL?.trim();

  if (!raw) {
    throw new Error(
      'TEST_DATABASE_URL, DIRECT_URL, or DATABASE_URL must be set to bootstrap the test database.'
    );
  }

  return sanitizeDatabaseUrl(raw);
}

/**
 * Ensures the minimal `auth.users` stub table exists on a clean Postgres
 * instance before running Drizzle migrations (`public.users.id -> auth.users.id`).
 */
export async function bootstrapTestDb(
  databaseUrl: string = resolveBootstrapDatabaseUrl()
): Promise<void> {
  const sql = postgres(sanitizeDatabaseUrl(databaseUrl), {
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
    const url = resolveBootstrapDatabaseUrl();
    await bootstrapTestDb(url);
    console.log('[bootstrap-test-db] Ensured auth.users schema and table.');
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[bootstrap-test-db] Failed: ${message}`);
    process.exitCode = 1;
  }
}

if (process.env.NODE_ENV !== 'test' && require.main === module) {
  void main();
}
