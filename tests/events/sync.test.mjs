import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { Events } from '../../server/events/store.mjs'
import { fixture } from '../access/fixture.mjs'

function calendarClient({ origin, ca }) {
  return (path, body, cookie = '') => new Promise((resolve, reject) => {
    const req = request(origin + path, {
      ca,
      method: body === undefined ? 'GET' : 'POST',
      headers: { Origin: origin, Cookie: cookie, 'Content-Type': 'application/json' },
    }, async res => {
      if (path === '/api/stream' && res.statusCode === 200) {
        resolve(res)
        return
      }
      try {
        res.setEncoding('utf8')
        let text = ''
        for await (const chunk of res) text += chunk
        const type = res.headers['content-type']
        resolve({
          status: res.statusCode,
          body: type.startsWith('application/json') ? JSON.parse(text) : text,
          cookie: res.headers['set-cookie']?.[0].split(';')[0],
          type,
        })
      } catch (error) {
        reject(error)
      }
    })
    req.on('error', reject)
    req.end(body === undefined ? undefined : JSON.stringify(body))
  })
}

async function openStream(call, cookie, memberId) {
  const response = await call('/api/stream', undefined, cookie)
  assert.equal(response.statusCode, 200)
  const lines = createInterface({ input: response, crlfDelay: Infinity })[Symbol.asyncIterator]()
  const stream = {
    memberId,
    response,
    async next() {
      for (let line = await lines.next(); !line.done; line = await lines.next()) {
        if (!line.value.startsWith('event: ')) continue
        assert.deepEqual(await lines.next(), { value: 'data: {}', done: false })
        return line.value.slice(7)
      }
      assert.fail('SSE closed before an expected frame')
    },
  }
  assert.equal(await stream.next(), 'ready')
  return stream
}

// The devices frame follows all prior writes on that stream. This also checks for absent events.
async function expectEvents(notifyDevices, streams, counts) {
  for (const memberId of new Set(streams.map(stream => stream.memberId))) notifyDevices(memberId)
  await Promise.all(streams.map(async (stream, index) => {
    for (let i = 0; i < counts[index]; i++) assert.equal(await stream.next(), 'events')
    assert.equal(await stream.next(), 'devices')
  }))
}

test('two HTTPS members receive only visible changes and reconcile reconnects, replays and conflicts',
  { timeout: 12000 }, async t => {
    const system = await fixture()
    t.after(system.close)
    const call = calendarClient(system)
    const save = (cookie, body) => call('/api/events', body, cookie)
    const detail = (cookie, id) => call('/api/events/' + id, undefined, cookie)
    const list = (cookie, query = '') => call('/api/events' + query, undefined, cookie)
    const user = async cookie => (await call('/api/me', undefined, cookie)).body.user

    assert.equal((await list('', '?members=1')).status, 401)
    const owner = await call('/api/request', { invite: system.invite, deviceName: 'Windows' })
    assert.equal(owner.status, 200)
    const ownerUser = await user(owner.cookie)
    const ownerMember = { memberId: ownerUser.memberId, name: ownerUser.name }
    assert.deepEqual((await list(owner.cookie, '?members=1')).body, { events: [], members: [ownerMember], sharedEditing: true })
    async function approveFriend(deviceName, purpose) {
      const link = await call('/api/invite', { target: 'friend', name: 'Friend', purpose }, owner.cookie)
      assert.equal(link.status, 200)
      const pending = await call('/api/request', { invite: link.body.invite, deviceName })
      assert.equal(pending.status, 200)
      const { id } = (await call('/api/access', undefined, owner.cookie)).body.requests[0]
      const approval = await call('/api/decide', { id, approve: true, code: pending.body.code }, owner.cookie)
      assert.equal(approval.status, 200)
      const claimed = await call('/api/claim', { pending: pending.body.pending }, pending.cookie)
      assert.equal(claimed.status, 200)
      return claimed.cookie
    }

    const phone = await approveFriend('Phone', 'join')
    const tablet = await approveFriend('Tablet', 'device')
    const friend = await user(phone)
    assert.equal((await user(tablet)).memberId, friend.memberId)
    const pair = [ownerMember, { memberId: friend.memberId, name: 'Friend' }]
    assert.deepEqual((await list(phone, '?members=1')).body, { events: [], members: pair, sharedEditing: true })
    assert.deepEqual((await list(owner.cookie)).body, { events: [] })
    assert.equal((await call('/api/invite', { target: 'friend' }, phone)).status, 403)
    assert.equal((await call('/api/remove-friend', {}, phone)).status, 403)
    assert.match((await call('/sync/editor.mjs')).type, /^text\/javascript/)
    assert.match((await call('/sync/editor.css')).type, /^text\/css/)

    const pcStream = await openStream(call, owner.cookie, ownerUser.memberId)
    let phoneStream = await openStream(call, phone, friend.memberId)
    const tabletStream = await openStream(call, tablet, friend.memberId)
    const online = [pcStream, phoneStream, tabletStream]
    const frames = (...counts) => expectEvents(system.notifyDevices, online, counts)

    const sameContent = { date: '2027-01-01', title: 'Independent dinner' }
    const firstMissing = await save(owner.cookie, sameContent)
    assert.equal(firstMissing.status, 400)
    assert.deepEqual(await save(owner.cookie, sameContent), firstMissing)
    assert.deepEqual((await list(owner.cookie)).body, { events: [] })
    await frames(0, 0, 0)

    const firstCreate = await save(owner.cookie, { ...sameContent, requestId: randomUUID() })
    const secondCreate = await save(owner.cookie, { ...sameContent, requestId: randomUUID() })
    assert.equal(firstCreate.status, 200)
    assert.equal(secondCreate.status, 200)
    assert.notEqual(firstCreate.body.event.id, secondCreate.body.event.id)
    const independent = [firstCreate.body.event, secondCreate.body.event]
    assert.deepEqual((await list(phone)).body.events, independent)
    await frames(2, 2, 2)

    const { id, version } = independent[0]
    assert.deepEqual(await save(owner.cookie, { id, version, title: 'Missing update ID' }), firstMissing)
    assert.deepEqual(await save(owner.cookie, { action: 'delete', id, version }), firstMissing)
    assert.deepEqual((await list(phone)).body.events, independent)
    await frames(0, 0, 0)
    for (const { id, version } of independent) {
      assert.equal((await save(owner.cookie, { action: 'delete', id, version, requestId: randomUUID() })).status, 200)
    }
    await frames(2, 2, 2)

    const privateInput = { title: 'Owner private', date: '2027-01-01', visibility: 'private', requestId: randomUUID() }
    const ownerPrivate = await save(owner.cookie, privateInput)
    assert.equal(ownerPrivate.status, 200)
    await frames(1, 0, 0)

    const otherPrivate = await save(phone, { ...privateInput, title: 'Friend private' })
    assert.equal(otherPrivate.status, 200)
    assert.deepEqual((await list(phone)).body.events, [otherPrivate.body.event])
    const absent = await detail(phone, randomUUID())
    assert.equal(absent.status, 404)
    assert.deepEqual(await detail(phone, ownerPrivate.body.event.id), absent)
    await frames(0, 1, 1)

    const create = {
      action: 'save', date: '2027-01-01', title: 'Dinner', start: '19:00',
      authorId: friend.memberId, updatedBy: friend.memberId, requestId: randomUUID(),
    }
    const reordered = Object.fromEntries(Object.entries(create).reverse())
    const [created, duplicate] = await Promise.all([save(owner.cookie, create), save(owner.cookie, reordered)])
    assert.equal(created.status, 200)
    assert.deepEqual(duplicate, created)
    const event = created.body.event
    assert.equal(event.authorId, ownerUser.memberId)
    assert.equal(event.updatedBy, ownerUser.memberId)
    assert.equal(event.version, 1)
    assert.deepEqual((await list(owner.cookie)).body.events, [ownerPrivate.body.event, event])
    await frames(1, 1, 1)

    phoneStream.response.destroy()
    const change = {
      id: event.id, version: event.version, title: 'Late dinner', start: '20:00', done: true,
      requestId: randomUUID(), authorId: friend.memberId, updatedBy: ownerUser.memberId,
    }
    const changed = await save(tablet, change)
    assert.equal(changed.status, 200)
    assert.deepEqual(changed.body.event, {
      ...event, title: 'Late dinner', start: '20:00', done: true, version: 2, updatedBy: friend.memberId,
    })
    await expectEvents(system.notifyDevices, [pcStream, tabletStream], [1, 1])
    assert.deepEqual(await detail(owner.cookie, event.id), changed)

    phoneStream = await openStream(call, phone, friend.memberId)
    online[1] = phoneStream
    assert.deepEqual((await list(phone, '?members=1')).body, {
      events: [otherPrivate.body.event, changed.body.event], members: pair, sharedEditing: true,
    })
    assert.deepEqual(await save(phone, change), changed)
    assert.equal((await save(phone, { ...change, title: 'Changed retry' })).status, 409)
    assert.equal((await save(owner.cookie, { ...change, start: '21:00', requestId: randomUUID() })).status, 409)
    assert.equal((await save(phone, { ...change, requestId: 'not-a-uuid' })).status, 400)
    assert.deepEqual(await detail(phone, event.id), changed)
    await frames(0, 0, 0)

    const hidden = await save(owner.cookie, {
      id: event.id, version: 2, visibility: 'private', title: 'Owner-only title', requestId: randomUUID(),
    })
    assert.equal(hidden.body.event.visibility, 'private')
    await frames(1, 1, 1)
    assert.deepEqual(await save(phone, change), absent)
    assert.deepEqual(await detail(phone, event.id), absent)
    assert.deepEqual((await list(phone)).body.events, [otherPrivate.body.event])
    assert.deepEqual(await save(owner.cookie, create), hidden)
    await frames(0, 0, 0)

    const sharedAgain = await save(owner.cookie, {
      id: event.id, version: 3, visibility: 'shared', requestId: randomUUID(),
    })
    assert.equal(sharedAgain.body.event.version, 4)
    await frames(1, 1, 1)
    const deletion = { action: 'delete', id: event.id, version: 4, requestId: randomUUID() }
    assert.equal((await save(tablet, { ...deletion, version: 3 })).status, 409)
    const deleted = await save(tablet, deletion)
    assert.equal(deleted.status, 200)
    assert.deepEqual(deleted.body, { deleted: true })
    await frames(1, 1, 1)
    assert.deepEqual(await save(phone, deletion), deleted)
    assert.deepEqual(await save(owner.cookie, { ...change, version: 4, requestId: randomUUID() }), absent)
    assert.deepEqual(await save(owner.cookie, create), absent)
    assert.deepEqual((await list(owner.cookie)).body.events, [ownerPrivate.body.event])
    await frames(0, 0, 0)

    assert.equal((await call('/api/remove-friend', {}, owner.cookie)).status, 200)
    assert.equal((await list(tablet, '?members=1')).status, 401)
    assert.deepEqual((await list(owner.cookie, '?members=1')).body.members, [ownerMember])
  })

test('request ledger rolls back failed mutations and survives SQLite reopen', t => {
  const dir = mkdtempSync(join(tmpdir(), 'dualcal-sync-'))
  const file = join(dir, 'calendar.sqlite')
  const actor = { memberId: randomUUID(), role: 'owner' }
  const input = { date: '2027-01-01', title: 'Retry dinner', requestId: randomUUID() }
  let db = new DatabaseSync(file)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const fault = `CREATE TRIGGER reject_request BEFORE INSERT ON event_requests
    BEGIN SELECT RAISE(ABORT, 'fixture request ledger failed'); END;`
  let events = new Events(db)
  db.exec(fault)
  assert.throws(() => events.mutate(actor, input), /fixture request ledger failed/)
  assert.deepEqual(events.list(actor), [])
  db.exec('DROP TRIGGER reject_request')
  const { body } = events.mutate(actor, input)
  db.close()

  db = new DatabaseSync(file)
  events = new Events(db)
  assert.deepEqual(events.mutate(actor, input), { body })
  assert.deepEqual(events.list(actor), [body.event])
  const removal = { action: 'delete', id: body.event.id, version: 1, requestId: randomUUID() }
  db.exec(fault)
  assert.throws(() => events.mutate(actor, removal), /fixture request ledger failed/)
  assert.deepEqual(events.list(actor), [body.event])
  db.exec('DROP TRIGGER reject_request')
  assert.deepEqual(events.mutate(actor, removal).body, { deleted: true })
  db.close()

  db = new DatabaseSync(file)
  events = new Events(db)
  assert.deepEqual(events.mutate(actor, removal), { body: { deleted: true } })
  assert.throws(() => events.mutate(actor, input), { status: 404 })
  assert.deepEqual(events.list(actor), [])
})
