import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Access } from '../../server/access/store.mjs'
import { Events } from '../../server/events/store.mjs'
import { parseText } from '../../tools/import/calendartask.mjs'
import { migrate } from '../../tools/import/private.mjs'
import { shareExisting } from '../../tools/import/share-existing.mjs'

const titles = ['  중복 일정 ☀️ ', '  중복 일정 ☀️ ', '별도 일정']

function rows(...items) {
  return parseText(Buffer.from([
    '[2026-12-18]', '-'.repeat(80), ...items.map((title, index) => `${index + 1}. ${title}`),
  ].join('\r\r\n')))
}

function database(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  return db
}

function eventsIn(db) {
  return db.prepare('SELECT * FROM events ORDER BY rowid').all().map(row => ({ ...row }))
}

test('exact duplicate imports become shared, bind to the owner and remain editable by an approved friend', t => {
  const db = database(t)
  const input = rows(...titles)
  assert.equal(migrate(db, rows(...titles, '별개 비공개 일정')).inserted, 4)
  const original = eventsIn(db)
  assert.equal(new Set(original.map(row => row.source_key)).size, 4)

  assert.deepEqual(shareExisting(db, input), { changed: 3 })
  const converted = original.map((row, index) => index === 3 ? row : {
    ...row, visibility: 'shared', version: 2,
    author_id: '@shared-import-owner', updated_by: '@shared-import-owner',
  })
  assert.deepEqual(eventsIn(db), converted)
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'access_%'").all().length, 0)
  assert.deepEqual(shareExisting(db, input), { changed: 0 })
  assert.deepEqual(eventsIn(db), converted)

  const beforeSetup = rows(...titles, '별개 비공개 일정', '등록 전 새 일정')
  assert.deepEqual(migrate(db, beforeSetup), {
    input: 5, inserted: 1, duplicates: 4, matched: 5, changed: 0, deleted: 0,
  })
  assert.deepEqual(eventsIn(db).slice(0, 4), converted)
  assert.equal(eventsIn(db)[4].visibility, 'private')

  const access = new Access(db)
  assert.equal(access.user(null), null)
  const { invite } = access.setup('가상 소유자')
  const owner = access.user(access.request(invite, '소유자 PC').session)
  assert.equal(owner.role, 'owner')
  assert.deepEqual(eventsIn(db).slice(0, 4), converted.map((row, index) => index === 3 ? row : {
    ...row, author_id: owner.memberId, updated_by: owner.memberId,
  }))
  assert.deepEqual(shareExisting(db, input), { changed: 0 })

  const afterSetup = rows(...titles, '별개 비공개 일정', '등록 전 새 일정', '등록 후 새 일정')
  assert.deepEqual(migrate(db, afterSetup), {
    input: 6, inserted: 1, duplicates: 5, matched: 6, changed: 0, deleted: 0,
  })
  assert.ok(eventsIn(db).slice(3).every(row => row.visibility === 'private'
    && row.author_id === '@import-owner' && row.version === 1))

  const join = access.invite(owner, { target: 'friend', purpose: 'join', name: '가상 친구' })
  const request = access.request(join.invite, '친구 폰')
  assert.deepEqual(access.claim(request.pending), { waiting: true })
  access.decide(owner, join.id, true, request.code)
  const friend = access.user(access.claim(request.pending).session)
  assert.equal(friend.role, 'friend')

  const events = new Events(db)
  assert.equal(events.list(owner).length, 6)
  assert.deepEqual(events.list(friend).map(row => row.id), original.slice(0, 3).map(row => row.id))
  for (const row of eventsIn(db).slice(3)) {
    assert.throws(() => events.detail(friend, row.id), { status: 404 })
    assert.throws(() => events.mutate(friend, { requestId: randomUUID(), id: row.id, version: 1 }), { status: 404 })
  }
  const id = original[0].id
  const event = events.detail(friend, id)
  assert.equal(event.authorId, owner.memberId)
  assert.equal(event.updatedBy, owner.memberId)
  assert.throws(() => events.mutate(friend, {
    requestId: randomUUID(), id, version: 2, visibility: 'private',
  }), { status: 403 })
  const updated = events.mutate(friend, { requestId: randomUUID(), id, version: 2, notes: '친구 메모' }).body.event
  assert.deepEqual(updated, { ...event, notes: '친구 메모', version: 3, updatedBy: friend.memberId })
  assert.deepEqual(events.detail(owner, id), updated)
  assert.throws(() => shareExisting(db, input), { message: 'MISMATCH' })

  events.mutate(owner, { requestId: randomUUID(), id, version: 3, visibility: 'private' })
  const deleted = original[1].id
  events.mutate(friend, { requestId: randomUUID(), id: deleted, version: 2, action: 'delete' })
  assert.deepEqual(migrate(db, afterSetup), {
    input: 6, inserted: 0, duplicates: 6, matched: 4, changed: 1, deleted: 1,
  })
  assert.equal(events.detail(owner, id).notes, '친구 메모')
  assert.throws(() => events.detail(friend, id), { status: 404 })
  assert.throws(() => events.detail(owner, deleted), { status: 404 })
})

test('a mismatched, edited or missing source leaves the entire batch private', async t => {
  const cases = [
    ['date', '2026-12-17', 'MISMATCH'], ['title', '수정 제목', 'MISMATCH'],
    ['notes', '수정 메모', 'MISMATCH'], ['done', 1, 'MISMATCH'],
    ['start', '07:30', 'MISMATCH'], ['end', '08:00', 'MISMATCH'],
    ['source_key', 'a'.repeat(64), 'MISMATCH'], ['version', 2, 'OWNERSHIP'],
    ['author_id', '다른 작성자', 'OWNERSHIP'], ['updated_by', '다른 수정자', 'OWNERSHIP'],
  ]
  for (const [column, value, error] of cases) {
    await t.test(column, sub => {
      const db = database(sub)
      const input = rows(...titles)
      migrate(db, input)
      db.prepare(`UPDATE events SET ${column} = ? WHERE id = ?`).run(value, eventsIn(db)[2].id)
      const before = eventsIn(db)
      assert.throws(() => shareExisting(db, input), { message: error })
      assert.deepEqual(eventsIn(db), before)
    })
  }
})

test('conversion rejects a mixture of pending and private rows and refuses new conversions after setup', t => {
  const db = database(t)
  const input = rows(...titles)
  migrate(db, input)
  assert.deepEqual(shareExisting(db, rows(...titles.slice(0, 2))), { changed: 2 })
  const before = eventsIn(db)
  assert.throws(() => shareExisting(db, input), { message: 'MIXED_STATE' })
  assert.deepEqual(eventsIn(db), before)
  new Access(db).setup('가상 소유자')
  const after = eventsIn(db)
  assert.throws(() => shareExisting(db, rows(titles[2])), { message: 'OWNER_EXISTS' })
  assert.deepEqual(eventsIn(db), after)
})

test('reimport rolls back new rows when a shared source has unexpected ownership', t => {
  const db = database(t)
  const input = rows(...titles)
  migrate(db, input)
  shareExisting(db, input)
  const access = new Access(db)
  access.setup('가상 소유자')
  db.prepare('UPDATE events SET author_id = ? WHERE id = ?').run('외부 작성자', eventsIn(db)[2].id)
  const before = eventsIn(db)
  const ledgers = db.prepare('SELECT source_key FROM event_import_sources ORDER BY source_key')
  const sources = ledgers.all()
  assert.throws(() => migrate(db, rows(...titles, '취소할 새 일정')), { message: 'OWNERSHIP' })
  assert.deepEqual(eventsIn(db), before)
  assert.deepEqual(ledgers.all(), sources)
})

test('write faults roll back both conversion and owner setup, then allow a clean retry', t => {
  const db = database(t)
  const input = rows(...titles)
  migrate(db, input)
  const before = eventsIn(db)
  db.exec(`CREATE TRIGGER fail_share BEFORE UPDATE ON events WHEN NEW.title = '별도 일정'
    BEGIN SELECT RAISE(ROLLBACK, 'fixture conversion write failure'); END;`)
  assert.throws(() => shareExisting(db, input), /fixture conversion write failure/)
  assert.deepEqual(eventsIn(db), before)
  db.exec('DROP TRIGGER fail_share')
  assert.deepEqual(shareExisting(db, input), { changed: 3 })
  const shared = eventsIn(db)

  const access = new Access(db)
  db.exec(`CREATE TRIGGER fail_invite BEFORE INSERT ON access_invites
    BEGIN SELECT RAISE(ABORT, 'fixture setup write failure'); END;`)
  assert.throws(() => access.setup('가상 소유자'), /fixture setup write failure/)
  assert.deepEqual(eventsIn(db), shared)
  assert.deepEqual(db.prepare('SELECT * FROM access_members').all(), [])
  assert.deepEqual(db.prepare('SELECT * FROM access_invites').all(), [])
  db.exec('DROP TRIGGER fail_invite')
  const { invite } = access.setup('가상 소유자')
  const owner = access.user(access.request(invite, '소유자 PC').session)
  assert.deepEqual(eventsIn(db), shared.map(row => ({
    ...row, author_id: owner.memberId, updated_by: owner.memberId,
  })))
})
