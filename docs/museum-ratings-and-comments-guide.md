# Museum Ratings & Nested Comments — Feature & Frontend Integration Guide

This guide documents the **museum ratings** (`museum_ratings`) and **threaded comments** (`museum_comments`) feature added to `sota-backend`: what changed in the backend, exact API contracts and TypeScript DTOs, frontend integration examples, error handling, UX/performance tips, and operational / future enhancement notes.

For concise system references, see `docs/database-design.md`, `docs/api-contract.md` (§4, §11), and `docs/auth-guide.md`.

---

## 1. Summary of What Changed

### Architecture & Key Design Decisions
- **Separate, independent resources:**
  - **`museum_ratings`**: One integer star rating (`1`–`5`) per user per museum. Users can rate a museum without writing a comment, update their rating idempotently, or remove it.
  - **`museum_comments`**: Unlimited comments per user per museum, completely independent of ratings, supporting nested/threaded replies via `parent_id`, `root_id`, and `depth` (`0` = top-level, `1`–`5` = nested replies; maximum reply depth `5`, i.e., 6 levels total).
- **Open to all authenticated users on `published` museums:** No verified-visit ticket check is required. Public and `/me/*` endpoints hide `draft` and `archived` museums (`404 not_found` or omitted from `/me/*` results).
- **Application-first (zero DB triggers, RPCs, or RLS business logic):**
  - Both tables enable Postgres RLS (`.enableRLS()`) with no public PostgREST policies, matching all existing tables.
  - Rating summaries (`average_rating`, `rating_count`, `rating_breakdown`) and visible `comment_count` are computed live via indexed SQL `GROUP BY` / `COUNT` queries in Express/Drizzle — no denormalized counter columns on `museums`.
  - `updated_at` is managed by Drizzle (`$onUpdate`), and concurrency-sensitive comment writes (`POST` replies, author `PATCH`/`DELETE`, admin `PATCH`) run inside `db.transaction(...)` with `FOR UPDATE` row locks.
- **Thread-safe soft-tombstones & pruning:**
  - Author `DELETE /api/v1/comments/:id` always soft-tombstones the row (`status = 'deleted'`, `content = null`, `deleted_at = now()`, leaving `edited_at` unchanged) so child replies are never orphaned or destroyed.
  - Public comment listing loads paginated top-level threads plus all nested descendants in **2 flat SQL queries** (using `root_id` — zero N+1 queries and zero recursive CTEs) and runs a bottom-up DFS in Express:
    - Any `hidden` or `deleted` node with **at least one visible descendant** is returned as a **redacted tombstone** (`user_id: null`, `author_display_name: null`, `content: null`, `edited_at: null`, `status: 'hidden' | 'deleted'`, `replies: [...]`), never leaking hidden text, author identity, or moderation metadata.
    - Any `hidden` or `deleted` node with **zero visible descendants** is pruned completely and excluded from `pagination.total`.

### Files Added / Modified
- **Database & Migration:**
  - `src/db/schema/enums.ts`: added `commentStatusEnum` (`comment_status`: `'visible' | 'hidden' | 'deleted'`).
  - `src/db/schema/museum-ratings.ts`: `museumRatings` table (3 indexes, 1 `CHECK`, 2 FKs) and constants `RATING_MIN = 1`, `RATING_MAX = 5`.
  - `src/db/schema/museum-comments.ts`: `museumComments` table (6 indexes, 5 `CHECK`s, 5 FKs including self-FKs on `parent_id` and `root_id`) and constants `COMMENT_MAX_DEPTH = 5`, `COMMENT_CONTENT_MAX_LENGTH = 2000`, `COMMENT_MODERATION_REASON_MAX_LENGTH = 500`.
  - `src/db/schema/index.ts`: re-exported both schema modules.
  - `drizzle/0005_glossy_mentor.sql` (+ `drizzle/meta/0005_snapshot.json`, `drizzle/meta/_journal.json`).
- **Validation, Services & Routes:**
  - `src/lib/validation.ts`: Zod v4 `.strict()` schemas for rating/comment payloads and query parameters.
  - `src/services/ratings.ts` & `src/routes/ratings.ts`: 4 rating endpoints + live aggregation helpers (`getMuseumRatingBreakdown`, `attachMuseumRatingSummaries`).
  - `src/services/comments.ts` & `src/routes/comments.ts`: 7 comment endpoints + `buildPublicCommentTree` + `getMuseumVisibleCommentCount`.
  - `src/services/catalog.ts`: `GET /api/v1/museums` now attaches compact `rating_summary` via a single batch query; `GET /api/v1/museums/:slug` now attaches full `rating_summary` and top-level `comment_count` in parallel with existing catalog queries.
  - `src/routes/index.ts`: mounted `ratingsRouter` and `commentsRouter` on `/api/v1`.

---

## 2. Quick Reference: Endpoints & Data Shapes

### Endpoint Table

| Area | Method | Path | Auth / Role | Success Status & Shape |
|---|---|---|---|---|
| Catalog | `GET` | `/api/v1/museums` | Public | `200` `{ data: PublicMuseumWithRatingItem[], pagination }` |
| Catalog | `GET` | `/api/v1/museums/:slug` | Public | `200` `{ data: PublicMuseumDetail }` (adds `rating_summary` + `comment_count`) |
| Ratings | `GET` | `/api/v1/museums/:museumId/rating-summary` | Public | `200` `{ data: MuseumRatingSummary }` |
| Ratings | `PUT` | `/api/v1/museums/:museumId/rating` | Authenticated | `200` `{ data: UserMuseumRating }` (idempotent upsert) |
| Ratings | `DELETE` | `/api/v1/museums/:museumId/rating` | Authenticated | `200` `{ data: DeleteResult }` |
| Ratings | `GET` | `/api/v1/me/ratings` | Authenticated | `200` `{ data: OwnMuseumRating[], pagination }` |
| Comments | `GET` | `/api/v1/museums/:museumId/comments` | Public | `200` `{ data: PublicMuseumCommentNode[], pagination }` |
| Comments | `POST` | `/api/v1/museums/:museumId/comments` | Authenticated | `201` `{ data: UserMuseumComment }` |
| Comments | `GET` | `/api/v1/me/comments` | Authenticated | `200` `{ data: OwnMuseumComment[], pagination }` |
| Comments | `PATCH` | `/api/v1/comments/:id` | Author | `200` `{ data: UserMuseumComment }` |
| Comments | `DELETE` | `/api/v1/comments/:id` | Author | `200` `{ data: DeleteResult }` |
| Admin | `GET` | `/api/v1/admin/museums/:museumId/comments` | Active museum admin / `super_admin` | `200` `{ data: AdminMuseumComment[], pagination }` |
| Admin | `PATCH` | `/api/v1/admin/comments/:id` | Active museum admin / `super_admin` | `200` `{ data: AdminMuseumComment }` |

### TypeScript DTOs (Ready to Paste in Frontend)

```ts
export interface ApiResponse<T> {
  data: T;
}

export interface ApiPaginatedResponse<T> {
  data: T[];
  pagination: {
    limit: number;
    offset: number;
    total: number;
  };
}

export interface ApiErrorResponse {
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
}

export interface DeleteResult {
  id: string;
  deleted: boolean;
}

// --- Ratings ---

export type RatingBreakdown = {
  '1': number;
  '2': number;
  '3': number;
  '4': number;
  '5': number;
};

export interface CompactRatingSummary {
  average_rating: number | null; // Rounded to 2 decimals; null when rating_count === 0
  rating_count: number;
}

export interface FullRatingSummary extends CompactRatingSummary {
  rating_breakdown: RatingBreakdown;
}

export interface MuseumRatingSummary extends FullRatingSummary {
  museum_id: string;
}

export interface UserMuseumRating {
  id: string;
  museum_id: string;
  user_id: string;
  rating: number; // Integer 1..5
  created_at: string; // ISO 8601 UTC
  updated_at: string; // ISO 8601 UTC
}

export interface OwnMuseumRating extends UserMuseumRating {
  museum_name: string;
  museum_slug: string;
}

// --- Comments ---

export type CommentStatus = 'visible' | 'hidden' | 'deleted';

export interface PublicMuseumCommentNode {
  id: string;
  museum_id: string;
  parent_id: string | null;
  root_id: string | null;
  depth: number; // 0 = top-level, 1..5 = nested reply
  status: CommentStatus;
  user_id: string | null; // null on redacted tombstones ('hidden' | 'deleted')
  author_display_name: string | null; // nullable even when visible; always null on tombstones
  content: string | null; // null on redacted tombstones
  edited_at: string | null; // ISO 8601 UTC when author-edited; always null on tombstones
  created_at: string;
  updated_at: string;
  replies: PublicMuseumCommentNode[]; // Always ordered chronologically (oldest first)
}

export interface UserMuseumComment {
  id: string;
  museum_id: string;
  parent_id: string | null;
  root_id: string | null;
  depth: number;
  user_id: string;
  author_display_name: string | null;
  content: string;
  status: 'visible' | 'hidden';
  edited_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface OwnMuseumComment extends UserMuseumComment {
  museum_name: string;
  museum_slug: string;
}

export interface AdminMuseumComment {
  id: string;
  museum_id: string;
  parent_id: string | null;
  root_id: string | null;
  depth: number;
  user_id: string;
  author_display_name: string | null;
  content: string | null; // null when status === 'deleted'
  status: CommentStatus;
  edited_at: string | null;
  deleted_at: string | null;
  moderated_by: string | null;
  moderated_at: string | null;
  moderation_reason: string | null;
  created_at: string;
  updated_at: string;
}

export const RATING_MIN = 1;
export const RATING_MAX = 5;
export const COMMENT_MAX_DEPTH = 5;
export const COMMENT_CONTENT_MAX_LENGTH = 2000;
export const COMMENT_MODERATION_REASON_MAX_LENGTH = 500;
```

---

## 3. Frontend Integration Guide

### Shared API Helper

```ts
const API_BASE = `${import.meta.env.VITE_API_ORIGIN}/api/v1`;

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: unknown
  ) {
    super(message);
  }
}

export async function apiFetch<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
    accessToken?: string | null;
    body?: unknown;
  } = {}
): Promise<T> {
  const headers: Record<string, string> = {};
  if (options.accessToken) {
    headers['Authorization'] = `Bearer ${options.accessToken}`;
  }
  if (options.body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }

  const res = await fetch(`${API_BASE}${path}`, {
    method: options.method ?? 'GET',
    headers,
    body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
  });

  const payload = await res.json();
  if (!res.ok) {
    const err = (payload as ApiErrorResponse)?.error;
    throw new ApiError(
      res.status,
      err?.code ?? 'unknown_error',
      err?.message ?? 'Request failed',
      err?.details
    );
  }

  return payload as T;
}
```

### 3.1 Museum List & Detail Rating Summary
- **Museum cards (`GET /api/v1/museums`)** already include `museum.rating_summary` (`{ average_rating, rating_count }`). Display `"No ratings yet"` when `rating_summary.average_rating === null`.
- **Museum detail (`GET /api/v1/museums/:slug`)** already includes `museum.rating_summary` (with `rating_breakdown`) and `museum.comment_count`. No extra initial request is needed for the summary header.
- **Lightweight post-mutation refresh:** After the user submits or deletes a rating, call `GET /api/v1/museums/:museumId/rating-summary` instead of refetching the full museum catalog detail.

```ts
export async function fetchRatingSummary(museumId: string) {
  const { data } = await apiFetch<ApiResponse<MuseumRatingSummary>>(
    `/museums/${museumId}/rating-summary`
  );
  return data;
}
```

### 3.2 Loading the Caller's Own Rating on a Museum Page
Use `GET /api/v1/me/ratings?museum_id=<museumId>&limit=1` when signed in. It returns an empty array `[]` if the user has not rated the museum (avoiding `404` console noise).

```ts
export async function fetchMyRatingForMuseum(
  museumId: string,
  accessToken: string
): Promise<OwnMuseumRating | null> {
  const params = new URLSearchParams({ museum_id: museumId, limit: '1' });
  const { data } = await apiFetch<ApiPaginatedResponse<OwnMuseumRating>>(
    `/me/ratings?${params.toString()}`,
    { accessToken }
  );
  return data[0] ?? null;
}
```

### 3.3 Submitting, Updating & Removing a Star Rating
`PUT /api/v1/museums/:museumId/rating` is an **idempotent upsert** — use the exact same call whether the user is rating for the first time or clicking a different star.

```ts
export async function saveMuseumRating(
  museumId: string,
  rating: number, // Integer 1..5
  accessToken: string
) {
  const { data: userRating } = await apiFetch<ApiResponse<UserMuseumRating>>(
    `/museums/${museumId}/rating`,
    { method: 'PUT', accessToken, body: { rating } }
  );
  const summary = await fetchRatingSummary(museumId);
  return { userRating, summary };
}

export async function removeMuseumRating(
  museumId: string,
  accessToken: string
) {
  await apiFetch<ApiResponse<DeleteResult>>(`/museums/${museumId}/rating`, {
    method: 'DELETE',
    accessToken,
  });
  return fetchRatingSummary(museumId);
}
```

### 3.4 Loading & Rendering Nested Comment Trees (Including Tombstones)

```ts
export async function fetchMuseumComments(
  museumId: string,
  options: { limit?: number; offset?: number; sort?: 'newest' | 'oldest' } = {}
) {
  const params = new URLSearchParams();
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.offset !== undefined) params.set('offset', String(options.offset));
  if (options.sort) params.set('sort', options.sort);

  const qs = params.toString();
  return apiFetch<ApiPaginatedResponse<PublicMuseumCommentNode>>(
    `/museums/${museumId}/comments${qs ? `?${qs}` : ''}`
  );
}
```

Recursive rendering logic (React/TSX pseudocode):

```tsx
function CommentNode({
  node,
  currentUserId,
  onReply,
  onEdit,
  onDelete,
}: {
  node: PublicMuseumCommentNode;
  currentUserId: string | null;
  onReply: (parentId: string) => void;
  onEdit: (node: PublicMuseumCommentNode) => void;
  onDelete: (commentId: string) => void;
}) {
  const isTombstone = node.status !== 'visible';
  const isOwner = !isTombstone && currentUserId !== null && node.user_id === currentUserId;
  const canReply = !isTombstone && currentUserId !== null && node.depth < COMMENT_MAX_DEPTH;

  return (
    <div style={{ marginLeft: `${Math.min(node.depth, 4) * 20}px` }}>
      {isTombstone ? (
        <p className="comment-placeholder">
          {node.status === 'deleted'
            ? 'This comment was deleted by its author.'
            : 'This comment was hidden by a museum moderator.'}
        </p>
      ) : (
        <article>
          <header>
            <strong>{node.author_display_name ?? 'Anonymous visitor'}</strong>
            <time dateTime={node.created_at}>{formatDate(node.created_at)}</time>
            {node.edited_at && <span> (edited)</span>}
          </header>
          {/* Render as plain text — never dangerouslySetInnerHTML */}
          <p>{node.content}</p>
          <footer>
            {canReply && <button onClick={() => onReply(node.id)}>Reply</button>}
            {isOwner && (
              <>
                <button onClick={() => onEdit(node)}>Edit</button>
                <button onClick={() => onDelete(node.id)}>Delete</button>
              </>
            )}
          </footer>
        </article>
      )}

      {node.replies.length > 0 && (
        <div className="comment-replies">
          {node.replies.map((reply) => (
            <CommentNode
              key={reply.id}
              node={reply}
              currentUserId={currentUserId}
              onReply={onReply}
              onEdit={onEdit}
              onDelete={onDelete}
            />
          ))}
        </div>
      )}
    </div>
  );
}
```

### 3.5 Creating Top-Level Comments, Nested Replies, Editing & Deleting

```ts
// Create top-level comment (omit parent_id) or nested reply (pass parent_id)
export async function createComment(
  museumId: string,
  content: string,
  accessToken: string,
  parentId?: string | null
) {
  const body: { content: string; parent_id?: string } = { content: content.trim() };
  if (parentId) body.parent_id = parentId;

  const { data } = await apiFetch<ApiResponse<UserMuseumComment>>(
    `/museums/${museumId}/comments`,
    { method: 'POST', accessToken, body }
  );
  return data;
}

// Edit own visible comment (updates edited_at)
export async function editComment(
  commentId: string,
  content: string,
  accessToken: string
) {
  const { data } = await apiFetch<ApiResponse<UserMuseumComment>>(
    `/comments/${commentId}`,
    { method: 'PATCH', accessToken, body: { content: content.trim() } }
  );
  return data;
}

// Soft-delete own visible comment (preserves child replies as a redacted thread)
export async function deleteComment(commentId: string, accessToken: string) {
  const { data } = await apiFetch<ApiResponse<DeleteResult>>(
    `/comments/${commentId}`,
    { method: 'DELETE', accessToken }
  );
  return data;
}

// Fetch caller's own non-deleted comments (includes 'hidden' status indicator)
export async function fetchMyComments(
  accessToken: string,
  options: { museumId?: string; limit?: number; offset?: number } = {}
) {
  const params = new URLSearchParams();
  if (options.museumId) params.set('museum_id', options.museumId);
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.offset !== undefined) params.set('offset', String(options.offset));
  const qs = params.toString();

  return apiFetch<ApiPaginatedResponse<OwnMuseumComment>>(
    `/me/comments${qs ? `?${qs}` : ''}`,
    { accessToken }
  );
}
```

### 3.6 Admin Moderation Panel
Scope the admin UI to a museum selected from `GET /api/v1/me` (`managed_museums`) or `GET /api/v1/admin/museums`.

```ts
export async function fetchAdminMuseumComments(
  museumId: string,
  accessToken: string,
  options: {
    status?: CommentStatus;
    parentId?: string;
    sort?: 'newest' | 'oldest';
    limit?: number;
    offset?: number;
  } = {}
) {
  const params = new URLSearchParams();
  if (options.status) params.set('status', options.status);
  if (options.parentId) params.set('parent_id', options.parentId);
  if (options.sort) params.set('sort', options.sort);
  if (options.limit !== undefined) params.set('limit', String(options.limit));
  if (options.offset !== undefined) params.set('offset', String(options.offset));
  const qs = params.toString();

  return apiFetch<ApiPaginatedResponse<AdminMuseumComment>>(
    `/admin/museums/${museumId}/comments${qs ? `?${qs}` : ''}`,
    { accessToken }
  );
}

// Hide a comment (moderation_reason optional, trimmed 1..500 chars)
export async function hideComment(
  commentId: string,
  moderationReason: string | null,
  accessToken: string
) {
  const trimmed = moderationReason?.trim();
  const body = trimmed
    ? { status: 'hidden' as const, moderation_reason: trimmed }
    : { status: 'hidden' as const };

  const { data } = await apiFetch<ApiResponse<AdminMuseumComment>>(
    `/admin/comments/${commentId}`,
    { method: 'PATCH', accessToken, body }
  );
  return data;
}

// Restore a hidden comment (do NOT send non-null moderation_reason)
export async function restoreComment(commentId: string, accessToken: string) {
  const { data } = await apiFetch<ApiResponse<AdminMuseumComment>>(
    `/admin/comments/${commentId}`,
    { method: 'PATCH', accessToken, body: { status: 'visible' } }
  );
  return data;
}
```

> **Admin UI note:** Disable moderation actions on rows where `comment.status === 'deleted'` (`content` is `null` permanently and `PATCH /admin/comments/:id` returns `400 comment_deleted`).

---

## 4. Error Handling & Edge-Case Matrix

Always branch on `error.code` (never on `error.message`).

| HTTP | `error.code` | Cause | Recommended Frontend UX |
|---|---|---|---|
| `400` | `validation_error` | Invalid UUID, rating outside `1..5` or non-integer, empty/whitespace-only or `> 2000`-char comment, `> 500`-char `moderation_reason`, NUL byte (`\u0000`), non-null `moderation_reason` when restoring `status: "visible"`, unknown `.strict()` body field, or invalid pagination/sort/status query | Highlight the invalid field using `error.details`; enforce client-side limits (`1..5`, `1..2000`, `1..500`) before submit. |
| `400` | `invalid_json` | Malformed JSON body | Surface generic client request error and log telemetry. |
| `400` | `max_reply_depth_exceeded` | Replying to a comment already at `depth === 5` | Hide the "Reply" button when `node.depth >= 5`; if triggered anyway, show `"Maximum reply nesting reached."` |
| `400` | `comment_deleted` | Admin tried to hide or restore a comment that the author already deleted | Disable moderation buttons for `deleted` rows; if hit via a race, update row state to `deleted` (`content: null`) and toast `"This comment was deleted by its author."` |
| `401` | `unauthorized` | Missing, expired, or invalid Supabase Bearer JWT | Refresh Supabase session or redirect to sign-in. |
| `403` | `forbidden` | Authenticated user tried to `PATCH`/`DELETE` another user's comment | Hide Edit/Delete for non-owners; show permission error if invoked directly. |
| `403` | `comment_hidden` | Author tried to `PATCH` or `DELETE` their own comment after an admin hid it | Show a `"Hidden by moderator"` badge in `/me/comments` and disable Edit/Delete; if hit via a race, refresh the list and explain the comment was moderated. |
| `403` | `not_museum_admin` | Caller is not `super_admin` and lacks an `active` `museum_admins` membership for the target museum (including immediately after revocation) | Redirect out of the museum admin panel, refresh `GET /api/v1/me`, and display an access-revoked notice. |
| `404` | `not_found` | Missing museum/rating/comment, already-deleted comment on author `PATCH`/`DELETE`, or target museum is `draft`/`archived` on public or `/me/*` routes | Show not-found state (museum) or remove stale item from local state (comment/rating). |
| `404` | `parent_comment_not_found` | `parent_id` does not exist, belongs to a different museum, or was hidden/deleted before the reply was submitted | Show `"The comment you're replying to is no longer available"`, keep the user's draft text so they don't lose what they typed, and refresh the comment tree. |

---

## 5. Frontend UX Best Practices & Performance Tips

1. **Refresh `/rating-summary` instead of full museum detail:** After `PUT` or `DELETE` on `/museums/:museumId/rating`, call `GET /api/v1/museums/:museumId/rating-summary` (single indexed query) rather than reloading all artifacts, souvenirs, and ticket types from `/museums/:slug`. Optimistic star highlight + background `/rating-summary` sync gives instant feedback with authoritative rounding.
2. **XSS-safe plain-text rendering:** Comments and `moderation_reason` are stored as plain text (trimmed, NUL-free). Render them as escaped text nodes (standard JSX `{node.content}` / `textContent`), never raw HTML. Preserve line breaks safely with CSS `white-space: pre-wrap; word-break: break-word;`.
3. **Graceful `author_display_name: null` fallback:** `users.display_name` is optional in `public.users`. Always fall back to a neutral label (e.g., `"Anonymous visitor"`). Never expect `email` or `phone` in public comment DTOs.
4. **Preserve drafts on stale-parent races:** If a parent comment is deleted or hidden while a user is composing a reply, `POST` returns `404 parent_comment_not_found`. Keep the textarea value intact so the user can copy it or repost as a top-level comment.
5. **Readable thread indentation for depth `0..5`:** Clamp visual left-indentation on narrow mobile viewports (e.g., indent up to depth 3–4 or switch to compact thread lines) so depth-5 replies remain legible without crushing text into a narrow column.
6. **Accurate `edited` indicator:** Display `(edited)` strictly when `node.edited_at !== null`, not by comparing `updated_at !== created_at` (admin hide/restore updates `updated_at` without touching `edited_at`).
7. **Pagination counts top-level threads, not total comments:** `GET /api/v1/museums/:museumId/comments` returns `pagination.total` equal to the number of non-empty top-level threads (matching the paginated array), whereas `museum.comment_count` on `GET /api/v1/museums/:slug` counts all `visible` comments across all depths. Label them clearly in UI (e.g., total comment count in the section header, thread pagination controls at the bottom).

---

## 6. Operational Notes & Future Enhancement Suggestions

### Operational Notes
- **Apply migration:** Run `npm run db:migrate` (uses `DIRECT_URL` or `DATABASE_URL`) to apply `drizzle/0005_glossy_mentor.sql`. Verify schema consistency with `npm run db:check`.
- **Zero-trigger Postgres design:** All business rules, `updated_at`, depth validation, soft-tombstoning, and rating aggregation live in Express services (`src/services/ratings.ts`, `src/services/comments.ts`). Do not add DB triggers or PostgREST policies on `museum_ratings` or `museum_comments`.
- **Testing:** `tests/integration/helpers.ts` includes both new tables in `resetTestDatabase()`; run `npm test` and `npm run typecheck` after any changes.

### Suggested Future Enhancements (v2, Out of Current Demo Scope)
1. **Verified-visit badges (non-gating or gated):** Compute an `is_verified_visit` boolean by checking `EXISTS` on `ticket_orders(user_id, museum_id, status IN ('confirmed', 'used'))` (backed by a composite index on `ticket_orders(user_id, museum_id, status)`).
2. **Helpful / like reactions:** Add a `museum_comment_reactions(comment_id, user_id, reaction_type)` join table with unique `(comment_id, user_id)` and batch `GROUP BY` counts.
3. **Abuse reporting queue:** Allow `normal_user` to flag comments (`comment_reports`) so museum admins can filter `/admin/museums/:museumId/comments` by reported items first.
4. **Per-user rate limiting:** Add Express rate-limit middleware on `POST /museums/:museumId/comments` and `PUT /museums/:museumId/rating` to prevent automated spam.
5. **Reply pagination for mega-threads:** Currently Query 2 fetches all descendants for a page of top-level threads (ideal for demo and typical museum traffic). If individual threads grow to hundreds of replies, add `GET /api/v1/comments/:id/replies` and cap initial inline replies per root.
6. **Reply notifications:** Notify parent comment authors (or museum admins) via email/in-app queue when someone replies to their comment.
