// Pure formatting helpers. No Firebase imports. All calendar logic is in
// Asia/Kolkata (IST, no DST) and never depends on the machine's timezone.

import { CLIENT_STAGES, INTERNAL_STAGES } from './stages.js';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MIN = 60 * 1000;
const HOUR = 60 * MIN;

const IST_PARTS = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Kolkata',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function todayIST(now) {
  const p = Object.fromEntries(IST_PARTS.formatToParts(now).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

// Whole IST calendar days from `from` to `to`.
function istDayDiff(from, to) {
  const toDays = (d) => {
    const [y, m, day] = todayIST(d).split('-').map(Number);
    return Date.UTC(y, m - 1, day) / 86400000;
  };
  return toDays(to) - toDays(from);
}

const IST_HOUR = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Kolkata', hour: 'numeric', hourCycle: 'h23' });

/** Hour of the day (0 to 23) in IST. */
export function hourIST(date) {
  const part = IST_HOUR.formatToParts(date).find((x) => x.type === 'hour');
  return Number(part.value) % 24;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const IST_OFFSET_MS = 5.5 * HOUR_MS; // IST has no daylight saving
const GREETING_STARTS = [5, 12, 17]; // morning, afternoon, evening start at these IST hours

/** 'Good morning' (05:00-11:59 IST), 'Good afternoon' (12:00-16:59) or 'Good evening' (otherwise). */
export function greetingWord(date) {
  const hr = hourIST(date);
  if (hr >= 5 && hr <= 11) return 'Good morning';
  if (hr >= 12 && hr <= 16) return 'Good afternoon';
  return 'Good evening';
}

/** Milliseconds from `date` to the next greeting change (05:00, 12:00 or 17:00 IST). Always > 0. */
export function msToNextGreeting(date) {
  const sinceMidnight = (((date.getTime() + IST_OFFSET_MS) % DAY_MS) + DAY_MS) % DAY_MS;
  const starts = GREETING_STARTS.map((hr) => hr * HOUR_MS);
  const next = starts.find((t) => t > sinceMidnight);
  return (next === undefined ? starts[0] + DAY_MS : next) - sinceMidnight;
}

// A 'YYYY-MM-DD' calendar date as { y, mo, d }; anything else, or a day that does not exist, throws RangeError.
function parseYmd(ymd) {
  const m = typeof ymd === 'string' ? /^(\d{4})-(\d{2})-(\d{2})$/.exec(ymd) : null;
  if (!m) throw new RangeError(`Invalid date: ${ymd}`);
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) {
    throw new RangeError(`Invalid date: ${ymd}`);
  }
  return { y, mo, d };
}

/** 'D Mon' for a 'YYYY-MM-DD' calendar date (18 Dec). Never shifts by timezone. Invalid dates throw RangeError. */
export function formatYmdShort(ymd) {
  const { mo, d } = parseYmd(ymd);
  return `${d} ${MONTHS[mo - 1]}`;
}

export function formatDue(ymd) {
  return `Due ${formatYmdShort(ymd)}`;
}

// 'D Mon' for a moment in time, by the IST calendar (5 Dec).
export function formatShortDate(date) {
  const [, m, d] = todayIST(date).split('-').map(Number);
  return `${d} ${MONTHS[m - 1]}`;
}

const IST_TIME = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Kolkata', hour: 'numeric', minute: '2-digit', hour12: true,
});

// 'D Mon, h:mm am' for a moment in time, by the IST clock (5 Dec, 10:00 am).
export function formatDateTimeIST(date) {
  return `${formatShortDate(date)}, ${IST_TIME.format(date).replace(/\s?(AM|PM)$/i, (_, ap) => ` ${ap.toLowerCase()}`)}`;
}

// A Firestore Timestamp (has toDate()), a plain { seconds, nanoseconds } object (a serialised Timestamp), a Date,
// or a finite number (ms since the epoch). null/undefined (a pending server timestamp in a local snapshot, which
// means "now") and anything else, including an invalid Date, give `fallback`.
export function asDate(value, fallback) {
  let d = null;
  if (value instanceof Date) d = value;
  else if (typeof value === 'number') d = Number.isFinite(value) ? new Date(value) : null;
  else if (value && typeof value === 'object' && typeof value.toDate === 'function') d = value.toDate();
  else if (value && typeof value === 'object' && Number.isFinite(value.seconds)) {
    const ns = value.nanoseconds === undefined ? 0 : value.nanoseconds;
    if (Number.isFinite(ns)) d = new Date(value.seconds * 1000 + Math.floor(ns / 1e6));
  }
  return d instanceof Date && !Number.isNaN(d.getTime()) ? d : fallback;
}

export function timeAgo(date, now) {
  const ms = now.getTime() - date.getTime();
  if (ms < MIN) return 'just now';
  if (ms < 2 * MIN) return '1 min ago';
  if (ms < HOUR) return `${Math.floor(ms / MIN)} min ago`;
  if (ms < 2 * HOUR) return '1 hour ago';
  if (ms < 24 * HOUR) return `${Math.floor(ms / HOUR)} hours ago`;
  const days = istDayDiff(date, now);
  return days <= 1 ? 'yesterday' : `${days} days ago`;
}

export function waitingFor(sentAt, now) {
  const ms = now.getTime() - sentAt.getTime();
  if (ms < HOUR) return 'a few minutes';
  const days = istDayDiff(sentAt, now);
  if (days === 0) {
    const h = Math.floor(ms / HOUR);
    return h === 1 ? '1 hour' : `${h} hours`;
  }
  return days === 1 ? '1 day' : `${days} days`;
}

const UNDONE_PHRASE = { approved: 'approval', requested_changes: 'change request' };

function stageLabel(ctx) {
  if (ctx.toStageKey) {
    const s = CLIENT_STAGES.find((x) => x.key === ctx.toStageKey);
    if (!s) throw new Error(`Unknown client stage: ${ctx.toStageKey}`);
    return s.label;
  }
  const s = INTERNAL_STAGES.find((x) => x.n === ctx.toInternalStage);
  if (!s) throw new Error(`Unknown internal stage: ${ctx.toInternalStage}`);
  return s.label;
}

/**
 * A person's first name: the first word of `name`, or the local part of `email` (lower-cased) when there is no name.
 * Empty string when neither is given.
 */
export function firstName(name, email) {
  const word = typeof name === 'string' ? name.trim().split(/\s+/)[0] : '';
  if (word) return word;
  const e = typeof email === 'string' ? email.trim().toLowerCase() : '';
  return e ? e.split('@')[0] : '';
}

const ACTIVITY = {
  sent_for_review: (c) => `sent ${c.itemTitle} v${c.version} for review`,
  verified: (c) => `verified ${c.itemTitle} and sent it for approval`,
  approved: (c) => `approved ${c.itemTitle} v${c.version}`,
  requested_changes: (c) => `requested changes on ${c.itemTitle}: ${c.note}`,
  undone: (c) => {
    const phrase = UNDONE_PHRASE[c.undoneVerb];
    if (!phrase) throw new Error(`Unknown undone verb: ${c.undoneVerb}`);
    return `undid ${phrase} of ${c.itemTitle}`;
  },
  moved_stage: (c) => `moved ${c.itemTitle} to ${stageLabel(c).toLowerCase()}`,
  item_created: (c) => `created ${c.itemTitle}`,
  version_added: (c) => (c.assigneeFirstName
    ? `shared "${c.itemTitle}" with ${c.assigneeFirstName}`
    : `shared "${c.itemTitle}"`),
  input_created: (c) => `asked for ${c.inputTitle}`,
  input_submitted: (c) => `submitted ${c.inputTitle}`,
  input_accepted: (c) => `accepted ${c.inputTitle}`,
  input_reminded: (c) => `sent a reminder about ${c.inputTitle}`,
};

export function activityText(verb, ctx = {}) {
  if (!Object.hasOwn(ACTIVITY, verb)) throw new Error(`Unknown activity verb: ${verb}`);
  return ACTIVITY[verb](ctx);
}
