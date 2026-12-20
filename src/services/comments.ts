import {
  and,
  asc,
  count,
  desc,
  eq,
  exists,
  inArray,
  isNull,
  or,
} from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { db } from '../db';
import {
  COMMENT_MAX_DEPTH,
  museumComments,
  museums,
  users,
} from '../db/schema';
import { canManageMuseum } from '../lib/auth';
import {
  BadRequestError,
  ForbiddenError,
  NotFoundError,
} from '../lib/errors';
import type {
  AdminCommentsQuery,
  CreateCommentBody,
  PatchAdminCommentBody,
  PatchCommentBody,
  PublicCommentsQuery,
} from '../lib/validation';
import {
  cleanupUnusedUserAttachments,
  extractOwnedAttachmentNames,
} from './community-attachments';

export type CommentStatus = 'visible' | 'hidden' | 'deleted';

export interface PublicMuseumCommentNode {
  id: string;
  museum_id: string;
  parent_id: string | null;
  root_id: string | null;
  depth: number;
  status: CommentStatus;
  user_id: string | null;
  author_display_name: string | null;
  content: string | null;
  edited_at: Date | null;
  created_at: Date;
  updated_at: Date;
  replies: PublicMuseumCommentNode[];
}

export interface UserMuseumComment {
  id: string;
  museum_id: string;
  parent_id: string | null;
  root_id: string | null;
  depth: number;
  user_id: string;
  author_display_name: string | null;
  content: string;
  status: 'visible' | 'hidden';
  edited_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

export interface OwnMuseumComment extends UserMuseumComment {
  museum_name: string;
  museum_slug: string;
}

export interface AdminMuseumComment {
  id: string;
  museum_id: string;
  parent_id: string | null;
  root_id: string | null;
  depth: number;
  user_id: string;
  author_display_name: string | null;
  content: string | null;
  status: CommentStatus;
  edited_at: Date | null;
  deleted_at: Date | null;
  moderated_by: string | null;
  moderated_at: Date | null;
  moderation_reason: string | null;
  created_at: Date;
  updated_at: Date;
}

export interface ListPublicMuseumCommentsResult {
  comments: PublicMuseumCommentNode[];
  total: number;
}

export interface ListMyCommentsResult {
  comments: OwnMuseumComment[];
  total: number;
}

export interface ListAdminMuseumCommentsResult {
  comments: AdminMuseumComment[];
  total: number;
}

interface RawPublicCommentRow {
  id: string;
  museum_id: string;
  parent_id: string | null;
  root_id: string | null;
  depth: number;
  status: CommentStatus;
  user_id: string;
  author_display_name: string | null;
  content: string | null;
  edited_at: Date | null;
  created_at: Date;
  updated_at: Date;
}

const publicCommentRowFields = {
  id: museumComments.id,
  museum_id: museumComments.museumId,
  parent_id: museumComments.parentId,
  root_id: museumComments.rootId,
  depth: museumComments.depth,
  status: museumComments.status,
  user_id: museumComments.userId,
  author_display_name: users.displayName,
  content: museumComments.content,
  edited_at: museumComments.editedAt,
  created_at: museumComments.createdAt,
  updated_at: museumComments.updatedAt,
};

const adminCommentRowFields = {
  ...publicCommentRowFields,
  deleted_at: museumComments.deletedAt,
  moderated_by: museumComments.moderatedBy,
  moderated_at: museumComments.moderatedAt,
  moderation_reason: museumComments.moderationReason,
};

function toPublicNode(
  row: RawPublicCommentRow,
  replies: PublicMuseumCommentNode[]
): PublicMuseumCommentNode {
  if (row.status === 'visible') {
    return {
      id: row.id,
      museum_id: row.museum_id,
      parent_id: row.parent_id,
      root_id: row.root_id,
      depth: row.depth,
      status: 'visible',
      user_id: row.user_id,
      author_display_name: row.author_display_name,
      content: row.content,
      edited_at: row.edited_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
      replies,
    };
  }

  return {
    id: row.id,
    museum_id: row.museum_id,
    parent_id: row.parent_id,
    root_id: row.root_id,
    depth: row.depth,
    status: row.status,
    user_id: null,
    author_display_name: null,
    content: null,
    edited_at: null,
    created_at: row.created_at,
    updated_at: row.updated_at,
    replies,
  };
}

/**
 * Assembles nested comment trees in O(N) time with bottom-up DFS pruning:
 * - Non-visible (`hidden`/`deleted`) nodes with zero visible descendants are pruned.
 * - Non-visible nodes with >=1 visible descendant are redacted into tombstones.
 */
export function buildPublicCommentTree(
  rootRows: RawPublicCommentRow[],
  descendantRows: RawPublicCommentRow[]
): PublicMuseumCommentNode[] {
  const childrenByParentId = new Map<string, RawPublicCommentRow[]>();
  for (const row of descendantRows) {
    if (!row.parent_id) {
      continue;
    }
    const existing = childrenByParentId.get(row.parent_id);
    if (existing) {
      existing.push(row);
    } else {
      childrenByParentId.set(row.parent_id, [row]);
    }
  }

  function assemble(row: RawPublicCommentRow): PublicMuseumCommentNode | null {
    const rawChildren = childrenByParentId.get(row.id) ?? [];
    const replies: PublicMuseumCommentNode[] = [];

    for (const child of rawChildren) {
      const assembledChild = assemble(child);
      if (assembledChild !== null) {
        replies.push(assembledChild);
      }
    }

    if (row.status !== 'visible' && replies.length === 0) {
      return null;
    }

    return toPublicNode(row, replies);
  }

  const trees: PublicMuseumCommentNode[] = [];
  for (const root of rootRows) {
    const assembled = assemble(root);
    if (assembled !== null) {
      trees.push(assembled);
    }
  }

  return trees;
}

/** Counts visible comments for a museum (excludes hidden and deleted tombstones). */
export async function getMuseumVisibleCommentCount(
  museumId: string
): Promise<number> {
  const [{ total }] = await db
    .select({ total: count() })
    .from(museumComments)
    .where(
      and(
        eq(museumComments.museumId, museumId),
        eq(museumComments.status, 'visible')
      )
    );

  return Number(total);
}

/**
 * Lists paginated top-level comment threads for a published museum with nested
 * `replies` trees loaded via 2 flat queries (zero N+1, zero recursive CTEs).
 */
export async function listPublicMuseumComments(
  museumId: string,
  options: PublicCommentsQuery
): Promise<ListPublicMuseumCommentsResult> {
  const [museum] = await db
    .select({ id: museums.id })
    .from(museums)
    .where(and(eq(museums.id, museumId), eq(museums.status, 'published')))
    .limit(1);

  if (!museum) {
    throw new NotFoundError('Museum not found');
  }

  const descendantComments = alias(museumComments, 'descendant_comments');

  const rootWhere = and(
    eq(museumComments.museumId, museumId),
    isNull(museumComments.parentId),
    or(
      eq(museumComments.status, 'visible'),
      exists(
        db
          .select({ id: descendantComments.id })
          .from(descendantComments)
          .where(
            and(
              eq(descendantComments.rootId, museumComments.id),
              eq(descendantComments.status, 'visible')
            )
          )
      )
    )
  );

  const [{ total }] = await db
    .select({ total: count() })
    .from(museumComments)
    .where(rootWhere);

  const rootOrderBy =
    options.sort === 'oldest'
      ? [asc(museumComments.createdAt), asc(museumComments.id)]
      : [desc(museumComments.createdAt), asc(museumComments.id)];

  const rootRows = await db
    .select(publicCommentRowFields)
    .from(museumComments)
    .innerJoin(users, eq(museumComments.userId, users.id))
    .where(rootWhere)
    .orderBy(...rootOrderBy)
    .limit(options.limit)
    .offset(options.offset);

  if (rootRows.length === 0) {
    return {
      comments: [],
      total: Number(total),
    };
  }

  const rootIds = rootRows.map((row) => row.id);
  const descendantRows = await db
    .select(publicCommentRowFields)
    .from(museumComments)
    .innerJoin(users, eq(museumComments.userId, users.id))
    .where(
      and(
        eq(museumComments.museumId, museumId),
        inArray(museumComments.rootId, rootIds)
      )
    )
    .orderBy(asc(museumComments.createdAt), asc(museumComments.id));

  return {
    comments: buildPublicCommentTree(rootRows, descendantRows),
    total: Number(total),
  };
}

/**
 * Lists the authenticated user's own non-deleted (`visible` | `hidden`) comments
 * on published museums only.
 */
export async function listMyComments(
  userId: string,
  options: {
    museum_id?: string;
    limit: number;
    offset: number;
  }
): Promise<ListMyCommentsResult> {
  const conditions = [
    eq(museumComments.userId, userId),
    eq(museums.status, 'published'),
    inArray(museumComments.status, ['visible', 'hidden']),
  ];

  if (options.museum_id) {
    conditions.push(eq(museumComments.museumId, options.museum_id));
  }

  const whereCondition = and(...conditions);

  const [{ total }] = await db
    .select({ total: count() })
    .from(museumComments)
    .innerJoin(museums, eq(museumComments.museumId, museums.id))
    .where(whereCondition);

  const rows = await db
    .select({
      ...publicCommentRowFields,
      museum_name: museums.name,
      museum_slug: museums.slug,
    })
    .from(museumComments)
    .innerJoin(museums, eq(museumComments.museumId, museums.id))
    .innerJoin(users, eq(museumComments.userId, users.id))
    .where(whereCondition)
    .orderBy(desc(museumComments.createdAt), asc(museumComments.id))
    .limit(options.limit)
    .offset(options.offset);

  return {
    comments: rows.map((row) => ({
      id: row.id,
      museum_id: row.museum_id,
      parent_id: row.parent_id,
      root_id: row.root_id,
      depth: row.depth,
      user_id: row.user_id,
      author_display_name: row.author_display_name,
      content: row.content as string,
      status: row.status as 'visible' | 'hidden',
      edited_at: row.edited_at,
      created_at: row.created_at,
      updated_at: row.updated_at,
      museum_name: row.museum_name,
      museum_slug: row.museum_slug,
    })),
    total: Number(total),
  };
}

/**
 * Creates a top-level comment or nested reply on a published museum.
 * Locks the parent comment `FOR UPDATE` inside a transaction when `parent_id` is given.
 */
export async function createMuseumComment(
  userId: string,
  museumId: string,
  data: CreateCommentBody
): Promise<UserMuseumComment> {
  return db.transaction(async (tx) => {
    const [museum] = await tx
      .select({ id: museums.id })
      .from(museums)
      .where(and(eq(museums.id, museumId), eq(museums.status, 'published')))
      .limit(1);

    if (!museum) {
      throw new NotFoundError('Museum not found');
    }

    let parentId: string | null = null;
    let rootId: string | null = null;
    let depth = 0;

    if (data.parent_id) {
      const [parent] = await tx
        .select({
          id: museumComments.id,
          museumId: museumComments.museumId,
          rootId: museumComments.rootId,
          depth: museumComments.depth,
          status: museumComments.status,
        })
        .from(museumComments)
        .where(eq(museumComments.id, data.parent_id))
        .for('update')
        .limit(1);

      if (
        !parent ||
        parent.museumId !== museumId ||
        parent.status !== 'visible'
      ) {
        throw new NotFoundError(
          'Parent comment not found',
          'parent_comment_not_found'
        );
      }

      if (parent.depth >= COMMENT_MAX_DEPTH) {
        throw new BadRequestError(
          `Maximum reply depth of ${COMMENT_MAX_DEPTH} exceeded`,
          'max_reply_depth_exceeded'
        );
      }

      parentId = parent.id;
      rootId = parent.rootId ?? parent.id;
      depth = parent.depth + 1;
    }

    const now = new Date();
    const [created] = await tx
      .insert(museumComments)
      .values({
        museumId,
        userId,
        parentId,
        rootId,
        depth,
        content: data.content,
        status: 'visible',
        editedAt: null,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      })
      .returning();

    const [author] = await tx
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);

    return {
      id: created.id,
      museum_id: created.museumId,
      parent_id: created.parentId,
      root_id: created.rootId,
      depth: created.depth,
      user_id: created.userId,
      author_display_name: author?.displayName ?? null,
      content: created.content as string,
      status: created.status as 'visible' | 'hidden',
      edited_at: created.editedAt,
      created_at: created.createdAt,
      updated_at: created.updatedAt,
    };
  });
}

/**
 * Updates the author's own visible comment on a published museum.
 * Sets `edited_at` and `updated_at`.
 */
export async function updateMuseumComment(
  userId: string,
  commentId: string,
  data: PatchCommentBody
): Promise<UserMuseumComment> {
  const { previousContent, result } = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(museumComments)
      .where(eq(museumComments.id, commentId))
      .for('update')
      .limit(1);

    if (!existing || existing.status === 'deleted') {
      throw new NotFoundError('Comment not found');
    }

    const [museum] = await tx
      .select({ status: museums.status })
      .from(museums)
      .where(eq(museums.id, existing.museumId))
      .limit(1);

    if (!museum || museum.status !== 'published') {
      throw new NotFoundError('Comment not found');
    }

    if (existing.userId !== userId) {
      throw new ForbiddenError('Forbidden', 'forbidden');
    }

    if (existing.status === 'hidden') {
      throw new ForbiddenError(
        'Hidden comments cannot be edited',
        'comment_hidden'
      );
    }

    const now = new Date();
    const [updated] = await tx
      .update(museumComments)
      .set({
        content: data.content,
        editedAt: now,
        updatedAt: now,
      })
      .where(eq(museumComments.id, commentId))
      .returning();

    const [author] = await tx
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, updated.userId))
      .limit(1);

    return {
      previousContent: existing.content,
      result: {
        id: updated.id,
        museum_id: updated.museumId,
        parent_id: updated.parentId,
        root_id: updated.rootId,
        depth: updated.depth,
        user_id: updated.userId,
        author_display_name: author?.displayName ?? null,
        content: updated.content as string,
        status: updated.status as 'visible' | 'hidden',
        edited_at: updated.editedAt,
        created_at: updated.createdAt,
        updated_at: updated.updatedAt,
      },
    };
  });

  const previousFiles = extractOwnedAttachmentNames(userId, previousContent);
  if (previousFiles.length > 0) {
    const nextFiles = new Set(
      extractOwnedAttachmentNames(userId, data.content)
    );
    const removed = previousFiles.filter((name) => !nextFiles.has(name));
    if (removed.length > 0) {
      await cleanupUnusedUserAttachments(userId, removed);
    }
  }

  return result;
}

/**
 * Uniformly soft-tombstones the author's own visible comment on a published museum
 * inside a transaction (`status = 'deleted'`, `content = null`, `deleted_at = now()`).
 * Preserves child replies and leaves `edited_at` unchanged.
 */
export async function deleteMuseumComment(
  userId: string,
  commentId: string
): Promise<{ id: string; deleted: boolean }> {
  const { previousContent } = await db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(museumComments)
      .where(eq(museumComments.id, commentId))
      .for('update')
      .limit(1);

    if (!existing || existing.status === 'deleted') {
      throw new NotFoundError('Comment not found');
    }

    const [museum] = await tx
      .select({ status: museums.status })
      .from(museums)
      .where(eq(museums.id, existing.museumId))
      .limit(1);

    if (!museum || museum.status !== 'published') {
      throw new NotFoundError('Comment not found');
    }

    if (existing.userId !== userId) {
      throw new ForbiddenError('Forbidden', 'forbidden');
    }

    if (existing.status === 'hidden') {
      throw new ForbiddenError(
        'Hidden comments cannot be deleted',
        'comment_hidden'
      );
    }

    const now = new Date();
    await tx
      .update(museumComments)
      .set({
        status: 'deleted',
        content: null,
        deletedAt: now,
        updatedAt: now,
      })
      .where(eq(museumComments.id, commentId));

    return { previousContent: existing.content };
  });

  const removed = extractOwnedAttachmentNames(userId, previousContent);
  if (removed.length > 0) {
    await cleanupUnusedUserAttachments(userId, removed);
  }

  return { id: commentId, deleted: true };
}

/**
 * Lists all comments (any status) of a museum (any status) for an authorized museum admin
 * or `super_admin`.
 */
export async function listAdminMuseumComments(
  userId: string,
  museumId: string,
  options: AdminCommentsQuery
): Promise<ListAdminMuseumCommentsResult> {
  const [museum] = await db
    .select({ id: museums.id })
    .from(museums)
    .where(eq(museums.id, museumId))
    .limit(1);

  if (!museum) {
    throw new NotFoundError('Museum not found');
  }

  const allowed = await canManageMuseum(userId, museumId);
  if (!allowed) {
    throw new ForbiddenError(
      'Museum admin access required',
      'not_museum_admin'
    );
  }

  const conditions = [eq(museumComments.museumId, museumId)];
  if (options.status) {
    conditions.push(eq(museumComments.status, options.status));
  }
  if (options.parent_id) {
    conditions.push(eq(museumComments.parentId, options.parent_id));
  }

  const whereCondition = and(...conditions);

  const [{ total }] = await db
    .select({ total: count() })
    .from(museumComments)
    .where(whereCondition);

  const orderBy =
    options.sort === 'oldest'
      ? [asc(museumComments.createdAt), asc(museumComments.id)]
      : [desc(museumComments.createdAt), asc(museumComments.id)];

  const rows = await db
    .select(adminCommentRowFields)
    .from(museumComments)
    .innerJoin(users, eq(museumComments.userId, users.id))
    .where(whereCondition)
    .orderBy(...orderBy)
    .limit(options.limit)
    .offset(options.offset);

  return {
    comments: rows,
    total: Number(total),
  };
}

/**
 * Moderates a comment's visibility (`visible` <-> `hidden`) for an authorized museum admin
 * or `super_admin`. Locks the row `FOR UPDATE` so concurrent author deletes return `400 comment_deleted`.
 * Never modifies `content` or `edited_at`.
 */
export async function moderateAdminComment(
  userId: string,
  commentId: string,
  data: PatchAdminCommentBody
): Promise<AdminMuseumComment> {
  return db.transaction(async (tx) => {
    const [existing] = await tx
      .select()
      .from(museumComments)
      .where(eq(museumComments.id, commentId))
      .for('update')
      .limit(1);

    if (!existing) {
      throw new NotFoundError('Comment not found');
    }

    const allowed = await canManageMuseum(userId, existing.museumId);
    if (!allowed) {
      throw new ForbiddenError(
        'Museum admin access required',
        'not_museum_admin'
      );
    }

    if (existing.status === 'deleted') {
      throw new BadRequestError(
        'Deleted comments cannot be moderated',
        'comment_deleted'
      );
    }

    const now = new Date();
    const patchValues =
      data.status === 'hidden'
        ? {
            status: 'hidden' as const,
            moderatedBy: userId,
            moderatedAt: now,
            moderationReason: data.moderation_reason ?? null,
            updatedAt: now,
          }
        : {
            status: 'visible' as const,
            moderatedBy: null,
            moderatedAt: null,
            moderationReason: null,
            updatedAt: now,
          };

    const [updated] = await tx
      .update(museumComments)
      .set(patchValues)
      .where(eq(museumComments.id, commentId))
      .returning();

    const [author] = await tx
      .select({ displayName: users.displayName })
      .from(users)
      .where(eq(users.id, updated.userId))
      .limit(1);

    return {
      id: updated.id,
      museum_id: updated.museumId,
      parent_id: updated.parentId,
      root_id: updated.rootId,
      depth: updated.depth,
      user_id: updated.userId,
      author_display_name: author?.displayName ?? null,
      content: updated.content,
      status: updated.status,
      edited_at: updated.editedAt,
      deleted_at: updated.deletedAt,
      moderated_by: updated.moderatedBy,
      moderated_at: updated.moderatedAt,
      moderation_reason: updated.moderationReason,
      created_at: updated.createdAt,
      updated_at: updated.updatedAt,
    };
  });
}
