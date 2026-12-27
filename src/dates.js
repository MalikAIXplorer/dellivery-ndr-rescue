// Delivery dates. The TMS accepts today to 3 days ahead in IST, never a Sunday.
const DAY_MS = 86_400_000;
const IST_OFFSET_MS = 5.5 * 3_600_000;
export const MAX_DAYS_AHEAD = 3;
export const SLOTS = ['morning', 'afternoon', 'evening'];
const SLOT_CUTOFF_HOUR = { morning: 10, afternoon: 14, evening: 18 }; // last hour a same-day slot can be booked

/** Current IST wall clock as a Date whose UTC fields hold the IST values. */
export const istNow = (now = Date.now()) => new Date(now + IST_OFFSET_MS);
export const isoDate = (offset = 0, now) => new Date(istNow(now).getTime() + offset * DAY_MS).toISOString().slice(0, 10);
export const weekday = (offset = 0, now) => new Date(istNow(now).getTime() + offset * DAY_MS).getUTCDay();

/** Checks one day offset + slot. Returns 'ok', 'past', 'sunday' or 'too_far'. */
export function checkSlot(offset, slot, now) {
  if (offset < 0) return 'past';
  if (offset <= 7 && weekday(offset, now) === 0) return 'sunday';
  if (offset > MAX_DAYS_AHEAD) return 'too_far';
  if (offset === 0 && istNow(now).getUTCHours() >= (slot ? SLOT_CUTOFF_HOUR[slot] : SLOT_CUTOFF_HOUR.evening)) return 'past';
  return 'ok';
}

/** First bookable day at or after `from` (falls back to the latest bookable day). */
export function nextBookable(from = 1, slot, now) {
  for (let d = Math.max(0, from); d <= MAX_DAYS_AHEAD; d++) if (checkSlot(d, slot, now) === 'ok') return d;
  for (let d = MAX_DAYS_AHEAD; d >= 0; d--) if (checkSlot(d, slot, now) === 'ok') return d;
  return 1;
}

const LOCALE = { en: 'en-IN', hinglish: 'en-IN', hi: 'hi-IN', ta: 'ta-IN' };
export function formatDate(iso, lang = 'en') {
  return new Intl.DateTimeFormat(LOCALE[lang] ?? 'en-IN', { weekday: 'long', day: 'numeric', month: 'long', timeZone: 'UTC' })
    .format(new Date(`${iso}T00:00:00Z`));
}
