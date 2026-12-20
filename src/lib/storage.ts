import { randomBytes } from 'crypto';
import { createClient, type SupabaseClient } from '@supabase/supabase-js';
import { env } from '../config/env';

function initStorageClient(): SupabaseClient | null {
  return env.supabaseUrl && env.supabaseSecretKey
    ? createClient(env.supabaseUrl, env.supabaseSecretKey, {
        auth: { autoRefreshToken: false, persistSession: false },
      })
    : null;
}

let storageClient: SupabaseClient | null = initStorageClient();

/** Returns the server-side Supabase Storage client or throws if credentials are missing. */
export function getSupabaseStorageClient(): SupabaseClient {
  if (!storageClient) {
    throw new Error('Supabase Storage is not configured');
  }
  return storageClient;
}

/** Allows overriding or clearing the storage client (e.g. for testing). */
export function setStorageClient(client: SupabaseClient | null): void {
  storageClient = client;
}

/** Resets the storage client back to the instance derived from current environment variables. */
export function resetStorageClient(): void {
  storageClient = initStorageClient();
}

/** Generates an unguessable storage key: `{museumId}/{entityType}/{entityId}/{random_hex}{extension}` */
export function buildStoragePath(
  museumId: string,
  entityType: string,
  entityId: string,
  extension: string
): string {
  const random = randomBytes(8).toString('hex');
  const normalizedExt =
    extension && !extension.startsWith('.') ? `.${extension}` : extension;
  return `${museumId}/${entityType}/${entityId}/${random}${normalizedExt}`;
}

/** Uploads binary media data to Supabase Storage. */
export async function uploadMedia(
  bucket: string,
  storagePath: string,
  buffer: Buffer,
  mimeType: string
): Promise<void> {
  const client = getSupabaseStorageClient();

  let uploadResult: { error: unknown } | null = null;
  try {
    uploadResult = await client
      .storage.from(bucket)
      .upload(storagePath, buffer, { contentType: mimeType });
  } catch (err) {
    throw new Error('Storage upload failed', { cause: err });
  }

  if (uploadResult.error) {
    throw new Error('Storage upload failed', { cause: uploadResult.error });
  }
}

/** Best-effort delete: logs failure but never throws. */
export async function deleteMedia(
  bucket: string,
  storagePath: string
): Promise<void> {
  try {
    const { error } = await getSupabaseStorageClient()
      .storage.from(bucket)
      .remove([storagePath]);

    if (error) {
      console.error('Storage delete failed (best-effort):', error.message);
    }
  } catch (error) {
    console.error('Storage delete failed (best-effort):', error);
  }
}

/** Strict delete for user-initiated removal: throws if Supabase Storage reports an error. */
export async function removeMediaStrict(
  bucket: string,
  storagePath: string
): Promise<void> {
  const { error } = await getSupabaseStorageClient()
    .storage.from(bucket)
    .remove([storagePath]);

  if (error) {
    throw new Error('Storage delete failed', { cause: error });
  }
}

/** Returns the public URL for an object in a public Supabase Storage bucket. */
export function getPublicMediaUrl(bucket: string, storagePath: string): string {
  return getSupabaseStorageClient()
    .storage.from(bucket)
    .getPublicUrl(storagePath).data.publicUrl;
}

function isStorageNotFoundError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const candidate = error as {
    statusCode?: unknown;
    status?: unknown;
    message?: unknown;
  };
  if (candidate.statusCode === '404' || candidate.status === 404) {
    return true;
  }
  if (
    typeof candidate.message === 'string' &&
    /not\s*found/i.test(candidate.message)
  ) {
    return true;
  }
  return false;
}

/** Downloads binary media data from Supabase Storage; returns `null` when missing. */
export async function downloadMedia(
  bucket: string,
  storagePath: string
): Promise<Buffer | null> {
  const client = getSupabaseStorageClient();
  let result: { data: Blob | null; error: unknown };
  try {
    result = await client.storage.from(bucket).download(storagePath);
  } catch (err) {
    if (isStorageNotFoundError(err)) {
      return null;
    }
    throw new Error('Storage download failed', { cause: err });
  }

  if (result.error) {
    if (isStorageNotFoundError(result.error)) {
      return null;
    }
    throw new Error('Storage download failed', { cause: result.error });
  }

  if (!result.data) {
    return null;
  }

  return Buffer.from(await result.data.arrayBuffer());
}

export interface StoredMediaEntry {
  name: string;
  size: number;
}

/** Lists objects inside a Supabase Storage folder with byte sizes. */
export async function listMedia(
  bucket: string,
  folder: string,
  options: { limit?: number; search?: string } = {}
): Promise<StoredMediaEntry[]> {
  const client = getSupabaseStorageClient();
  const { data, error } = await client.storage.from(bucket).list(folder, {
    limit: options.limit ?? 1000,
    ...(options.search ? { search: options.search } : {}),
  });

  if (error) {
    throw new Error('Storage list failed', { cause: error });
  }

  return (data ?? []).map((item) => ({
    name: item.name,
    size: Number((item.metadata as { size?: unknown } | null)?.size ?? 0),
  }));
}

/** Best-effort batch delete: logs failure but never throws. */
export async function deleteMediaBatch(
  bucket: string,
  storagePaths: string[]
): Promise<void> {
  if (storagePaths.length === 0) {
    return;
  }
  try {
    const { error } = await getSupabaseStorageClient()
      .storage.from(bucket)
      .remove(storagePaths);

    if (error) {
      console.error('Storage batch delete failed (best-effort):', error.message);
    }
  } catch (error) {
    console.error('Storage batch delete failed (best-effort):', error);
  }
}
