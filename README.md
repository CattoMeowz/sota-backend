# SOTA Backend

Express and TypeScript API server for the SOTA museum management demo. It owns `/health` and `/api/v1/*` routes, request validation, Postgres RBAC checks, and transactional workflows through Drizzle ORM. Supabase Auth handles user authentication (`/auth/v1`), and Supabase Storage hosts public media buckets.

## Stack

- Node.js, TypeScript, Express
- PostgreSQL with Drizzle ORM (`postgres` driver)
- Supabase Auth (`supabase.auth.getUser`) and Supabase Storage
- Zod validation, Vitest, Supertest

## Setup

1. Install dependencies:

```bash
npm install
```

2. Create `.env` from the example file and fill in your Postgres and Supabase values:

```bash
cp .env.example .env
```

Environment variables in `.env.example`:

| Variable | Purpose |
|---|---|
| `PORT` | HTTP port (`3000` by default) |
| `CORS_ORIGIN` | Comma-separated allowed origins (defaults to `*` when empty) |
| `DATABASE_URL` | Runtime Postgres URL (Supabase transaction pooler, port `6543`) |
| `DIRECT_URL` | Direct or session pooler URL (port `5432`) for `db:migrate` |
| `TEST_DATABASE_URL` | Dedicated Postgres URL for integration tests (leave blank on production hosts) |
| `SUPABASE_URL` | Supabase project URL |
| `SUPABASE_PUBLISHABLE_KEY` | Supabase anon/publishable key |
| `SUPABASE_SECRET_KEY` | Supabase service role key (server and scripts only) |
| `SUPABASE_MUSEUM_MEDIA_BUCKET` | Public bucket name for museum and artifact media (`museum-media`) |
| `SUPABASE_SOUVENIR_MEDIA_BUCKET` | Public bucket name for souvenir product media (`souvenir-media`) |
| `SUPABASE_S3_ENDPOINT` | Optional S3-compatible endpoint |
| `SUPABASE_S3_REGION` | Optional S3 region |
| `SUPABASE_S3_ACCESS_KEY_ID` | Optional S3 access key |
| `SUPABASE_S3_SECRET_ACCESS_KEY` | Optional S3 secret key |
| `SMITHSONIAN_API_KEY` | Smithsonian Open Access API key for `seed:museums` and `seed:smithsonian` |
| `SEED_MUSEUM_ID` | Optional target museum UUID for `seed:smithsonian` |
| `SUPERADMIN_ID` | Optional superadmin UUID for `seed:museums` and `seed:souvenirs` |

## Database and Storage

Run Drizzle migrations after `DIRECT_URL` (or `DATABASE_URL`) points to your database:

```bash
npm run db:migrate
```

Create two public buckets in Supabase Storage matching your `.env` values:
- `museum-media`
- `souvenir-media`

Other Drizzle commands in `package.json`: `db:generate`, `db:push`, `db:check`, `db:studio`.

## Seeding and Admin Accounts

Run the provisioning and seed scripts in this order on a fresh database:

1. Create or promote a `super_admin` user (skip if you already have a `super_admin` UUID):

```bash
npm run admin:create-super
```

2. Seed museums and artifacts:

```bash
npm run seed:museums -- --superadmin <superadmin_id>
```

3. Seed souvenir products and media:

```bash
npm run seed:souvenirs -- --superadmin <superadmin_id>
```

4. Seed default admission ticket types for those museums:

```bash
npm run seed:ticket-types
```

Optional helpers for additional museums or admin accounts:
- `npm run seed:smithsonian -- <museum_id>`: import extra artifacts for a museum.
- `npm run seed:superadmins`: seed superadmin records from configuration.
- `npm run admin:create` and `npm run admin:grant`: create a museum admin account or grant museum access to an existing user.

## Running

```bash
npm run dev     # start dev watcher (tsx watch src/index.ts)
npm run build   # compile TypeScript to dist/
npm start       # run dist/index.js
```

Verify the server responds with `200 OK` on `GET /health`. When `SUPABASE_URL` and `SUPABASE_PUBLISHABLE_KEY` are set, `/health` reports `"supabase": "configured"`.

## Testing and Typechecking

```bash
npm run typecheck       # check app and test sources
npm run typecheck:seed  # check scripts/ via tsconfig.scripts.json
npm test                # run Vitest suite once
npm run test:watch      # run Vitest in watch mode
```

Unit and route tests mock Supabase Auth, Storage, and Drizzle database clients so they run offline without database credentials.

Database integration tests and `npx tsx scripts/bootstrap-test-db.ts` require a valid `postgres://` or `postgresql://` `TEST_DATABASE_URL` pointing to a dedicated, disposable Postgres database. The bootstrap script never falls back to `DIRECT_URL`/`DATABASE_URL` and refuses to run when `TEST_DATABASE_URL` shares the same `host:port/database` as either of them (a URL-level check; it cannot detect the same database reached via different pooler/direct hostnames).

## Project Documentation

- [AGENTS.md](AGENTS.md): engineering constraints and architecture rules
- [docs/api-contract.md](docs/api-contract.md): REST endpoints, query parameters, payloads, and error codes
- [docs/auth-guide.md](docs/auth-guide.md): role model (`normal_user`, `admin_user`, `super_admin`) and security checks
- [docs/database-design.md](docs/database-design.md): table schemas, indexes, transaction rules, and out-of-scope boundaries
