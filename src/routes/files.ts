import { Router, raw } from 'express';
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, writeFile, unlink, stat } from 'node:fs/promises';
import { resolve, join } from 'node:path';
import { and, eq, like } from 'drizzle-orm';
import sharp from 'sharp';
import { z } from 'zod';
import { db } from '../db';
import { museumComments as c, museums as m } from '../db/schema';
import { requireAuth } from '../middleware/auth';
import { sendSuccess } from '../lib/response';
import { ValidationError, NotFoundError } from '../lib/errors';

const root = resolve(process.env.SOTA_UPLOAD_DIR || '.community-files');
export const files = Router();
const filename = z.string().regex(/^[a-f0-9-]{36}\.(webp|txt)$/);
async function referenced(user: string, name: string, visible: boolean) {
  const rows = await db
    .select({ id: c.id })
    .from(c)
    .innerJoin(m, eq(m.id, c.museumId))
    .where(
      and(
        eq(c.userId, user),
        like(c.content, '%[file:' + user + '/' + name + ']'),
        visible ? eq(c.status, 'visible') : undefined,
        visible ? eq(m.status, 'published') : undefined,
      ),
    )
    .limit(1);
  return rows.length > 0;
}
files.get('/attachments/:user/:name', async (req, res) => {
  const user = z.string().uuid().parse(req.params.user),
    name = filename.parse(req.params.name);
  if (!(await referenced(user, name, true))) throw new NotFoundError();
  res.set({ 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'no-store' });
  if (name.endsWith('.txt')) res.attachment('Sota.txt');
  res.sendFile(name, { root: join(root, user), dotfiles: 'allow' });
});
files.post(
  '/me/attachments/:kind',
  requireAuth,
  raw({ type: 'application/octet-stream', limit: '8mb' }),
  async (req, res) => {
    const user = req.auth!.userId,
      kind = z.enum(['webp', 'txt']).parse(req.params.kind);
    const dir = join(root, user);
    await mkdir(dir, { recursive: true });
    const names = await readdir(dir);
    if (names.length >= 500)
      throw new ValidationError('Attachment limit reached');
    let bytes: Buffer = req.body;
    try {
      if (!Buffer.isBuffer(bytes) || !bytes.length) throw Error();
      if (kind === 'txt') {
        if (bytes.length > 256000 || bytes.includes(0)) throw Error();
        new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } else {
        const input = sharp(bytes, { limitInputPixels: 36000000 });
        if (!['jpeg', 'png', 'webp'].includes((await input.metadata()).format))
          throw Error();
        bytes = await input
          .rotate()
          .resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 88 })
          .toBuffer();
      }
    } catch {
      throw new ValidationError('Invalid attachment');
    }
    const name = randomUUID() + '.' + kind;
    await writeFile(join(dir, name), bytes, { flag: 'wx' });
    sendSuccess(res, { path: user + '/' + name });
  },
);
files.delete('/me/attachments/:name', requireAuth, async (req, res) => {
  const user = req.auth!.userId,
    name = filename.parse(req.params.name);
  if (await referenced(user, name, false))
    throw new ValidationError('Attachment in use');
  const path = join(root, user, name);
  if ((await stat(path)).isFile()) await unlink(path);
  res.sendStatus(204);
});
