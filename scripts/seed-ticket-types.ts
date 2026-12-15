import 'dotenv/config';
import { inArray } from 'drizzle-orm';
import { closeDb, db } from '../src/db';
import { museums, ticketTypes } from '../src/db/schema';
import { SEED_MUSEUMS } from './seed-museums';

export interface TicketTypeTemplate {
  name: string;
  description: string;
  price: string;
  currency: 'VND';
  isAvailable: boolean;
}

export const USD_TO_VND_RATE = 25_000;

export const DEFAULT_TICKET_TYPES: readonly TicketTypeTemplate[] = [
  {
    name: 'Vé tham quan (Miễn phí)',
    description:
      'Miễn phí vé vào cổng theo chính sách mở cửa của Smithsonian Institution.',
    price: '0.00',
    currency: 'VND',
    isAvailable: true,
  },
];

export const TICKET_TYPES_BY_MUSEUM_SLUG: Record<
  string,
  readonly TicketTypeTemplate[]
> = {
  'national-museum-of-natural-history': [
    {
      name: 'Vé tham quan (Miễn phí)',
      description:
        'Miễn phí vé vào cổng tham quan các sảnh trưng bày tại National Museum of Natural History.',
      price: '0.00',
      currency: 'VND',
      isAvailable: true,
    },
    {
      name: 'Vé triển lãm chuyên đề & Tour hướng dẫn (Miễn phí)',
      description:
        'Vé tham quan các chuyên đề theo mùa và tour hướng dẫn công cộng miễn phí tại bảo tàng .',
      price: '0.00',
      currency: 'VND',
      isAvailable: true,
    },
  ],

  'national-air-and-space-museum': [
    {
      name: 'Vé vào cổng theo khung giờ — Timed-Entry Pass (Miễn phí)',
      description:
        'Vé vào cổng miễn phí theo khung giờ tại National Mall.',
      price: '0.00',
      currency: 'VND',
      isAvailable: true,
    },
    {
      name: 'Vé rạp Lockheed Martin IMAX — Phim tài liệu (Người lớn)',
      description:
        'Vé xem phim tài liệu ban ngày tại Lockheed Martin IMAX Theater.',
      price: '225000.00',
      currency: 'VND',
      isAvailable: true,
    },
    {
      name: 'Vé rạp Lockheed Martin IMAX — Phim tài liệu (Trẻ em / Cao tuổi)',
      description:
        'Vé ưu đãi xem phim tài liệu ban ngày tại Lockheed Martin IMAX Theater cho trẻ em, thanh thiếu niên và người cao tuổi.',
      price: '190000.00',
      currency: 'VND',
      isAvailable: true,
    },
    {
      name: 'Vé rạp Lockheed Martin IMAX — Suất chiếu đặc biệt (Người lớn)',
      description:
        'Vé xem phim điện ảnh hoặc suất chiếu đặc biệt tại Lockheed Martin IMAX Theater.',
      price: '325000.00',
      currency: 'VND',
      isAvailable: true,
    },
    {
      name: 'Vé rạp Lockheed Martin IMAX — Suất chiếu đặc biệt (Trẻ em / Cao tuổi)',
      description:
        'Vé ưu đãi suất chiếu đặc biệt tại Lockheed Martin IMAX Theater cho trẻ em, người cao tuổi và thành viên.',
      price: '250000.00',
      currency: 'VND',
      isAvailable: true,
    },
    {
      name: 'Vé Nhà chiếu hình vũ trụ Northrop Grumman Planetarium (Người lớn)',
      description:
        'Vé tham dự suất trình chiếu thiên văn học tại Northrop Grumman Planetarium.',
      price: '225000.00',
      currency: 'VND',
      isAvailable: true,
    },
    {
      name: 'Vé Nhà chiếu hình vũ trụ Northrop Grumman Planetarium (Trẻ em / Cao tuổi)',
      description:
        'Vé ưu đãi tham dự suất trình chiếu tại Northrop Grumman Planetarium cho trẻ em và người cao tuổi.',
      price: '190000.00',
      currency: 'VND',
      isAvailable: true,
    },
  ],

  'national-museum-of-american-history': [
    {
      name: 'Vé tham quan (Miễn phí)',
      description:
        'Miễn phí vé vào cổng tham quan toàn bộ khu trưng bày lịch sử tại National Museum of American History.',
      price: '0.00',
      currency: 'VND',
      isAvailable: true,
    },
    {
      name: 'Vé triển lãm chuyên đề & Tour hướng dẫn công cộng (Miễn phí)',
      description:
        'Tham quan các triển lãm chuyên đề và tour hướng dẫn do tình nguyện viên bảo tàng phụ trách.',
      price: '0.00',
      currency: 'VND',
      isAvailable: true,
    },
  ],

  'national-portrait-gallery': [
    {
      name: 'Vé tham quan thường trực (Miễn phí)',
      description:
        'Miễn phí vé vào cổng tại Donald W. Reynolds Center for American Art and Portraiture.',
      price: '0.00',
      currency: 'VND',
      isAvailable: true,
    },
    {
      name: 'Vé tham quan bộ sưu tập America’s Presidents & Tour hướng dẫn (Miễn phí)',
      description:
        'Tham quan khu trưng bày chân dung các tổng thống Mỹ, triển lãm chuyên đề và tour hướng dẫn công cộng.',
      price: '0.00',
      currency: 'VND',
      isAvailable: true,
    },
  ],

  'hirshhorn-museum-and-sculpture-garden': [
    {
      name: 'Vé tham quan thường trực & Vườn điêu khắc (Miễn phí)',
      description:
        'Miễn phí vé vào cổng bảo tàng nghệ thuật đương đại Hirshhorn và Sculpture Garden.',
      price: '0.00',
      currency: 'VND',
      isAvailable: true,
    },
    {
      name: 'Vé triển lãm chuyên đề theo khung giờ — Timed-Entry Pass (Miễn phí)',
      description:
        'Vé miễn phí đặt trước theo khung giờ cho các triển lãm sắp đặt / nhập vai có giới hạn sức chứa tại Hirshhorn.',
      price: '0.00',
      currency: 'VND',
      isAvailable: true,
    },
  ],

  'national-museum-of-asian-art': [
    {
      name: 'Vé tham quan thường trực — Freer & Sackler Galleries (Miễn phí)',
      description:
        'Miễn phí vé vào cổng hệ thống phòng trưng bày Freer Gallery of Art và Arthur M. Sackler Gallery.',
      price: '0.00',
      currency: 'VND',
      isAvailable: true,
    },
    {
      name: 'Vé tham quan Peacock Room, triển lãm & Tour hướng dẫn (Miễn phí)',
      description:
        'Tham quan phòng Peacock Room, các chuyên đề nghệ thuật châu Á và tour hướng dẫn công cộng miễn phí .',
      price: '0.00',
      currency: 'VND',
      isAvailable: true,
    },
  ],
};

export function getTicketTypesForMuseumSlug(
  slug: string
): readonly TicketTypeTemplate[] {
  return TICKET_TYPES_BY_MUSEUM_SLUG[slug] ?? DEFAULT_TICKET_TYPES;
}

export interface SeedTicketTypesResult {
  museumsTargeted: number;
  museumsFound: number;
  missingMuseums: string[];
  created: number;
  skipped: number;
}

export interface SeedTicketTypesOptions {
  dbClient?: typeof db;
  museumSlugs?: readonly string[];
  templates?: readonly TicketTypeTemplate[];
}

/**
 * Idempotently seeds realistic museum-specific VND ticket types for museums defined in SEED_MUSEUMS.
 * Existing ticket types matching (museumId, name) are preserved and counted as skipped.
 */
export async function seedTicketTypes(
  options: SeedTicketTypesOptions = {}
): Promise<SeedTicketTypesResult> {
  const client = options.dbClient ?? db;
  const targetSlugs = options.museumSlugs ?? SEED_MUSEUMS.map((m) => m.slug);

  if (targetSlugs.length === 0) {
    return {
      museumsTargeted: 0,
      museumsFound: 0,
      missingMuseums: [],
      created: 0,
      skipped: 0,
    };
  }

  return client.transaction(async (tx) => {
    const foundMuseums = await tx
      .select({
        id: museums.id,
        slug: museums.slug,
        name: museums.name,
      })
      .from(museums)
      .where(inArray(museums.slug, [...targetSlugs]));

    const foundBySlug = new Map(foundMuseums.map((m) => [m.slug, m]));
    const missingMuseums = targetSlugs.filter((slug) => !foundBySlug.has(slug));

    if (foundMuseums.length === 0) {
      return {
        museumsTargeted: targetSlugs.length,
        museumsFound: 0,
        missingMuseums,
        created: 0,
        skipped: 0,
      };
    }

    const museumIds = foundMuseums.map((m) => m.id);
    const existingRows = await tx
      .select({
        id: ticketTypes.id,
        museumId: ticketTypes.museumId,
        name: ticketTypes.name,
      })
      .from(ticketTypes)
      .where(inArray(ticketTypes.museumId, museumIds));

    const existingKeys = new Set(
      existingRows.map((row) => `${row.museumId}::${row.name}`)
    );

    const toInsert: Array<{
      museumId: string;
      name: string;
      description: string;
      price: string;
      currency: 'VND';
      isAvailable: boolean;
    }> = [];

    let skipped = 0;

    for (const museum of foundMuseums) {
      const museumTemplates =
        options.templates ?? getTicketTypesForMuseumSlug(museum.slug);
      for (const template of museumTemplates) {
        const key = `${museum.id}::${template.name}`;
        if (existingKeys.has(key)) {
          skipped += 1;
          continue;
        }
        existingKeys.add(key);
        toInsert.push({
          museumId: museum.id,
          name: template.name,
          description: template.description,
          price: template.price,
          currency: template.currency,
          isAvailable: template.isAvailable,
        });
      }
    }

    if (toInsert.length > 0) {
      await tx.insert(ticketTypes).values(toInsert);
    }

    return {
      museumsTargeted: targetSlugs.length,
      museumsFound: foundMuseums.length,
      missingMuseums,
      created: toInsert.length,
      skipped,
    };
  });
}

export interface MainDependencies {
  seedFn?: typeof seedTicketTypes;
  closeDbFn?: typeof closeDb;
}

/**
 * CLI entrypoint for `npm run seed:ticket-types`.
 */
export async function main(
  deps: MainDependencies = {}
): Promise<SeedTicketTypesResult> {
  const runSeed = deps.seedFn ?? seedTicketTypes;
  const close = deps.closeDbFn ?? closeDb;

  try {
    const result = await runSeed();

    console.log(
      `[seed:ticket-types] Summary: targeted=${result.museumsTargeted}, found=${result.museumsFound}, created=${result.created}, skipped=${result.skipped}`
    );
    if (result.missingMuseums.length > 0) {
      console.warn(
        `[seed:ticket-types] Missing museums (run npm run seed:museums first): ${result.missingMuseums.join(', ')}`
      );
    }

    return result;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[seed:ticket-types] Fatal seed error: ${message}`);
    process.exitCode = 1;
    throw error;
  } finally {
    await close();
  }
}

if (process.env.NODE_ENV !== 'test' && require.main === module) {
  main().catch(() => {
    process.exit(1);
  });
}
