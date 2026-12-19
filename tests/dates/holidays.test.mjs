import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createHolidays } from '../../server/holidays/index.mjs';

function response(rows, { total = rows.length, code = '00', extraField = '' } = {}) {
  const items = rows.map(([date, name, holiday = 'Y']) =>
    '<item><locdate>' + date + '</locdate><dateName>' + name + '</dateName><isHoliday>' + holiday + '</isHoliday>' + extraField + '</item>').join('');
  return new Response('<?xml version="1.0" encoding="UTF-8"?><response><header><resultCode>' + code
    + '</resultCode><resultMsg>NORMAL SERVICE.</resultMsg></header><body>'
    + (items ? '<items>' + items + '</items>' : '<items/>')
    + '<numOfRows>100</numOfRows><pageNo>1</pageNo><totalCount>' + total + '</totalCount></body></response>');
}

test('first lookup without a key exposes official reference and leaves unsupported years unconfirmed', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const holidays = createHolidays(db, { serviceKey: '', fetcher: () => assert.fail('Unexpected request') });
    const reference = await holidays(2026);
    assert.equal(reference.source, 'reference');
    assert.equal(reference.checkedAt, null);
    assert.equal(reference.stale, true);
    assert.equal(reference.days.length, 22);
    assert.ok(reference.days.some(({ date, name }) => date === '2026-07-17' && name === '제헌절'));
    assert.equal((await holidays(2027)).days.length, 24);
    assert.deepEqual(await holidays(2028), { days: [], checkedAt: null, stale: true, source: null });
    await assert.rejects(holidays('2026'), RangeError);
  } finally {
    db.close();
  }
});

test('initial failure, successful fetch, partial month failure, and correction across SQLite reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'shared-calendar-dates-'));
  const file = join(dir, 'calendar.sqlite');
  let db = new DatabaseSync(file);
  try {
    db.exec("CREATE TABLE calendar (date TEXT); INSERT INTO calendar VALUES ('2031-12-31')");
    let time = Date.parse('2031-01-02T14:58:00Z');
    const calls = [];
    let phase = 'offline';
    const config = {
      serviceKey: 'mock%2Bkey%3D',
      clock: () => time,
      fetcher: async (url, options) => {
        const month = url.searchParams.get('solMonth');
        calls.push([url, options]);
        assert.equal(url.origin, 'https://apis.data.go.kr');
        assert.ok(url.pathname.endsWith('/getRestDeInfo'));
        assert.equal(url.searchParams.get('ServiceKey'), 'mock+key=');
        assert.equal(url.searchParams.get('solYear'), '2031');
        assert.equal(options.redirect, 'error');
        if (month === '12' && phase === 'offline') throw new Error('provider offline');
        if (month === '12' && phase === 'bad-count') return response([], { total: 1 });
        if (month === '12' && phase === 'bad-status') return response([], { code: '30' });
        if (month === '12' && (phase === 'unclosed-tag' || phase === 'duplicate-flag')) {
          const extraField = phase === 'unclosed-tag' ? '<seq>' : '<isHoliday>N</isHoliday>';
          return response([['20311231', '임시공휴일']], { extraField });
        }
        if (month === '02' && phase === 'bad-date') return response([['20310229', 'Invalid']]);
        if (month === '01' && phase === 'initial') return response([
          ['20310101', '새해'],
          ['20310101', '새해'],
          ['20310101', '다른 &amp; 공휴일'],
          ['20310102', '기념일', 'N'],
        ]);
        if (month === '01') return response([['20310101', '신정']]);
        if (month === '12' && phase === 'corrected') return response([['20311231', '임시공휴일']]);
        return response([]);
      },
    };
    let holidays = createHolidays(db, config);

    assert.deepEqual(await holidays(2031), { days: [], checkedAt: null, stale: true, source: null });
    assert.equal(calls.length, 12);
    assert.equal(db.prepare('SELECT count(*) AS count FROM holiday_cache').get().count, 0);
    assert.equal((await holidays(2031)).checkedAt, null);
    assert.equal(calls.length, 12);

    time += 60_000;
    phase = 'initial';
    const [initial, overlapping] = await Promise.all([holidays(2031), holidays(2031)]);
    assert.deepEqual(initial, overlapping);
    assert.equal(initial.checkedAt, time);
    assert.equal(initial.stale, false);
    assert.equal(initial.source, 'api');
    assert.deepEqual(initial.days.map((entry) => entry.name).sort(), ['다른 & 공휴일', '새해'].sort());
    assert.equal(calls.length, 24);
    assert.equal(new Set(calls.slice(12).map(([url]) => url.searchParams.get('solMonth'))).size, 12);

    db.close();
    db = new DatabaseSync(file);
    holidays = createHolidays(db, config);
    assert.deepEqual(await holidays(2031), initial);
    assert.equal(calls.length, 24);

    for (const failure of ['bad-count', 'bad-status', 'bad-date', 'unclosed-tag', 'duplicate-flag']) {
      time += 60_000;
      phase = failure;
      assert.deepEqual(await holidays(2031), { ...initial, stale: true }, failure);
      db.close();
      db = new DatabaseSync(file);
      const stored = db.prepare('SELECT checked_at, days FROM holiday_cache').get();
      assert.equal(stored.checked_at, initial.checkedAt, failure);
      assert.deepEqual(JSON.parse(stored.days), initial.days, failure);
      holidays = createHolidays(db, config);
    }

    time += 60_000;
    phase = 'corrected';
    const updated = await holidays(2031);
    assert.deepEqual(updated, {
      days: [
        { date: '2031-01-01', name: '신정' },
        { date: '2031-12-31', name: '임시공휴일' },
      ],
      checkedAt: time,
      stale: false,
      source: 'api',
    });
    assert.equal(calls.length, 96);
    assert.equal(db.prepare('SELECT date FROM calendar').get().date, '2031-12-31');
  } finally {
    db.close();
    rmSync(file, { force: true });
    rmdirSync(dir);
  }
});