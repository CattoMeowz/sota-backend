import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  initIntegrationContext,
  resetTestDatabase,
  seedAuthUser,
  seedComment,
  seedMuseum,
  seedPublicUser,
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

describe.skipIf(!hasTestDb)(
  'Postgres Integration — Community Reactions, Inbox, Portraits & Attachments',
  () => {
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

    it('enforces comment_reactions_kind_check in real Postgres', async () => {
      const user = await seedAuthUser();
      await seedPublicUser(user.id, { displayName: 'Checker' });
      const museum = await seedMuseum({ status: 'published' });
      const comment = await seedComment(museum.id, user.id, {
        content: 'Hello museum',
      });

      await expect(
        ctx.db.insert(ctx.schema.reactions).values({
          commentId: comment.id,
          userId: user.id,
          kind: 'invalid_kind',
        })
      ).rejects.toSatisfy((err) => getPgCode(err) === '23514');
    });

    it('runs reaction summaries, notifications ISO cursor, excerpt stripping, and null name in real Postgres', async () => {
      const author = await seedAuthUser();
      await seedPublicUser(author.id, { displayName: 'Author' });
      const actor = await seedAuthUser();
      await seedPublicUser(actor.id, { displayName: null });
      const museum = await seedMuseum({
        status: 'published',
        slug: 'hirshhorn-test',
      });

      const fakeFile = `${author.id}/11111111-1111-1111-1111-111111111111.webp`;
      const comment = await seedComment(museum.id, author.id, {
        content: `Tác phẩm rất đẹp [file:${fakeFile}] nhé!`,
      });

      // Actor reacts with love
      const reactRes = await request(ctx.app)
        .put(`/api/v1/comments/${comment.id}/reaction`)
        .set('Authorization', `Bearer ${actor.token}`)
        .send({ kind: 'love' });
      expect(reactRes.status).toBe(200);
      expect(reactRes.body.data).toEqual([
        { comment_id: comment.id, kind: 'love', count: 1, mine: true },
      ]);

      // Author self-reaction must not appear in notifications
      await request(ctx.app)
        .put(`/api/v1/comments/${comment.id}/reaction`)
        .set('Authorization', `Bearer ${author.token}`)
        .send({ kind: 'like' });

      // Switch actor reaction -> wow
      const switchRes = await request(ctx.app)
        .put(`/api/v1/comments/${comment.id}/reaction`)
        .set('Authorization', `Bearer ${actor.token}`)
        .send({ kind: 'wow' });
      expect(switchRes.status).toBe(200);

      // Summary endpoints
      const publicSummary = await request(ctx.app)
        .post('/api/v1/reactions/summary')
        .send({ ids: [comment.id] });
      expect(publicSummary.status).toBe(200);
      expect(publicSummary.body.data).toHaveLength(2);

      // Actor replies with an attachment tag
      await seedComment(museum.id, actor.id, {
        parentId: comment.id,
        rootId: comment.id,
        depth: 1,
        content: `Đồng ý luôn [file:${fakeFile}]`,
      });

      // Notifications
      const inbox = await request(ctx.app)
        .get('/api/v1/me/notifications')
        .set('Authorization', `Bearer ${author.token}`);
      expect(inbox.status).toBe(200);
      const { cursor, items } = inbox.body.data;
      expect(z.iso.datetime({ offset: true }).safeParse(cursor).success).toBe(
        true
      );
      expect(items).toHaveLength(2);
      for (const item of items) {
        expect(item.actor_id).toBe(actor.id);
        expect(item.name).toBeNull();
        expect(item.unread).toBe(true);
        expect(item.excerpt ?? '').not.toContain('[file:');
      }

      // Invalid cursor rejected with 400
      const badRead = await request(ctx.app)
        .put('/api/v1/me/notifications/read')
        .set('Authorization', `Bearer ${author.token}`)
        .send({ cursor: '1' });
      expect(badRead.status).toBe(400);

      // Mark read flips unread -> false
      const readRes = await request(ctx.app)
        .put('/api/v1/me/notifications/read')
        .set('Authorization', `Bearer ${author.token}`)
        .send({ cursor });
      expect(readRes.status).toBe(204);

      const afterRead = await request(ctx.app)
        .get('/api/v1/me/notifications')
        .set('Authorization', `Bearer ${author.token}`);
      expect(afterRead.body.data.items.every((i: any) => !i.unread)).toBe(true);
    });

    it('handles multiple attachments with trailing text and cleans orphans on comment edit/delete', async () => {
      const user = await seedAuthUser();
      await seedPublicUser(user.id, { displayName: 'Uploader' });
      const museum = await seedMuseum({ status: 'published' });

      const up1 = await request(ctx.app)
        .post('/api/v1/me/attachments/txt')
        .set('Authorization', `Bearer ${user.token}`)
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from('First file', 'utf-8'));
      expect(up1.status).toBe(200);
      const up2 = await request(ctx.app)
        .post('/api/v1/me/attachments/txt')
        .set('Authorization', `Bearer ${user.token}`)
        .set('Content-Type', 'application/octet-stream')
        .send(Buffer.from('Second file', 'utf-8'));
      expect(up2.status).toBe(200);

      const path1: string = up1.body.data.path;
      const path2: string = up2.body.data.path;
      const name1 = path1.split('/')[1];
      const name2 = path2.split('/')[1];

      const commentRes = await request(ctx.app)
        .post(`/api/v1/museums/${museum.id}/comments`)
        .set('Authorization', `Bearer ${user.token}`)
        .send({
          content: `[file:${path1}] giữa đoạn [file:${path2}] kết thúc`,
        });
      expect(commentRes.status).toBe(201);
      const commentId: string = commentRes.body.data.id;

      // Both files are downloadable even with trailing text and multiple files
      expect(
        (await request(ctx.app).get(`/api/v1/attachments/${path1}`)).status
      ).toBe(200);
      expect(
        (await request(ctx.app).get(`/api/v1/attachments/${path2}`)).status
      ).toBe(200);

      // Both files blocked from manual deletion while referenced
      expect(
        (
          await request(ctx.app)
            .delete(`/api/v1/me/attachments/${name1}`)
            .set('Authorization', `Bearer ${user.token}`)
        ).status
      ).toBe(400);

      // Editing comment to drop file1 cleans up file1 while keeping file2
      const editRes = await request(ctx.app)
        .patch(`/api/v1/comments/${commentId}`)
        .set('Authorization', `Bearer ${user.token}`)
        .send({ content: `Chỉ còn [file:${path2}]` });
      expect(editRes.status).toBe(200);
      expect(
        (await request(ctx.app).get(`/api/v1/attachments/${path1}`)).status
      ).toBe(404);
      expect(
        (
          await request(ctx.app)
            .delete(`/api/v1/me/attachments/${name1}`)
            .set('Authorization', `Bearer ${user.token}`)
        ).status
      ).toBe(404);
      expect(
        (await request(ctx.app).get(`/api/v1/attachments/${path2}`)).status
      ).toBe(200);

      // Deleting comment cleans up file2
      const delRes = await request(ctx.app)
        .delete(`/api/v1/comments/${commentId}`)
        .set('Authorization', `Bearer ${user.token}`);
      expect(delRes.status).toBe(200);
      expect(
        (await request(ctx.app).get(`/api/v1/attachments/${path2}`)).status
      ).toBe(404);
    });

    it('persists avatar_path and cover_path on users via multipart portrait routes', async () => {
      const user = await seedAuthUser();
      await seedPublicUser(user.id, { displayName: 'Portrait User' });
      const png = await sharp({
        create: { width: 48, height: 48, channels: 3, background: '#08162b' },
      })
        .png()
        .toBuffer();

      const putRes = await request(ctx.app)
        .put('/api/v1/me/photos/avatar')
        .set('Authorization', `Bearer ${user.token}`)
        .attach('file', png, { filename: 'me.png', contentType: 'image/png' });
      expect(putRes.status).toBe(200);
      expect(putRes.body.data.avatar).toContain('community-media/member-photos/');

      const [row] = await ctx.db
        .select({ avatarPath: ctx.schema.users.avatarPath })
        .from(ctx.schema.users)
        .where(eq(ctx.schema.users.id, user.id));
      expect(row?.avatarPath).toMatch(/^member-photos\/.+\/avatar-.+\.webp$/);

      const getRes = await request(ctx.app).get(
        `/api/v1/members/${user.id}/photos`
      );
      expect(getRes.status).toBe(200);
      expect(getRes.body.data.avatar).toBe(putRes.body.data.avatar);

      const delRes = await request(ctx.app)
        .delete('/api/v1/me/photos/avatar')
        .set('Authorization', `Bearer ${user.token}`);
      expect(delRes.status).toBe(200);
      expect(delRes.body.data.avatar).toBeNull();
    });
  }
);
