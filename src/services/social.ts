import { sql } from 'drizzle-orm';
import { db } from '../db';
import type { ReactionKind } from '../db/schema/reactions';
import { NotFoundError } from '../lib/errors';

export interface ReactionSummaryRow {
  comment_id: string;
  kind: ReactionKind;
  count: number;
  mine: boolean;
}

export interface NotificationItem {
  target: string;
  actor_id: string;
  name: string | null;
  slug: string;
  at: string;
  kind: ReactionKind | 'reply';
  excerpt: string | null;
  unread: boolean;
}

export interface NotificationsResult {
  cursor: string;
  items: NotificationItem[];
}

/** Aggregates reaction counts for up to 100 visible comments on published museums. */
export async function getReactionSummaries(
  ids: string[],
  userId: string | null
): Promise<ReactionSummaryRow[]> {
  const rows = await db.execute(sql`
    SELECT
      r.comment_id,
      r.kind,
      count(*)::int AS count,
      coalesce(bool_or(r.user_id = ${userId}::uuid), false) AS mine
    FROM comment_reactions r
    JOIN museum_comments c ON c.id = r.comment_id AND c.status = 'visible'
    JOIN museums m ON m.id = c.museum_id AND m.status = 'published'
    WHERE r.comment_id IN (${sql.join(
      ids.map((value) => sql`${value}::uuid`),
      sql`, `
    )})
    GROUP BY r.comment_id, r.kind
    ORDER BY count(*) DESC, r.kind
  `);
  return rows as unknown as ReactionSummaryRow[];
}

/** Sets, switches, or removes the authenticated user's reaction on a visible comment. */
export async function setCommentReaction(
  userId: string,
  commentId: string,
  kind: ReactionKind | null
): Promise<ReactionSummaryRow[]> {
  await db.transaction(async (tx) => {
    const [item] = await tx.execute(sql`
      SELECT c.id
      FROM museum_comments c
      JOIN museums m ON m.id = c.museum_id
      WHERE c.id = ${commentId}::uuid
        AND c.status = 'visible'
        AND m.status = 'published'
      FOR SHARE OF c, m
    `);
    if (!item) {
      throw new NotFoundError('Comment not found');
    }

    if (kind === null) {
      await tx.execute(sql`
        DELETE FROM comment_reactions
        WHERE comment_id = ${commentId}::uuid
          AND user_id = ${userId}::uuid
      `);
    } else {
      await tx.execute(sql`
        INSERT INTO comment_reactions (comment_id, user_id, kind)
        VALUES (${commentId}::uuid, ${userId}::uuid, ${kind})
        ON CONFLICT (comment_id, user_id)
        DO UPDATE SET kind = excluded.kind, reacted_at = now()
        WHERE comment_reactions.kind <> excluded.kind
      `);
    }
  });

  return getReactionSummaries([commentId], userId);
}

const ATTACHMENT_TAG_PATTERN = '\\[(file|img|txt):[^\\]]+\\]';
const WHITESPACE_PATTERN = '\\s+';

/** Fetches the latest 50 reaction and reply notifications for the authenticated user. */
export async function getMyNotifications(
  userId: string
): Promise<NotificationsResult> {
  const [result] = await db.execute(sql`
    WITH mine AS (
      SELECT c.id, c.content, m.slug
      FROM museum_comments c
      JOIN museums m ON m.id = c.museum_id
      WHERE c.user_id = ${userId}::uuid
        AND c.status = 'visible'
        AND m.status = 'published'
    ), events AS (
      SELECT
        r.user_id AS actor_id,
        r.kind,
        r.reacted_at AS at,
        c.id AS target,
        c.slug,
        nullif(
          btrim(
            left(
              btrim(
                regexp_replace(
                  regexp_replace(coalesce(c.content, ''), ${ATTACHMENT_TAG_PATTERN}, '', 'gi'),
                  ${WHITESPACE_PATTERN},
                  ' ',
                  'g'
                )
              ),
              90
            )
          ),
          ''
        ) AS excerpt
      FROM mine c
      JOIN comment_reactions r ON r.comment_id = c.id
      UNION ALL
      SELECT
        reply.user_id AS actor_id,
        'reply' AS kind,
        reply.created_at AS at,
        reply.id AS target,
        c.slug,
        nullif(
          btrim(
            left(
              btrim(
                regexp_replace(
                  regexp_replace(coalesce(reply.content, ''), ${ATTACHMENT_TAG_PATTERN}, '', 'gi'),
                  ${WHITESPACE_PATTERN},
                  ' ',
                  'g'
                )
              ),
              90
            )
          ),
          ''
        ) AS excerpt
      FROM mine c
      JOIN museum_comments reply ON reply.parent_id = c.id
      WHERE reply.status = 'visible'
    ), recent AS (
      SELECT
        e.*,
        nullif(btrim(u.display_name), '') AS name,
        e.at > coalesce(i.read_through, '-infinity'::timestamptz) AS unread
      FROM events e
      JOIN users u ON u.id = e.actor_id
      LEFT JOIN community_inbox_reads i ON i.user_id = ${userId}::uuid
      WHERE e.actor_id <> ${userId}::uuid
      ORDER BY e.at DESC, e.target
      LIMIT 50
    )
    SELECT
      to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor,
      coalesce(json_agg(recent ORDER BY at DESC, target), '[]') AS items
    FROM recent
  `);

  return result as unknown as NotificationsResult;
}

/** Advances the user's notification read watermark up to `min(cursor, now())`. */
export async function markNotificationsRead(
  userId: string,
  cursor: string
): Promise<void> {
  await db.execute(sql`
    INSERT INTO community_inbox_reads (user_id, read_through)
    VALUES (${userId}::uuid, least(${cursor}::timestamptz, now()))
    ON CONFLICT (user_id)
    DO UPDATE SET read_through = greatest(community_inbox_reads.read_through, excluded.read_through)
  `);
}

