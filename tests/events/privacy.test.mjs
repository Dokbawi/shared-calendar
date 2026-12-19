import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { calendarServer } from '../../server/access/http.mjs'
import { Access } from '../../server/access/store.mjs'
import { Events } from '../../server/events/store.mjs'

function localTls() {
  const dir = mkdtempSync(join(tmpdir(), 'dualcal-events-'))
  try {
    execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-x509', '-nodes', '-days', '1',
      '-subj', '/CN=localhost', '-addext', 'subjectAltName=IP:127.0.0.1',
      '-keyout', 'test.key', '-out', 'test.pem'], { cwd: dir, stdio: 'pipe' })
    return { cert: readFileSync(join(dir, 'test.pem')), key: readFileSync(join(dir, 'test.key')) }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test('HTTPS events default to shared on create, preserve private events and check edit versions', async t => {
  const origin = 'https://127.0.0.1'
  const db = new DatabaseSync(':memory:')
  const tls = localTls()
  const events = new Events(db)
  const event = { date: '2028-02-29', title: '  내 일정  ', notes: '한 줄\n두 줄' }
  const imported = { ...event, sourceKey: 'a'.repeat(64) }
  assert.equal(events.importPrivate(imported), true)
  assert.equal(events.importPrivate({ ...imported, sourceKey: imported.sourceKey.toUpperCase() }), false)
  const stored = db.prepare('SELECT id FROM events WHERE source_key = ?').get(imported.sourceKey)
  const importedPath = '/api/events/' + stored.id
  const server = calendarServer({ db, tls, origin })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    db.close()
  })

  function call(path, body, cookie = '', headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request(origin + ':' + server.address().port + path, {
        ca: tls.cert,
        method: body === undefined ? 'GET' : 'POST',
        headers: { Host: '127.0.0.1', Origin: origin, Cookie: cookie,
          'Content-Type': 'application/json', ...headers },
      }, async res => {
        if (path === '/api/stream' && res.statusCode === 200) {
          resolve(res)
          return
        }
        try {
          res.setEncoding('utf8')
          let payload = ''
          for await (const chunk of res) payload += chunk
          resolve({
            status: res.statusCode,
            body: JSON.parse(payload),
            cookie: res.headers['set-cookie']?.[0].split(';')[0],
            cache: res.headers['cache-control'],
          })
        } catch (error) {
          reject(error)
        }
      })
      req.on('error', reject)
      req.end(body === undefined ? undefined : JSON.stringify(body))
    })
  }

  const edit = (cookie, body, headers) => call('/api/events', { requestId: randomUUID(), ...body }, cookie, headers)
  const detail = (cookie, id) => call('/api/events/' + id, undefined, cookie)
  const list = cookie => call('/api/events', undefined, cookie)
  async function connectFriend(ownerCookie, purpose, deviceName) {
    const link = await call('/api/invite', { target: 'friend', purpose, name: '다온' }, ownerCookie)
    assert.equal(link.status, 200)
    const pending = await call('/api/request', { invite: link.body.invite, deviceName })
    assert.equal(pending.status, 200)
    const management = await call('/api/access', undefined, ownerCookie)
    const id = management.body.requests[0].id
    const approve = await call('/api/decide', { id, approve: true, code: pending.body.code }, ownerCookie)
    assert.equal(approve.status, 200)
    const connected = await call('/api/claim', { pending: pending.body.pending }, pending.cookie)
    assert.equal(connected.status, 200)
    return connected.cookie
  }

  assert.equal((await list()).status, 401)
  assert.equal((await call(importedPath)).status, 401)
  assert.equal((await edit('', { id: stored.id, visibility: 'shared' })).status, 401)
  assert.equal((await edit('', { action: 'delete', id: stored.id, version: 1 })).status, 401)

  const { invite, recovery } = new Access(db).setup('하늘')
  const owner = (await call('/api/request', { invite, deviceName: 'PC' })).cookie
  const ownerId = (await call('/api/me', undefined, owner)).body.user.memberId
  const phone = await connectFriend(owner, 'join', '폰')
  const friend = (await call('/api/me', undefined, phone)).body.user
  const friendStream = await call('/api/stream', undefined, phone)
  friendStream.setEncoding('utf8')
  let frames = ''
  const marker = new Promise(resolve => {
    friendStream.on('data', frame => {
      frames += frame
      if (frames.includes('event: devices')) resolve()
    })
  })

  const ownerList = await list(owner)
  assert.equal((await call('/api/events?members=1', undefined, owner)).body.sharedEditing, true)
  assert.equal(ownerList.cache, 'no-store')
  assert.deepEqual(ownerList.body.events, [{
    id: stored.id, ...event, visibility: 'private', version: 1, done: false, start: null, end: null,
    authorId: ownerId, updatedBy: ownerId,
  }])
  assert.deepEqual((await list(phone)).body, { events: [] })
  const absent = await detail(phone, '00000000-0000-0000-0000-000000000001')
  assert.equal(absent.status, 404)
  assert.deepEqual(await call(importedPath, undefined, phone), absent)
  assert.deepEqual(await edit(phone, { id: stored.id, version: 1, title: '숨김', visibility: 'shared' }), absent)
  assert.deepEqual(await edit(phone, { id: stored.id, version: 'invalid', visibility: null }), absent)
  assert.deepEqual(await edit(phone, { action: 'delete', id: stored.id }), absent)

  const friendPrivate = (await edit(phone, { ...event, visibility: 'private', authorId: ownerId, memberId: ownerId,
    sourceKey: imported.sourceKey, updatedBy: ownerId, version: 99 })).body.event
  assert.equal(friendPrivate.visibility, 'private')
  assert.equal(friendPrivate.authorId, friend.memberId)
  assert.equal(friendPrivate.updatedBy, friend.memberId)
  assert.equal(friendPrivate.version, 1)
  assert.deepEqual(await detail(owner, friendPrivate.id), absent)
  assert.deepEqual(await edit(owner, { id: friendPrivate.id, version: 1, visibility: 'shared' }), absent)
  const friendPrivateEdit = (await edit(phone, { id: friendPrivate.id, version: 1, title: '개인 일정 편집' })).body.event
  assert.deepEqual(friendPrivateEdit, { ...friendPrivate, title: '개인 일정 편집', version: 2 })
  assert.deepEqual(await detail(owner, friendPrivate.id), absent)
  assert.deepEqual((await list(owner)).body.events, ownerList.body.events)

  const importedEdit = (await edit(owner, { id: stored.id, version: 1, title: '원본 일정 편집' })).body.event
  assert.equal(importedEdit.version, 2)
  assert.equal(importedEdit.visibility, 'private')
  assert.deepEqual(await call(importedPath, undefined, phone), absent)
  assert.deepEqual((await list(phone)).body.events, [friendPrivateEdit])
  assert.equal(events.importPrivate(imported), false)
  assert.equal((await detail(owner, stored.id)).body.event.title, '원본 일정 편집')
  assert.equal((await edit(owner, { ...event, id: 'fake-id' })).status, 404)
  assert.equal((await edit(owner, { ...event, date: '2026-02-29' })).status, 400)
  assert.equal((await edit(owner, { ...event, start: '19:00', end: '18:59' })).status, 400)
  assert.equal((await edit(owner, { ...event, start: '24:00' })).status, 400)
  assert.equal((await edit(owner, { ...event, notes: 42 })).status, 400)
  assert.equal((await edit(owner, { ...event, notes: 'x'.repeat(8200) })).status, 413)
  assert.equal((await edit(owner, event, { Origin: 'https://example.org' })).status, 403)

  const shared = (await edit(owner, { id: stored.id, version: 2, visibility: 'shared' })).body.event
  assert.deepEqual((await detail(phone, stored.id)).body.event, shared)
  assert.equal(shared.authorId, ownerId)
  const competed = await Promise.all(['19:00', '20:00'].map(start =>
    edit(phone, { id: shared.id, version: shared.version, start, done: true,
      authorId: friend.memberId, updatedBy: ownerId })))
  assert.deepEqual(competed.map(result => result.status).sort(), [200, 409])
  const updated = competed.find(result => result.status === 200).body.event
  assert.equal(updated.authorId, ownerId)
  assert.equal(updated.updatedBy, friend.memberId)
  assert.equal(updated.done, true)
  assert.equal(updated.visibility, 'shared')
  assert.deepEqual((await detail(owner, shared.id)).body.event, updated)
  assert.equal((await edit(phone, { id: shared.id, version: updated.version, visibility: 'private' })).status, 403)
  assert.equal((await edit(phone, { action: 'delete', id: shared.id, version: shared.version })).status, 409)
  const madePrivate = (await edit(owner, { id: shared.id, version: updated.version, visibility: 'private' })).body.event
  assert.deepEqual(await detail(phone, shared.id), absent)
  assert.deepEqual((await list(phone)).body.events, [friendPrivateEdit])
  assert.equal((await edit(owner, { action: 'delete', id: shared.id, version: madePrivate.version })).status, 200)
  assert.deepEqual(await edit(owner, { id: shared.id, version: madePrivate.version, title: '복원 시도' }), absent)
  assert.equal(events.importPrivate(imported), false)
  assert.deepEqual((await list(owner)).body.events, [])

  const friendShared = (await edit(phone, event)).body.event
  const ownerShared = (await edit(owner, event)).body.event
  assert.equal(friendShared.visibility, 'shared')
  assert.equal(ownerShared.visibility, 'shared')
  assert.deepEqual((await detail(owner, friendShared.id)).body.event, friendShared)
  assert.deepEqual((await detail(phone, ownerShared.id)).body.event, ownerShared)
  assert.deepEqual((await list(owner)).body.events, [friendShared, ownerShared])
  assert.deepEqual((await list(phone)).body.events, [friendPrivateEdit, friendShared, ownerShared])
  const setting = (cookie, sharedEditing) => call('/api/shared-editing', { sharedEditing }, cookie)
  assert.equal((await setting('', false)).status, 401)
  assert.equal((await setting(phone, false)).status, 403)
  assert.equal((await setting(owner, 'false')).status, 400)
  assert.deepEqual((await setting(owner, false)).body, { sharedEditing: false })
  assert.deepEqual((await setting(owner, false)).body, { sharedEditing: false })
  assert.equal(new Events(db).sharedEditing, false)
  assert.equal((await call('/api/events?members=1', undefined, phone)).body.sharedEditing, false)
  const deniedEdit = { requestId: randomUUID(), id: ownerShared.id, version: 1, done: true }
  assert.equal((await edit(phone, deniedEdit)).status, 403)
  assert.equal((await edit(phone, { id: ownerShared.id, version: 1, title: '수정 불가' })).status, 403)
  assert.equal((await edit(owner, { action: 'delete', id: friendShared.id, version: 1 })).status, 403)
  assert.deepEqual((await detail(phone, ownerShared.id)).body.event, ownerShared)
  const revisedFriend = (await edit(phone, { id: friendShared.id, version: 1, done: true })).body.event
  assert.equal(revisedFriend.done, true)
  assert.deepEqual((await setting(owner, true)).body, { sharedEditing: true })
  assert.equal((await edit(phone, deniedEdit)).body.event.done, true)
  assert.equal((await edit(owner, { action: 'delete', id: friendShared.id, version: revisedFriend.version })).status, 200)
  assert.deepEqual(await detail(phone, friendShared.id), absent)
  assert.equal((await edit(owner, { action: 'delete', id: ownerShared.id, version: 2 })).status, 200)

  assert.equal(server.notifyDevices(friend.memberId), 1)
  await marker
  // Two visible private changes, three shared edits including withdrawal,
  // two shared creations, two preference changes, two completions and two deletions.
  assert.deepEqual(frames.match(/^event: .+$/gm), [
    'event: ready', ...Array(13).fill('event: events'), 'event: devices',
  ])
  const closed = once(friendStream, 'end')
  await call('/api/revoke', { id: friend.id }, owner)
  await closed
  assert.equal((await list(phone)).status, 401)
  const otherPhone = await connectFriend(owner, 'device', '새 폰')
  assert.deepEqual((await list(otherPhone)).body.events, [friendPrivateEdit])

  const ownerPrivate = (await edit(owner, { ...event, visibility: 'private' })).body.event
  const recovered = await call('/api/recover', { recovery, deviceName: '새 PC' })
  assert.equal(recovered.status, 200)
  assert.equal((await list(owner)).status, 401)
  assert.deepEqual((await list(recovered.cookie)).body.events, [ownerPrivate])
  assert.deepEqual(await detail(otherPhone, ownerPrivate.id), absent)

  await call('/api/remove-friend', {}, recovered.cookie)
  assert.equal((await list(otherPhone)).status, 401)
  const replacement = await connectFriend(recovered.cookie, 'join', '교체 폰')
  assert.deepEqual((await list(replacement)).body.events, [])
  assert.deepEqual(await detail(replacement, friendPrivate.id), absent)
})
