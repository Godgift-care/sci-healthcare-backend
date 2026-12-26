/**
 * Provider availability calendar (#487).
 *
 * Opening hours are an off-chain metadata field: a clinic may publish either
 * one summary string ("Mon-Fri 09:00-17:00; Sat 09:00-13:00") or a per-day
 * object ({ mon: "08:00-12:00, 13:00-17:00" }). This module turns both forms
 * into one normalised weekly schedule and expands it into bookable slots.
 *
 * Hours have no timezone field in the metadata schema, so the schedule is
 * interpreted and served in UTC. Every slot is a concrete ISO instant, which
 * lets a client convert it to its own local time without guessing.
 */

/** Weekday keys in the order the schedule response emits them. */
export const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;

export type Weekday = (typeof WEEKDAYS)[number];

export type TimeRange = {
  /** `HH:MM` in 24-hour UTC. */
  open: string;
  /** `HH:MM` in 24-hour UTC, with `24:00` allowed as end of day. */
  close: string;
};

export type WeeklySchedule = Record<Weekday, TimeRange[]>;

export type AvailabilitySlot = {
  /** ISO 8601 instant when the slot starts. */
  start: string;
  /** ISO 8601 instant when the slot ends. */
  end: string;
};

export type SlotOptions = {
  /** Search starts at or after this instant. */
  from: Date;
  /** Number of calendar days to search, including the day of `from`. */
  days: number;
  /** Maximum number of slots to return. */
  limit: number;
  /** Length of one slot in minutes. */
  slotMinutes: number;
};

const DAY_ALIASES: Record<string, Weekday> = {
  sun: 'sun',
  sunday: 'sun',
  mon: 'mon',
  monday: 'mon',
  tue: 'tue',
  tues: 'tue',
  tuesday: 'tue',
  wed: 'wed',
  weds: 'wed',
  wednesday: 'wed',
  thu: 'thu',
  thur: 'thu',
  thurs: 'thu',
  thursday: 'thu',
  fri: 'fri',
  friday: 'fri',
  sat: 'sat',
  saturday: 'sat',
};

const CLOSED_WORDS = new Set(['closed', 'close', 'off', 'unavailable', 'none', 'shut']);

const TIME_RANGE_PATTERN = /(\d{1,2}):(\d{2})\s*(?:-|–|—|to)\s*(\d{1,2}):(\d{2})/gi;

/** Empty weekly schedule, with a fresh array per day. */
function emptySchedule(): WeeklySchedule {
  return { sun: [], mon: [], tue: [], wed: [], thu: [], fri: [], sat: [] };
}

function weekdayOfToken(token: string): Weekday | null {
  const key = token.trim().toLowerCase().replace(/\.$/, '');
  return DAY_ALIASES[key] ?? null;
}

function minutesOf(hour: string, minute: string): number | null {
  const h = Number(hour);
  const m = Number(minute);
  if (!Number.isInteger(h) || !Number.isInteger(m) || m < 0 || m > 59) return null;
  if (h < 0 || h > 24) return null;
  if (h === 24 && m !== 0) return null;
  return h * 60 + m;
}

function formatMinutes(total: number): string {
  const h = Math.floor(total / 60);
  const m = total % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

/** Parses the time part of an hours value into valid same-day ranges. */
function parseTimeRanges(text: string): TimeRange[] {
  const ranges: TimeRange[] = [];
  let matchedText = '';
  TIME_RANGE_PATTERN.lastIndex = 0;
  for (const match of text.matchAll(TIME_RANGE_PATTERN)) {
    matchedText += match[0];
    const open = minutesOf(match[1]!, match[2]!);
    const close = minutesOf(match[3]!, match[4]!);
    // An overnight range (close <= open) is not a same-day slot window.
    if (open === null || close === null || close <= open) continue;
    ranges.push({ open: formatMinutes(open), close: formatMinutes(close) });
  }
  // Reject text that is mostly unrecognised rather than inventing hours.
  const cleaned = text.replace(TIME_RANGE_PATTERN, '').replace(/[\s,;/|]+/g, '');
  if (ranges.length === 0 || (matchedText === '' && text.trim() !== '')) return [];
  return cleaned === '' ? ranges : [];
}

function parseHoursValue(value: string): { closed: boolean; ranges: TimeRange[] } {
  const trimmed = value.trim();
  if (trimmed === '') return { closed: true, ranges: [] };
  if (CLOSED_WORDS.has(trimmed.toLowerCase())) return { closed: true, ranges: [] };
  return { closed: false, ranges: parseTimeRanges(trimmed) };
}

/** Expands a day expression such as `Mon-Fri`, `Mon,Wed,Fri` or `Sat`. */
function expandDaySpec(spec: string): Weekday[] | null {
  const days: Weekday[] = [];
  const tokens = spec
    .split(/[,&]/)
    .map((token) => token.trim())
    .filter((token) => token !== '');
  if (tokens.length === 0) return null;

  for (const token of tokens) {
    const range = token.split(/\s*(?:-|–|—)\s*/);
    if (range.length === 2) {
      const start = weekdayOfToken(range[0]!);
      const end = weekdayOfToken(range[1]!);
      if (start === null || end === null) return null;
      let index = WEEKDAYS.indexOf(start);
      const endIndex = WEEKDAYS.indexOf(end);
      for (let guard = 0; guard <= WEEKDAYS.length; guard++) {
        days.push(WEEKDAYS[index]!);
        if (index === endIndex) break;
        index = (index + 1) % WEEKDAYS.length;
      }
      continue;
    }
    if (range.length === 1) {
      const day = weekdayOfToken(range[0]!);
      if (day === null) return null;
      days.push(day);
      continue;
    }
    return null;
  }
  return days;
}

function parseHoursObject(hours: Record<string, string>): WeeklySchedule | null {
  const schedule = emptySchedule();
  let recognised = false;
  for (const [key, value] of Object.entries(hours)) {
    const day = weekdayOfToken(key);
    if (day === null || typeof value !== 'string') continue;
    recognised = true;
    const parsed = parseHoursValue(value);
    if (!parsed.closed && parsed.ranges.length > 0) schedule[day] = parsed.ranges;
  }
  return recognised ? schedule : null;
}

function parseHoursString(hours: string): WeeklySchedule | null {
  const schedule = emptySchedule();
  const segments = hours
    .split(/[;\n]+/)
    .map((segment) => segment.trim())
    .filter((segment) => segment !== '');
  let recognised = false;

  for (const segment of segments) {
    const lower = segment.toLowerCase();
    if (CLOSED_WORDS.has(lower) || lower === '24/7') {
      if (lower === '24/7') {
        recognised = true;
        for (const day of WEEKDAYS) schedule[day] = [{ open: '00:00', close: '24:00' }];
      }
      continue;
    }

    // Split the leading day expression from the first clock time.
    const firstTime = segment.search(/\d{1,2}:\d{2}/);
    if (firstTime <= 0) continue;
    const daySpec = segment.slice(0, firstTime).trim();
    const timeSpec = segment.slice(firstTime).trim();
    const days = expandDaySpec(daySpec);
    if (days === null) continue;
    const ranges = parseTimeRanges(timeSpec);
    if (ranges.length === 0) continue;
    recognised = true;
    for (const day of days) schedule[day] = ranges;
  }

  return recognised ? schedule : null;
}

/**
 * Parses a provider's `metadata.hours` into a normalised weekly schedule.
 *
 * Returns `null` when no hours were published or nothing in the value is a
 * recognisable weekday/time range. An explicitly closed day (`"closed"` or
 * `"off"`) is kept as an empty interval list.
 */
export function parseServiceHours(
  hours: string | Record<string, string> | null | undefined,
): WeeklySchedule | null {
  if (hours === null || hours === undefined) return null;
  if (typeof hours === 'string') return parseHoursString(hours);
  if (typeof hours === 'object' && !Array.isArray(hours)) {
    return parseHoursObject(hours);
  }
  return null;
}

/** UTC midnight for the calendar day containing `date`. */
function utcMidnight(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function minutesIntoDay(range: TimeRange): { open: number; close: number } {
  const [openH, openM] = range.open.split(':').map(Number) as [number, number];
  const [closeH, closeM] = range.close.split(':').map(Number) as [number, number];
  return { open: openH * 60 + openM, close: closeH * 60 + closeM };
}

/**
 * Expands a weekly schedule into concrete upcoming slots.
 *
 * Each day's intervals are divided into slots of `slotMinutes` starting at the
 * interval's opening time, so a 09:00-17:00 day with 30-minute slots starts at
 * 09:00, 09:30, ... and the last slot ends no later than closing time. Slots
 * before `from` are skipped, and searching stops once `limit` slots or `days`
 * calendar days are reached.
 */
export function nextAvailableSlots(
  schedule: WeeklySchedule,
  options: SlotOptions,
): AvailabilitySlot[] {
  const { from, days, limit, slotMinutes } = options;
  if (limit <= 0 || days <= 0 || slotMinutes <= 0) return [];

  const slotMs = slotMinutes * 60_000;
  const slots: AvailabilitySlot[] = [];
  const startDay = utcMidnight(from);

  for (let dayOffset = 0; dayOffset < days && slots.length < limit; dayOffset++) {
    const midnight = new Date(startDay.getTime() + dayOffset * 86_400_000);
    const ranges = schedule[WEEKDAYS[midnight.getUTCDay()]!] ?? [];

    for (const range of ranges) {
      const { open, close } = minutesIntoDay(range);
      const dayStartMs = midnight.getTime() + open * 60_000;
      const dayEndMs = midnight.getTime() + close * 60_000;

      for (let slotStart = dayStartMs; slotStart + slotMs <= dayEndMs; slotStart += slotMs) {
        if (slotStart < from.getTime()) continue;
        slots.push({
          start: new Date(slotStart).toISOString(),
          end: new Date(slotStart + slotMs).toISOString(),
        });
        if (slots.length >= limit) break;
      }
      if (slots.length >= limit) break;
    }
  }

  return slots;
}
