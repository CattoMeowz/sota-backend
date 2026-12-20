import { Router } from 'express';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { db } from '../db';
import { requireAuth } from '../middleware/auth';
import { NotFoundError } from '../lib/errors';
import { sendSuccess } from '../lib/response';

export const social = Router();
const kinds = z.enum(['like', 'love', 'care', 'laugh', 'wow', 'sad', 'angry']);
const id = z.string().uuid();

async function totals(ids: string[], user: string | null) {
  return db.execute(sql`
 SELECT r.comment_id, r.kind, count(*)::int AS count,
 coalesce(bool_or(r.user_id = ${user}::uuid), false) AS mine
 FROM comment_reactions r
 JOIN museum_comments c ON c.id=r.comment_id AND c.status='visible'
 JOIN museums m ON m.id=c.museum_id AND m.status='published'
 WHERE r.comment_id IN (${sql.join(
   ids.map((value) => sql`${value}::uuid`),
   sql`,`,
 )})
 GROUP BY r.comment_id,r.kind ORDER BY count(*) DESC,r.kind`);
}
const batch = z.object({ ids: z.array(id).min(1).max(100) });
social.post('/reactions/summary', async (req, res) => {
  sendSuccess(res, await totals(batch.parse(req.body).ids, null));
});
social.post('/me/reactions/summary', requireAuth, async (req, res) => {
  sendSuccess(res, await totals(batch.parse(req.body).ids, req.auth!.userId));
});
social.put('/comments/:id/reaction', requireAuth, async (req, res) => {
  const target = id.parse(req.params.id),
    user = req.auth!.userId;
  const { kind } = z
    .object({ kind: kinds.nullable() })
    .strict()
    .parse(req.body);
  await db.transaction(async (tx) => {
    const [item] =
      await tx.execute(sql`SELECT c.id FROM museum_comments c JOIN museums m ON m.id=c.museum_id
 WHERE c.id=${target} AND c.status='visible' AND m.status='published' FOR SHARE OF c,m`);
    if (!item) throw new NotFoundError();
    if (kind === null) {
      await tx.execute(
        sql`DELETE FROM comment_reactions WHERE comment_id=${target} AND user_id=${user}`,
      );
    } else {
      await tx.execute(sql`INSERT INTO comment_reactions(comment_id,user_id,kind) VALUES(${target},${user},${kind})
 ON CONFLICT(comment_id,user_id) DO UPDATE SET kind=excluded.kind,reacted_at=now()
 WHERE comment_reactions.kind<>excluded.kind`);
    }
  });
  sendSuccess(res, await totals([target], user));
});

social.get('/me/notifications', requireAuth, async (req, res) => {
  const user = req.auth!.userId;
  const [result] = await db.execute(sql`
 WITH mine AS (
 SELECT c.id, c.content, m.slug FROM museum_comments c JOIN museums m ON m.id=c.museum_id
 WHERE c.user_id=${user} AND c.status='visible' AND m.status='published'
 ), events AS (
 SELECT r.user_id AS actor_id, r.kind, r.reacted_at AS at, c.id AS target, c.slug,
   left(regexp_replace(coalesce(c.content, ''), E'\\s+', ' ', 'g'), 90) AS excerpt
 FROM mine c JOIN comment_reactions r ON r.comment_id=c.id
 UNION ALL
 SELECT reply.user_id, 'reply', reply.created_at, reply.id, c.slug,
   left(regexp_replace(coalesce(reply.content, ''), E'\\s+', ' ', 'g'), 90) AS excerpt
 FROM mine c JOIN museum_comments reply ON reply.parent_id=c.id WHERE reply.status='visible'
 ), recent AS (
 SELECT e.*, coalesce(nullif(trim(u.display_name), ''), 'Hội viên Sota') AS name,
 e.at > coalesce(i.read_through, '-infinity'::timestamptz) AS unread
 FROM events e JOIN users u ON u.id=e.actor_id LEFT JOIN community_inbox_reads i ON i.user_id=${user}
 WHERE e.actor_id <> ${user} ORDER BY e.at DESC, e.target LIMIT 50
 )
 SELECT now()::text AS cursor, coalesce(json_agg(recent ORDER BY at DESC, target), '[]') AS items FROM recent`);
  res.set('Cache-Control', 'private, no-store');
  sendSuccess(res, result);
});
social.put('/me/notifications/read', requireAuth, async (req, res) => {
  const user = req.auth!.userId;
  const { cursor } = z
    .object({
      cursor: z
        .string()
        .max(48)
        .refine((v) => Number.isFinite(Date.parse(v))),
    })
    .parse(req.body);
  await db.execute(sql`INSERT INTO community_inbox_reads(user_id,read_through)
 VALUES(${user},least(${cursor}::timestamptz,now())) ON CONFLICT(user_id)
 DO UPDATE SET read_through=greatest(community_inbox_reads.read_through,excluded.read_through)`);
  res.sendStatus(204);
});
