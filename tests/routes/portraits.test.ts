import { randomUUID } from 'node:crypto';
import sharp from 'sharp';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  mockGetUser,
  mockEnsureUser,
  mockState,
  mockUploadMedia,
  mockDeleteMedia,
  mockListMedia,
  mockFailUpdate,
} = vi.hoisted(() => ({
  mockGetUser: vi.fn(),
  mockEnsureUser: vi.fn(),
  mockState: {
    avatarPath: null as string | null,
    coverPath: null as string | null,
    exists: true,
  },
  mockUploadMedia: vi.fn(),
  mockDeleteMedia: vi.fn(),
  mockListMedia: vi.fn(),
  mockFailUpdate: { value: false },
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

vi.mock('../../src/lib/storage', () => ({
  uploadMedia: mockUploadMedia,
  deleteMedia: mockDeleteMedia,
  listMedia: mockListMedia,
  getPublicMediaUrl: (bucket: string, path: string) =>
    `https://storage.test/${bucket}/${path}`,
}));

vi.mock('../../src/db', () => {
  const selectChain = () => ({
    from: () => ({
      where: () => {
        const rows = mockState.exists
          ? [{ avatarPath: mockState.avatarPath, coverPath: mockState.coverPath }]
          : [];
        return {
          limit: async () => rows,
          for: () => ({
            limit: async () => rows,
          }),
        };
      },
    }),
  });

  const updateChain = () => ({
    set: (vals: { avatarPath?: string | null; coverPath?: string | null }) => ({
      where: () => ({
        returning: async () => {
          if (mockFailUpdate.value) {
            throw new Error('DB update failed');
          }
          if (vals.avatarPath !== undefined) mockState.avatarPath = vals.avatarPath;
          if (vals.coverPath !== undefined) mockState.coverPath = vals.coverPath;
          return [
            { avatarPath: mockState.avatarPath, coverPath: mockState.coverPath },
          ];
        },
      }),
    }),
  });

  const client = { select: selectChain, update: updateChain };
  return {
    db: {
      ...client,
      transaction: async (fn: (tx: typeof client) => unknown) => fn(client),
    },
  };
});

import { createApp } from '../../src/app';

const USER_ID = randomUUID();
const AUTH = { Authorization: 'Bearer valid-token' };

function app() {
  return createApp();
}

beforeEach(() => {
  vi.clearAllMocks();
  mockState.avatarPath = null;
  mockState.coverPath = null;
  mockState.exists = true;
  mockFailUpdate.value = false;
  mockGetUser.mockResolvedValue({
    data: { user: { id: USER_ID, email: 'member@sota.test' } },
    error: null,
  });
  mockEnsureUser.mockResolvedValue(undefined);
  mockUploadMedia.mockResolvedValue(undefined);
  mockDeleteMedia.mockResolvedValue(undefined);
});

describe('member portrait routes', () => {
  it('returns cached public photo URLs from DB without calling Storage list()', async () => {
    mockState.avatarPath = `member-photos/${USER_ID}/avatar-old.webp`;
    const res = await request(app()).get(`/api/v1/members/${USER_ID}/photos`);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe(
      'public, max-age=0, must-revalidate'
    );
    expect(res.headers.etag).toBeDefined();
    expect(res.body.data).toEqual({
      avatar: `https://storage.test/community-media/member-photos/${USER_ID}/avatar-old.webp`,
      cover: null,
    });
    expect(mockListMedia).not.toHaveBeenCalled();

    mockState.exists = false;
    const missing = await request(app()).get(
      `/api/v1/members/${USER_ID}/photos`
    );
    expect(missing.status).toBe(404);
  });

  it('uploads multipart photos to community-media and swaps DB path atomically', async () => {
    mockState.avatarPath = `member-photos/${USER_ID}/avatar-prev.webp`;
    const png = await sharp({
      create: { width: 64, height: 64, channels: 3, background: '#223344' },
    })
      .png()
      .toBuffer();

    const res = await request(app())
      .put('/api/v1/me/photos/avatar')
      .set(AUTH)
      .attach('file', png, { filename: 'avatar.png', contentType: 'image/png' });

    expect(res.status).toBe(200);
    expect(mockUploadMedia).toHaveBeenCalledWith(
      'community-media',
      expect.stringMatching(
        new RegExp(`^member-photos/${USER_ID}/avatar-[a-f0-9-]{36}\\.webp$`)
      ),
      expect.any(Buffer),
      'image/webp'
    );
    expect(mockDeleteMedia).toHaveBeenCalledWith(
      'community-media',
      `member-photos/${USER_ID}/avatar-prev.webp`
    );
    expect(res.body.data.avatar).toContain('community-media/member-photos/');
  });

  it('rolls back newly uploaded file when DB update fails and rejects invalid/missing files', async () => {
    const noFile = await request(app())
      .put('/api/v1/me/photos/avatar')
      .set(AUTH);
    expect(noFile.status).toBe(400);

    const badFile = await request(app())
      .put('/api/v1/me/photos/avatar')
      .set(AUTH)
      .attach('file', Buffer.from('not-image'), {
        filename: 'bad.png',
        contentType: 'image/png',
      });
    expect(badFile.status).toBe(400);

    const png = await sharp({
      create: { width: 32, height: 32, channels: 3, background: '#d4af37' },
    })
      .png()
      .toBuffer();
    mockFailUpdate.value = true;

    const failed = await request(app())
      .put('/api/v1/me/photos/cover')
      .set(AUTH)
      .attach('file', png, { filename: 'cover.png', contentType: 'image/png' });
    expect(failed.status).toBe(500);
    const uploadedPath = mockUploadMedia.mock.calls[0]?.[1];
    expect(mockDeleteMedia).toHaveBeenCalledWith('community-media', uploadedPath);
  });

  it('clears avatar or cover via DELETE and best-effort removes the old object', async () => {
    const oldPath = `member-photos/${USER_ID}/cover-old.webp`;
    mockState.coverPath = oldPath;

    const res = await request(app())
      .delete('/api/v1/me/photos/cover')
      .set(AUTH);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ avatar: null, cover: null });
    expect(mockDeleteMedia).toHaveBeenCalledWith('community-media', oldPath);
  });
});

