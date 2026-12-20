import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import sharp from 'sharp';
import { env } from '../config/env';
import { db } from '../db';
import { users } from '../db/schema';
import { NotFoundError, ValidationError } from '../lib/errors';
import { deleteMedia, getPublicMediaUrl, uploadMedia } from '../lib/storage';

export type PhotoKind = 'avatar' | 'cover';

export interface MemberPhotosResponse {
  avatar: string | null;
  cover: string | null;
}

const ALLOWED_IMAGE_FORMATS = new Set(['jpeg', 'png', 'webp']);

function toPhotosResponse(
  avatarPath: string | null,
  coverPath: string | null
): MemberPhotosResponse {
  const bucket = env.communityMediaBucket;
  return {
    avatar: avatarPath ? getPublicMediaUrl(bucket, avatarPath) : null,
    cover: coverPath ? getPublicMediaUrl(bucket, coverPath) : null,
  };
}

/** Reads public avatar and cover URLs from `users` without hitting Storage admin list APIs. */
export async function getMemberPhotos(
  userId: string
): Promise<MemberPhotosResponse> {
  const [user] = await db
    .select({
      avatarPath: users.avatarPath,
      coverPath: users.coverPath,
    })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!user) {
    throw new NotFoundError('Member not found');
  }

  return toPhotosResponse(user.avatarPath, user.coverPath);
}

/** Processes, uploads, and atomically swaps a member's avatar or cover photo. */
export async function uploadMemberPhoto(
  userId: string,
  kind: PhotoKind,
  fileBuffer: Buffer
): Promise<MemberPhotosResponse> {
  let processed: Buffer;
  try {
    if (!fileBuffer || fileBuffer.length === 0) {
      throw new Error('Empty image buffer');
    }
    const input = sharp(fileBuffer, { limitInputPixels: 64_000_000 });
    const meta = await input.metadata();
    if (!meta.format || !ALLOWED_IMAGE_FORMATS.has(meta.format)) {
      throw new Error('Unsupported image format');
    }
    processed = await input
      .rotate()
      .resize(kind === 'avatar' ? 480 : 1600, kind === 'avatar' ? 480 : 640, {
        fit: 'cover',
      })
      .webp({ quality: 85 })
      .toBuffer();
  } catch {
    throw new ValidationError('Invalid photo');
  }

  const bucket = env.communityMediaBucket;
  const newPath = `member-photos/${userId}/${kind}-${randomUUID()}.webp`;
  await uploadMedia(bucket, newPath, processed, 'image/webp');

  let previousPath: string | null = null;
  let updated: { avatarPath: string | null; coverPath: string | null };

  try {
    const result = await db.transaction(async (tx) => {
      const [existing] = await tx
        .select({
          avatarPath: users.avatarPath,
          coverPath: users.coverPath,
        })
        .from(users)
        .where(eq(users.id, userId))
        .for('update')
        .limit(1);

      if (!existing) {
        throw new NotFoundError('Member not found');
      }

      const prev = kind === 'avatar' ? existing.avatarPath : existing.coverPath;
      const updateSet =
        kind === 'avatar' ? { avatarPath: newPath } : { coverPath: newPath };

      const [row] = await tx
        .update(users)
        .set(updateSet)
        .where(eq(users.id, userId))
        .returning({
          avatarPath: users.avatarPath,
          coverPath: users.coverPath,
        });

      return { previous: prev, updated: row };
    });

    previousPath = result.previous;
    updated = result.updated;
  } catch (err) {
    await deleteMedia(bucket, newPath);
    throw err;
  }

  if (previousPath && previousPath !== newPath) {
    await deleteMedia(bucket, previousPath);
  }

  return toPhotosResponse(updated.avatarPath, updated.coverPath);
}

/** Atomically clears a member's avatar or cover photo and best-effort deletes the old object. */
export async function deleteMemberPhoto(
  userId: string,
  kind: PhotoKind
): Promise<MemberPhotosResponse> {
  const { previousPath, updated } = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select({
        avatarPath: users.avatarPath,
        coverPath: users.coverPath,
      })
      .from(users)
      .where(eq(users.id, userId))
      .for('update')
      .limit(1);

    if (!existing) {
      throw new NotFoundError('Member not found');
    }

    const prev = kind === 'avatar' ? existing.avatarPath : existing.coverPath;
    const updateSet =
      kind === 'avatar' ? { avatarPath: null } : { coverPath: null };

    const [row] = await tx
      .update(users)
      .set(updateSet)
      .where(eq(users.id, userId))
      .returning({
        avatarPath: users.avatarPath,
        coverPath: users.coverPath,
      });

    return { previousPath: prev, updated: row };
  });

  if (previousPath) {
    await deleteMedia(env.communityMediaBucket, previousPath);
  }

  return toPhotosResponse(updated.avatarPath, updated.coverPath);
}

