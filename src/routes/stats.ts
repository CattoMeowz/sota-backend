import { Router } from 'express';
import { z } from 'zod';
import { sendSuccess } from '../lib/response';
import {
  adminStatsQuerySchema,
  museumIdParamSchema,
  type AdminStatsQuery,
} from '../lib/validation';
import { requireAuth } from '../middleware/auth';
import { getValidated, validate } from '../middleware/validate';
import { getAdminMuseumStats } from '../services/stats';

export const statsRouter = Router();

statsRouter.get(
  '/admin/museums/:museumId/stats',
  requireAuth,
  validate({ params: museumIdParamSchema, query: adminStatsQuerySchema }),
  async (req, res) => {
    const { params, query } = getValidated<
      unknown,
      AdminStatsQuery,
      z.infer<typeof museumIdParamSchema>
    >(req);

    const stats = await getAdminMuseumStats(
      req.auth!.userId,
      params.museumId,
      query
    );

    sendSuccess(res, stats);
  }
);
