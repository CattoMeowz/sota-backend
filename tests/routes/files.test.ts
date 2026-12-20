import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockGetUser,
  mockEnsureUser,
  mockSelectLimit,
  mockUploadMedia,
  mockDownloadMedia,
  mockListMedia,
  mockDeleteMedia,
  mockRemoveMediaStrict,
  mockDeleteMediaBatch,
} = vi.hoisted(() => ({
  mockGetUser: vi.fn(),
  mockEnsureUser: vi.fn(),
  mockSelectLimit: vi.fn(),
  mockUploadMedia: vi.fn(),
  mockDownloadMedia: vi.fn(),
  mockListMedia: vi.fn(),
  mockDeleteMedia: vi.fn(),
  mockRemoveMediaStrict: vi.fn(),
  mockDeleteMediaBatch: vi.fn(),
}));

vi.mock('../../src/config/supabase', () => ({
  getSupabaseClient: () => ({
    auth: {
      getUser: mockGetUser,
    },
  }),
}));

vi.mock('../../src/lib/auth', () => ({
  ensureUserProvisioned: mockEnsureUser,
  isSuperAdmin: vi.fn().mockResolvedValue(false),
  canManageMuseum: vi.fn().mockResolvedValue(false),
}));

vi.mock('../../src/db', () => ({
  db: {
    select: () => ({
      from: () => ({
        innerJoin: () => ({
          where: () => ({
            limit: mockSelectLimit,
          }),
        }),
      }),
    }),
  },
}));

vi.mock('../../src/lib/storage', () => ({
  uploadMedia: mockUploadMedia,
  downloadMedia: mockDownloadMedia,
  listMedia: mockListMedia,
  deleteMedia: mockDeleteMedia,
  removeMediaStrict: mockRemoveMediaStrict,
  deleteMediaBatch: mockDeleteMediaBatch,
  getPublicMediaUrl: (bucket: string, path: string) =>
    `https://storage.test/${bucket}/${path}`,
}));

import { createApp } from '../../src/app';
import {
  MAX_ATTACHMENTS_PER_USER,
  MAX_ATTACHMENT_TOTAL_BYTES_PER_USER,
  cleanupUnusedUserAttachments,
  extractOwnedAttachmentNames,
} from '../../src/services/community-attachments';

const USER_ID = randomUUID();
const FILE_NAME = `${randomUUID()}.webp`;
const TXT_NAME = `${randomUUID()}.txt`;
const AUTH = { Authorization: 'Bearer valid-token' };

function app() {
  return createApp();
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetUser.mockResolvedValue({
    data: { user: { id: USER_ID, email: 'member@sota.test' } },
    error: null,
  });
  mockEnsureUser.mockResolvedValue(undefined);
  mockSelectLimit.mockResolvedValue([]);
  mockListMedia.mockResolvedValue([]);
  mockUploadMedia.mockResolvedValue(undefined);
  mockDownloadMedia.mockResolvedValue(Buffer.from('fake-webp-bytes'));
  mockDeleteMedia.mockResolvedValue(undefined);
  mockRemoveMediaStrict.mockResolvedValue(undefined);
  mockDeleteMediaBatch.mockResolvedValue(undefined);
});

describe('community attachment routes', () => {
  it('uploads valid webp images and utf-8 txt files to community-media', async () => {
    const png = await sharp({
      create: { width: 16, height: 16, channels: 3, background: '#112233' },
    })
      .png()
      .toBuffer();

    const imgRes = await request(app())
      .post('/api/v1/me/attachments/webp')
      .set(AUTH)
      .set('Content-Type', 'application/octet-stream')
      .send(png);

    expect(imgRes.status).toBe(200);
    expect(imgRes.body.data.path).toMatch(
      new RegExp(`^${USER_ID}/[a-f0-9-]{36}\\.webp$`)
    );
    expect(mockUploadMedia).toHaveBeenCalledWith(
      'community-attachments',
      expect.stringMatching(
        new RegExp(`^community-attachments/${USER_ID}/[a-f0-9-]{36}\\.webp$`)
      ),
      expect.any(Buffer),
      'image/webp'
    );

    const txtRes = await request(app())
      .post('/api/v1/me/attachments/txt')
      .set(AUTH)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('Xin chào Sota', 'utf-8'));

    expect(txtRes.status).toBe(200);
    expect(txtRes.body.data.path).toMatch(
      new RegExp(`^${USER_ID}/[a-f0-9-]{36}\\.txt$`)
    );
  });

  it('rejects invalid payloads, wrong kinds, file count limit, and byte quota', async () => {
    const badKind = await request(app())
      .post('/api/v1/me/attachments/exe')
      .set(AUTH)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('x'));
    expect(badKind.status).toBe(400);

    const badImg = await request(app())
      .post('/api/v1/me/attachments/webp')
      .set(AUTH)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('not-an-image'));
    expect(badImg.status).toBe(400);

    const nulTxt = await request(app())
      .post('/api/v1/me/attachments/txt')
      .set(AUTH)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from([65, 0, 66]));
    expect(nulTxt.status).toBe(400);

    mockListMedia.mockResolvedValueOnce(
      Array.from({ length: MAX_ATTACHMENTS_PER_USER }, (_, i) => ({
        name: `${i}.txt`,
        size: 10,
      }))
    );
    const tooMany = await request(app())
      .post('/api/v1/me/attachments/txt')
      .set(AUTH)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('ok'));
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.error.message).toContain('limit');

    mockListMedia.mockResolvedValueOnce([
      { name: 'existing.webp', size: MAX_ATTACHMENT_TOTAL_BYTES_PER_USER - 1 },
    ]);
    const tooLargeQuota = await request(app())
      .post('/api/v1/me/attachments/txt')
      .set(AUTH)
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from('hello world'));
    expect(tooLargeQuota.status).toBe(400);
    expect(tooLargeQuota.body.error.message).toContain('quota');
  });

  it('serves referenced attachments and returns 404 when unreferenced or missing in Storage', async () => {
    const unref = await request(app()).get(
      `/api/v1/attachments/${USER_ID}/${FILE_NAME}`
    );
    expect(unref.status).toBe(404);

    mockSelectLimit.mockResolvedValueOnce([{ id: randomUUID() }]);
    mockDownloadMedia.mockResolvedValueOnce(null);
    const missingObj = await request(app()).get(
      `/api/v1/attachments/${USER_ID}/${FILE_NAME}`
    );
    expect(missingObj.status).toBe(404);

    mockSelectLimit.mockResolvedValueOnce([{ id: randomUUID() }]);
    mockDownloadMedia.mockResolvedValueOnce(Buffer.from('webp-data'));
    const ok = await request(app()).get(
      `/api/v1/attachments/${USER_ID}/${FILE_NAME}`
    );
    expect(ok.status).toBe(200);
    expect(ok.headers['x-content-type-options']).toBe('nosniff');
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.headers['content-type']).toContain('image/webp');

    // Uppercase UUID path param normalizes cleanly to lowercase for DB lookup and Storage key
    mockSelectLimit.mockResolvedValueOnce([{ id: randomUUID() }]);
    mockDownloadMedia.mockResolvedValueOnce(Buffer.from('webp-data'));
    const upperRes = await request(app()).get(
      `/api/v1/attachments/${USER_ID.toUpperCase()}/${FILE_NAME}`
    );
    expect(upperRes.status).toBe(200);
    expect(mockDownloadMedia).toHaveBeenLastCalledWith(
      'community-attachments',
      `community-attachments/${USER_ID.toLowerCase()}/${FILE_NAME}`
    );

    // Non-UUID 36-char filename must be rejected
    const fakeName = await request(app()).get(
      `/api/v1/attachments/${USER_ID}/${'-'.repeat(36)}.txt`
    );
    expect(fakeName.status).toBe(400);
  });

  it('blocks deleting in-use files, returns 404 if missing, and deletes unused files', async () => {
    mockSelectLimit.mockResolvedValueOnce([{ id: randomUUID() }]);
    const inUse = await request(app())
      .delete(`/api/v1/me/attachments/${FILE_NAME}`)
      .set(AUTH);
    expect(inUse.status).toBe(400);

    mockSelectLimit.mockResolvedValueOnce([]);
    mockListMedia.mockResolvedValueOnce([]);
    const missing = await request(app())
      .delete(`/api/v1/me/attachments/${FILE_NAME}`)
      .set(AUTH);
    expect(missing.status).toBe(404);

    mockSelectLimit.mockResolvedValueOnce([]);
    mockListMedia.mockResolvedValueOnce([{ name: FILE_NAME, size: 123 }]);
    const ok = await request(app())
      .delete(`/api/v1/me/attachments/${FILE_NAME}`)
      .set(AUTH);
    expect(ok.status).toBe(204);
    expect(mockRemoveMediaStrict).toHaveBeenCalledWith(
      'community-attachments',
      `community-attachments/${USER_ID}/${FILE_NAME}`
    );

    mockSelectLimit.mockResolvedValueOnce([]);
    mockListMedia.mockResolvedValueOnce([{ name: FILE_NAME, size: 123 }]);
    mockRemoveMediaStrict.mockRejectedValueOnce(
      new Error('Storage delete failed')
    );
    const failed = await request(app())
      .delete(`/api/v1/me/attachments/${FILE_NAME}`)
      .set(AUTH);
    expect(failed.status).toBe(500);
  });

  it('extracts owned attachment tags and cleans up only unreferenced files', async () => {
    const otherUser = randomUUID();
    const otherFile = `${randomUUID()}.webp`;
    const names = extractOwnedAttachmentNames(
      USER_ID,
      `Ghi chú [file:${USER_ID}/${FILE_NAME}] và [file:${USER_ID}/${TXT_NAME}] và [file:${otherUser}/${otherFile}]`
    );
    expect(names).toEqual([FILE_NAME, TXT_NAME]);

    mockSelectLimit
      .mockResolvedValueOnce([{ id: randomUUID() }]) // FILE_NAME still used
      .mockResolvedValueOnce([]); // TXT_NAME orphan

    await cleanupUnusedUserAttachments(USER_ID, [FILE_NAME, TXT_NAME]);
    expect(mockDeleteMediaBatch).toHaveBeenCalledWith('community-attachments', [
      `community-attachments/${USER_ID}/${TXT_NAME}`,
    ]);
  });
});

