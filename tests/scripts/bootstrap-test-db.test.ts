import { describe, expect, it } from 'vitest';
import {
  bootstrapTestDb,
  resolveTestDatabaseUrl,
  sanitizeDatabaseUrl,
} from '../../scripts/bootstrap-test-db';

describe('bootstrap-test-db URL resolution', () => {
  it('strips pgbouncer query parameter without touching other params', () => {
    expect(
      sanitizeDatabaseUrl(
        'postgres://user:pass@localhost:5432/testdb?pgbouncer=true&sslmode=disable'
      )
    ).toBe('postgres://user:pass@localhost:5432/testdb?sslmode=disable');
  });

  it('rejects when TEST_DATABASE_URL is missing or blank', () => {
    expect(() =>
      resolveTestDatabaseUrl({
        DATABASE_URL: 'postgres://u:p@localhost:5432/app',
        DIRECT_URL: 'postgres://u:p@localhost:5432/app',
      })
    ).toThrow(/TEST_DATABASE_URL is required/);

    expect(() =>
      resolveTestDatabaseUrl({
        TEST_DATABASE_URL: '   ',
        DATABASE_URL: 'postgres://u:p@localhost:5432/app',
      })
    ).toThrow(/TEST_DATABASE_URL is required/);
  });

  it('rejects invalid or non-Postgres TEST_DATABASE_URL schemes', () => {
    for (const badUrl of [
      'not-a-valid-url',
      'http://localhost:5432/testdb',
      'https://localhost:5432/testdb',
      'mysql://user:pass@localhost:3306/testdb',
      'postgres:///testdb',
    ]) {
      expect(() =>
        resolveTestDatabaseUrl({
          TEST_DATABASE_URL: badUrl,
        })
      ).toThrow(/not a valid Postgres connection URL/);
    }
  });

  it('rejects when TEST_DATABASE_URL points to the same DB as DATABASE_URL even with a different username', () => {
    expect(() =>
      resolveTestDatabaseUrl({
        TEST_DATABASE_URL: 'postgres://test_role:pw1@localhost:5432/app',
        DATABASE_URL:
          'postgres://prod_role:pw2@LOCALHOST/app?pgbouncer=true',
      })
    ).toThrow(/same database as DATABASE_URL/);
  });

  it('rejects when TEST_DATABASE_URL points to the same DB as DIRECT_URL with a different username', () => {
    expect(() =>
      resolveTestDatabaseUrl({
        TEST_DATABASE_URL: 'postgres://role_a:pw1@db.example.com/sota/',
        DIRECT_URL: 'postgres://role_b:pw2@DB.EXAMPLE.COM:5432/sota',
      })
    ).toThrow(/same database as DIRECT_URL/);
  });

  it('accepts dedicated postgres:// and postgresql:// TEST_DATABASE_URLs', () => {
    const resolved = resolveTestDatabaseUrl({
      TEST_DATABASE_URL:
        'postgres://postgres:postgres@localhost:5433/sota_test?pgbouncer=true',
      DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/sota_prod',
      DIRECT_URL: 'postgres://postgres:postgres@localhost:5432/sota_prod',
    });

    expect(resolved).toBe(
      'postgres://postgres:postgres@localhost:5433/sota_test'
    );

    const resolvedPostgresql = resolveTestDatabaseUrl({
      TEST_DATABASE_URL:
        'postgresql://postgres:postgres@localhost:5433/sota_test',
      DATABASE_URL: 'postgres://postgres:postgres@localhost:5432/sota_prod',
    });

    expect(resolvedPostgresql).toBe(
      'postgresql://postgres:postgres@localhost:5433/sota_test'
    );
  });

  it('enforces resolveTestDatabaseUrl inside bootstrapTestDb before connecting', async () => {
    await expect(
      bootstrapTestDb({
        DATABASE_URL: 'postgres://u:p@localhost:5432/app',
      })
    ).rejects.toThrow(/TEST_DATABASE_URL is required/);

    await expect(
      bootstrapTestDb({
        TEST_DATABASE_URL: 'http://localhost:5432/testdb',
      })
    ).rejects.toThrow(/not a valid Postgres connection URL/);

    await expect(
      bootstrapTestDb({
        TEST_DATABASE_URL: 'postgres://test_role:p1@localhost:5432/app',
        DATABASE_URL: 'postgres://prod_role:p2@localhost:5432/app',
      })
    ).rejects.toThrow(/same database as DATABASE_URL/);
  });
});
