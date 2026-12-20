import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { mockGetUser, mockEnsureUser, mockExecute, mockTransaction } = vi.hoisted(
  () => ({
    mockGetUser: vi.fn(),
    mockEnsureUser: vi.fn(),
    mockExecute: vi.fn(),
    mockTransaction: vi.fn(),
  })
);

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
    execute: mockExecute,
    transaction: mockTransaction,
  },
}));

import { createApp } from '../../src/app';

const USER_ID = randomUUID();
const COMMENT_ID = randomUUID();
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
  mockExecute.mockResolvedValue([]);
  mockTransaction.mockImplementation(async (fn: (tx: { execute: typeof mockExecute }) => unknown) =>
    fn({ execute: mockExecute })
  );
});

describe('social reactions & notifications routes', () => {
  it('returns public reaction totals without auth and validates UUID list', async () => {
    const sample = [{ comment_id: COMMENT_ID, kind: 'love', count: 3, mine: false }];
    mockExecute.mockResolvedValueOnce(sample);

    const ok = await request(app())
      .post('/api/v1/reactions/summary')
      .send({ ids: [COMMENT_ID] });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual(sample);

    const bad = await request(app())
      .post('/api/v1/reactions/summary')
      .send({ ids: ['not-a-uuid'] });
    expect(bad.status).toBe(400);

    const extraField = await request(app())
      .post('/api/v1/reactions/summary')
      .send({ ids: [COMMENT_ID], extra: true });
    expect(extraField.status).toBe(400);
  });

  it('requires auth for /me/reactions/summary and returns user totals', async () => {
    const unauth = await request(app())
      .post('/api/v1/me/reactions/summary')
      .send({ ids: [COMMENT_ID] });
    expect(unauth.status).toBe(401);

    const sample = [{ comment_id: COMMENT_ID, kind: 'like', count: 1, mine: true }];
    mockExecute.mockResolvedValueOnce(sample);

    const ok = await request(app())
      .post('/api/v1/me/reactions/summary')
      .set(AUTH)
      .send({ ids: [COMMENT_ID] });
    expect(ok.status).toBe(200);
    expect(ok.body.data).toEqual(sample);

    const extraField = await request(app())
      .post('/api/v1/me/reactions/summary')
      .set(AUTH)
      .send({ ids: [COMMENT_ID], unexpected: 'nope' });
    expect(extraField.status).toBe(400);
  });

  it('sets, switches, and removes a comment reaction inside a transaction', async () => {
    const unauth = await request(app())
      .put(`/api/v1/comments/${COMMENT_ID}/reaction`)
      .send({ kind: 'like' });
    expect(unauth.status).toBe(401);

    const badKind = await request(app())
      .put(`/api/v1/comments/${COMMENT_ID}/reaction`)
      .set(AUTH)
      .send({ kind: 'rocket' });
    expect(badKind.status).toBe(400);

    // Missing comment -> 404
    mockExecute.mockResolvedValueOnce([]);
    const missing = await request(app())
      .put(`/api/v1/comments/${COMMENT_ID}/reaction`)
      .set(AUTH)
      .send({ kind: 'love' });
    expect(missing.status).toBe(404);

    // Set love -> 200
    mockExecute
      .mockResolvedValueOnce([{ id: COMMENT_ID }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ comment_id: COMMENT_ID, kind: 'love', count: 1, mine: true }]);
    const setRes = await request(app())
      .put(`/api/v1/comments/${COMMENT_ID}/reaction`)
      .set(AUTH)
      .send({ kind: 'love' });
    expect(setRes.status).toBe(200);
    expect(setRes.body.data).toEqual([
      { comment_id: COMMENT_ID, kind: 'love', count: 1, mine: true },
    ]);

    // Remove reaction -> null
    mockExecute
      .mockResolvedValueOnce([{ id: COMMENT_ID }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    const delRes = await request(app())
      .put(`/api/v1/comments/${COMMENT_ID}/reaction`)
      .set(AUTH)
      .send({ kind: null });
    expect(delRes.status).toBe(200);
    expect(delRes.body.data).toEqual([]);
  });

  it('returns private no-store notifications with excerpts and marks them read', async () => {
    const unauth = await request(app()).get('/api/v1/me/notifications');
    expect(unauth.status).toBe(401);

    const payload = {
      cursor: '2026-12-20T05:00:00.123456Z',
      items: [
        {
          target: COMMENT_ID,
          actor_id: randomUUID(),
          name: null,
          slug: 'hirshhorn-museum-and-sculpture-garden',
          at: '2026-12-20T04:55:00.000Z',
          kind: 'love',
          excerpt: 'Tượng đồng giữa vườn thật yên tĩnh.',
          unread: true,
        },
      ],
    };
    mockExecute.mockResolvedValueOnce([payload]);

    const res = await request(app()).get('/api/v1/me/notifications').set(AUTH);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    expect(res.body.data).toEqual(payload);

    mockExecute.mockResolvedValueOnce([]);
    const markOk = await request(app())
      .put('/api/v1/me/notifications/read')
      .set(AUTH)
      .send({ cursor: payload.cursor });
    expect(markOk.status).toBe(204);

    for (const invalidBody of [
      { cursor: 'not-a-timestamp' },
      { cursor: '1' },
      { cursor: '2026-12-20 05:00:00+00' },
      { cursor: payload.cursor, extra: true },
    ]) {
      const markBad = await request(app())
        .put('/api/v1/me/notifications/read')
        .set(AUTH)
        .send(invalidBody);
      expect(markBad.status).toBe(400);
    }
  });
});

