import { Router } from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createApp } from '../../src/app';
import { sendSuccess } from '../../src/lib/response';
import {
  adminCommentsQuerySchema,
  createCommentBodySchema,
  dateStringSchema,
  idParamSchema,
  myMuseumFilterQuerySchema,
  paginationQuerySchema,
  patchAdminCommentBodySchema,
  patchCommentBodySchema,
  publicCommentsQuerySchema,
  timeSlotSchema,
  upsertRatingBodySchema,
} from '../../src/lib/validation';
import { getValidated, validate } from '../../src/middleware/validate';

describe('request validation middleware and schemas', () => {
  const testRouter = Router();

  testRouter.get(
    '/test-items/:id',
    validate({
      params: idParamSchema,
      query: paginationQuerySchema,
    }),
    (req, res) => {
      const { params, query } = getValidated<
        unknown,
        z.infer<typeof paginationQuerySchema>,
        z.infer<typeof idParamSchema>
      >(req);
      sendSuccess(res, { id: params.id, pagination: query });
    }
  );

  testRouter.post(
    '/test-orders',
    validate({
      body: z.object({
        visit_date: dateStringSchema,
        time_slot: timeSlotSchema,
      }),
    }),
    (req, res) => {
      sendSuccess(res, req.body);
    }
  );

  const app = createApp({ extraV1Router: testRouter });

  it('applies default pagination values (limit=24, offset=0) safely in Express 5', async () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    const res = await request(app).get(`/api/v1/test-items/${id}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: {
        id,
        pagination: { limit: 24, offset: 0 },
      },
    });
  });

  it('coerces valid query pagination numbers', async () => {
    const id = '550e8400-e29b-41d4-a716-446655440000';
    const res = await request(app).get(
      `/api/v1/test-items/${id}?limit=100&offset=20`
    );

    expect(res.status).toBe(200);
    expect(res.body.data.pagination).toEqual({ limit: 100, offset: 20 });
  });

  it('rejects out-of-range pagination, empty strings, and invalid UUIDs', async () => {
    const res = await request(app).get(
      '/api/v1/test-items/not-a-uuid?limit=101&offset='
    );

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('validation_error');
    expect(res.body.error.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ location: 'params', path: 'id' }),
        expect.objectContaining({ location: 'query', path: 'limit' }),
        expect.objectContaining({ location: 'query', path: 'offset' }),
      ])
    );
  });

  it('validates YYYY-MM-DD calendar dates and fixed time slots', async () => {
    const valid = await request(app).post('/api/v1/test-orders').send({
      visit_date: '2024-02-29',
      time_slot: '09:00-11:00',
    });
    expect(valid.status).toBe(200);
    expect(valid.body.data).toEqual({
      visit_date: '2024-02-29',
      time_slot: '09:00-11:00',
    });

    const invalidDate = await request(app).post('/api/v1/test-orders').send({
      visit_date: '2025-02-29',
      time_slot: '10:00-12:00',
    });
    expect(invalidDate.status).toBe(400);
    expect(invalidDate.body.error.code).toBe('validation_error');
    expect(invalidDate.body.error.details).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ location: 'body', path: 'visit_date' }),
        expect.objectContaining({ location: 'body', path: 'time_slot' }),
      ])
    );

    const historicalValid = await request(app).post('/api/v1/test-orders').send({
      visit_date: '0000-02-29',
      time_slot: '09:00-11:00',
    });
    expect(historicalValid.status).toBe(200);

    const historicalInvalidLeap = await request(app).post('/api/v1/test-orders').send({
      visit_date: '0099-02-29',
      time_slot: '09:00-11:00',
    });
    expect(historicalInvalidLeap.status).toBe(400);
    expect(historicalInvalidLeap.body.error.code).toBe('validation_error');
  });

  describe('museum ratings & comments Zod schemas', () => {
    const validUuid = '550e8400-e29b-41d4-a716-446655440000';

    it('validates upsertRatingBodySchema bounds, integers, and strictness', () => {
      expect(upsertRatingBodySchema.safeParse({ rating: 1 }).success).toBe(true);
      expect(upsertRatingBodySchema.safeParse({ rating: 5 }).success).toBe(true);

      for (const bad of [
        { rating: 0 },
        { rating: 6 },
        { rating: -1 },
        { rating: 4.5 },
        { rating: '5' },
        {},
        { rating: 5, user_id: validUuid },
      ]) {
        expect(upsertRatingBodySchema.safeParse(bad).success).toBe(false);
      }
    });

    it('validates createCommentBodySchema trimming, bounds, null bytes, parent_id, and strictness', () => {
      const parsed = createCommentBodySchema.safeParse({
        content: '  Wonderful exhibition!  ',
        parent_id: validUuid,
      });
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data).toEqual({
          content: 'Wonderful exhibition!',
          parent_id: validUuid,
        });
      }

      expect(
        createCommentBodySchema.safeParse({ content: 'Top-level', parent_id: null }).success
      ).toBe(true);
      expect(
        createCommentBodySchema.safeParse({ content: 'a'.repeat(2000) }).success
      ).toBe(true);

      for (const bad of [
        { content: '' },
        { content: '   \t\n  ' },
        { content: null },
        { content: 'a'.repeat(2001) },
        { content: 'hello\u0000world' },
        { content: 'Valid', parent_id: 'not-a-uuid' },
        { content: 'Valid', parent_id: '' },
        { content: 'Valid', user_id: validUuid },
        { content: 'Valid', status: 'hidden' },
      ]) {
        expect(createCommentBodySchema.safeParse(bad).success).toBe(false);
      }
    });

    it('validates patchCommentBodySchema trimming, bounds, and strictness', () => {
      const parsed = patchCommentBodySchema.safeParse({ content: '  Updated text  ' });
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(parsed.data.content).toBe('Updated text');
      }

      for (const bad of [
        {},
        { content: '' },
        { content: '   ' },
        { content: null },
        { content: 'a'.repeat(2001) },
        { content: 'bad\u0000byte' },
        { content: 'Valid', parent_id: validUuid },
      ]) {
        expect(patchCommentBodySchema.safeParse(bad).success).toBe(false);
      }
    });

    it('validates patchAdminCommentBodySchema status, moderation_reason rules, and strictness', () => {
      const hiddenWithReason = patchAdminCommentBodySchema.safeParse({
        status: 'hidden',
        moderation_reason: '  Spam link  ',
      });
      expect(hiddenWithReason.success).toBe(true);
      if (hiddenWithReason.success) {
        expect(hiddenWithReason.data).toEqual({
          status: 'hidden',
          moderation_reason: 'Spam link',
        });
      }

      expect(
        patchAdminCommentBodySchema.safeParse({ status: 'hidden' }).success
      ).toBe(true);
      expect(
        patchAdminCommentBodySchema.safeParse({ status: 'hidden', moderation_reason: null }).success
      ).toBe(true);
      expect(
        patchAdminCommentBodySchema.safeParse({ status: 'visible' }).success
      ).toBe(true);
      expect(
        patchAdminCommentBodySchema.safeParse({ status: 'visible', moderation_reason: null }).success
      ).toBe(true);
      expect(
        patchAdminCommentBodySchema.safeParse({
          status: 'hidden',
          moderation_reason: 'x'.repeat(500),
        }).success
      ).toBe(true);

      const visibleWithReason = patchAdminCommentBodySchema.safeParse({
        status: 'visible',
        moderation_reason: 'Cannot set on restore',
      });
      expect(visibleWithReason.success).toBe(false);
      if (!visibleWithReason.success) {
        expect(visibleWithReason.error.issues[0]?.path).toEqual(['moderation_reason']);
      }

      for (const bad of [
        { status: 'deleted' },
        { status: 'hidden', moderation_reason: '' },
        { status: 'hidden', moderation_reason: '   ' },
        { status: 'hidden', moderation_reason: 'x'.repeat(501) },
        { status: 'hidden', moderation_reason: 'bad\u0000reason' },
        { status: 'hidden', content: 'Admin cannot edit content' },
      ]) {
        expect(patchAdminCommentBodySchema.safeParse(bad).success).toBe(false);
      }
    });

    it('validates publicCommentsQuerySchema, adminCommentsQuerySchema, and myMuseumFilterQuerySchema', () => {
      const pubDefault = publicCommentsQuerySchema.safeParse({});
      expect(pubDefault.success).toBe(true);
      if (pubDefault.success) {
        expect(pubDefault.data).toEqual({ limit: 24, offset: 0, sort: 'newest' });
      }
      expect(publicCommentsQuerySchema.safeParse({ sort: 'oldest' }).success).toBe(true);
      expect(publicCommentsQuerySchema.safeParse({ sort: 'highest' }).success).toBe(false);

      const adminValid = adminCommentsQuerySchema.safeParse({
        status: 'deleted',
        parent_id: validUuid,
        sort: 'oldest',
        limit: '10',
        offset: '5',
      });
      expect(adminValid.success).toBe(true);
      if (adminValid.success) {
        expect(adminValid.data).toEqual({
          status: 'deleted',
          parent_id: validUuid,
          sort: 'oldest',
          limit: 10,
          offset: 5,
        });
      }
      expect(adminCommentsQuerySchema.safeParse({ status: 'archived' }).success).toBe(false);
      expect(adminCommentsQuerySchema.safeParse({ parent_id: 'bad-uuid' }).success).toBe(false);

      expect(myMuseumFilterQuerySchema.safeParse({}).success).toBe(true);
      expect(myMuseumFilterQuerySchema.safeParse({ museum_id: validUuid }).success).toBe(true);
      expect(myMuseumFilterQuerySchema.safeParse({ museum_id: '' }).success).toBe(false);
      expect(myMuseumFilterQuerySchema.safeParse({ museum_id: 'not-a-uuid' }).success).toBe(false);
    });
  });
});
