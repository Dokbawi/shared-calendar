import { referenceDays } from './reference.mjs';

const endpoint = 'https://apis.data.go.kr/B090041/openapi/service/SpcdeInfoService/getRestDeInfo';
const retryDelay = 60_000;
const day = (time) => Math.floor((time + 9 * 3_600_000) / 86_400_000);

const xmlDeclaration = /^\s*(?:<\?xml\s+version=(?:"1\.0"|'1\.0')(?:\s+encoding=(?:"[A-Za-z][\w.-]*"|'[A-Za-z][\w.-]*'))?(?:\s+standalone=(?:"(?:yes|no)"|'(?:yes|no)'))?\s*\?>)?\s*/;

function xmlText(text) {
  const entities = { amp: '&', lt: '<', gt: '>', apos: "'", quot: '"' };
  if (text.includes(']]>')) throw new Error('Invalid KASI XML text');
  const value = text.replace(/&(#x[\da-fA-F]+|#\d+|amp|lt|gt|apos|quot);|&/g, (_, entity) => {
    if (!entity) throw new Error('Invalid KASI XML entity');
    if (entity.startsWith('#x')) return String.fromCodePoint(Number.parseInt(entity.slice(2), 16));
    if (entity.startsWith('#')) return String.fromCodePoint(Number(entity.slice(1)));
    return entities[entity];
  });
  if (/[^\t\r\n\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u.test(value)) {
    throw new Error('Invalid KASI XML character');
  }
  return value.trim();
}

function xmlFields(xml) {
  const fields = new Map();
  const remainder = xml.replace(/<([A-Za-z]\w*)>([^<>]*)<\/\1>|<([A-Za-z]\w*)\s*\/>/g,
    (_, key, text, emptyKey) => {
      const name = key ?? emptyKey;
      if (fields.has(name)) throw new Error('Duplicate KASI XML field');
      fields.set(name, xmlText(text ?? ''));
      return '';
    });
  if (remainder.trim()) throw new Error('Invalid KASI XML field structure');
  return fields;
}

function parseMonth(xml, prefix) {
  const envelope = xml.replace(xmlDeclaration, '').match(/^<response>\s*<header>([\s\S]*?)<\/header>\s*<body>([\s\S]*?)<\/body>\s*<\/response>\s*$/);
  if (!envelope || xmlFields(envelope[1]).get('resultCode') !== '00') {
    throw new Error('KASI response did not confirm success');
  }

  const fields = new Map();
  const bodyPattern = /<(numOfRows|pageNo|totalCount)>\s*(\d+)\s*<\/\1>|<items>([\s\S]*?)<\/items>|<items\s*\/>/g;
  const remainder = envelope[2].replace(bodyPattern, (_, key, value, items) => {
    const name = key ?? 'items';
    if (fields.has(name)) throw new Error('Duplicate KASI XML body field');
    fields.set(name, value ?? items ?? '');
    return '';
  });
  const items = fields.get('items') ?? '';
  const itemPattern = /<item>([\s\S]*?)<\/item>/g;
  const rows = [...items.matchAll(itemPattern)];
  if (remainder.trim() || Number(fields.get('totalCount')) !== rows.length || items.replace(itemPattern, '').trim()) {
    throw new Error('Incomplete KASI month');
  }

  const days = [];
  for (const [, row] of rows) {
    const fields = xmlFields(row);
    const date = fields.get('locdate');
    const holiday = fields.get('isHoliday');
    const name = fields.get('dateName');
    if (!/^\d{8}$/.test(date ?? '') || !date.startsWith(prefix) || !name || !['Y', 'N'].includes(holiday)) {
      throw new Error('Invalid KASI date record');
    }
    const iso = date.slice(0, 4) + '-' + date.slice(4, 6) + '-' + date.slice(6);
    const utc = new Date(iso);
    if (!Number.isFinite(utc.getTime()) || utc.toISOString().slice(0, 10) !== iso) {
      throw new Error('Invalid KASI calendar date');
    }
    if (holiday === 'Y') days.push({ date: iso, name });
  }
  return days;
}

async function fetchYear(year, serviceKey, fetcher) {
  const months = await Promise.allSettled(Array.from({ length: 12 }, async (_, index) => {
    const month = String(index + 1).padStart(2, '0');
    const url = new URL(endpoint);
    url.search = new URLSearchParams({
      ServiceKey: serviceKey,
      solYear: String(year),
      solMonth: month,
      pageNo: '1',
      numOfRows: '100',
    });
    const response = await fetcher(url, { redirect: 'error', signal: AbortSignal.timeout(7_000) });
    if (!response.ok) throw new Error('KASI HTTP ' + response.status);
    return parseMonth(await response.text(), String(year) + month);
  }));

  const unique = new Map();
  for (const month of months) {
    if (month.status === 'rejected') throw month.reason;
    for (const entry of month.value) unique.set(JSON.stringify([entry.date, entry.name]), entry);
  }
  if (!unique.size) throw new Error('KASI year has no confirmed public holidays');
  return [...unique.values()].sort((a, b) => a.date.localeCompare(b.date) || a.name.localeCompare(b.name, 'ko'));
}

export function createHolidays(db, {
  fetcher = globalThis.fetch,
  clock = Date.now,
  serviceKey = process.env.KASI_SERVICE_KEY,
} = {}) {
  const key = serviceKey?.trim().replace(/%2B|%2F|%3D/gi, decodeURIComponent);

  db.exec('CREATE TABLE IF NOT EXISTS holiday_cache (year INTEGER PRIMARY KEY, checked_at INTEGER NOT NULL, days TEXT NOT NULL)');
  const get = db.prepare('SELECT checked_at, days FROM holiday_cache WHERE year = ?');
  const save = db.prepare('INSERT INTO holiday_cache VALUES (?, ?, ?) ON CONFLICT(year) DO UPDATE SET checked_at = excluded.checked_at, days = excluded.days');
  const inflight = new Map();
  const failed = new Map();

  return async function holidays(year) {
    if (!Number.isInteger(year) || year < 1000 || year > 9999) {
      throw new RangeError('Expected four-digit calendar year');
    }
    const now = clock();
    const saved = get.get(year);
    const stale = !saved || day(saved.checked_at) !== day(now);
    if (!stale) return { days: JSON.parse(saved.days), checkedAt: saved.checked_at, stale, source: 'api' };

    const days = saved ? JSON.parse(saved.days) : referenceDays(year);
    const previous = { days, checkedAt: saved?.checked_at ?? null, stale, source: saved ? 'api' : days.length ? 'reference' : null };
    if (!key || now - (failed.get(year) ?? -Infinity) < retryDelay) return previous;

    if (!inflight.has(year)) {
      const update = fetchYear(year, key, fetcher).then((days) => {
        const checkedAt = clock();
        save.run(year, checkedAt, JSON.stringify(days));
        failed.delete(year);
        return { days, checkedAt, stale: false, source: 'api' };
      }, () => {
        failed.set(year, clock());
        return previous;
      }).finally(() => inflight.delete(year));
      inflight.set(year, update);
    }
    return inflight.get(year);
  };
}