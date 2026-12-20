import { Router, raw } from 'express';
import { sendSuccess } from '../lib/response';
import {
  attachmentDownloadParamSchema,
  attachmentKindParamSchema,
  attachmentNameParamSchema,
  type AttachmentDownloadParam,
  type AttachmentKindParam,
  type AttachmentNameParam,
} from '../lib/validation';
import { requireAuth } from '../middleware/auth';
import { getValidated, validate } from '../middleware/validate';
import {
  deleteCommunityAttachment,
  downloadCommunityAttachment,
  uploadCommunityAttachment,
} from '../services/community-attachments';

export const filesRouter = Router();

filesRouter.get(
  '/attachments/:user/:name',
  validate({ params: attachmentDownloadParamSchema }),
  async (req, res) => {
    const { params } = getValidated<
      unknown,
      unknown,
      AttachmentDownloadParam
    >(req);
    const bytes = await downloadCommunityAttachment(params.user, params.name);
    res.set({
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
      'Content-Type': params.name.endsWith('.txt')
        ? 'text/plain; charset=utf-8'
        : 'image/webp',
    });
    if (params.name.endsWith('.txt')) {
      res.attachment('Sota.txt');
    }
    res.send(bytes);
  }
);

filesRouter.post(
  '/me/attachments/:kind',
  requireAuth,
  validate({ params: attachmentKindParamSchema }),
  raw({ type: 'application/octet-stream', limit: '8mb' }),
  async (req, res) => {
    const { params } = getValidated<unknown, unknown, AttachmentKindParam>(req);
    const result = await uploadCommunityAttachment(
      req.auth!.userId,
      params.kind,
      req.body
    );
    sendSuccess(res, result);
  }
);

filesRouter.delete(
  '/me/attachments/:name',
  requireAuth,
  validate({ params: attachmentNameParamSchema }),
  async (req, res) => {
    const { params } = getValidated<unknown, unknown, AttachmentNameParam>(req);
    await deleteCommunityAttachment(req.auth!.userId, params.name);
    res.sendStatus(204);
  }
);
