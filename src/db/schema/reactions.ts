import { sql } from 'drizzle-orm';
import {
  check,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core';
import { museumComments } from './museum-comments';
import { users } from './users';

export const REACTION_KINDS = [
  'like',
  'love',
  'care',
  'laugh',
  'wow',
  'sad',
  'angry',
] as const;

export type ReactionKind = (typeof REACTION_KINDS)[number];

export const reactions = pgTable(
  'comment_reactions',
  {
    commentId: uuid('comment_id')
      .notNull()
      .references(() => museumComments.id, { onDelete: 'cascade' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    kind: text('kind').notNull(),
    reactedAt: timestamp('reacted_at', { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.commentId, t.userId] }),
    check(
      'comment_reactions_kind_check',
      sql`${t.kind} IN ('like', 'love', 'care', 'laugh', 'wow', 'sad', 'angry')`
    ),
  ]
).enableRLS();

export const inboxReads = pgTable('community_inbox_reads', {
  userId: uuid('user_id')
    .primaryKey()
    .references(() => users.id, { onDelete: 'cascade' }),
  readThrough: timestamp('read_through', { withTimezone: true }).notNull(),
}).enableRLS();
