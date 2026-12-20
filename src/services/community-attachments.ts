import { randomUUID } from 'node:crypto';
import { and, eq, like } from 'drizzle-orm';
import sharp from 'sharp';
import { env } from '../config/env';
import { db } from '../db';
import { museumComments, museums } from '../db/schema';
import { NotFoundError, ValidationError } from '../lib/errors';
import {
  deleteMediaBatch,
  downloadMedia,
  listMedia,
  removeMediaStrict,
  uploadMedia,
} from '../lib/storage';

export type AttachmentKind = 'webp' | 'txt';

export const MAX_ATTACHMENTS_PER_USER = 500;
export const MAX_ATTACHMENT_TOTAL_BYTES_PER_USER = 50 * 1024 * 1024; // 50 MB
export const MAX_TXT_BYTES = 256_000;

const ALLOWED_IMAGE_FORMATS = new Set(['jpeg', 'png', 'webp']);

function buildFolder(userId: string): string {
  return `community-attachments/${userId}`;
}

export function buildAttachmentStoragePath(
  userId: string,
  fileName: string
): string {
  return `${buildFolder(userId)}/${fileName}`;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Extracts unique attachment filenames owned by `userId` from comment text. */
export function extractOwnedAttachmentNames(
  userId: string,
  content: string | null | undefined
): string[] {
  if (!content) {
    return [];
  }
  const pattern = new RegExp(
    `\\[file:${escapeRegExp(userId)}/([a-f0-9-]{36}\\.(?:webp|txt))\\]`,
    'g'
  );
  const names = new Set<string>();
  for (const match of content.matchAll(pattern)) {
    if (match[1]) {
      names.add(match[1]);
    }
  }
  return [...names];
}

/** Checks whether `[file:userId/fileName]` appears anywhere in a matching comment. */
export async function isAttachmentReferenced(
  userId: string,
  fileName: string,
  onlyVisible: boolean
): Promise<boolean> {
  const rows = await db
    .select({ id: museumComments.id })
    .from(museumComments)
    .innerJoin(museums, eq(museums.id, museumComments.museumId))
    .where(
      and(
        eq(museumComments.userId, userId),
        like(museumComments.content, `%[file:${userId}/${fileName}]%`),
        onlyVisible ? eq(museumComments.status, 'visible') : undefined,
        onlyVisible ? eq(museums.status, 'published') : undefined
      )
    )
    .limit(1);
  return rows.length > 0;
}

/** Downloads a publicly referenced attachment from Supabase Storage. */
export async function downloadCommunityAttachment(
  userId: string,
  fileName: string
): Promise<Buffer> {
  if (!(await isAttachmentReferenced(userId, fileName, true))) {
    throw new NotFoundError('Attachment not found');
  }
  const bytes = await downloadMedia(
    env.communityMediaBucket,
    buildAttachmentStoragePath(userId, fileName)
  );
  if (!bytes) {
    throw new NotFoundError('Attachment not found');
  }
  return bytes;
}

/** Validates, enforces per-user count & byte quotas, and uploads an attachment to Storage. */
export async function uploadCommunityAttachment(
  userId: string,
  kind: AttachmentKind,
  rawBuffer: Buffer
): Promise<{ path: string }> {
  let bytes: Buffer;
  try {
    if (!Buffer.isBuffer(rawBuffer) || rawBuffer.length === 0) {
      throw new Error('Empty payload');
    }
    if (kind === 'txt') {
      if (rawBuffer.length > MAX_TXT_BYTES || rawBuffer.includes(0)) {
        throw new Error('Invalid text file');
      }
      new TextDecoder('utf-8', { fatal: true }).decode(rawBuffer);
      bytes = rawBuffer;
    } else {
      const input = sharp(rawBuffer, { limitInputPixels: 36_000_000 });
      const meta = await input.metadata();
      if (!meta.format || !ALLOWED_IMAGE_FORMATS.has(meta.format)) {
        throw new Error('Unsupported image format');
      }
      bytes = await input
        .rotate()
        .resize(2048, 2048, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 88 })
        .toBuffer();
    }
  } catch {
    throw new ValidationError('Invalid attachment');
  }

  const bucket = env.communityMediaBucket;
  const folder = buildFolder(userId);
  const existing = await listMedia(bucket, folder, {
    limit: MAX_ATTACHMENTS_PER_USER + 1,
  });

  if (existing.length >= MAX_ATTACHMENTS_PER_USER) {
    throw new ValidationError('Attachment limit reached');
  }

  const totalBytes = existing.reduce((sum, item) => sum + item.size, 0);
  if (totalBytes + bytes.length > MAX_ATTACHMENT_TOTAL_BYTES_PER_USER) {
    throw new ValidationError('Attachment storage quota exceeded');
  }

  const fileName = `${randomUUID()}.${kind}`;
  const storagePath = buildAttachmentStoragePath(userId, fileName);
  const mimeType = kind === 'txt' ? 'text/plain; charset=utf-8' : 'image/webp';
  await uploadMedia(bucket, storagePath, bytes, mimeType);

  return { path: `${userId}/${fileName}` };
}

/** Deletes an unreferenced attachment belonging to `userId`; returns 404 if missing. */
export async function deleteCommunityAttachment(
  userId: string,
  fileName: string
): Promise<void> {
  if (await isAttachmentReferenced(userId, fileName, false)) {
    throw new ValidationError('Attachment in use');
  }

  const bucket = env.communityMediaBucket;
  const folder = buildFolder(userId);
  const matches = await listMedia(bucket, folder, {
    limit: 100,
    search: fileName,
  });
  if (!matches.some((entry) => entry.name === fileName)) {
    throw new NotFoundError('Attachment not found');
  }

  await removeMediaStrict(bucket, buildAttachmentStoragePath(userId, fileName));
}

/** Best-effort cleanup of attachments no longer referenced by any comment. */
export async function cleanupUnusedUserAttachments(
  userId: string,
  candidateNames: string[]
): Promise<void> {
  if (candidateNames.length === 0) {
    return;
  }
  try {
    const uniqueNames = [...new Set(candidateNames)];
    const orphanPaths: string[] = [];
    for (const name of uniqueNames) {
      const stillUsed = await isAttachmentReferenced(userId, name, false);
      if (!stillUsed) {
        orphanPaths.push(buildAttachmentStoragePath(userId, name));
      }
    }
    if (orphanPaths.length > 0) {
      await deleteMediaBatch(env.communityMediaBucket, orphanPaths);
    }
  } catch (err) {
    console.error('Attachment cleanup failed (best-effort):', err);
  }
}

