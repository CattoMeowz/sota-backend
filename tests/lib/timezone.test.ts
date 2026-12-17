import { describe, expect, it } from 'vitest';
import {
  getDateInVN,
  getDefaultStatsDateRangeVN,
  getTodayVN,
  getVnDateRangeHalfOpenUtc,
  getVnDateRangeUtc,
  isDateInPastVN,
  isTodayVN,
  isVisitDateNotFutureVN,
  shiftVnDate,
  vnDateEndToUtc,
  vnDateStartToUtc,
} from '../../src/lib/timezone';

describe('getTodayVN', () => {
  it('returns YYYY-MM-DD format', () => {
    const today = getTodayVN();
    expect(today).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });

  it('uses Vietnam date across UTC midnight boundaries', () => {
    // 16:59:59.999 UTC is 23:59:59.999 in VN (UTC+7) -> same day
    const beforeMidnightVN = new Date('2026-11-20T16:59:59.999Z');
    expect(getTodayVN(beforeMidnightVN)).toBe('2026-11-20');

    // 17:00:00.000 UTC is 00:00:00.000 in VN (UTC+7) -> next day
    const atMidnightVN = new Date('2026-11-20T17:00:00.000Z');
    expect(getTodayVN(atMidnightVN)).toBe('2026-11-21');
  });

  it('handles year rollover correctly', () => {
    const endOfYearUTC = new Date('2026-12-31T16:59:59.999Z');
    expect(getTodayVN(endOfYearUTC)).toBe('2026-12-31');

    const newYearUTC = new Date('2026-12-31T17:00:00.000Z');
    expect(getTodayVN(newYearUTC)).toBe('2027-01-01');
  });
});

describe('isDateInPastVN', () => {
  const fixedNow = new Date('2026-11-20T10:00:00.000Z'); // 17:00 in VN on 2026-11-20

  it('returns false for today', () => {
    expect(isDateInPastVN('2026-11-20', fixedNow)).toBe(false);
  });

  it('returns true for yesterday', () => {
    expect(isDateInPastVN('2026-11-19', fixedNow)).toBe(true);
  });

  it('returns false for tomorrow', () => {
    expect(isDateInPastVN('2026-11-21', fixedNow)).toBe(false);
  });
});

describe('isVisitDateNotFutureVN', () => {
  const fixedNow = new Date('2026-11-20T10:00:00.000Z'); // 2026-11-20 in VN

  it('returns true for today (cannot cancel on the day of visit)', () => {
    expect(isVisitDateNotFutureVN('2026-11-20', fixedNow)).toBe(true);
  });

  it('returns true for past dates', () => {
    expect(isVisitDateNotFutureVN('2026-11-19', fixedNow)).toBe(true);
  });

  it('returns false for future dates (can cancel before visit date)', () => {
    expect(isVisitDateNotFutureVN('2026-11-21', fixedNow)).toBe(false);
  });
});

describe('isTodayVN', () => {
  const fixedNow = new Date('2026-11-20T10:00:00.000Z'); // 2026-11-20 in VN

  it('returns true for today', () => {
    expect(isTodayVN('2026-11-20', fixedNow)).toBe(true);
  });

  it('returns false for yesterday and tomorrow', () => {
    expect(isTodayVN('2026-11-19', fixedNow)).toBe(false);
    expect(isTodayVN('2026-11-21', fixedNow)).toBe(false);
  });
});

describe('getDateInVN & VN-to-UTC boundary helpers', () => {
  it('maps 16:59:59.999Z and 17:00:00.000Z to consecutive VN calendar days', () => {
    expect(getDateInVN(new Date('2026-12-01T16:59:59.999Z'))).toBe('2026-12-01');
    expect(getDateInVN(new Date('2026-12-01T17:00:00.000Z'))).toBe('2026-12-02');
  });

  it('converts VN day start and end boundaries to exact UTC instants', () => {
    expect(vnDateStartToUtc('2026-12-01').toISOString()).toBe('2026-11-30T17:00:00.000Z');
    expect(vnDateEndToUtc('2026-12-01').toISOString()).toBe('2026-12-01T16:59:59.999Z');

    const { startUtc, endUtc } = getVnDateRangeUtc('2026-11-16', '2026-12-15');
    expect(startUtc.toISOString()).toBe('2026-11-15T17:00:00.000Z');
    expect(endUtc.toISOString()).toBe('2026-12-15T16:59:59.999Z');

    const halfOpen = getVnDateRangeHalfOpenUtc('2026-11-16', '2026-12-15');
    expect(halfOpen.startUtc.toISOString()).toBe('2026-11-15T17:00:00.000Z');
    expect(halfOpen.endExclusiveUtc.toISOString()).toBe('2026-12-15T17:00:00.000Z');

    const yearRolloverHalfOpen = getVnDateRangeHalfOpenUtc('2026-12-31', '2026-12-31');
    expect(yearRolloverHalfOpen.startUtc.toISOString()).toBe('2026-12-30T17:00:00.000Z');
    expect(yearRolloverHalfOpen.endExclusiveUtc.toISOString()).toBe('2026-12-31T17:00:00.000Z');
  });

  it('rejects malformed or invalid calendar dates', () => {
    expect(() => vnDateStartToUtc('2026-02-30')).toThrow(RangeError);
    expect(() => vnDateEndToUtc('not-a-date')).toThrow(RangeError);
  });

  it('shifts calendar dates across month, year, and leap-year boundaries', () => {
    expect(shiftVnDate('2026-12-15', -29)).toBe('2026-11-16');
    expect(shiftVnDate('2026-01-02', -5)).toBe('2025-12-28');
    expect(shiftVnDate('2024-03-01', -1)).toBe('2024-02-29');
    expect(shiftVnDate('2026-03-01', -1)).toBe('2026-02-28');
  });

  it('computes the default 30-day stats window using Vietnam midnight', () => {
    expect(
      getDefaultStatsDateRangeVN(new Date('2026-12-15T16:59:59.999Z'))
    ).toEqual({
      from: '2026-11-16',
      to: '2026-12-15',
    });

    expect(
      getDefaultStatsDateRangeVN(new Date('2026-12-15T17:00:00.000Z'))
    ).toEqual({
      from: '2026-11-17',
      to: '2026-12-16',
    });
  });

  it('handles years 0000-0099 without Date.UTC 1900-year mapping', () => {
    expect(vnDateStartToUtc('0044-03-15').toISOString()).toBe('0044-03-14T17:00:00.000Z');
    expect(vnDateEndToUtc('0000-02-29').toISOString()).toBe('0000-02-29T16:59:59.999Z');
    expect(() => vnDateStartToUtc('0099-02-29')).toThrow(RangeError);
    expect(shiftVnDate('0001-01-01', -1)).toBe('0000-12-31');
  });

  it('handles 9999-12-31 in getVnDateRangeHalfOpenUtc and guards shiftVnDate 4-digit year bounds', () => {
    const maxRange = getVnDateRangeHalfOpenUtc('9999-01-01', '9999-12-31');
    expect(maxRange.startUtc.toISOString()).toBe('9998-12-31T17:00:00.000Z');
    expect(maxRange.endExclusiveUtc.toISOString()).toBe('9999-12-31T17:00:00.000Z');

    expect(() => shiftVnDate('9999-12-31', 1)).toThrow(RangeError);
    expect(() => shiftVnDate('0000-01-01', -1)).toThrow(RangeError);
  });
});
