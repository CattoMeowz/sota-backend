import { sql } from 'drizzle-orm';
import {
  check,
  index,
  pgTable,
  smallint,
  text,
  timestamp,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { timestamps } from './_helpers';
import { commentStatusEnum } from './enums';
import { museums } from './museums';
import { users } from './users';

export const COMMENT_MAX_DEPTH = 5;
export const COMMENT_CONTENT_MAX_LENGTH = 2000;
export const COMMENT_MODERATION_REASON_MAX_LENGTH = 500;

export const museumComments = pgTable(
  'museum_comments',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    museumId: uuid('museum_id')
      .notNull()
      .references(() => museums.id, { onDelete: 'restrict' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    parentId: uuid('parent_id').references(
      (): AnyPgColumn => museumComments.id,
      { onDelete: 'cascade' }
    ),
    rootId: uuid('root_id').references(
      (): AnyPgColumn => museumComments.id,
      { onDelete: 'cascade' }
    ),
    depth: smallint('depth').default(0).notNull(),
    content: text('content'),
    status: commentStatusEnum('status').default('visible').notNull(),
    editedAt: timestamp('edited_at', { withTimezone: true }),
    deletedAt: timestamp('deleted_at', { withTimezone: true }),
    moderatedBy: uuid('moderated_by').references(() => users.id, {
      onDelete: 'set null',
    }),
    moderatedAt: timestamp('moderated_at', { withTimezone: true }),
    moderationReason: text('moderation_reason'),
    ...timestamps(),
  },
  (t) => [
    check(
      'museum_comments_depth_check',
      sql`${t.depth} >= 0 AND ${t.depth} <= 5`
    ),
    check(
      'museum_comments_tree_consistency_check',
      sql`(${t.depth} = 0 AND ${t.parentId} IS NULL AND ${t.rootId} IS NULL) OR (${t.depth} > 0 AND ${t.parentId} IS NOT NULL AND ${t.rootId} IS NOT NULL)`
    ),
    check(
      'museum_comments_no_self_parent_check',
      sql`${t.parentId} IS NULL OR ${t.parentId} <> ${t.id}`
    ),
    check(
      'museum_comments_content_check',
      sql`(${t.status} = 'deleted' AND ${t.content} IS NULL AND ${t.deletedAt} IS NOT NULL) OR (${t.status} <> 'deleted' AND ${t.content} IS NOT NULL AND ${t.deletedAt} IS NULL AND char_length(btrim(${t.content})) > 0 AND char_length(${t.content}) <= 2000)`
    ),
    check(
      'museum_comments_moderation_reason_check',
      sql`${t.moderationReason} IS NULL OR (char_length(btrim(${t.moderationReason})) > 0 AND char_length(${t.moderationReason}) <= 500)`
    ),
    index('museum_comments_museum_id_top_level_created_at_idx')
      .on(t.museumId, t.createdAt.desc(), t.id.asc())
      .where(sql`${t.parentId} IS NULL`),
    index('museum_comments_root_id_created_at_idx')
      .on(t.rootId, t.createdAt.asc(), t.id.asc())
      .where(sql`${t.rootId} IS NOT NULL`),
    index('museum_comments_root_id_visible_idx')
      .on(t.rootId)
      .where(sql`${t.rootId} IS NOT NULL AND ${t.status} = 'visible'`),
    index('museum_comments_parent_id_idx')
      .on(t.parentId)
      .where(sql`${t.parentId} IS NOT NULL`),
    index('museum_comments_museum_id_status_created_at_idx').on(
      t.museumId,
      t.status,
      t.createdAt.desc()
    ),
    index('museum_comments_user_id_created_at_idx').on(
      t.userId,
      t.createdAt.desc()
    ),
  ]
).enableRLS();
