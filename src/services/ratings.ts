import { and, asc, count, desc, eq, inArray, sql } from 'drizzle-orm';
import { db } from '../db';
import { museumRatings, museums } from '../db/schema';
import { NotFoundError } from '../lib/errors';

export type RatingBreakdown = {
  '1': number;
  '2': number;
  '3': number;
  '4': number;
  '5': number;
};

export interface CompactRatingSummary {
  average_rating: number | null;
  rating_count: number;
}

export interface FullRatingSummary extends CompactRatingSummary {
  rating_breakdown: RatingBreakdown;
}

export interface MuseumRatingSummary extends FullRatingSummary {
  museum_id: string;
}

export interface UserMuseumRating {
  id: string;
  museum_id: string;
  user_id: string;
  rating: number;
  created_at: Date;
  updated_at: Date;
}

export interface OwnMuseumRating extends UserMuseumRating {
  museum_name: string;
  museum_slug: string;
}

export interface ListMyRatingsResult {
  ratings: OwnMuseumRating[];
  total: number;
}

const userMuseumRatingFields = {
  id: museumRatings.id,
  museum_id: museumRatings.museumId,
  user_id: museumRatings.userId,
  rating: museumRatings.rating,
  created_at: museumRatings.createdAt,
  updated_at: museumRatings.updatedAt,
};

function emptyRatingBreakdown(): RatingBreakdown {
  return {
    '1': 0,
    '2': 0,
    '3': 0,
    '4': 0,
    '5': 0,
  };
}

function computeAverageRating(
  ratingSum: number,
  ratingCount: number
): number | null {
  if (ratingCount <= 0) {
    return null;
  }

  return Math.round((ratingSum / ratingCount) * 100) / 100;
}

async function assertPublishedMuseum(museumId: string): Promise<void> {
  const [museum] = await db
    .select({ id: museums.id })
    .from(museums)
    .where(and(eq(museums.id, museumId), eq(museums.status, 'published')))
    .limit(1);

  if (!museum) {
    throw new NotFoundError('Museum not found');
  }
}

/**
 * Computes full rating summary (`average_rating`, `rating_count`, `rating_breakdown`)
 * for a museum via a single `GROUP BY rating` query.
 */
export async function getMuseumRatingBreakdown(
  museumId: string
): Promise<FullRatingSummary> {
  const rows = await db
    .select({
      rating: museumRatings.rating,
      count: count(),
    })
    .from(museumRatings)
    .where(eq(museumRatings.museumId, museumId))
    .groupBy(museumRatings.rating);

  const breakdown = emptyRatingBreakdown();
  let ratingCount = 0;
  let ratingSum = 0;

  for (const row of rows) {
    const star = Number(row.rating);
    const starCount = Number(row.count);
    if (star >= 1 && star <= 5) {
      breakdown[String(star) as keyof RatingBreakdown] = starCount;
      ratingCount += starCount;
      ratingSum += star * starCount;
    }
  }

  return {
    average_rating: computeAverageRating(ratingSum, ratingCount),
    rating_count: ratingCount,
    rating_breakdown: breakdown,
  };
}

/** Public rating summary for a published museum. */
export async function getMuseumRatingSummary(
  museumId: string
): Promise<MuseumRatingSummary> {
  await assertPublishedMuseum(museumId);
  const summary = await getMuseumRatingBreakdown(museumId);

  return {
    museum_id: museumId,
    ...summary,
  };
}

/**
 * Batch-loads compact rating summaries (`average_rating`, `rating_count`) for a list
 * of museums using a single `GROUP BY museum_id` query (zero N+1).
 */
export async function attachMuseumRatingSummaries<T extends { id: string }>(
  items: T[]
): Promise<Array<T & { rating_summary: CompactRatingSummary }>> {
  if (items.length === 0) {
    return [];
  }

  const ids = Array.from(new Set(items.map((item) => item.id)));
  const rows = await db
    .select({
      museum_id: museumRatings.museumId,
      rating_count: count(),
      rating_sum: sql<number>`coalesce(sum(${museumRatings.rating}), 0)::int`,
    })
    .from(museumRatings)
    .where(inArray(museumRatings.museumId, ids))
    .groupBy(museumRatings.museumId);

  const summaryByMuseumId = new Map<string, CompactRatingSummary>();
  for (const row of rows) {
    const ratingCount = Number(row.rating_count);
    const ratingSum = Number(row.rating_sum);
    summaryByMuseumId.set(row.museum_id, {
      average_rating: computeAverageRating(ratingSum, ratingCount),
      rating_count: ratingCount,
    });
  }

  return items.map((item) => ({
    ...item,
    rating_summary: summaryByMuseumId.get(item.id) ?? {
      average_rating: null,
      rating_count: 0,
    },
  }));
}

/** Idempotently creates or updates the authenticated user's rating for a published museum. */
export async function upsertMuseumRating(
  userId: string,
  museumId: string,
  rating: number
): Promise<UserMuseumRating> {
  await assertPublishedMuseum(museumId);

  const now = new Date();
  const [row] = await db
    .insert(museumRatings)
    .values({
      museumId,
      userId,
      rating,
      createdAt: now,
      updatedAt: now,
    })
    .onConflictDoUpdate({
      target: [museumRatings.museumId, museumRatings.userId],
      set: {
        rating,
        updatedAt: now,
      },
    })
    .returning(userMuseumRatingFields);

  return row;
}

/** Deletes the authenticated user's rating for a published museum. */
export async function deleteMuseumRating(
  userId: string,
  museumId: string
): Promise<{ id: string; deleted: boolean }> {
  await assertPublishedMuseum(museumId);

  const [deleted] = await db
    .delete(museumRatings)
    .where(
      and(
        eq(museumRatings.museumId, museumId),
        eq(museumRatings.userId, userId)
      )
    )
    .returning({ id: museumRatings.id });

  if (!deleted) {
    throw new NotFoundError('Rating not found');
  }

  return { id: deleted.id, deleted: true };
}

/** Lists the authenticated user's own ratings for published museums only. */
export async function listMyRatings(
  userId: string,
  options: {
    museum_id?: string;
    limit: number;
    offset: number;
  }
): Promise<ListMyRatingsResult> {
  const conditions = [
    eq(museumRatings.userId, userId),
    eq(museums.status, 'published'),
  ];

  if (options.museum_id) {
    conditions.push(eq(museumRatings.museumId, options.museum_id));
  }

  const whereCondition = and(...conditions);

  const [{ total }] = await db
    .select({ total: count() })
    .from(museumRatings)
    .innerJoin(museums, eq(museumRatings.museumId, museums.id))
    .where(whereCondition);

  const rows = await db
    .select({
      ...userMuseumRatingFields,
      museum_name: museums.name,
      museum_slug: museums.slug,
    })
    .from(museumRatings)
    .innerJoin(museums, eq(museumRatings.museumId, museums.id))
    .where(whereCondition)
    .orderBy(desc(museumRatings.updatedAt), asc(museumRatings.id))
    .limit(options.limit)
    .offset(options.offset);

  return {
    ratings: rows,
    total: Number(total),
  };
}
