# API Contract (Demo) — Museum Management System

A traditional **application-first** Express.js + TypeScript server owns the HTTP API (`/health`, `/api/v1/*`), all business logic, validation, authorization/RBAC, user provisioning, and orchestration via Drizzle ORM over `DATABASE_URL`. Postgres stores application data, **Supabase Auth** (`/auth/v1`) handles user authentication, and **Supabase Storage** holds uploaded media objects (see `docs/auth-guide.md` and `docs/database-design.md`).

> Keep this contract updated when adding or changing Express routes. Do not expose direct PostgREST (`/rest/v1`) data endpoints to clients.

## 0. Operational endpoints

| Method | Path | Who | Returns |
|---|---|---|---|
| GET | `/health` | public | `200` `{status, uptime, timestamp, supabase}` (`supabase` is `"configured"` or `"not_configured"`) |

## 1. Conventions

### Base URL and headers

Base: `<express-server-origin>/api/v1` (Auth endpoints are on Supabase: `https://<project-ref>.supabase.co/auth/v1`).

| Header | Required | Value |
|---|---|---|
| `Authorization` | Protected routes | `Bearer <supabase_access_token>` |
| `Content-Type` | JSON writes | `application/json` (`multipart/form-data` for media uploads) |

### Pagination & Query parameters

- List endpoints accept `limit` (default `24`, max `100`) and `offset` (default `0`).
- Responses wrap collections consistently as `{ data, pagination: { limit, offset, total } }` and single resources as `{ data }`.

### Data formats & Errors

- IDs are UUIDs; timestamps are ISO 8601 UTC; dates are `YYYY-MM-DD`; money is a decimal string/number in VND (`numeric(12, 2)`).
- Missing or invalid token → `401`; insufficient role or museum membership → `403`; missing or invisible resource → `404`; unique/FK conflict → `409`; validation or business rule failure → `400`; payload or file size exceeds limit → `413`.
- Error shape: `{"error": {"code": "<error_token>", "message": "<human_readable_message>", "details"?: ...}}`. Clients branch on `error.code`, not on `error.message`.
- Clients never send `user_id`, `created_at`, `updated_at`, `completed_at`, `created_by`, `root_id`, `depth`, `edited_at`, `deleted_at`, `moderated_by`, `moderated_at`, generated columns (`line_total`, `total_amount`), `payment_status`, `entry_code`, or `shipping_fee`.

## 2. Auth endpoints (Supabase Auth)

Clients use `@supabase/supabase-js` (with the publishable key) against Supabase GoTrue (`/auth/v1`):

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/auth/v1/signup` | `{email, password}` | User, or session if email confirmation is disabled |
| POST | `/auth/v1/token?grant_type=password` | `{email, password}` | `{access_token, refresh_token, expires_in, user}` |
| POST | `/auth/v1/token?grant_type=refresh_token` | `{refresh_token}` | Same session shape |
| GET | `/auth/v1/user` | — | Current user |
| PUT | `/auth/v1/user` | `{password}` | Updated user |
| POST | `/auth/v1/logout` | — | `204` |
| POST | `/auth/v1/recover` | `{email}` | `200` |
| GET | `/auth/v1/verify?token=...&type=signup\|recovery` | — | Email-link redirect |

- Express lazily and idempotently provisions `public.users` and `user_roles(normal_user)` on the first authenticated request (`ensureUserProvisioned`), without relying on a DB signup trigger.
- Roles are not read from JWT claims; Express checks Postgres on each request so role changes apply immediately.

## 3. Profile, roles, memberships

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/v1/me` | authenticated | Returns own profile (`id`, `display_name`, `phone`), `roles`, and active `managed_museums` (`museum_id`, `status`) |
| PATCH | `/api/v1/me` | authenticated | Body: `{display_name?, phone?}` only |
| GET | `/api/v1/admin/users` | `super_admin` | List all user profiles with roles and museum memberships |

No API endpoints exist to create/update/delete `user_roles` or `museum_admins`; provisioning is SQL (see `docs/auth-guide.md` §3). `users` has no delete endpoint.

## 4. Catalog — public reads

No token required. Only `published` museums and their `published` / available children are returned.

| Method | Path | Notes |
|---|---|---|
| GET | `/api/v1/museums` | List published museums (`limit`, `offset`, ordered by `created_at` desc); each includes compact `rating_summary: { average_rating, rating_count }` |
| GET | `/api/v1/museums/:slug` | Published museum detail with full `rating_summary` (`{ average_rating, rating_count, rating_breakdown }`), sibling `comment_count` (`status = 'visible'`), embedded published `artifacts` (with `primary_media`), `souvenir_products` (with `primary_media`), and available `ticket_types` |
| GET | `/api/v1/museums/:museumId/artifacts` | Published artifacts of a published museum (each with `primary_media`) |
| GET | `/api/v1/artifacts/:id` | Published artifact detail (with `primary_media`; requires parent museum `published`) |
| GET | `/api/v1/products` | List published souvenir products across published museums (`museum_id?`, `museum_slug?`, `limit`, `offset`; each with `museum_slug`, `museum_name`, and `primary_media`) |
| GET | `/api/v1/museums/:museumId/products` | Published souvenir products of a published museum (each with `primary_media`) |
| GET | `/api/v1/products/:id` | Published souvenir product detail (with `primary_media`; requires parent museum `published`) |
| GET | `/api/v1/museums/:museumId/ticket-types` | Available ticket types of a published museum |
| GET | `/api/v1/media` | Query: `entity_type=artifact\|souvenir&entity_id=:id`; ordered by `sort_order` asc (requires parent museum & entity `published`) |

A published artifact or product inside a `draft` or `archived` museum returns `404` publicly.

## 5. Catalog & media — admin reads and writes

`admin_user` requires an `active` `museum_admins` row for the target museum; `super_admin` is unrestricted.

Admin reads include `draft` and `archived` rows for managed museums:

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/v1/admin/museums` | admin | Managed museums (all statuses); `super_admin` sees all |
| POST | `/api/v1/admin/museums` | `super_admin` | `{name, slug, description?, address?, city?, cover_image_path?, status?}` |
| PATCH | `/api/v1/admin/museums/:id` | `super_admin` / museum admin | Mutable museum fields, including `status` |
| GET | `/api/v1/admin/museums/:museumId/artifacts` | admin | All statuses |
| POST | `/api/v1/admin/museums/:museumId/artifacts` | admin | `{name, description?, period?, inventory_code?, status?}` |
| PATCH | `/api/v1/admin/artifacts/:id` | admin | Same fields; `status` used to publish/archive |
| GET | `/api/v1/admin/museums/:museumId/products` | admin | All statuses, including `stock_quantity` |
| POST | `/api/v1/admin/museums/:museumId/products` | admin | `{name, description?, sku?, price, stock_quantity?, status?}` |
| PATCH | `/api/v1/admin/products/:id` | admin | Including `price`, `stock_quantity`, `status` (restock) |
| GET | `/api/v1/admin/museums/:museumId/ticket-types` | admin | Including unavailable types |
| POST | `/api/v1/admin/museums/:museumId/ticket-types` | admin | `{name, description?, price, is_available?}` |
| PATCH | `/api/v1/admin/ticket-types/:id` | admin | Including `price`, `is_available` |
| GET | `/api/v1/admin/media` | admin | Query: `museum_id` (required), `entity_type?`, `entity_id?`, `limit`, `offset`. Each row includes a nullable `entity_name`, including draft and archived targets. Ordered by `sort_order` asc, `created_at` desc, `id` asc. |
| POST | `/api/v1/admin/media` | admin | `multipart/form-data`: `file` + `{museum_id, entity_type, entity_id, media_type, sort_order?, is_primary?}` |
| PATCH | `/api/v1/admin/media/:id` | admin | `{sort_order?, is_primary?}` |
| DELETE | `/api/v1/admin/media/:id` | admin | Deletes `media_assets` row + best-effort Storage object deletion |

- Catalog rows (`museums`, `artifacts`, `souvenir_products`, `ticket_types`) are archived via `PATCH` (`status: "archived"` or `is_available: false`), never hard-deleted. No DELETE endpoints exist for them.
- `museum_id` cannot be changed after creation. `created_by` is set server-side from the authenticated user.
- Price/stock edits do not affect existing orders or their snapshots.

## 6. Carts

All cart routes require authentication and operate only on the caller's own carts.

| Method | Path | Body / Query | Notes |
|---|---|---|---|
| GET | `/api/v1/carts` | — | Own `active` carts (one per museum) with `items` and product summary |
| POST | `/api/v1/carts` | `{museum_id}` | Creates active cart; duplicate active cart for same museum → `409` |
| PATCH | `/api/v1/carts/:id` | `{status: "abandoned"}` | Only `"abandoned"` is client-settable; `"converted"` is set by checkout |
| DELETE | `/api/v1/carts/:id` | — | Own non-`converted` cart (`converted` carts kept for order history) |
| POST | `/api/v1/carts/:cartId/items` | `{product_id, quantity}` | Duplicate product in same cart → `409`; product must belong to cart's museum (`400`) |
| PATCH | `/api/v1/carts/:cartId/items/:itemId` | `{quantity}` | Updates quantity (`> 0`) |
| DELETE | `/api/v1/carts/:cartId/items/:itemId` | — | Removes item |

Stock and price are re-checked at checkout, not when adding to the cart.

## 7. Ticket orders & invoices

No direct POST/PATCH/DELETE on invoices or order totals.

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/v1/ticket-orders` | authenticated | Body: `{museum_id, visit_date, time_slot, items: [{ticket_type_id, quantity}]}`. Creates order + items from current prices, runs fake payment (`confirmed`/`paid`), generates `entry_code`, creates `TKT-` invoice. Returns order with items and invoice. |
| GET | `/api/v1/ticket-orders` | authenticated | Own ticket orders (`limit`, `offset`), each with `items` (including `ticket_type_name`) and `invoice` |
| GET | `/api/v1/ticket-orders/:id` | owner / museum admin | Order detail with `items` (including `ticket_type_name`) and `invoice` |
| POST | `/api/v1/ticket-orders/:id/cancel` | owner / museum admin | Allowed while `confirmed` and before `visit_date` (`Asia/Ho_Chi_Minh`). Sets `cancelled`; no refund. |
| GET | `/api/v1/admin/museums/:museumId/ticket-orders` | admin | Gate list for managed museum (filterable by `visit_date`, `status`) |
| POST | `/api/v1/admin/ticket-orders/redeem` | admin | Body: `{entry_code}`. Requires active membership in order's museum, `status = confirmed`, and `visit_date` = today in `Asia/Ho_Chi_Minh`. Sets `used` / `used_at`. |

`POST /api/v1/ticket-orders` error codes: `museum_not_available`, `ticket_type_unavailable`, `invalid_time_slot`, `invalid_visit_date`, `invalid_items`.

`POST /api/v1/admin/ticket-orders/redeem` error codes: `entry_code_not_found`, `not_museum_admin`, `order_not_confirmed`, `wrong_visit_date`, `already_used`.

`POST /api/v1/ticket-orders/:id/cancel` error codes: `order_not_found`, `not_owner_or_admin`, `order_not_cancellable`, `visit_date_passed`.

## 8. Shop orders & invoices

| Method | Path | Who | Notes |
|---|---|---|---|
| POST | `/api/v1/carts/:cartId/checkout` | authenticated | Body: `{shipping_name, shipping_phone, shipping_address, shipping_city?}`. Locks cart & products, re-checks published status/stock using current product prices, applies server-side flat `shipping_fee` of 30,000 VND (`30000.00`), decrements stock, runs fake payment (`confirmed`/`paid`), creates `SHP-` invoice, marks cart `converted`. |
| GET | `/api/v1/shop-orders` | authenticated | Own shop orders (`limit`, `offset`) |
| GET | `/api/v1/shop-orders/:id` | owner / museum admin | Order detail with items and invoice |
| POST | `/api/v1/carts/:cartId/vnpay-checkout` | authenticated cart owner | Same shipping fields as simulation checkout, plus `expected_total` (VND decimal string ending in optional `.00`). Express recalculates the amount and rejects a stale total. Returns `{order_id, payment_url}` on the sandbox host. |
| GET | `/api/v1/shop-orders/:id/vnpay-link` | order owner | Reissues the URL for the same unpaid, unexpired sandbox order. |
| GET | `/api/v1/payments/vnpay/ipn` | verified VNPay HMAC | Returns VNPay's `{RspCode, Message}` response. Checks merchant, reference, amount and final result before a transactional update. The browser return is read-only. |
| POST | `/api/v1/shop-orders/:id/cancel` | owner / museum admin | Allowed while `confirmed` and before `shipped`. Sets `cancelled` and restores `stock_quantity`; no refund. |
| GET | `/api/v1/admin/museums/:museumId/shop-orders` | admin | Fulfillment queue for managed museum (filterable by `status`) |
| PATCH | `/api/v1/admin/shop-orders/:id/fulfillment` | admin | Body: `{status: "shipped" \| "completed"}`. Allows `confirmed → shipped → completed`; sets `completed_at` when transitioning to `completed`. |

Shop orders expose `payment_method` (`simulation` by default, or `vnpay_sandbox`) and nullable `payment_expires_at`. Pending sandbox orders have no invoice. Status remains pending if the browser returns before IPN.

`POST /api/v1/carts/:cartId/checkout` error codes: `cart_not_found`, `cart_not_active`, `cart_empty`, `product_unavailable`, `out_of_stock`.

`PATCH /api/v1/admin/shop-orders/:id/fulfillment` error codes: `order_not_found`, `not_museum_admin`, `invalid_transition`.

`POST /api/v1/shop-orders/:id/cancel` error codes: `order_not_found`, `not_owner_or_admin`, `order_not_cancellable`, `already_shipped`.

## 9. Storage

Buckets `museum-media` and `souvenir-media` are public. Object keys follow `{museum_id}/{entity_type}/{entity_id}/{random_filename}`.

- Admin uploads go through `POST /api/v1/admin/media` (`multipart/form-data`). Maximum file size is 10 MB (files exceeding limit return `413 payload_too_large`). Express validates museum admin scope, file size, binary signature, MIME type (`image/jpeg`, `image/png`, `image/webp`, `video/mp4`, `video/webm`), and matching extension before uploading to Supabase Storage (or S3-compatible endpoint) and inserting the `media_assets` row.
- Public reads use the bucket public URL (`GET /storage/v1/object/public/{bucket}/{path}`); signed URLs are not used in this demo.

## 10. Museum stats — admin

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/v1/admin/museums/:museumId/stats` | admin | Overview totals and time series. A single-day range includes 24 hourly ticket buckets. |
| GET | `/api/v1/admin/museums/:museumId/stats/report` | admin | Detailed report with `kind=ticket\|shop` (default `ticket`), daily totals, and paginated rows. |

Both routes use inclusive `from` and `to` dates (`YYYY-MM-DD`) in `Asia/Ho_Chi_Minh`. `to` defaults to today and `from` defaults to 29 days before `to`. Authentication and museum permissions follow §5.

### Overview

`/stats` returns `{data: {museum_id, from, to, timezone, currency, summary, daily, hourly?}}`. Revenue and sold tickets are grouped by order creation time for paid orders, including paid tickets later cancelled. `pending_shop_orders` counts current `confirmed` orders independently of the date range. For `from = to`, `hourly` contains 24 entries with `hour` (0–23), `tickets_sold`, and `ticket_revenue`, including zeroes for empty hours. For example, Overview for December 17 requests `/stats?from=2026-12-17&to=2026-12-17`.

### Detailed report

`/stats/report` returns `{data: {kind, from, to, timezone, limit, offset, total, revenue, daily, rows, ...}}`. `limit` defaults to 24 (max 100) and `offset` defaults to 0. Pagination applies only to `rows`. `revenue` and the daily `{date, revenue}` series (dates with matching paid orders, ordered ascending) cover the full range. Monetary amounts are decimal strings in VND (`"0.00"` when empty).

| Kind | Period and totals | Row fields |
|---|---|---|
| `ticket` | Paid ticket orders by `created_at`. Includes `tickets_sold` and `by_type: [{id, name, quantity, lines}]`. `total` counts ticket lines. | `id`, `order_id`, `created_at`, `ticket_type_name`, `quantity`, `line_total` |
| `shop` | Paid, completed shop orders by `completed_at`. Revenue sums `subtotal`. `total` counts orders and `missing_delivery_date` counts paid, completed orders without a completion timestamp across the museum. | `id`, `completed_at`, `subtotal`, `shipping_fee` |

Both routes may return `validation_error`, `invalid_date_range` (400), `not_museum_admin` (403), or `not_found` (404). An unauthenticated request returns 401.

## 11. Museum ratings & nested comments

Ratings (`museum_ratings`) and comments (`museum_comments`) are separate, independent resources. Any authenticated user can rate or comment on a `published` museum (no verified-visit ticket requirement). All public and user endpoints hide `draft`/`archived` museums (`404 not_found`, or omitted from `/me/*` lists). See `docs/museum-ratings-and-comments-guide.md` for full frontend examples.

### Ratings (1 per user per museum)

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/v1/museums/:museumId/rating-summary` | public | Requires `published` museum. Returns `{ data: { museum_id, average_rating, rating_count, rating_breakdown: { "1".."5" } } }`. `average_rating` is `number \| null` rounded to 2 decimals (`null` when `rating_count === 0`). |
| PUT | `/api/v1/museums/:museumId/rating` | authenticated | Body (`.strict()`): `{ rating: int 1..5 }`. Idempotent upsert for caller on a `published` museum. Returns `200 { data: { id, museum_id, user_id, rating, created_at, updated_at } }`. |
| DELETE | `/api/v1/museums/:museumId/rating` | authenticated | Hard-deletes caller's rating on a `published` museum. Returns `200 { data: { id, deleted: true } }` (`404 not_found` if museum not published or rating missing). |
| GET | `/api/v1/me/ratings` | authenticated | Query: `limit?`, `offset?`, `museum_id?` (UUID). Returns caller's own ratings on `published` museums only, ordered by `updated_at` desc, `id` asc. Each item adds `museum_name` and `museum_slug`. |

### Nested comments (many per user per museum, max depth `5`)

| Method | Path | Who | Notes |
|---|---|---|---|
| GET | `/api/v1/museums/:museumId/comments` | public | Query: `limit?`, `offset?`, `sort=newest\|oldest` (default `newest`). Paginates top-level threads (`depth = 0`) of a `published` museum with nested `replies` ordered chronologically (`created_at` asc, `id` asc). Non-visible (`hidden`/`deleted`) nodes with `>= 1` visible descendant render as redacted tombstones (`user_id`, `author_display_name`, `content`, `edited_at` all `null`); non-visible nodes with no visible descendants are pruned and excluded from `pagination.total`. |
| POST | `/api/v1/museums/:museumId/comments` | authenticated | Body (`.strict()`): `{ content: string (trimmed 1..2000, no NUL), parent_id?: uuid \| null }`. Creates a top-level comment (`depth = 0`, `root_id = null`) or reply (`depth = parent.depth + 1 <= 5`, `root_id = parent.root_id ?? parent.id`) on a `published` museum. Returns `201 { data: UserMuseumComment }`. |
| GET | `/api/v1/me/comments` | authenticated | Query: `limit?`, `offset?`, `museum_id?` (UUID). Returns caller's non-deleted (`visible` and `hidden`) comments on `published` museums only, ordered `created_at` desc, `id` asc. Adds `museum_name`, `museum_slug`; omits internal moderation fields. |
| PATCH | `/api/v1/comments/:id` | author | Body (`.strict()`): `{ content }`. Updates own `visible` comment on a `published` museum; sets `edited_at` and `updated_at`. Returns `200 { data: UserMuseumComment }`. |
| DELETE | `/api/v1/comments/:id` | author | Uniform soft-tombstone on own `visible` comment on a `published` museum (`status = 'deleted'`, `content = null`, `deleted_at = now()`, `edited_at` unchanged). Preserves child replies. Returns `200 { data: { id, deleted: true } }`. |
| GET | `/api/v1/admin/museums/:museumId/comments` | admin | Query: `limit?`, `offset?`, `sort=newest\|oldest`, `status=visible\|hidden\|deleted?`, `parent_id?` (UUID). Flat list across any museum status and all comment statuses (`AdminMuseumComment` includes `deleted_at`, `moderated_by`, `moderated_at`, `moderation_reason`; `content` is `string \| null`). |
| PATCH | `/api/v1/admin/comments/:id` | admin | Body (`.strict()`): `{ status: "visible" \| "hidden", moderation_reason?: string \| null }` (trimmed 1..500, no NUL; non-null `moderation_reason` rejected when `status = "visible"`). Toggles visibility only (never modifies `content` or `edited_at`). Restoring to `"visible"` clears `moderated_by`, `moderated_at`, `moderation_reason` to `null`. Returns `200 { data: AdminMuseumComment }`. |

- **Author `PATCH`/`DELETE /api/v1/comments/:id` check order:** missing, already `deleted`, or parent museum not `published` → `404 not_found`; caller is not author → `403 forbidden`; comment is `hidden` → `403 comment_hidden` (prevents editing or delete-and-repost evasion of moderation).
- **Per-route field restrictions:** author comment writes accept only `{ content, parent_id? }` (`POST`) or `{ content }` (`PATCH`); admin moderation accepts only `{ status, moderation_reason? }` (never `content`). `author_display_name` comes from `users.display_name` (nullable); `phone` and `email` are never exposed.
- **Error codes:** `validation_error` (400), `invalid_json` (400), `max_reply_depth_exceeded` (400), `comment_deleted` (400), `unauthorized` (401), `forbidden` (403), `comment_hidden` (403), `not_museum_admin` (403), `not_found` (404), `parent_comment_not_found` (404).

## 12. Not provided

No endpoints for role/membership provisioning, production payments, refunds, audit logs, account deletion, capacity checks, configurable slots, multi-museum carts/orders, per-person QR codes, verified-visit rating/comment gating, comment likes/reactions/media uploads, search, or notifications. Catalog rows are never deleted, only archived; invoices are never modified.
