import { Router } from 'express';
import multer from 'multer';
import { BadRequestError } from '../lib/errors';
import { sendSuccess } from '../lib/response';
import {
  idParamSchema,
  photoKindParamSchema,
  type PhotoKindParam,
} from '../lib/validation';
import { requireAuth } from '../middleware/auth';
import { getValidated, validate } from '../middleware/validate';
import {
  deleteMemberPhoto,
  getMemberPhotos,
  uploadMemberPhoto,
} from '../services/portraits';

export const portraitsRouter = Router();

const MAX_PHOTO_FILE_SIZE = 12 * 1024 * 1024; // 12 MB

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_PHOTO_FILE_SIZE },
});

portraitsRouter.get(
  '/members/:id/photos',
  validate({ params: idParamSchema }),
  async (req, res) => {
    const { params } = getValidated<unknown, unknown, { id: string }>(req);
    const images = await getMemberPhotos(params.id);
    res.set('Cache-Control', 'public, max-age=0, must-revalidate');
    sendSuccess(res, images);
  }
);

portraitsRouter.put(
  '/me/photos/:kind',
  requireAuth,
  validate({ params: photoKindParamSchema }),
  upload.single('file'),
  async (req, res) => {
    if (!req.file) {
      throw new BadRequestError('File is required', 'file_required');
    }
    const { params } = getValidated<unknown, unknown, PhotoKindParam>(req);
    const images = await uploadMemberPhoto(
      req.auth!.userId,
      params.kind,
      req.file.buffer
    );
    sendSuccess(res, images);
  }
);

portraitsRouter.delete(
  '/me/photos/:kind',
  requireAuth,
  validate({ params: photoKindParamSchema }),
  async (req, res) => {
    const { params } = getValidated<unknown, unknown, PhotoKindParam>(req);
    const images = await deleteMemberPhoto(req.auth!.userId, params.kind);
    sendSuccess(res, images);
  }
);
