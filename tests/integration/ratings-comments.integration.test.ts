import { randomUUID } from 'node:crypto';
import { eq, sql } from 'drizzle-orm';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  assignMuseumAdmin,
  grantRole,
  initIntegrationContext,
  resetTestDatabase,
  seedAuthUser,
  seedComment,
  seedMuseum,
  seedPublicUser,
  seedRating,
  teardownIntegrationContext,
  type IntegrationContext,
} from './helpers';

const hasTestDb = Boolean(process.env.TEST_DATABASE_URL?.trim());

function getPgCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const direct = (err as { code?: unknown }).code;
  if (typeof direct === 'string') return direct;
  const cause = (err as { cause?: { code?: unknown } }).cause;
  return typeof cause?.code === 'string' ? cause.code : undefined;
}

describe.skipIf(!hasTestDb)('Postgres Integration — Museum Ratings & Nested Comments', () => {
  let ctx: IntegrationContext;

  beforeAll(async () => {
    ctx = await initIntegrationContext();
  });

  beforeEach(async () => {
    await resetTestDatabase();
  });

  afterAll(async () => {
    await teardownIntegrationContext();
  });

  describe('Group 1: Real Postgres CHECK constraints (23514)', () => {
    it('enforces museum_ratings_rating_check and all museum_comments CHECK constraints', async () => {
      const user = await seedAuthUser();
      await seedPublicUser(user.id, { displayName: 'Constraint Tester' });
      const museum = await seedMuseum({ status: 'published' });

      // museum_ratings_rating_check: 0 and 6 rejected
      for (const badRating of [0, 6]) {
        await expect(
          ctx.db
            .insert(ctx.schema.museumRatings)
            .values({ museumId: museum.id, userId: user.id, rating: badRating })
        ).rejects.toSatisfy((err) => getPgCode(err) === '23514');
      }

      const validRoot = await seedComment(museum.id, user.id, { content: 'Valid root' });

      // museum_comments_depth_check: -1 and 6 rejected
      await expect(
        ctx.db.insert(ctx.schema.museumComments).values({
          museumId: museum.id,
          userId: user.id,
          parentId: validRoot.id,
          rootId: validRoot.id,
          depth: 6,
          content: 'Too deep',
        })
      ).rejects.toSatisfy((err) => getPgCode(err) === '23514');

      await expect(
        ctx.db.insert(ctx.schema.museumComments).values({
          museumId: museum.id,
          userId: user.id,
          depth: -1,
          content: 'Negative depth',
        })
      ).rejects.toSatisfy((err) => getPgCode(err) === '23514');

      // museum_comments_tree_consistency_check
      await expect(
        ctx.db.insert(ctx.schema.museumComments).values({
          museumId: museum.id,
          userId: user.id,
          parentId: validRoot.id,
          rootId: null,
          depth: 0,
          content: 'Depth 0 with parent',
        })
      ).rejects.toSatisfy((err) => getPgCode(err) === '23514');

      // museum_comments_no_self_parent_check
      const selfId = randomUUID();
      await expect(
        ctx.db.execute(sql`
          INSERT INTO public.museum_comments (id, museum_id, user_id, parent_id, root_id, depth, content, status)
          VALUES (${selfId}::uuid, ${museum.id}::uuid, ${user.id}::uuid, ${selfId}::uuid, ${selfId}::uuid, 1, 'Self parent', 'visible')
        `)
      ).rejects.toSatisfy((err) => getPgCode(err) === '23514');

      // museum_comments_content_check: blank, >2000 chars, deleted with content
      for (const badContent of ['', '   ', 'a'.repeat(2001)]) {
        await expect(
          ctx.db.insert(ctx.schema.museumComments).values({
            museumId: museum.id,
            userId: user.id,
            content: badContent,
          })
        ).rejects.toSatisfy((err) => getPgCode(err) === '23514');
      }

      await expect(
        ctx.db.insert(ctx.schema.museumComments).values({
          museumId: museum.id,
          userId: user.id,
          status: 'deleted',
          content: 'Cannot keep content when deleted',
          deletedAt: new Date(),
        })
      ).rejects.toSatisfy((err) => getPgCode(err) === '23514');

      // museum_comments_moderation_reason_check: blank or >500 chars
      for (const badReason of ['', '   ', 'r'.repeat(501)]) {
        await expect(
          ctx.db.insert(ctx.schema.museumComments).values({
            museumId: museum.id,
            userId: user.id,
            status: 'hidden',
            content: 'Hidden body',
            moderationReason: badReason,
          })
        ).rejects.toSatisfy((err) => getPgCode(err) === '23514');
      }
    });
  });

  describe('Group 2: Concurrent rating upserts, SQL aggregation & catalog integration', () => {
    it('handles concurrent PUT rating upserts atomically and computes accurate SQL summaries', async () => {
      const u1 = await seedAuthUser({ email: 'r1@test.local' });
      const u2 = await seedAuthUser({ email: 'r2@test.local' });
      const u3 = await seedAuthUser({ email: 'r3@test.local' });
      const pubMuseum = await seedMuseum({ slug: 'rated-pub', status: 'published' });
      const draftMuseum = await seedMuseum({ slug: 'rated-draft', status: 'draft' });

      // Concurrent upserts for the same (museum_id, user_id)
      const [resA, resB] = await Promise.all([
        request(ctx.app)
          .put(`/api/v1/museums/${pubMuseum.id}/rating`)
          .set('Authorization', `Bearer ${u1.token}`)
          .send({ rating: 4 }),
        request(ctx.app)
          .put(`/api/v1/museums/${pubMuseum.id}/rating`)
          .set('Authorization', `Bearer ${u1.token}`)
          .send({ rating: 5 }),
      ]);
      expect(resA.status).toBe(200);
      expect(resB.status).toBe(200);

      // Final deterministic value for u1 = 5
      await request(ctx.app)
        .put(`/api/v1/museums/${pubMuseum.id}/rating`)
        .set('Authorization', `Bearer ${u1.token}`)
        .send({ rating: 5 });

      const rowsForU1 = await ctx.db
        .select()
        .from(ctx.schema.museumRatings)
        .where(eq(ctx.schema.museumRatings.userId, u1.id));
      expect(rowsForU1).toHaveLength(1);

      // Add u2=4, u3=4 -> average 13/3 = 4.33
      await seedRating(pubMuseum.id, u2.id, { rating: 4 });
      await seedRating(pubMuseum.id, u3.id, { rating: 4 });
      await seedRating(draftMuseum.id, u1.id, { rating: 1 });

      const summaryRes = await request(ctx.app).get(
        `/api/v1/museums/${pubMuseum.id}/rating-summary`
      );
      expect(summaryRes.status).toBe(200);
      expect(summaryRes.body.data).toEqual({
        museum_id: pubMuseum.id,
        average_rating: 4.33,
        rating_count: 3,
        rating_breakdown: { '1': 0, '2': 0, '3': 0, '4': 2, '5': 1 },
      });

      const listMuseumsRes = await request(ctx.app).get('/api/v1/museums');
      expect(listMuseumsRes.status).toBe(200);
      expect(listMuseumsRes.body.data[0].rating_summary).toEqual({
        average_rating: 4.33,
        rating_count: 3,
      });

      const detailRes = await request(ctx.app).get('/api/v1/museums/rated-pub');
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.data.rating_summary).toEqual({
        average_rating: 4.33,
        rating_count: 3,
        rating_breakdown: { '1': 0, '2': 0, '3': 0, '4': 2, '5': 1 },
      });
      expect(detailRes.body.data.comment_count).toBe(0);

      // GET /me/ratings omits draft museum rating
      const myRatingsRes = await request(ctx.app)
        .get('/api/v1/me/ratings')
        .set('Authorization', `Bearer ${u1.token}`);
      expect(myRatingsRes.status).toBe(200);
      expect(myRatingsRes.body.pagination.total).toBe(1);
      expect(myRatingsRes.body.data[0].museum_slug).toBe('rated-pub');

      // DELETE rating updates summary
      const delRes = await request(ctx.app)
        .delete(`/api/v1/museums/${pubMuseum.id}/rating`)
        .set('Authorization', `Bearer ${u1.token}`);
      expect(delRes.status).toBe(200);
      expect(delRes.body.data.deleted).toBe(true);

      const afterDelSummary = await request(ctx.app).get(
        `/api/v1/museums/${pubMuseum.id}/rating-summary`
      );
      expect(afterDelSummary.body.data).toMatchObject({
        average_rating: 4,
        rating_count: 2,
      });
    });
  });

  describe('Group 3: Nested replies depth 0..5, EXISTS tree pagination & soft-tombstone pruning', () => {
    it('supports nesting up to depth 5, rejects depth 6, and prunes/redacts tombstones accurately', async () => {
      const u1 = await seedAuthUser({ email: 'c1@test.local' });
      const u2 = await seedAuthUser({ email: 'c2@test.local' });
      await seedPublicUser(u1.id, { displayName: 'Alice' });
      await seedPublicUser(u2.id, { displayName: null });
      const museum = await seedMuseum({ slug: 'nested-museum', status: 'published' });

      // Create chain depth 0..5
      const r0 = await request(ctx.app)
        .post(`/api/v1/museums/${museum.id}/comments`)
        .set('Authorization', `Bearer ${u1.token}`)
        .send({ content: 'Depth 0 root' });
      expect(r0.status).toBe(201);
      const rootId = r0.body.data.id;

      let parentId = rootId;
      for (let depth = 1; depth <= 5; depth += 1) {
        const reply = await request(ctx.app)
          .post(`/api/v1/museums/${museum.id}/comments`)
          .set('Authorization', `Bearer ${u2.token}`)
          .send({ content: `Depth ${depth} reply`, parent_id: parentId });
        expect(reply.status).toBe(201);
        expect(reply.body.data.depth).toBe(depth);
        expect(reply.body.data.root_id).toBe(rootId);
        parentId = reply.body.data.id;
      }

      // Depth 6 rejected
      const r6 = await request(ctx.app)
        .post(`/api/v1/museums/${museum.id}/comments`)
        .set('Authorization', `Bearer ${u1.token}`)
        .send({ content: 'Depth 6', parent_id: parentId });
      expect(r6.status).toBe(400);
      expect(r6.body.error.code).toBe('max_reply_depth_exceeded');

      // Create a second top-level comment with no replies, then delete both roots
      const emptyRootRes = await request(ctx.app)
        .post(`/api/v1/museums/${museum.id}/comments`)
        .set('Authorization', `Bearer ${u1.token}`)
        .send({ content: 'Lone root to delete' });
      expect(emptyRootRes.status).toBe(201);
      const emptyRootId = emptyRootRes.body.data.id;

      await request(ctx.app)
        .delete(`/api/v1/comments/${rootId}`)
        .set('Authorization', `Bearer ${u1.token}`)
        .expect(200);
      await request(ctx.app)
        .delete(`/api/v1/comments/${emptyRootId}`)
        .set('Authorization', `Bearer ${u1.token}`)
        .expect(200);

      // Public tree should have total=1 (rootId redacted with 5 visible descendants; emptyRootId excluded by EXISTS)
      const listRes = await request(ctx.app).get(`/api/v1/museums/${museum.id}/comments`);
      expect(listRes.status).toBe(200);
      expect(listRes.body.pagination.total).toBe(1);
      expect(listRes.body.data).toHaveLength(1);
      expect(listRes.body.data[0]).toMatchObject({
        id: rootId,
        status: 'deleted',
        user_id: null,
        author_display_name: null,
        content: null,
        edited_at: null,
      });
      expect(listRes.body.data[0].replies).toHaveLength(1);

      // Museum detail comment_count counts only the 5 visible replies
      const detailRes = await request(ctx.app).get('/api/v1/museums/nested-museum');
      expect(detailRes.status).toBe(200);
      expect(detailRes.body.data.comment_count).toBe(5);
    });
  });

  describe('Group 4: Live draft/published transitions & immediate museum_admins revocation', () => {
    it('hides public endpoints on draft museums and revokes admin moderation immediately', async () => {
      const visitor = await seedAuthUser({ email: 'vis@test.local' });
      const admin = await seedAuthUser({ email: 'adm@test.local' });
      const superAdmin = await seedAuthUser({ email: 'sup@test.local' });
      await grantRole(superAdmin.id, 'super_admin');

      const museum = await seedMuseum({ slug: 'toggle-museum', status: 'published' });
      await assignMuseumAdmin(museum.id, admin.id, 'active');

      const postRes = await request(ctx.app)
        .post(`/api/v1/museums/${museum.id}/comments`)
        .set('Authorization', `Bearer ${visitor.token}`)
        .send({ content: 'Initial comment' });
      expect(postRes.status).toBe(201);
      const commentId = postRes.body.data.id;

      // Author edits -> sets edited_at
      const editRes = await request(ctx.app)
        .patch(`/api/v1/comments/${commentId}`)
        .set('Authorization', `Bearer ${visitor.token}`)
        .send({ content: 'Edited comment' });
      expect(editRes.status).toBe(200);
      const editedAt = editRes.body.data.edited_at;
      expect(editedAt).toBeTruthy();

      // Active admin hides comment -> preserves edited_at
      const hideRes = await request(ctx.app)
        .patch(`/api/v1/admin/comments/${commentId}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ status: 'hidden', moderation_reason: 'Spam' });
      expect(hideRes.status).toBe(200);
      expect(hideRes.body.data.edited_at).toBe(editedAt);
      expect(hideRes.body.data.moderated_by).toBe(admin.id);

      // Author cannot edit or delete hidden comment -> 403 comment_hidden
      const editHiddenRes = await request(ctx.app)
        .patch(`/api/v1/comments/${commentId}`)
        .set('Authorization', `Bearer ${visitor.token}`)
        .send({ content: 'Cannot edit hidden' });
      expect(editHiddenRes.status).toBe(403);
      expect(editHiddenRes.body.error.code).toBe('comment_hidden');

      // Move museum to draft -> public endpoints return 404, /me/comments omits it, admin endpoint stays 200
      await ctx.db
        .update(ctx.schema.museums)
        .set({ status: 'draft' })
        .where(eq(ctx.schema.museums.id, museum.id));

      await request(ctx.app).get(`/api/v1/museums/${museum.id}/comments`).expect(404);
      await request(ctx.app).get(`/api/v1/museums/${museum.id}/rating-summary`).expect(404);

      const meDraftRes = await request(ctx.app)
        .get('/api/v1/me/comments')
        .set('Authorization', `Bearer ${visitor.token}`);
      expect(meDraftRes.status).toBe(200);
      expect(meDraftRes.body.data).toEqual([]);

      const adminDraftRes = await request(ctx.app)
        .get(`/api/v1/admin/museums/${museum.id}/comments`)
        .set('Authorization', `Bearer ${admin.token}`);
      expect(adminDraftRes.status).toBe(200);
      expect(adminDraftRes.body.data).toHaveLength(1);

      // Revoke museum_admins -> immediate 403 not_museum_admin on next request
      await ctx.db
        .update(ctx.schema.museumAdmins)
        .set({ status: 'revoked', revokedAt: new Date() })
        .where(eq(ctx.schema.museumAdmins.userId, admin.id));

      const revokedList = await request(ctx.app)
        .get(`/api/v1/admin/museums/${museum.id}/comments`)
        .set('Authorization', `Bearer ${admin.token}`);
      expect(revokedList.status).toBe(403);
      expect(revokedList.body.error.code).toBe('not_museum_admin');

      const revokedPatch = await request(ctx.app)
        .patch(`/api/v1/admin/comments/${commentId}`)
        .set('Authorization', `Bearer ${admin.token}`)
        .send({ status: 'visible' });
      expect(revokedPatch.status).toBe(403);
      expect(revokedPatch.body.error.code).toBe('not_museum_admin');

      // super_admin can still restore comment -> clears moderation metadata & preserves edited_at
      const restoreRes = await request(ctx.app)
        .patch(`/api/v1/admin/comments/${commentId}`)
        .set('Authorization', `Bearer ${superAdmin.token}`)
        .send({ status: 'visible' });
      expect(restoreRes.status).toBe(200);
      expect(restoreRes.body.data).toMatchObject({
        status: 'visible',
        moderated_by: null,
        moderated_at: null,
        moderation_reason: null,
        edited_at: editedAt,
      });
    });
  });
});
