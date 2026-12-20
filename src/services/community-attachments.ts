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

function normalizeUserId(userId: string): string {
  return userId.toLowerCase();
}

function buildFolder(userId: string): string {
  return `community-attachments/${normalizeUserId(userId)}`;
}

export function buildAttachmentStoragePath(
  userId: string,
  fileName: string
): string {
  return `${buildFolder(userId)}/${fileName.toLowerCase()}`;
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
  const ownerId = normalizeUserId(userId);
  const pattern = new RegExp(
    `\\[file:${escapeRegExp(ownerId)}/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.(?:webp|txt))\\]`,
    'gi'
  );
  const names = new Set<string>();
  for (const match of content.matchAll(pattern)) {
    if (match[1]) {
      names.add(match[1].toLowerCase());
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
  const ownerId = normalizeUserId(userId);
  const normalizedName = fileName.toLowerCase();
  const rows = await db
    .select({ id: museumComments.id })
    .from(museumComments)
    .innerJoin(museums, eq(museums.id, museumComments.museumId))
    .where(
      and(
        eq(museumComments.userId, ownerId),
        like(museumComments.content, `%[file:${ownerId}/${normalizedName}]%`),
        onlyVisible ? eq(museumComments.status, 'visible') : undefined,
        onlyVisible ? eq(museums.status, 'published') : undefined
      )
    )
    .limit(1);
  return rows.length > 0;
}

/** Downloads a publicly referenced attachment from the private Supabase Storage bucket. */
export async function downloadCommunityAttachment(
  userId: string,
  fileName: string
): Promise<Buffer> {
  const ownerId = normalizeUserId(userId);
  const normalizedName = fileName.toLowerCase();
  if (!(await isAttachmentReferenced(ownerId, normalizedName, true))) {
    throw new NotFoundError('Attachment not found');
  }
  const bytes = await downloadMedia(
    env.communityAttachmentsBucket,
    buildAttachmentStoragePath(ownerId, normalizedName)
  );
  if (!bytes) {
    throw new NotFoundError('Attachment not found');
  }
  return bytes;
}

/** Validates, enforces per-user count & byte quotas, and uploads an attachment to private Storage. */
export async function uploadCommunityAttachment(
  userId: string,
  kind: AttachmentKind,
  rawBuffer: Buffer
): Promise<{ path: string }> {
  const ownerId = normalizeUserId(userId);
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

  const bucket = env.communityAttachmentsBucket;
  const folder = buildFolder(ownerId);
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

  const fileName = `${randomUUID().toLowerCase()}.${kind}`;
  const storagePath = buildAttachmentStoragePath(ownerId, fileName);
  const mimeType = kind === 'txt' ? 'text/plain; charset=utf-8' : 'image/webp';
  await uploadMedia(bucket, storagePath, bytes, mimeType);

  return { path: `${ownerId}/${fileName}` };
}

/** Deletes an unreferenced attachment belonging to `userId`; returns 404 if missing. */
export async function deleteCommunityAttachment(
  userId: string,
  fileName: string
): Promise<void> {
  const ownerId = normalizeUserId(userId);
  const normalizedName = fileName.toLowerCase();
  if (await isAttachmentReferenced(ownerId, normalizedName, false)) {
    throw new ValidationError('Attachment in use');
  }

  const bucket = env.communityAttachmentsBucket;
  const folder = buildFolder(ownerId);
  const matches = await listMedia(bucket, folder, {
    limit: 100,
    search: normalizedName,
  });
  if (!matches.some((entry) => entry.name === normalizedName)) {
    throw new NotFoundError('Attachment not found');
  }

  await removeMediaStrict(
    bucket,
    buildAttachmentStoragePath(ownerId, normalizedName)
  );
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
    const ownerId = normalizeUserId(userId);
    const uniqueNames = [
      ...new Set(candidateNames.map((name) => name.toLowerCase())),
    ];
    const orphanPaths: string[] = [];
    for (const name of uniqueNames) {
      const stillUsed = await isAttachmentReferenced(ownerId, name, false);
      if (!stillUsed) {
        orphanPaths.push(buildAttachmentStoragePath(ownerId, name));
      }
    }
    if (orphanPaths.length > 0) {
      await deleteMediaBatch(env.communityAttachmentsBucket, orphanPaths);
    }
  } catch (err) {
    console.error('Attachment cleanup failed (best-effort):', err);
  }
}
