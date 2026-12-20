import { Router } from 'express';
import sharp from 'sharp';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth';
import { getSupabaseStorageClient } from '../lib/storage';
import { env } from '../config/env';
import { ValidationError } from '../lib/errors';
import { sendSuccess } from '../lib/response';

export const portraits = Router();
const bucket = () =>
  getSupabaseStorageClient().storage.from(env.museumMediaBucket);
async function photos(id: string) {
  const folder = 'member-photos/' + id;
  const { data, error } = await bucket().list(folder, {
    limit: 100,
    sortBy: { column: 'created_at', order: 'desc' },
  });
  if (error) throw error;
  const paths = data.map((item) => item.name);
  const url = (key: string) => {
    const path = paths.find((s) => s.startsWith(key + '-'));
    return path
      ? bucket().getPublicUrl(folder + '/' + path).data.publicUrl
      : null;
  };
  return {
    folder,
    paths,
    images: { avatar: url('avatar'), cover: url('cover') },
  };
}
portraits.get('/members/:id/photos', async (req, res) => {
  const id = z.string().uuid().parse(req.params.id);
  sendSuccess(res, (await photos(id)).images);
});
portraits.put('/me/photos/:kind', requireAuth, async (req, res) => {
  const id = req.auth!.userId;
  const kind = z.enum(['cover', 'avatar']).parse(req.params.kind);
  const { image } = z
    .object({ image: z.string().max(950000).nullable() })
    .strict()
    .parse(req.body);
  const { folder, paths } = await photos(id);
  const previous = paths
    .filter((p) => p.startsWith(kind + '-'))
    .map((p) => folder + '/' + p);
  if (image !== null) {
    let bytes: Buffer;
    try {
      const input = sharp(Buffer.from(image, 'base64'), {
        limitInputPixels: 8000000,
      });
      if (!['jpeg', 'png', 'webp'].includes((await input.metadata()).format))
        throw Error();
      bytes = await input
        .rotate()
        .resize(kind === 'avatar' ? 480 : 1600, kind === 'avatar' ? 480 : 640, {
          fit: 'cover',
        })
        .webp({ quality: 85 })
        .toBuffer();
    } catch {
      throw new ValidationError('Invalid photo');
    }
    const { error } = await bucket().upload(
      folder + '/' + kind + '-' + randomUUID() + '.webp',
      bytes,
      { contentType: 'image/webp' },
    );
    if (error) throw error;
  }
  if (previous.length) {
    const { error } = await bucket().remove(previous);
    if (error) throw error;
  }
  sendSuccess(res, (await photos(id)).images);
});
