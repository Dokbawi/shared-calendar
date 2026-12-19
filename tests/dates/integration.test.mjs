import { Events } from '../../server/events/store.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync, rmdirSync } from 'node:fs';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { calendarDay, loadHolidays, today, watchToday } from '../../client/dates/index.mjs';
import { calendarServer } from '../../server/access/http.mjs';
import { Access } from '../../server/access/store.mjs';
import { createHolidays } from '../../server/holidays/index.mjs';

function testCertificate() {
  const dir = mkdtempSync(join(tmpdir(), 'calendar-date-tls-'));
  try {
    execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-x509', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', 'test.key', '-out', 'test.pem'], { cwd: dir, stdio: 'pipe' });
    return { key: readFileSync(join(dir, 'test.key')), cert: readFileSync(join(dir, 'test.pem')) };
  } finally {
    rmSync(join(dir, 'test.key'), { force: true });
    rmSync(join(dir, 'test.pem'), { force: true });
    rmdirSync(dir);
  }
}

function localFetch(uri, options, body) {
  return new Promise((resolve, reject) => {
    const req = request(uri, options, (res) => {
      const chunks = [];
      res.on('data', (chunk) => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve(new Response(Buffer.concat(chunks), {
        status: res.statusCode,
        headers: res.headers,
      })));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function kasiMonth(year, month, phase) {
  const days = month === '01' ? [[year + '0101', '신정']] : [];
  if (year === '2027' && month === '01' && phase === 'corrected') {
    days[0][1] = '새해 첫날';
    days.push(['20270106', '임시공휴일']);
  }
  const items = days.map(([date, name]) => '<item><locdate>' + date + '</locdate><dateName>'
    + name + '</dateName><isHoliday>Y</isHoliday></item>').join('');
  return new Response('<response><header><resultCode>00</resultCode></header><body><items>'
    + items + '</items><totalCount>' + days.length + '</totalCount></body></response>');
}

test('Seoul New Year and resume drive date state and authenticated holiday refresh', async (t) => {
  const tls = testCertificate();
  const db = new DatabaseSync(':memory:');
  new Events(db).importPrivate({date:'2027-01-06', title:'연도 전환', sourceKey:'e'.repeat(64)});
  const eventDate = () => db.prepare('SELECT date FROM events').get().date;
  let now = Date.parse('2026-12-31T14:58:00Z');
  const clock = () => now;
  let phase = 'failed';
  const holidays = createHolidays(db, {
    clock,
    serviceKey: 'test-key',
    fetcher: async (url) => {
      const year = url.searchParams.get('solYear');
      const month = url.searchParams.get('solMonth');
      if (phase === 'failed' && month === '12') return new Response('', { status: 503 });
      return kasiMonth(year, month, phase);
    },
  });
  const socket = createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const { port } = socket.address();
  await new Promise((resolve) => socket.close(resolve));
  const origin = 'https://127.0.0.1:' + port;
  const { invite } = new Access(db).setup('날짜 테스트');
  const server = calendarServer({ db, tls, origin, holidays });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    db.close();
  });
  const base = origin;
  const signin = await localFetch(base + '/api/request', {
    method: 'POST',
    ca: tls.cert,
    headers: { Origin: origin, 'Content-Type': 'application/json' },
  }, JSON.stringify({ invite, deviceName: '날짜 확인' }));
  assert.equal(signin.status, 200);
  const cookie = signin.headers.get('set-cookie').split(';')[0];
  const requestedYears = [];
  const fetcher = (path, { signal }) => {
    requestedYears.push(Number(new URL(path, base).searchParams.get('year')));
    return localFetch(base + path, { ca: tls.cert, headers: { Cookie: cookie }, signal });
  };

  const page = new EventTarget();
  page.document = new EventTarget();
  let midnight;
  page.setTimeout = (callback) => { midnight = callback; };
  page.clearTimeout = () => { midnight = undefined; };

  let latest;
  const refresh = (date = today(clock())) => {
    const day = calendarDay(date, eventDate());
    latest = loadHolidays(day.year, { fetcher }).then((holidays) => ({ day, holidays }));
    return latest;
  };
  const stop = watchToday(refresh, { page, clock });
  t.after(stop);

  const initial = await refresh();
  assert.deepEqual(initial.day, { date: '2026-12-31', year: 2026, weekday: 4, daysRemaining: 6 });
  assert.equal(initial.holidays.source, 'reference');
  assert.equal(initial.holidays.stale, true);
  assert.equal(initial.holidays.checkedAt, null);

  phase = 'normal';
  now += 60_000;
  const sameYear = await refresh();
  assert.equal(sameYear.holidays.source, 'api');
  assert.equal(sameYear.holidays.checkedAt, now);

  now = Date.parse('2026-12-31T15:00:00Z');
  midnight();
  const nextYear = await latest;
  assert.deepEqual(nextYear.day, { date: '2027-01-01', year: 2027, weekday: 5, daysRemaining: 5 });
  assert.deepEqual(nextYear.holidays.days, [{ date: '2027-01-01', name: '신정' }]);

  phase = 'failed';
  now = Date.parse('2027-01-03T16:00:00Z');
  page.document.dispatchEvent(new Event('visibilitychange'));
  const wake = await latest;
  assert.deepEqual(wake.day, { date: '2027-01-04', year: 2027, weekday: 1, daysRemaining: 2 });
  assert.deepEqual(wake.holidays, { ...nextYear.holidays, stale: true });

  phase = 'corrected';
  now += 60_000;
  const corrected = await refresh();
  assert.deepEqual(corrected.holidays, {
    days: [{ date: '2027-01-01', name: '새해 첫날' }, { date: '2027-01-06', name: '임시공휴일' }],
    checkedAt: now,
    stale: false,
    source: 'api',
  });
  assert.equal(eventDate(), '2027-01-06');
  assert.deepEqual(requestedYears, [2026, 2026, 2027, 2027, 2027]);
});