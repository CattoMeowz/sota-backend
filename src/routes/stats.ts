import { Router } from 'express';
import { z } from 'zod';
import { sendSuccess } from '../lib/response';
import {
  adminStatsQuerySchema,
  adminStatsReportQuerySchema,
  museumIdParamSchema,
  type AdminStatsQuery,
  type AdminStatsReportQuery,
} from '../lib/validation';
import { requireAuth } from '../middleware/auth';
import { getValidated, validate } from '../middleware/validate';
import { getAdminMuseumReport, getAdminMuseumStats } from '../services/stats';

export const statsRouter = Router();

statsRouter.get(
  '/admin/museums/:museumId/stats/report',
  requireAuth,
  validate({ params: museumIdParamSchema, query: adminStatsReportQuerySchema }),
  async (req, res) => {
    const { params, query } = getValidated<
      unknown,
      AdminStatsReportQuery,
      z.infer<typeof museumIdParamSchema>
    >(req);
    sendSuccess(res, await getAdminMuseumReport(req.auth!.userId, params.museumId, query));
  }
);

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
