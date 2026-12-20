import { z } from 'zod';
import {
  COMMENT_CONTENT_MAX_LENGTH,
  COMMENT_MODERATION_REASON_MAX_LENGTH,
} from '../db/schema/museum-comments';
import { RATING_MAX, RATING_MIN } from '../db/schema/museum-ratings';
import { REACTION_KINDS } from '../db/schema/reactions';
import { TICKET_TIME_SLOTS } from '../db/schema/ticket-orders';
import {
  DEFAULT_PAGINATION_LIMIT,
  DEFAULT_PAGINATION_OFFSET,
  MAX_PAGINATION_LIMIT,
} from './response';

export const MAX_PG_INT32 = 2_147_483_647;

export const uuidSchema = z.uuid('Invalid UUID format');

export const idParamSchema = z.object({
  id: uuidSchema,
});

export const museumIdParamSchema = z.object({
  museumId: uuidSchema,
});

function rejectEmptyStringNumber(value: unknown): unknown {
  return value === '' ? Number.NaN : value;
}

export const paginationQuerySchema = z.object({
  limit: z.preprocess(
    rejectEmptyStringNumber,
    z.coerce
      .number()
      .int('limit must be an integer')
      .min(1, 'limit must be at least 1')
      .max(MAX_PAGINATION_LIMIT, `limit must not exceed ${MAX_PAGINATION_LIMIT}`)
  ).default(DEFAULT_PAGINATION_LIMIT),
  offset: z.preprocess(
    rejectEmptyStringNumber,
    z.coerce
      .number()
      .int('offset must be an integer')
      .min(0, 'offset must be at least 0')
      .max(MAX_PG_INT32, `offset must not exceed ${MAX_PG_INT32}`)
  ).default(DEFAULT_PAGINATION_OFFSET),
});

export type PaginationQuery = z.infer<typeof paginationQuerySchema>;

export const mediaQuerySchema = paginationQuerySchema.extend({
  entity_type: z.enum(['artifact', 'souvenir']),
  entity_id: uuidSchema,
});

export type MediaQuery = z.infer<typeof mediaQuerySchema>;

export const adminMediaQuerySchema = paginationQuerySchema.extend({
  museum_id: uuidSchema,
  entity_type: z.enum(['artifact', 'souvenir']).optional(),
  entity_id: uuidSchema.optional(),
});

export type AdminMediaQuery = z.infer<typeof adminMediaQuerySchema>;

export const productsQuerySchema = paginationQuerySchema.extend({
  museum_id: uuidSchema.optional(),
  museum_slug: z.string().trim().min(1, 'museum_slug cannot be empty').optional(),
});

export type ProductsQuery = z.infer<typeof productsQuerySchema>;

const DATE_YYYY_MM_DD_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/** Validates a `YYYY-MM-DD` calendar date without allowing rollovers (e.g. Feb 30). */
export function isValidCalendarDate(value: string): boolean {
  if (!DATE_YYYY_MM_DD_REGEX.test(value)) {
    return false;
  }

  const [yearStr, monthStr, dayStr] = value.split('-');
  const year = Number(yearStr);
  const month = Number(monthStr);
  const day = Number(dayStr);

  const utcDate = new Date(0);
  utcDate.setUTCFullYear(year, month - 1, day);
  utcDate.setUTCHours(0, 0, 0, 0);
  return (
    utcDate.getUTCFullYear() === year &&
    utcDate.getUTCMonth() === month - 1 &&
    utcDate.getUTCDate() === day
  );
}

export const dateStringSchema = z
  .string()
  .refine(isValidCalendarDate, 'Invalid date; expected YYYY-MM-DD');

export const adminStatsQuerySchema = z.object({
  from: dateStringSchema.optional(),
  to: dateStringSchema.optional(),
});

export type AdminStatsQuery = z.infer<typeof adminStatsQuerySchema>;

export const adminStatsReportQuerySchema = paginationQuerySchema.extend({
  ...adminStatsQuerySchema.shape,
  kind: z.enum(['ticket', 'shop']).default('ticket'),
});

export type AdminStatsReportQuery = z.infer<typeof adminStatsReportQuerySchema>;

export const timeSlotSchema = z.enum(TICKET_TIME_SLOTS);

export const positiveIntSchema = z
  .number()
  .int('Must be an integer')
  .min(1, 'Must be at least 1')
  .max(MAX_PG_INT32, `Must not exceed ${MAX_PG_INT32}`);

export const nonNegativeIntSchema = z
  .number()
  .int('Must be an integer')
  .min(0, 'Must be at least 0')
  .max(MAX_PG_INT32, `Must not exceed ${MAX_PG_INT32}`);

export const nonNegativeNumberSchema = z
  .number()
  .finite('Must be a finite number')
  .min(0, 'Must be at least 0');

export const createMuseumBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required'),
    slug: z.string().trim().min(1, 'Slug is required'),
    description: z.string().trim().nullable().optional(),
    address: z.string().trim().nullable().optional(),
    city: z.string().trim().nullable().optional(),
    cover_image_path: z.string().trim().nullable().optional(),
    status: z.enum(['draft', 'published', 'archived']).optional().default('draft'),
  })
  .strict();

export type CreateMuseumBody = z.infer<typeof createMuseumBodySchema>;

export const patchMuseumBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Name cannot be empty').optional(),
    slug: z.string().trim().min(1, 'Slug cannot be empty').optional(),
    description: z.string().trim().nullable().optional(),
    address: z.string().trim().nullable().optional(),
    city: z.string().trim().nullable().optional(),
    cover_image_path: z.string().trim().nullable().optional(),
    status: z.enum(['draft', 'published', 'archived']).optional(),
  })
  .strict()
  .refine(
    (data) => Object.keys(data).length > 0,
    'At least one field must be provided to update'
  );

export type PatchMuseumBody = z.infer<typeof patchMuseumBodySchema>;

export const createArtifactBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required'),
    description: z.string().trim().nullable().optional(),
    period: z.string().trim().nullable().optional(),
    inventory_code: z.string().trim().nullable().optional(),
    status: z.enum(['draft', 'published', 'archived']).optional().default('draft'),
  })
  .strict();

export type CreateArtifactBody = z.infer<typeof createArtifactBodySchema>;

export const patchArtifactBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Name cannot be empty').optional(),
    description: z.string().trim().nullable().optional(),
    period: z.string().trim().nullable().optional(),
    inventory_code: z.string().trim().nullable().optional(),
    status: z.enum(['draft', 'published', 'archived']).optional(),
  })
  .strict()
  .refine(
    (data) => Object.keys(data).length > 0,
    'At least one field must be provided to update'
  );

export type PatchArtifactBody = z.infer<typeof patchArtifactBodySchema>;

export const moneyStringSchema = z
  .union([
    z
      .string()
      .trim()
      .regex(/^(0|[1-9]\d*)(\.(\d{1,2}))?$/, 'Invalid price format'),
    z.number().nonnegative('Price cannot be negative').finite(),
  ])
  .transform((val) => {
    if (typeof val === 'number') {
      return val.toFixed(2);
    }
    const [intPart, decPart = ''] = val.split('.');
    return `${intPart}.${decPart.padEnd(2, '0')}`;
  });

export const createProductBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required'),
    description: z.string().trim().nullable().optional(),
    sku: z.string().trim().nullable().optional(),
    price: moneyStringSchema,
    stock_quantity: nonNegativeIntSchema.optional().default(0),
    status: z.enum(['draft', 'published', 'archived']).optional().default('draft'),
  })
  .strict();

export type CreateProductBody = z.infer<typeof createProductBodySchema>;

export const patchProductBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Name cannot be empty').optional(),
    description: z.string().trim().nullable().optional(),
    sku: z.string().trim().nullable().optional(),
    price: moneyStringSchema.optional(),
    stock_quantity: nonNegativeIntSchema.optional(),
    status: z.enum(['draft', 'published', 'archived']).optional(),
  })
  .strict()
  .refine(
    (data) => Object.keys(data).length > 0,
    'At least one field must be provided to update'
  );

export type PatchProductBody = z.infer<typeof patchProductBodySchema>;

export const createTicketTypeBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Name is required'),
    description: z.string().trim().nullable().optional(),
    price: moneyStringSchema,
    is_available: z.boolean().optional().default(true),
  })
  .strict();

export type CreateTicketTypeBody = z.infer<typeof createTicketTypeBodySchema>;

export const patchTicketTypeBodySchema = z
  .object({
    name: z.string().trim().min(1, 'Name cannot be empty').optional(),
    description: z.string().trim().nullable().optional(),
    price: moneyStringSchema.optional(),
    is_available: z.boolean().optional(),
  })
  .strict()
  .refine(
    (data) => Object.keys(data).length > 0,
    'At least one field must be provided to update'
  );

export type PatchTicketTypeBody = z.infer<typeof patchTicketTypeBodySchema>;

export const ratingValueSchema = z
  .number()
  .int('rating must be an integer')
  .min(RATING_MIN, `rating must be at least ${RATING_MIN}`)
  .max(RATING_MAX, `rating must not exceed ${RATING_MAX}`);

export const upsertRatingBodySchema = z
  .object({
    rating: ratingValueSchema,
  })
  .strict();

export type UpsertRatingBody = z.infer<typeof upsertRatingBodySchema>;

export const commentContentSchema = z
  .string()
  .trim()
  .min(1, 'Comment cannot be empty')
  .max(
    COMMENT_CONTENT_MAX_LENGTH,
    `Comment must not exceed ${COMMENT_CONTENT_MAX_LENGTH} characters`
  )
  .refine((val) => !val.includes('\u0000'), 'Comment contains invalid characters');

export const moderationReasonSchema = z
  .string()
  .trim()
  .min(1, 'Moderation reason cannot be empty')
  .max(
    COMMENT_MODERATION_REASON_MAX_LENGTH,
    `Moderation reason must not exceed ${COMMENT_MODERATION_REASON_MAX_LENGTH} characters`
  )
  .refine(
    (val) => !val.includes('\u0000'),
    'Moderation reason contains invalid characters'
  )
  .nullable()
  .optional();

export const createCommentBodySchema = z
  .object({
    content: commentContentSchema,
    parent_id: uuidSchema.nullable().optional(),
  })
  .strict();

export type CreateCommentBody = z.infer<typeof createCommentBodySchema>;

export const patchCommentBodySchema = z
  .object({
    content: commentContentSchema,
  })
  .strict();

export type PatchCommentBody = z.infer<typeof patchCommentBodySchema>;

export const patchAdminCommentBodySchema = z
  .object({
    status: z.enum(['visible', 'hidden']),
    moderation_reason: moderationReasonSchema,
  })
  .strict()
  .superRefine((data, ctx) => {
    if (
      data.status === 'visible' &&
      data.moderation_reason !== undefined &&
      data.moderation_reason !== null
    ) {
      ctx.addIssue({
        code: 'custom',
        path: ['moderation_reason'],
        message:
          'moderation_reason cannot be set when restoring status to visible',
      });
    }
  });

export type PatchAdminCommentBody = z.infer<typeof patchAdminCommentBodySchema>;

export const publicCommentsQuerySchema = paginationQuerySchema.extend({
  sort: z.enum(['newest', 'oldest']).default('newest'),
});

export type PublicCommentsQuery = z.infer<typeof publicCommentsQuerySchema>;

export const adminCommentsQuerySchema = publicCommentsQuerySchema.extend({
  status: z.enum(['visible', 'hidden', 'deleted']).optional(),
  parent_id: uuidSchema.optional(),
});

export type AdminCommentsQuery = z.infer<typeof adminCommentsQuerySchema>;

export const myMuseumFilterQuerySchema = paginationQuerySchema.extend({
  museum_id: uuidSchema.optional(),
});

export type MyMuseumFilterQuery = z.infer<typeof myMuseumFilterQuerySchema>;

export const reactionsSummaryBodySchema = z
  .object({
    ids: z.array(uuidSchema).min(1).max(100),
  })
  .strict();

export type ReactionsSummaryBody = z.infer<typeof reactionsSummaryBodySchema>;

export const putReactionBodySchema = z
  .object({
    kind: z.enum(REACTION_KINDS).nullable(),
  })
  .strict();

export type PutReactionBody = z.infer<typeof putReactionBodySchema>;

export const notificationsReadBodySchema = z
  .object({
    cursor: z.iso.datetime({ offset: true }),
  })
  .strict();

export type NotificationsReadBody = z.infer<
  typeof notificationsReadBodySchema
>;

export const photoKindParamSchema = z.object({
  kind: z.enum(['avatar', 'cover']),
});

export type PhotoKindParam = z.infer<typeof photoKindParamSchema>;

export const attachmentKindParamSchema = z.object({
  kind: z.enum(['webp', 'txt']),
});

export type AttachmentKindParam = z.infer<typeof attachmentKindParamSchema>;

export const attachmentNameSchema = z
  .string()
  .regex(
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(webp|txt)$/,
    'Invalid attachment filename'
  );

export const attachmentNameParamSchema = z.object({
  name: attachmentNameSchema,
});

export type AttachmentNameParam = z.infer<typeof attachmentNameParamSchema>;

export const attachmentDownloadParamSchema = z.object({
  user: uuidSchema,
  name: attachmentNameSchema,
});

export type AttachmentDownloadParam = z.infer<
  typeof attachmentDownloadParamSchema
>;

