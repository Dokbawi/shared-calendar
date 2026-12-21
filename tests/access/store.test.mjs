import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { Access } from '../../server/access/store.mjs'

const MINUTE = 60_000
const DAY = 24 * 60 * MINUTE

function initialized(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  return registerOwner(db)
}

function registerOwner(db) {
  const access = new Access(db)
  const initial = access.setup('소유자')
  const { session } = access.request(initial.invite, '소유자 PC')
  return { access, db, initial, session, owner: access.user(session) }
}

function inviteAndRequest(access, owner, target, purpose, name, device) {
  const { invite, id, expires } = access.invite(owner, { target, purpose, name })
  const issued = access.info(owner).invites.find(item => item.id === id)
  assert.equal(issued.target, target)
  assert.equal(issued.purpose, purpose)
  assert.equal(issued.expires, expires)
  const request = access.request(invite, device)
  const received = access.info(owner).requests.find(item => item.id === id)
  assert.equal(received.target, target)
  assert.equal(received.purpose, purpose)
  assert.equal(received.deviceName, device)
  return { invite, ...request, id }
}

function approveAndClaim(access, owner, request) {
  access.decide(owner, request.id, true, request.code)
  return access.claim(request.pending).session
}

test('private setup establishes exactly one owner and uses independent hashed credentials', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const access = new Access(db)
  assert.equal(access.user(undefined), null)
  assert.throws(() => access.request('A'.repeat(43), '제삼자'), { status: 410 })
  assert.throws(() => access.info(null), { status: 403 })
  assert.throws(() => access.setup(' '), { status: 400 })

  const { invite, recovery } = access.setup(' 소유자 ')
  assert.throws(() => access.setup('제삼자'), { status: 409 })
  assert.throws(() => access.request(invite, ''), { status: 400 })
  const { session } = access.request(invite, 'PC')
  const owner = access.user(session)
  assert.deepEqual(owner, { id: owner.id, memberId: owner.memberId, role: 'owner', name: '소유자' })
  assert.throws(() => access.request(invite, '제삼자'), { status: 410 })
  assert.equal(access.user(recovery), null)
  const stored = db.prepare('SELECT session_hash, recovery_hash FROM access_devices, access_members').get()
  assert.match(stored.session_hash, /^[0-9a-f]{64}$/)
  assert.match(stored.recovery_hash, /^[0-9a-f]{64}$/)
  assert.notEqual(stored.session_hash, session)
  assert.notEqual(stored.recovery_hash, recovery)
})

test('pending approval binds one token to one device, and existing people can add devices', t => {
  const { access, owner, db } = initialized(t)
  const { invite } = access.invite(owner, { target: 'friend', purpose: 'join', name: '친구' })
  assert.match(db.prepare('SELECT invite_hash FROM access_invites').get().invite_hash, /^[a-f0-9]{64}$/)
  const request = access.request(invite, '친구 휴대폰')
  const { id } = access.info(owner).requests[0]
  const consumed = db.prepare('SELECT invite_hash, pending_hash FROM access_invites').get()
  assert.equal(consumed.invite_hash, null)
  assert.match(consumed.pending_hash, /^[a-f0-9]{64}$/)
  assert.match(request.code, /^\d{6}$/)
  assert.deepEqual(access.claim(request.pending), { waiting: true })
  assert.equal(access.user(request.pending), null)
  assert.throws(() => access.claim(request.code), { status: 410 })
  assert.throws(() => access.request(invite, '제삼자'), { status: 410 })
  const phoneSession = approveAndClaim(access, owner, { ...request, id })
  const friend = access.user(phoneSession)
  assert.equal(friend.role, 'friend')
  assert.equal(friend.name, '친구')
  assert.throws(() => access.claim(request.pending), { status: 410 })
  assert.throws(() => access.info(friend), { status: 403 })
  assert.throws(() => access.invite(friend, { target: 'owner', purpose: 'device' }), { status: 403 })
  assert.throws(() => access.invite(owner, { target: 'friend', purpose: 'join', name: '제삼자' }), { status: 409 })

  const pc = inviteAndRequest(access, owner, 'friend', 'device', undefined, '친구 PC')
  const pcSession = approveAndClaim(access, owner, pc)
  const friendPc = access.user(pcSession)
  assert.equal(friendPc.memberId, friend.memberId)
  assert.notEqual(friendPc.id, friend.id)
  assert.notEqual(pcSession, phoneSession)
  const ownerPhone = inviteAndRequest(access, owner, 'owner', 'device', undefined, '소유자 휴대폰')
  const secondOwner = access.user(approveAndClaim(access, owner, ownerPhone))
  assert.equal(secondOwner.memberId, owner.memberId)
  assert.notEqual(secondOwner.id, owner.id)
  assert.equal(access.info(secondOwner).devices.length, 4)
})

test('invite purpose is required and agrees with the target and membership', t => {
  const { access, owner } = initialized(t)
  assert.throws(() => access.invite(owner, { target: 'owner' }), { status: 400 })
  assert.throws(() => access.invite(owner, { target: 'owner', purpose: 'other' }), { status: 400 })
  assert.throws(() => access.invite(owner, { target: 'owner', purpose: 'join' }), { status: 400 })
  assert.throws(() => access.invite(owner, { target: 'anyone', purpose: 'device' }), { status: 400 })
  assert.throws(() => access.invite(owner, { target: 'friend', purpose: 'join' }), { status: 400 })
  assert.throws(() => access.invite(owner, { target: 'friend', purpose: 'device', name: '친구' }), { status: 409 })
  assert.deepEqual(access.info(owner).invites, [])

  const signingUp = inviteAndRequest(access, owner, 'friend', 'join', '친구', '첫 휴대폰')
  const friend = access.user(approveAndClaim(access, owner, signingUp))
  access.revoke(owner, friend.id)
  assert.throws(() => access.invite(owner, { target: 'friend', purpose: 'join', name: '친구' }), { status: 409 })
  assert.throws(() => access.invite(owner, { target: 'friend', purpose: 'device', name: '다른 이름' }), { status: 409 })

  const reconnecting = inviteAndRequest(access, owner, 'friend', 'device', '친구', '새 PC')
  assert.equal(access.user(approveAndClaim(access, owner, reconnecting)).memberId, friend.memberId)
})

test('only the owner can extend an existing friend device invite to one hour', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { access, owner } = initialized(t)
  const extraDevice = { target: 'friend', purpose: 'device' }
  const hour = { ...extraDevice, durationMinutes: 60 }
  const join = { target: 'friend', purpose: 'join', name: '친구' }
  assert.throws(() => access.invite(owner, { ...join, durationMinutes: 60 }), { status: 400 })
  assert.throws(() => access.invite(owner, { target: 'owner', purpose: 'device', durationMinutes: 60 }), { status: 400 })
  assert.throws(() => access.invite(owner, hour), { status: 409 })
  const initial = access.invite(owner, join)
  assert.equal(initial.expires, now + 10 * MINUTE)
  const firstDevice = access.request(initial.invite, '휴대폰')
  const friend = access.user(approveAndClaim(access, owner, { ...firstDevice, id: initial.id }))
  assert.throws(() => access.invite(friend, hour), { status: 403 })

  const byDefault = access.invite(owner, extraDevice)
  assert.equal(byDefault.expires, now + 10 * MINUTE)
  for (const durationMinutes of [null, '60', 0, 90, 3600]) {
    assert.throws(() => access.invite(owner, { ...extraDevice, durationMinutes }), { status: 400 })
  }
  assert.equal(access.info(owner).invites[0].id, byDefault.id)

  const extended = access.invite(owner, hour)
  assert.equal(extended.expires, now + 60 * MINUTE)
  assert.throws(() => access.request(byDefault.invite, '교체된 초대'), { status: 410 })
  now += 11 * MINUTE
  const pending = access.request(extended.invite, '새 휴대폰')
  assert.equal(pending.expires, extended.expires)
  assert.throws(() => access.request(extended.invite, '재사용'), { status: 410 })
  assert.deepEqual(access.claim(pending.pending), { waiting: true })
  now = extended.expires - 1
  assert.equal(access.user(approveAndClaim(access, owner, { ...pending, id: extended.id })).memberId, friend.memberId)

  const expiring = access.invite(owner, hour)
  now = expiring.expires
  assert.throws(() => access.request(expiring.invite, '만료된 링크'), { status: 410 })
  const deadline = access.invite(owner, hour)
  const awaitingApproval = access.request(deadline.invite, '만료될 요청')
  now = deadline.expires
  assert.throws(() => access.decide(owner, deadline.id, true, awaitingApproval.code), { status: 410 })
  assert.throws(() => access.claim(awaitingApproval.pending), { status: 410 })
})

const quick = { target: 'friend', purpose: 'device', quick: true }

test('one persistent invitation connects several devices to the existing friend and requires explicit replacement', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { access, owner, db } = initialized(t)
  assert.throws(() => access.invite(owner, quick), { status: 409 })
  const join = inviteAndRequest(access, owner, 'friend', 'join', '친구', '사무실 PC')
  const friend = access.user(approveAndClaim(access, owner, join))

  for (const options of [
    { ...quick, quick: null },
    { ...quick, durationMinutes: 60 },
    { ...quick, purpose: 'join' },
    { ...quick, target: 'owner' },
    { ...quick, replaceQuickId: 1 },
  ]) assert.throws(() => access.invite(owner, options), { status: 400 })
  assert.throws(() => access.invite(friend, quick), { status: 403 })
  const legacy = { target: 'friend', purpose: 'device', durationMinutes: 60, quickDevice: 'iphone' }
  assert.throws(() => access.invite(owner, legacy), { status: 409, message: /업데이트/ })

  const issued = access.invite(owner, quick)
  assert.match(issued.pin, /^\d{6}$/)
  assert.equal(issued.expires, undefined)
  assert.throws(() => access.invite(owner, quick), { status: 409 })
  assert.throws(() => access.invite(owner, { ...quick, replaceQuickId: 'stale' }), { status: 409 })
  const ordinary = access.invite(owner, { target: 'friend', purpose: 'device' })
  assert.deepEqual(access.info(owner).quickInvite, { id: issued.id, name: friend.name })
  assert.deepEqual(access.info(owner).invites.map(row => row.id), [ordinary.id])
  const row = db.prepare('SELECT * FROM access_friend_invite').get()
  assert.ok(!Object.values(row).includes(issued.pin))
  assert.ok(!Object.values(row).includes(issued.invite))
  assert.throws(() => access.request(issued.invite, '번호 없음'), { status: 400 })
  assert.throws(() => access.request(issued.invite, '번호 형식', 123456), { status: 400 })
  assert.equal(db.prepare('SELECT attempts FROM access_friend_invite').get().attempts, 0)

  const pending = access.request(ordinary.invite, '일반 요청', issued.pin)
  assert.deepEqual(access.claim(pending.pending), { waiting: true })
  assert.equal(access.info(owner).requests.length, 1)
  const phone = access.user(access.request(issued.invite, '내 아이폰', issued.pin).session)
  now += 80 * MINUTE
  const restarted = new Access(db)
  const home = restarted.user(restarted.request(issued.invite, '집 PC', issued.pin).session)
  assert.equal(phone.memberId, friend.memberId)
  assert.equal(home.memberId, friend.memberId)
  assert.equal(home.role, 'friend')
  assert.notEqual(phone.id, home.id)

  const replacement = restarted.invite(owner, { ...quick, replaceQuickId: issued.id })
  assert.throws(() => restarted.invite(owner, { ...quick, replaceQuickId: issued.id }), { status: 409 })
  assert.throws(() => restarted.request(issued.invite, '교체된 초대', issued.pin), { status: 410 })
  restarted.cancel(owner, replacement.id)
  assert.throws(() => restarted.request(replacement.invite, '해제', replacement.pin), { status: 410 })
  for (const device of [friend, phone, home]) assert.deepEqual(restarted.device(device.id), device)
  restarted.revoke(owner, home.id)
  assert.equal(restarted.device(home.id), null)
  assert.deepEqual(restarted.device(phone.id), phone)
})

test('five cumulative wrong PINs disable the invitation across reopen and a failed insert rolls back', t => {
  const { access, owner, db } = initialized(t)
  const join = inviteAndRequest(access, owner, 'friend', 'join', '친구', '사무실')
  const friend = access.user(approveAndClaim(access, owner, join))
  const issued = access.invite(owner, quick)
  const wrongPin = issued.pin === '000000' ? '000001' : '000000'
  for (let n = 1; n <= 4; n++) {
    assert.throws(() => access.request(issued.invite, '아이폰', wrongPin), { status: 400 })
    assert.equal(db.prepare('SELECT attempts FROM access_friend_invite').get().attempts, n)
  }
  const reopened = new Access(db)
  db.exec("CREATE TRIGGER fail_quick_device BEFORE INSERT ON access_devices BEGIN SELECT RAISE(ABORT, 'quick device failure'); END")
  assert.throws(() => reopened.request(issued.invite, '집 PC', issued.pin), /quick device failure/)
  assert.equal(reopened.info(owner).quickInvite.id, issued.id)
  db.exec('DROP TRIGGER fail_quick_device')
  assert.equal(reopened.user(reopened.request(issued.invite, '다시 시도', issued.pin).session).memberId, friend.memberId)
  assert.throws(() => reopened.request(issued.invite, '마지막 시도', wrongPin), { status: 410, inviteRemoved: true })
  assert.throws(() => reopened.request(issued.invite, '취소 후', issued.pin), { status: 410 })
  assert.equal(reopened.info(owner).quickInvite, null)
  assert.ok(reopened.device(friend.id))
  const fresh = reopened.invite(owner, quick)
  assert.equal(reopened.user(reopened.request(fresh.invite, '새 초대', fresh.pin).session).memberId, friend.memberId)
})

test('persistent invitations are invalidated by friend removal, owner recovery, or reset', t => {
  const { access, owner, initial } = initialized(t)
  const registerFriend = () => approveAndClaim(access, owner, inviteAndRequest(access, owner, 'friend', 'join', '친구', '사무실'))
  const oldFriend = access.user(registerFriend())
  const removed = access.invite(owner, quick)
  access.removeFriend(owner)
  const newFriend = access.user(registerFriend())
  assert.notEqual(oldFriend.memberId, newFriend.memberId)
  assert.equal(access.device(oldFriend.id), null)
  assert.throws(() => access.request(removed.invite, '이전 친구', removed.pin), { status: 410 })
  const beforeRecovery = access.invite(owner, quick)
  const recovered = access.recover(initial.recovery, '새 소유자 PC')
  assert.throws(() => access.request(beforeRecovery.invite, '복구 전', beforeRecovery.pin), { status: 410 })
  const beforeReset = access.invite(access.user(recovered.session), quick)
  access.invalidateAll()
  assert.throws(() => access.request(beforeReset.invite, '복원 전', beforeReset.pin), { status: 410 })
})

test('a live friend device can manage only its existing member’s single quick invite', t => {
  const { access, owner } = initialized(t)
  const join = inviteAndRequest(access, owner, 'friend', 'join', '친구', '사무실 PC')
  const friend = access.user(approveAndClaim(access, owner, join))
  const create = { action: 'create' }
  assert.throws(() => access.friendInvite(owner, create), { status: 403 })
  assert.throws(() => access.friendInviteInfo(owner), { status: 403 })
  for (const options of [
    null, { action: 'replace' }, { action: 'revoke' }, { ...create, target: 'owner' },
    { ...create, purpose: 'join' }, { ...create, memberId: owner.memberId },
  ]) assert.throws(() => access.friendInvite(friend, options), { status: 400 })

  assert.deepEqual(access.friendInviteInfo(friend), { quickInvite: null })
  const ordinary = access.invite(owner, { target: 'owner', purpose: 'device' })
  const issued = access.friendInvite(friend, create)
  assert.deepEqual(Object.keys(issued).sort(), ['id', 'invite', 'pin'])
  assert.deepEqual(access.friendInviteInfo(friend), { quickInvite: { id: issued.id } })
  assert.deepEqual(access.info(owner).invites.map(row => row.id), [ordinary.id])
  assert.throws(() => access.friendInvite(friend, create), { status: 409 })
  assert.throws(() => access.invite(owner, quick), { status: 409 })
  assert.throws(() => access.cancel(friend, issued.id), { status: 403 })
  const phone = access.user(access.request(issued.invite, '친구 휴대폰', issued.pin).session)
  assert.equal(phone.memberId, friend.memberId)
  assert.equal(phone.role, 'friend')
  access.cancel(owner, issued.id)
  const ownerIssued = access.invite(owner, quick)
  assert.deepEqual(access.friendInviteInfo(friend), { quickInvite: { id: ownerIssued.id } })
  assert.throws(() => access.friendInvite(phone, create), { status: 409 })
  const replace = { action: 'replace', id: ownerIssued.id }
  const revoke = { action: 'revoke', id: ownerIssued.id }
  for (const options of [replace, revoke]) {
    assert.throws(() => access.friendInvite(owner, options), { status: 403 })
    assert.throws(() => access.friendInvite(friend, { ...options, target: 'owner' }), { status: 400 })
    assert.throws(() => access.friendInvite(phone, { ...options, id: ordinary.id }), { status: 409 })
  }
  const replaced = access.friendInvite(phone, replace)
  assert.deepEqual(access.friendInviteInfo(friend), { quickInvite: { id: replaced.id } })
  assert.deepEqual(access.info(owner).quickInvite, { id: replaced.id, name: friend.name })
  assert.throws(() => access.request(ownerIssued.invite, '이전 링크', ownerIssued.pin), { status: 410 })
  assert.throws(() => access.friendInvite(friend, replace), { status: 409 })
  assert.throws(() => access.friendInvite(friend, revoke), { status: 409 })
  assert.throws(() => access.revoke(friend, phone.id), { status: 403 })
  assert.deepEqual(access.friendInvite(friend, { ...revoke, id: replaced.id }), {})
  assert.deepEqual(access.friendInviteInfo(phone), { quickInvite: null })
  assert.deepEqual(access.info(owner).invites.map(row => row.id), [ordinary.id])
  assert.throws(() => access.request(replaced.invite, '해제된 링크', replaced.pin), { status: 410 })
  access.revoke(owner, friend.id)
  assert.throws(() => access.friendInviteInfo(friend), { status: 403 })
  assert.throws(() => access.friendInvite(friend, create), { status: 403 })
  assert.equal(access.device(phone.id).memberId, friend.memberId)
})

test('the prior temporary links expire during migration while all signed-in devices are preserved', t => {
  const { access, db, owner, session } = initialized(t)
  const friendSession = approveAndClaim(access, owner, inviteAndRequest(access, owner, 'friend', 'join', '친구', 'PC'))
  const friend = access.user(friendSession)
  db.exec('CREATE TABLE access_quick_invites (slot TEXT PRIMARY KEY, invite_hash TEXT, expires INTEGER)')
  for (const [slot, hash] of [['iphone','a'],['home','b']]) {
    db.prepare('INSERT INTO access_quick_invites VALUES (?, ?, ?)').run(slot, hash.repeat(64), Date.now()+3_600_000)
  }
  const migrated = new Access(db)
  assert.equal(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'access_quick_invites'").get(), undefined)
  assert.equal(migrated.info(owner).quickInvite, null)
  assert.deepEqual(migrated.user(session), owner)
  assert.deepEqual(migrated.user(friendSession), friend)
})

test('legacy invitations preserve the original target and purpose on reopen', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  let access = new Access(db)
  const { invite } = access.setup('소유자')
  const reopenLegacySchema = () => {
    db.exec('ALTER TABLE access_invites DROP COLUMN purpose')
    return new Access(db)
  }

  access = reopenLegacySchema()
  const owner = access.user(access.request(invite, '소유자 PC').session)
  const join = inviteAndRequest(access, owner, 'friend', 'join', '친구', '휴대폰')
  access = reopenLegacySchema()
  assert.equal(access.info(owner).requests[0].purpose, 'join')
  const friend = access.user(approveAndClaim(access, owner, join))

  const extra = inviteAndRequest(access, owner, 'friend', 'device', undefined, '추가 PC')
  access = reopenLegacySchema()
  assert.equal(access.info(owner).requests[0].purpose, 'device')
  assert.equal(access.user(approveAndClaim(access, owner, extra)).memberId, friend.memberId)
})

test('cancel, reissue, mismatch, rejection and exact deadlines invalidate access', t => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const { access, owner, session, initial } = initialized(t)
  const cancelled = access.invite(owner, { target: 'owner', purpose: 'device' })
  access.cancel(owner, access.info(owner).invites[0].id)
  assert.throws(() => access.request(cancelled.invite, '취소'), { status: 410 })

  const replaced = access.invite(owner, { target: 'owner', purpose: 'device' })
  const replacement = access.invite(owner, { target: 'owner', purpose: 'device' })
  assert.throws(() => access.request(replaced.invite, '재발급'), { status: 410 })
  now = replacement.expires - 1
  const pending = access.request(replacement.invite, '만료 직전')
  assert.equal(pending.expires, replacement.expires)
  const expiredId = access.info(owner).requests[0].id
  now = replacement.expires
  assert.throws(() => access.decide(owner, expiredId, true, pending.code), { status: 410 })
  assert.throws(() => access.claim(pending.pending), { status: 410 })

  const expired = access.invite(owner, { target: 'owner', purpose: 'device' })
  now += 10 * MINUTE
  assert.throws(() => access.request(expired.invite, '만료'), { status: 410 })

  const wrong = inviteAndRequest(access, owner, 'owner', 'device', undefined, '불일치')
  const different = wrong.code === '000000' ? '999999' : '000000'
  assert.throws(() => access.decide(owner, wrong.id, true, different), { status: 400 })
  assert.throws(() => access.claim(wrong.pending), { status: 410 })
  assert.throws(() => access.decide(owner, wrong.id, true, wrong.code), { status: 410 })

  const denied = inviteAndRequest(access, owner, 'owner', 'device', undefined, '거절 기기')
  access.decide(owner, denied.id, false)
  assert.throws(() => access.claim(denied.pending), { status: 410 })

  const unclaimed = inviteAndRequest(access, owner, 'owner', 'device', undefined, '기존 승인')
  access.decide(owner, unclaimed.id, true, unclaimed.code)
  access.invite(owner, { target: 'owner', purpose: 'device' })
  assert.throws(() => access.claim(unclaimed.pending), { status: 410 })

  now += 90 * DAY
  assert.equal(access.user(session), null)
  assert.throws(() => access.info(owner), { status: 403 })
  const recovered = access.recover(initial.recovery, '만료 후 소유자')
  assert.equal(access.user(recovered.session).memberId, owner.memberId)
})

test('revoke, logout and friend removal block stale devices and outstanding approval', t => {
  const { access, owner } = initialized(t)
  const phone = inviteAndRequest(access, owner, 'friend', 'join', '친구', '휴대폰')
  const lostSession = approveAndClaim(access, owner, phone)
  const lostDevice = access.user(lostSession)
  assert.throws(() => access.revoke(lostDevice, owner.id), { status: 403 })

  const desktop = inviteAndRequest(access, owner, 'friend', 'device', undefined, 'PC')
  const desktopSession = approveAndClaim(access, owner, desktop)
  const desktopUser = access.user(desktopSession)
  access.revoke(owner, lostDevice.id)
  assert.equal(access.user(lostSession), null)
  assert.ok(access.user(desktopSession))
  access.logout(desktopUser)
  assert.equal(access.user(desktopSession), null)
  assert.equal(access.info(owner).friendName, desktopUser.name)

  const active = inviteAndRequest(access, owner, 'friend', 'device', undefined, '새 PC')
  const activeSession = approveAndClaim(access, owner, active)
  const outstanding = inviteAndRequest(access, owner, 'friend', 'device', undefined, '새 휴대폰')
  access.decide(owner, outstanding.id, true, outstanding.code)
  access.removeFriend(owner)
  assert.equal(access.user(activeSession), null)
  assert.equal(access.info(owner).friendName, null)
  assert.throws(() => access.claim(outstanding.pending), { status: 410 })
  assert.deepEqual(access.info(owner).devices.map(device => device.role), ['owner'])

  const successor = inviteAndRequest(access, owner, 'friend', 'join', '새 친구', '새 친구 휴대폰')
  const newFriend = access.user(approveAndClaim(access, owner, successor))
  assert.equal(newFriend.name, '새 친구')
  assert.notEqual(newFriend.memberId, lostDevice.memberId)
})

test('owner recovery rotates the code and restore invalidates every prior credential', t => {
  const { access, owner, session, initial } = initialized(t)
  const friend = inviteAndRequest(access, owner, 'friend', 'join', '친구', '친구 기기')
  const friendSession = approveAndClaim(access, owner, friend)
  const ownerPhone = inviteAndRequest(access, owner, 'owner', 'device', undefined, '잃어버린 기기')
  const lostSession = approveAndClaim(access, owner, ownerPhone)
  access.revoke(owner, access.user(lostSession).id)

  const waiting = inviteAndRequest(access, owner, 'friend', 'device', undefined, '대기 기기')
  const unused = access.invite(owner, { target: 'owner', purpose: 'device' })
  const recovered = access.recover(initial.recovery, '복구 기기')
  const recoveredOwner = access.user(recovered.session)
  assert.equal(recoveredOwner.memberId, owner.memberId)
  assert.ok(access.user(friendSession))
  assert.equal(access.user(session), null)
  assert.equal(access.user(lostSession), null)
  assert.throws(() => access.info(owner), { status: 403 })
  assert.throws(() => access.claim(waiting.pending), { status: 410 })
  assert.throws(() => access.request(unused.invite, '다시 시도'), { status: 410 })
  assert.throws(() => access.recover(initial.recovery, '다시 시도'), { status: 410 })

  const outstanding = inviteAndRequest(access, recoveredOwner, 'owner', 'device', undefined, '복원 전')
  const reset = access.invalidateAll()
  assert.equal(access.user(friendSession), null)
  assert.equal(access.user(recovered.session), null)
  assert.throws(() => access.claim(outstanding.pending), { status: 410 })
  assert.throws(() => access.recover(recovered.recovery, '다시 시도'), { status: 410 })
  const restored = access.recover(reset.recovery, '서버 복원 후')
  assert.equal(access.user(restored.session).memberId, owner.memberId)
})

test('failed session insert preserves one approved request for retry', t => {
  const { access, owner, db } = initialized(t)
  const request = inviteAndRequest(access, owner, 'friend', 'join', '친구', '친구 기기')
  access.decide(owner, request.id, true, request.code)
  db.exec("CREATE TRIGGER fail_session BEFORE INSERT ON access_devices BEGIN SELECT RAISE(ABORT, 'test session failure'); END")
  assert.throws(() => access.claim(request.pending), /test session failure/)
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM access_members WHERE role = 'friend'").get().count, 0)
  db.exec('DROP TRIGGER fail_session')
  assert.equal(access.user(access.claim(request.pending).session).role, 'friend')
  assert.throws(() => access.claim(request.pending), { status: 410 })
})

test('concurrent SQLite connections consume an invite once and retain it across restart', { timeout: 10_000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'calendar-access-'))
  const path = join(directory, 'access.sqlite')
  t.after(() => {
    rmSync(path, { force: true })
    rmdirSync(directory)
  })
  const db = new DatabaseSync(path)
  const { access, session, owner } = registerOwner(db)
  const { invite } = access.invite(owner, { target: 'friend', purpose: 'join', name: '친구' })
  db.close()

  const gate = new SharedArrayBuffer(4)
  const workerSource = [
    "import { parentPort, workerData } from 'node:worker_threads'",
    "import { DatabaseSync } from 'node:sqlite'",
    'const { Access } = await import(workerData.module)',
    'const db = new DatabaseSync(workerData.path)',
    'const access = new Access(db)',
    'const gate = new Int32Array(workerData.gate)',
    "parentPort.postMessage('ready')",
    'Atomics.wait(gate, 0, 0, 5000)',
    'try {',
    '  access.request(workerData.invite, workerData.device)',
    '  parentPort.postMessage(200)',
    '} catch (error) {',
    '  if (!error.status) throw error',
    '  parentPort.postMessage(error.status)',
    '} finally {',
    '  db.close()',
    '}',
  ].join('\n')
  const workerUrl = new URL('data:text/javascript,' + encodeURIComponent(workerSource))
  const workers = ['첫 요청', '둘째 요청'].map(device => new Worker(workerUrl, {
    workerData: { gate, path, invite, device, module: new URL('../../server/access/store.mjs', import.meta.url).href },
  }))

  try {
    await Promise.all(workers.map(worker => once(worker, 'message')))
    const results = Promise.all(workers.map(worker => once(worker, 'message')))
    const exits = Promise.all(workers.map(worker => once(worker, 'exit')))
    const latch = new Int32Array(gate)
    Atomics.store(latch, 0, 1)
    Atomics.notify(latch, 0)
    assert.deepEqual((await results).flat().sort(), [200, 410])
    assert.deepEqual((await exits).flat(), [0, 0])
    const reopened = new DatabaseSync(path)
    try {
      const afterRestart = new Access(reopened)
      assert.equal(afterRestart.info(afterRestart.user(session)).requests.length, 1)
      assert.throws(() => afterRestart.request(invite, '재시도'), { status: 410 })
    } finally {
      reopened.close()
    }
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()))
  }
})
