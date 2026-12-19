import { sql } from 'drizzle-orm';
import {
  check,
  index,
  pgTable,
  smallint,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';
import { timestamps } from './_helpers';
import { museums } from './museums';
import { users } from './users';

export const RATING_MIN = 1;
export const RATING_MAX = 5;

export const museumRatings = pgTable(
  'museum_ratings',
  {
    id: uuid('id').defaultRandom().primaryKey(),
    museumId: uuid('museum_id')
      .notNull()
      .references(() => museums.id, { onDelete: 'restrict' }),
    userId: uuid('user_id')
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    rating: smallint('rating').notNull(),
    ...timestamps(),
  },
  (t) => [
    check(
      'museum_ratings_rating_check',
      sql`${t.rating} >= 1 AND ${t.rating} <= 5`
    ),
    uniqueIndex('museum_ratings_museum_id_user_id_uidx').on(
      t.museumId,
      t.userId
    ),
    index('museum_ratings_museum_id_rating_idx').on(t.museumId, t.rating),
    index('museum_ratings_user_id_updated_at_idx').on(
      t.userId,
      t.updatedAt.desc()
    ),
  ]
).enableRLS();
