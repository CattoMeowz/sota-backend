export const VN_TIMEZONE = 'Asia/Ho_Chi_Minh';
const VN_UTC_OFFSET_MS = 7 * 60 * 60 * 1000;
const VN_DATE_REGEX = /^(\d{4})-(\d{2})-(\d{2})$/;

function makeUtcDate(
  year: number,
  monthIndex: number,
  day: number,
  hours = 0,
  minutes = 0,
  seconds = 0,
  ms = 0
): Date {
  const date = new Date(0);
  date.setUTCFullYear(year, monthIndex, day);
  date.setUTCHours(hours, minutes, seconds, ms);
  return date;
}

function parseVnDateParts(dateStr: string): {
  year: number;
  month: number;
  day: number;
} {
  const match = VN_DATE_REGEX.exec(dateStr);
  if (!match) {
    throw new RangeError(`Invalid YYYY-MM-DD date string: "${dateStr}"`);
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const check = makeUtcDate(year, month - 1, day);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    throw new RangeError(`Invalid calendar date: "${dateStr}"`);
  }

  return { year, month, day };
}

/** Formats a Date in Vietnam timezone (`Asia/Ho_Chi_Minh`) as YYYY-MM-DD. */
export function getDateInVN(date: Date): string {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: VN_TIMEZONE }).format(date);
}

/** Returns today's date in Vietnam timezone as YYYY-MM-DD. */
export function getTodayVN(now = new Date()): string {
  return getDateInVN(now);
}

/** Converts the start of a Vietnam calendar day (`00:00:00.000+07:00`) to a UTC Date. */
export function vnDateStartToUtc(dateStr: string): Date {
  const { year, month, day } = parseVnDateParts(dateStr);
  return new Date(
    makeUtcDate(year, month - 1, day, 0, 0, 0, 0).getTime() - VN_UTC_OFFSET_MS
  );
}

/** Converts the end of a Vietnam calendar day (`23:59:59.999+07:00`) to a UTC Date. */
export function vnDateEndToUtc(dateStr: string): Date {
  const { year, month, day } = parseVnDateParts(dateStr);
  return new Date(
    makeUtcDate(year, month - 1, day, 23, 59, 59, 999).getTime() -
      VN_UTC_OFFSET_MS
  );
}

/** Converts an inclusive Vietnam calendar range `[from, to]` to UTC Date boundaries. */
export function getVnDateRangeUtc(
  from: string,
  to: string
): { startUtc: Date; endUtc: Date } {
  return {
    startUtc: vnDateStartToUtc(from),
    endUtc: vnDateEndToUtc(to),
  };
}

/**
 * Converts an inclusive Vietnam calendar range `[from, to]` into a half-open
 * UTC interval `[startUtc, endExclusiveUtc)` so Postgres microsecond timestamps
 * at the end of `to` (e.g. `23:59:59.999500+07:00`) are never missed.
 */
export function getVnDateRangeHalfOpenUtc(
  from: string,
  to: string
): { startUtc: Date; endExclusiveUtc: Date } {
  const toParts = parseVnDateParts(to);
  return {
    startUtc: vnDateStartToUtc(from),
    endExclusiveUtc: new Date(
      makeUtcDate(
        toParts.year,
        toParts.month - 1,
        toParts.day + 1,
        0,
        0,
        0,
        0
      ).getTime() - VN_UTC_OFFSET_MS
    ),
  };
}

/** Shifts a YYYY-MM-DD calendar date by `deltaDays` days. */
export function shiftVnDate(dateStr: string, deltaDays: number): string {
  const { year, month, day } = parseVnDateParts(dateStr);
  const shifted = makeUtcDate(year, month - 1, day + deltaDays);
  const shiftedYear = shifted.getUTCFullYear();
  if (shiftedYear < 0 || shiftedYear > 9999) {
    throw new RangeError(
      `Shifted date is outside 4-digit year range (0000-9999): "${dateStr}"`
    );
  }
  const y = String(shiftedYear).padStart(4, '0');
  const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shifted.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/** Returns the default inclusive stats window (30 days ending today in `Asia/Ho_Chi_Minh`). */
export function getDefaultStatsDateRangeVN(
  now = new Date(),
  windowDays = 30
): { from: string; to: string } {
  const to = getDateInVN(now);
  const from = shiftVnDate(to, -(windowDays - 1));
  return { from, to };
}

/** Returns true if dateStr is strictly in the past compared to today in Vietnam. */
export function isDateInPastVN(dateStr: string, now = new Date()): boolean {
  return dateStr < getTodayVN(now);
}

/**
 * Returns true if dateStr is today or in the past in Vietnam.
 * Used for ticket cancellations (only allowed strictly before the visit date).
 */
export function isVisitDateNotFutureVN(dateStr: string, now = new Date()): boolean {
  return dateStr <= getTodayVN(now);
}

/** Returns true if dateStr is today's date in Vietnam. */
export function isTodayVN(dateStr: string, now = new Date()): boolean {
  return dateStr === getTodayVN(now);
}
