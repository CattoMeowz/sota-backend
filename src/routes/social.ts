import { Router } from 'express';
import { sendSuccess } from '../lib/response';
import {
  idParamSchema,
  notificationsReadBodySchema,
  putReactionBodySchema,
  reactionsSummaryBodySchema,
  type NotificationsReadBody,
  type PutReactionBody,
  type ReactionsSummaryBody,
} from '../lib/validation';
import { requireAuth } from '../middleware/auth';
import { getValidated, validate } from '../middleware/validate';
import {
  getMyNotifications,
  getReactionSummaries,
  markNotificationsRead,
  setCommentReaction,
} from '../services/social';

export const social = Router();

social.post(
  '/reactions/summary',
  validate({ body: reactionsSummaryBodySchema }),
  async (req, res) => {
    const { body } = getValidated<ReactionsSummaryBody>(req);
    sendSuccess(res, await getReactionSummaries(body.ids, null));
  }
);

social.post(
  '/me/reactions/summary',
  requireAuth,
  validate({ body: reactionsSummaryBodySchema }),
  async (req, res) => {
    const { body } = getValidated<ReactionsSummaryBody>(req);
    sendSuccess(res, await getReactionSummaries(body.ids, req.auth!.userId));
  }
);

social.put(
  '/comments/:id/reaction',
  requireAuth,
  validate({ params: idParamSchema, body: putReactionBodySchema }),
  async (req, res) => {
    const { params, body } = getValidated<
      PutReactionBody,
      unknown,
      { id: string }
    >(req);
    sendSuccess(
      res,
      await setCommentReaction(req.auth!.userId, params.id, body.kind)
    );
  }
);

social.get('/me/notifications', requireAuth, async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  sendSuccess(res, await getMyNotifications(req.auth!.userId));
});

social.put(
  '/me/notifications/read',
  requireAuth,
  validate({ body: notificationsReadBodySchema }),
  async (req, res) => {
    const { body } = getValidated<NotificationsReadBody>(req);
    await markNotificationsRead(req.auth!.userId, body.cursor);
    res.sendStatus(204);
  }
);
