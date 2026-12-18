import { Router } from 'express';
import { z } from 'zod';
import { sendCreated, sendPaginated, sendSuccess } from '../lib/response';
import {
  adminCommentsQuerySchema,
  createCommentBodySchema,
  idParamSchema,
  museumIdParamSchema,
  myMuseumFilterQuerySchema,
  patchAdminCommentBodySchema,
  patchCommentBodySchema,
  publicCommentsQuerySchema,
  type AdminCommentsQuery,
  type CreateCommentBody,
  type MyMuseumFilterQuery,
  type PatchAdminCommentBody,
  type PatchCommentBody,
  type PublicCommentsQuery,
} from '../lib/validation';
import { requireAuth } from '../middleware/auth';
import { getValidated, validate } from '../middleware/validate';
import {
  createMuseumComment,
  deleteMuseumComment,
  listAdminMuseumComments,
  listMyComments,
  listPublicMuseumComments,
  moderateAdminComment,
  updateMuseumComment,
} from '../services/comments';

export const commentsRouter = Router();

commentsRouter.get(
  '/museums/:museumId/comments',
  validate({ params: museumIdParamSchema, query: publicCommentsQuerySchema }),
  async (req, res) => {
    const { params, query } = getValidated<
      unknown,
      PublicCommentsQuery,
      z.infer<typeof museumIdParamSchema>
    >(req);
    const { comments, total } = await listPublicMuseumComments(
      params.museumId,
      query
    );
    sendPaginated(res, comments, {
      limit: query.limit,
      offset: query.offset,
      total,
    });
  }
);

commentsRouter.post(
  '/museums/:museumId/comments',
  requireAuth,
  validate({ params: museumIdParamSchema, body: createCommentBodySchema }),
  async (req, res) => {
    const { params, body } = getValidated<
      CreateCommentBody,
      unknown,
      z.infer<typeof museumIdParamSchema>
    >(req);
    const comment = await createMuseumComment(
      req.auth!.userId,
      params.museumId,
      body
    );
    sendCreated(res, comment);
  }
);

commentsRouter.get(
  '/me/comments',
  requireAuth,
  validate({ query: myMuseumFilterQuerySchema }),
  async (req, res) => {
    const { query } = getValidated<unknown, MyMuseumFilterQuery>(req);
    const { comments, total } = await listMyComments(req.auth!.userId, {
      museum_id: query.museum_id,
      limit: query.limit,
      offset: query.offset,
    });
    sendPaginated(res, comments, {
      limit: query.limit,
      offset: query.offset,
      total,
    });
  }
);

commentsRouter.patch(
  '/comments/:id',
  requireAuth,
  validate({ params: idParamSchema, body: patchCommentBodySchema }),
  async (req, res) => {
    const { params, body } = getValidated<
      PatchCommentBody,
      unknown,
      z.infer<typeof idParamSchema>
    >(req);
    const comment = await updateMuseumComment(
      req.auth!.userId,
      params.id,
      body
    );
    sendSuccess(res, comment);
  }
);

commentsRouter.delete(
  '/comments/:id',
  requireAuth,
  validate({ params: idParamSchema }),
  async (req, res) => {
    const { id } = getValidated<
      unknown,
      unknown,
      z.infer<typeof idParamSchema>
    >(req).params;
    const result = await deleteMuseumComment(req.auth!.userId, id);
    sendSuccess(res, result);
  }
);

commentsRouter.get(
  '/admin/museums/:museumId/comments',
  requireAuth,
  validate({ params: museumIdParamSchema, query: adminCommentsQuerySchema }),
  async (req, res) => {
    const { params, query } = getValidated<
      unknown,
      AdminCommentsQuery,
      z.infer<typeof museumIdParamSchema>
    >(req);
    const { comments, total } = await listAdminMuseumComments(
      req.auth!.userId,
      params.museumId,
      query
    );
    sendPaginated(res, comments, {
      limit: query.limit,
      offset: query.offset,
      total,
    });
  }
);

commentsRouter.patch(
  '/admin/comments/:id',
  requireAuth,
  validate({ params: idParamSchema, body: patchAdminCommentBodySchema }),
  async (req, res) => {
    const { params, body } = getValidated<
      PatchAdminCommentBody,
      unknown,
      z.infer<typeof idParamSchema>
    >(req);
    const comment = await moderateAdminComment(
      req.auth!.userId,
      params.id,
      body
    );
    sendSuccess(res, comment);
  }
);
