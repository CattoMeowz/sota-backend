import { Router } from 'express';
import { z } from 'zod';
import { sendPaginated, sendSuccess } from '../lib/response';
import {
  museumIdParamSchema,
  myMuseumFilterQuerySchema,
  upsertRatingBodySchema,
  type MyMuseumFilterQuery,
  type UpsertRatingBody,
} from '../lib/validation';
import { requireAuth } from '../middleware/auth';
import { getValidated, validate } from '../middleware/validate';
import {
  deleteMuseumRating,
  getMuseumRatingSummary,
  listMyRatings,
  upsertMuseumRating,
} from '../services/ratings';

export const ratingsRouter = Router();

ratingsRouter.get(
  '/museums/:museumId/rating-summary',
  validate({ params: museumIdParamSchema }),
  async (req, res) => {
    const { museumId } = getValidated<
      unknown,
      unknown,
      z.infer<typeof museumIdParamSchema>
    >(req).params;
    const summary = await getMuseumRatingSummary(museumId);
    sendSuccess(res, summary);
  }
);

ratingsRouter.put(
  '/museums/:museumId/rating',
  requireAuth,
  validate({ params: museumIdParamSchema, body: upsertRatingBodySchema }),
  async (req, res) => {
    const { params, body } = getValidated<
      UpsertRatingBody,
      unknown,
      z.infer<typeof museumIdParamSchema>
    >(req);
    const rating = await upsertMuseumRating(
      req.auth!.userId,
      params.museumId,
      body.rating
    );
    sendSuccess(res, rating);
  }
);

ratingsRouter.delete(
  '/museums/:museumId/rating',
  requireAuth,
  validate({ params: museumIdParamSchema }),
  async (req, res) => {
    const { museumId } = getValidated<
      unknown,
      unknown,
      z.infer<typeof museumIdParamSchema>
    >(req).params;
    const result = await deleteMuseumRating(req.auth!.userId, museumId);
    sendSuccess(res, result);
  }
);

ratingsRouter.get(
  '/me/ratings',
  requireAuth,
  validate({ query: myMuseumFilterQuerySchema }),
  async (req, res) => {
    const { query } = getValidated<unknown, MyMuseumFilterQuery>(req);
    const { ratings, total } = await listMyRatings(req.auth!.userId, {
      museum_id: query.museum_id,
      limit: query.limit,
      offset: query.offset,
    });
    sendPaginated(res, ratings, {
      limit: query.limit,
      offset: query.offset,
      total,
    });
  }
);
