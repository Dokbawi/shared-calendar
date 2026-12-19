const DAY = 86_400_000;
const seoul = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Seoul',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
});

export function today(now = Date.now()) {
  const parts = Object.fromEntries(seoul.formatToParts(now).map(({ type, value }) => [type, value]));
  return parts.year.padStart(4, '0') + '-' + parts.month + '-' + parts.day;
}

export function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

function asUtc(date) {
  if (!isDate(date)) throw new RangeError('Invalid calendar date');
  return Date.parse(date);
}

export function addDays(date, delta) {
  if (!Number.isInteger(delta)) throw new RangeError('Day count must be an integer');
  const result = new Date(asUtc(date) + delta * DAY).toISOString().split('T')[0];
  if (!isDate(result)) throw new RangeError('Date outside four-digit years');
  return result;
}

export function daysBetween(from, to) {
  return (asUtc(to) - asUtc(from)) / DAY;
}

export function weekday(date) {
  return new Date(asUtc(date)).getUTCDay();
}

export function calendarDay(date = today(), eventDate = null) {
  return {
    date,
    year: Number(date.slice(0, 4)),
    weekday: weekday(date),
    daysRemaining: eventDate === null ? null : daysBetween(date, eventDate),
  };
}

export async function loadHolidays(year, { fetcher = globalThis.fetch, signal } = {}) {
  if (!Number.isInteger(year)) throw new RangeError('Expected integer calendar year');
  const response = await fetcher('/api/holidays?year=' + year, { signal });
  if (!response.ok) throw new Error('Holiday lookup HTTP ' + response.status);
  return response.json();
}

export function watchToday(callback, { page = window, clock = Date.now } = {}) {
  let current = today(clock());
  let timer;
  let watching = true;

  function check() {
    if (!watching) return;
    page.clearTimeout(timer);
    const now = clock();
    const date = today(now);
    const nextMidnight = Date.parse(addDays(date, 1) + 'T00:00:00+09:00');
    timer = page.setTimeout(check, nextMidnight - now);
    if (date === current) return;
    current = date;
    callback(date);
  }

  page.document.addEventListener('visibilitychange', check);
  page.addEventListener('pageshow', check);
  page.addEventListener('focus', check);
  check();

  return () => {
    watching = false;
    page.clearTimeout(timer);
    page.document.removeEventListener('visibilitychange', check);
    page.removeEventListener('pageshow', check);
    page.removeEventListener('focus', check);
  };
}