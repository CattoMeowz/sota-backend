import { afterEach, describe, expect, it, vi } from 'vitest';
import { getTableName } from 'drizzle-orm';
import { SEED_MUSEUMS } from '../../scripts/seed-museums';
import {
  DEFAULT_TICKET_TYPES,
  getTicketTypesForMuseumSlug,
  main,
  seedTicketTypes,
  TICKET_TYPES_BY_MUSEUM_SLUG,
} from '../../scripts/seed-ticket-types';

interface MockMuseumRow {
  id: string;
  slug: string;
  name: string;
}

interface MockTicketTypeRow {
  id: string;
  museumId: string;
  name: string;
  description: string;
  price: string;
  currency: 'VND';
  isAvailable: boolean;
}

function createStatefulMockDb(initialMuseums: MockMuseumRow[], initialTickets: MockTicketTypeRow[] = []) {
  const insertedBatches: MockTicketTypeRow[][] = [];
  const tickets = [...initialTickets];

  const tx = {
    select: vi.fn(() => ({
      from: vi.fn((table: unknown) => {
        const tableName = getTableName(table as any);
        return {
          where: vi.fn(async () => {
            if (tableName === 'museums') {
              return initialMuseums;
            }
            if (tableName === 'ticket_types') {
              return tickets.map((t) => ({
                id: t.id,
                museumId: t.museumId,
                name: t.name,
              }));
            }
            return [];
          }),
        };
      }),
    })),
    insert: vi.fn(() => ({
      values: vi.fn(async (rows: Array<Omit<MockTicketTypeRow, 'id'>>) => {
        const createdRows = rows.map((row, index) => ({
          id: `ticket-${tickets.length + index + 1}`,
          ...row,
        }));
        insertedBatches.push(createdRows);
        tickets.push(...createdRows);
        return createdRows;
      }),
    })),
  };

  const dbClient = {
    transaction: vi.fn(async <T>(fn: (txClient: typeof tx) => Promise<T>) => fn(tx)),
  };

  return { dbClient, tx, tickets, insertedBatches };
}

describe('Seed Ticket Types Script (scripts/seed-ticket-types.ts)', () => {
  afterEach(() => {
    process.exitCode = undefined;
  });

  describe('Museum ticket configuration integrity', () => {
    it('defines explicit non-empty ticket templates for every museum in SEED_MUSEUMS', () => {
      for (const museum of SEED_MUSEUMS) {
        const templates = TICKET_TYPES_BY_MUSEUM_SLUG[museum.slug];
        expect(templates, `Missing ticket template mapping for ${museum.slug}`).toBeDefined();
        expect(templates.length).toBeGreaterThan(0);

        const names = templates.map((t) => t.name);
        expect(new Set(names).size).toBe(names.length);

        for (const item of templates) {
          expect(item.currency).toBe('VND');
          expect(item.isAvailable).toBe(true);
          expect(item.price).toMatch(/^\d+\.\d{2}$/);
        }
      }
    });

    it('returns museum-specific tickets and falls back to DEFAULT_TICKET_TYPES for unknown slugs', () => {
      const airAndSpace = getTicketTypesForMuseumSlug('national-air-and-space-museum');
      expect(airAndSpace).toHaveLength(7);
      expect(airAndSpace.some((t) => t.price === '225000.00')).toBe(true);
      expect(airAndSpace.some((t) => t.price === '325000.00')).toBe(true);

      const naturalHistory = getTicketTypesForMuseumSlug('national-museum-of-natural-history');
      expect(naturalHistory).toHaveLength(2);
      expect(naturalHistory.every((t) => t.price === '0.00')).toBe(true);

      expect(getTicketTypesForMuseumSlug('custom-unknown-museum')).toEqual(DEFAULT_TICKET_TYPES);
    });
  });

  describe('seedTicketTypes', () => {
    it('returns immediately when museumSlugs is empty without opening a transaction', async () => {
      const { dbClient } = createStatefulMockDb([]);

      const result = await seedTicketTypes({
        dbClient: dbClient as any,
        museumSlugs: [],
      });

      expect(result).toEqual({
        museumsTargeted: 0,
        museumsFound: 0,
        missingMuseums: [],
        created: 0,
        skipped: 0,
      });
      expect(dbClient.transaction).not.toHaveBeenCalled();
    });

    it('reports all missingMuseums and skips ticket lookup when no museums exist in DB', async () => {
      const { dbClient, tx } = createStatefulMockDb([]);

      const result = await seedTicketTypes({
        dbClient: dbClient as any,
        museumSlugs: ['national-air-and-space-museum', 'national-portrait-gallery'],
      });

      expect(result).toEqual({
        museumsTargeted: 2,
        museumsFound: 0,
        missingMuseums: ['national-air-and-space-museum', 'national-portrait-gallery'],
        created: 0,
        skipped: 0,
      });
      expect(tx.insert).not.toHaveBeenCalled();
    });

    it('seeds all 6 SEED_MUSEUMS ticket types on first run and is idempotent on repeat runs', async () => {
      const seededMuseums: MockMuseumRow[] = SEED_MUSEUMS.map((m, idx) => ({
        id: `museum-${idx + 1}`,
        slug: m.slug,
        name: m.name,
      }));
      const { dbClient, tx, tickets } = createStatefulMockDb(seededMuseums);

      const firstRun = await seedTicketTypes({ dbClient: dbClient as any });
      expect(firstRun).toEqual({
        museumsTargeted: 6,
        museumsFound: 6,
        missingMuseums: [],
        created: 17,
        skipped: 0,
      });
      expect(tickets).toHaveLength(17);
      expect(tx.insert).toHaveBeenCalledTimes(1);

      const secondRun = await seedTicketTypes({ dbClient: dbClient as any });
      expect(secondRun).toEqual({
        museumsTargeted: 6,
        museumsFound: 6,
        missingMuseums: [],
        created: 0,
        skipped: 17,
      });
      expect(tickets).toHaveLength(17);
      expect(tx.insert).toHaveBeenCalledTimes(1);
    });

    it('inserts only missing ticket types for found museums and lists unseeded museums in missingMuseums', async () => {
      const presentMuseum: MockMuseumRow = {
        id: 'museum-air-space',
        slug: 'national-air-and-space-museum',
        name: 'National Air and Space Museum',
      };
      const preExisting: MockTicketTypeRow = {
        id: 'existing-1',
        museumId: presentMuseum.id,
        name: TICKET_TYPES_BY_MUSEUM_SLUG['national-air-and-space-museum'][0].name,
        description: 'Existing pass',
        price: '0.00',
        currency: 'VND',
        isAvailable: true,
      };
      const { dbClient, insertedBatches } = createStatefulMockDb([presentMuseum], [preExisting]);

      const result = await seedTicketTypes({
        dbClient: dbClient as any,
        museumSlugs: ['national-air-and-space-museum', 'national-portrait-gallery'],
      });

      expect(result).toEqual({
        museumsTargeted: 2,
        museumsFound: 1,
        missingMuseums: ['national-portrait-gallery'],
        created: 6,
        skipped: 1,
      });
      expect(insertedBatches).toHaveLength(1);
      expect(insertedBatches[0]).toHaveLength(6);
      expect(insertedBatches[0].every((row) => row.museumId === presentMuseum.id)).toBe(true);
    });
  });

  describe('main CLI wrapper', () => {
    it('logs summary and closes DB connection on success', async () => {
      const seedFn = vi.fn().mockResolvedValue({
        museumsTargeted: 6,
        museumsFound: 6,
        missingMuseums: [],
        created: 17,
        skipped: 0,
      });
      const closeDbFn = vi.fn().mockResolvedValue(undefined);
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

      try {
        const result = await main({ seedFn, closeDbFn });
        expect(result.created).toBe(17);
        expect(seedFn).toHaveBeenCalledTimes(1);
        expect(closeDbFn).toHaveBeenCalledTimes(1);
      } finally {
        logSpy.mockRestore();
      }
    });

    it('sets process.exitCode = 1 and still closes DB connection when seeding fails', async () => {
      const seedFn = vi.fn().mockRejectedValue(new Error('Database unavailable'));
      const closeDbFn = vi.fn().mockResolvedValue(undefined);
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      try {
        await expect(main({ seedFn, closeDbFn })).rejects.toThrow('Database unavailable');
        expect(process.exitCode).toBe(1);
        expect(closeDbFn).toHaveBeenCalledTimes(1);
      } finally {
        errSpy.mockRestore();
      }
    });
  });
});
