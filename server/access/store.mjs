import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from 'node:crypto'

const MINUTE_MS = 60 * 1000
const QUICK_PIN_ATTEMPTS = 5
const SESSION_MS = 90 * 24 * 60 * 60 * 1000
export const sharedImportOwner = '@shared-import-owner'

export function findOwnerId(db) {
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'access_members'").get()) {
    return db.prepare("SELECT id FROM access_members WHERE role = 'owner'").get()?.id
  }
}

function fail(status, message) {
  throw Object.assign(new Error(message), { status })
}

function label(value, message) {
  if (typeof value !== 'string') fail(400, message)
  const trimmed = value.trim()
  if (!trimmed || trimmed.length > 80 || /[\u0000-\u001f\u007f-\u009f]/u.test(trimmed)) {
    fail(400, message)
  }
  return trimmed
}

function token() {
  return randomBytes(32).toString('base64url')
}

function hash(value) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(value)) return null
  return createHash('sha256').update(value).digest('hex')
}

function quickProof(invite, pin) {
  return createHash('sha256').update(invite).update(':').update(pin).digest('hex')
}

export class Access {
  #db
  #sql

  constructor(db) {
    this.#db = db
    if (!db.transactionSync && db.prepare('PRAGMA busy_timeout').get().timeout === 0) {
      db.exec('PRAGMA busy_timeout = 1000')
    }
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(`
      CREATE TABLE IF NOT EXISTS access_members (
        role TEXT PRIMARY KEY CHECK (role IN ('owner', 'friend')),
        id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        recovery_hash TEXT
      ) STRICT;

      CREATE TABLE IF NOT EXISTS access_invites (
        target TEXT PRIMARY KEY CHECK (target IN ('owner', 'friend')),
        purpose TEXT NOT NULL CHECK (purpose = 'device' OR (purpose = 'join' AND target = 'friend')),
        id TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        expires INTEGER NOT NULL,
        invite_hash TEXT UNIQUE,
        pending_hash TEXT UNIQUE,
        code TEXT,
        device_name TEXT,
        automatic INTEGER NOT NULL,
        approved INTEGER NOT NULL DEFAULT 0
      ) STRICT;

      CREATE TABLE IF NOT EXISTS access_friend_invite (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        id TEXT NOT NULL UNIQUE,
        member_id TEXT NOT NULL REFERENCES access_members (id) ON DELETE CASCADE,
        invite_hash TEXT NOT NULL UNIQUE,
        proof_hash TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0
      ) STRICT;

      CREATE TABLE IF NOT EXISTS access_devices (
        id TEXT PRIMARY KEY,
        member_id TEXT NOT NULL REFERENCES access_members (id) ON DELETE CASCADE,
        device_name TEXT NOT NULL,
        session_hash TEXT NOT NULL UNIQUE,
        expires INTEGER NOT NULL
      ) STRICT;
    `)

    db.exec('DROP TABLE IF EXISTS access_quick_invites')

    const columns = db.prepare('PRAGMA table_info(access_invites)')
    const hasPurpose = () => columns.all().some(column => column.name === 'purpose')
    if (!hasPurpose()) {
      this.#write(() => {
        if (hasPurpose()) return
        db.exec(`
          ALTER TABLE access_invites ADD COLUMN purpose TEXT NOT NULL DEFAULT 'device'
            CHECK (purpose = 'device' OR (purpose = 'join' AND target = 'friend'));
          UPDATE access_invites SET purpose = 'join'
          WHERE target = 'friend' AND NOT EXISTS (SELECT 1 FROM access_members WHERE role = 'friend');
        `)
      })
    }

    const identity = `
      SELECT d.id, m.id AS memberId, m.role, m.name
      FROM access_devices AS d JOIN access_members AS m ON m.id = d.member_id
    `

    this.#sql = {
      member: db.prepare('SELECT id, name, recovery_hash FROM access_members WHERE role = ?'),
      addMember: db.prepare(
        'INSERT INTO access_members (role, id, name, recovery_hash) VALUES (?, ?, ?, ?)',
      ),
      removeFriend: db.prepare("DELETE FROM access_members WHERE role = 'friend'"),
      rotateRecovery: db.prepare("UPDATE access_members SET recovery_hash = ? WHERE role = 'owner'"),
      addInvite: db.prepare(`
        INSERT INTO access_invites (target, purpose, id, name, expires, invite_hash, automatic)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `),
      inviteByHash: db.prepare('SELECT * FROM access_invites WHERE invite_hash = ? AND expires > ?'),
      pendingByHash: db.prepare('SELECT * FROM access_invites WHERE pending_hash = ? AND expires > ?'),
      pendingById: db.prepare(`
        SELECT target, purpose, name, code, approved FROM access_invites
        WHERE id = ? AND pending_hash IS NOT NULL AND expires > ?
      `),
      consumeInvite: db.prepare(`
        UPDATE access_invites SET invite_hash = NULL, pending_hash = ?, code = ?, device_name = ?
        WHERE id = ?
      `),
      approve: db.prepare('UPDATE access_invites SET approved = 1, code = NULL WHERE id = ?'),
      removeInviteById: db.prepare('DELETE FROM access_invites WHERE id = ?'),
      removeInviteByTarget: db.prepare('DELETE FROM access_invites WHERE target = ?'),
      clearInvites: db.prepare('DELETE FROM access_invites'),
      addQuickInvite: db.prepare(`
        INSERT INTO access_friend_invite (singleton, id, member_id, invite_hash, proof_hash)
        VALUES (1, ?, ?, ?, ?)
      `),
      quickInviteByHash: db.prepare('SELECT * FROM access_friend_invite WHERE invite_hash = ?'),
      countWrongPin: db.prepare('UPDATE access_friend_invite SET attempts = attempts + 1 WHERE id = ?'),
      removeQuickInvite: db.prepare('DELETE FROM access_friend_invite WHERE id = ?'),
      removeMemberQuickInvite: db.prepare('DELETE FROM access_friend_invite WHERE id = ? AND member_id = ?'),
      clearQuickInvites: db.prepare('DELETE FROM access_friend_invite'),
      quickInvite: db.prepare(`
        SELECT q.id, m.name FROM access_friend_invite AS q
        JOIN access_members AS m ON m.id = q.member_id WHERE m.role = 'friend'
      `),
      addDevice: db.prepare(`
        INSERT INTO access_devices (id, member_id, device_name, session_hash, expires)
        VALUES (?, ?, ?, ?, ?)
      `),
      deviceBySession: db.prepare(identity + 'WHERE d.session_hash = ? AND d.expires > ?'),
      deviceById: db.prepare(identity + 'WHERE d.id = ? AND d.expires > ?'),
      removeDevice: db.prepare('DELETE FROM access_devices WHERE id = ?'),
      removeMemberDevices: db.prepare('DELETE FROM access_devices WHERE member_id = ?'),
      clearDevices: db.prepare('DELETE FROM access_devices'),
      devices: db.prepare(`
        SELECT d.id, m.id AS memberId, m.name, m.role, d.device_name AS deviceName
        FROM access_devices AS d JOIN access_members AS m ON m.id = d.member_id
        WHERE d.expires > ? ORDER BY m.role DESC, d.rowid
      `),
      requests: db.prepare(`
        SELECT id, target, purpose, code, device_name AS deviceName, name, expires FROM access_invites
        WHERE pending_hash IS NOT NULL AND approved = 0 AND expires > ? ORDER BY expires
      `),
      invites: db.prepare(`
        SELECT id, target, purpose, name, expires FROM access_invites
        WHERE invite_hash IS NOT NULL AND expires > ? ORDER BY expires
      `),
    }
  }

  #write(operation) {
    if (this.#db.transactionSync) return this.#db.transactionSync(() => operation(Date.now()))
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation(Date.now())
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      throw error
    }
  }

  #owner(user, now) {
    if (typeof user?.id !== 'string' || user.role !== 'owner') {
      fail(403, '소유자만 이 작업을 할 수 있습니다.')
    }
    const device = this.#sql.deviceById.get(user.id, now)
    if (device?.role !== 'owner') fail(403, '소유자 기기를 다시 연결해 주세요.')
    return device
  }

  #friend(user, now) {
    if (user?.role !== 'friend' || typeof user.id !== 'string') {
      fail(403, '등록된 친구 기기에서만 간편 초대를 관리할 수 있어요.')
    }
    const device = this.#sql.deviceById.get(user.id, now)
    if (device?.role !== 'friend' || device.memberId !== user.memberId) {
      fail(403, '친구 기기를 다시 연결해 주세요.')
    }
    return device
  }

  #inviteMember(entry) {
    const member = this.#sql.member.get(entry.target)
    if (entry.target === 'friend' && entry.purpose === 'join' && !member) return null
    if (entry.purpose === 'device' && member?.name === entry.name) return member
    fail(410, '초대 대상의 등록 상태가 바뀌었습니다. 새 초대를 받아 주세요.')
  }

  #newInvite(target, purpose, name, now, { automatic = false, durationMinutes = 10 } = {}) {
    const invite = token()
    const id = randomUUID()
    const expires = now + durationMinutes * MINUTE_MS
    this.#sql.removeInviteByTarget.run(target)
    this.#sql.addInvite.run(target, purpose, id, name, expires, hash(invite), Number(automatic))
    return { id, invite, expires }
  }

  #newQuickInvite(memberId, replaceQuickId) {
    const current = this.#sql.quickInvite.get()
    if (current?.id !== replaceQuickId) {
      fail(409, '간편 초대 상태가 바뀌었어요. 새로 확인해 주세요.')
    }
    const invite = token()
    const id = randomUUID()
    const pin = String(randomInt(1_000_000)).padStart(6, '0')
    if (current) this.#sql.removeQuickInvite.run(current.id)
    this.#sql.addQuickInvite.run(id, memberId, hash(invite), quickProof(invite, pin))
    return { id, invite, pin }
  }

  #requestQuick(entry, invite, pin, deviceName, now) {
    const friend = this.#sql.member.get('friend')
    if (friend?.id !== entry.member_id) fail(410, '초대 대상의 등록 상태가 바뀌었습니다. 새 초대를 받아 주세요.')
    if (pin === undefined || pin === '') fail(400, '별도로 받은 6자리 확인 번호를 입력해 주세요.')
    if (typeof pin !== 'string' || !/^\d{6}$/.test(pin)) fail(400, '확인 번호를 숫자 6자리로 입력해 주세요.')
    const proof = Buffer.from(quickProof(invite, pin), 'hex')
    if (!timingSafeEqual(proof, Buffer.from(entry.proof_hash, 'hex'))) {
      const remaining = QUICK_PIN_ATTEMPTS - entry.attempts - 1
      if (remaining === 0) this.#sql.removeQuickInvite.run(entry.id)
      else this.#sql.countWrongPin.run(entry.id)
      return { wrongPinRemaining: remaining }
    }
    return this.#newSession(friend.id, deviceName, now)
  }

  #newSession(memberId, deviceName, now) {
    const session = token()
    this.#sql.addDevice.run(randomUUID(), memberId, deviceName, hash(session), now + SESSION_MS)
    return { session }
  }

  setup(name) {
    name = label(name, '소유자 이름을 80자 이내로 입력해 주세요.')
    return this.#write(now => {
      if (this.#sql.member.get('owner')) fail(409, '소유자가 이미 설정되었습니다.')
      const recovery = token()
      const ownerId = randomUUID()
      this.#sql.addMember.run('owner', ownerId, name, hash(recovery))
      if (this.#db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'events'").get()) {
        this.#db.prepare(`
          UPDATE events SET author_id = ?, updated_by = ?
          WHERE visibility = 'shared' AND version = 2 AND source_key IS NOT NULL
            AND author_id = ? AND updated_by = ?
        `).run(ownerId, ownerId, sharedImportOwner, sharedImportOwner)
      }
      const { invite } = this.#newInvite('owner', 'device', name, now, { automatic: true })
      return { invite, recovery }
    })
  }

  request(invite, deviceName, pin) {
    deviceName = label(deviceName, '기기 이름을 80자 이내로 입력해 주세요.')
    const inviteHash = hash(invite)
    const result = this.#write(now => {
      const quick = this.#sql.quickInviteByHash.get(inviteHash)
      if (quick) return this.#requestQuick(quick, invite, pin, deviceName, now)
      const entry = this.#sql.inviteByHash.get(inviteHash, now)
      if (!entry) fail(410, '초대를 사용할 수 없습니다. 소유자에게 새 초대를 받아 주세요.')
      const member = this.#inviteMember(entry)
      if (entry.automatic) {
        this.#sql.removeInviteById.run(entry.id)
        return this.#newSession(member.id, deviceName, now)
      }
      const pending = token()
      const code = String(randomInt(1_000_000)).padStart(6, '0')
      this.#sql.consumeInvite.run(hash(pending), code, deviceName, entry.id)
      return { pending, code, expires: entry.expires }
    })
    // Return the rejection after committing the attempt count or deletion.
    if (result.wrongPinRemaining === 0) {
      throw Object.assign(new Error('확인 번호가 5번 틀려 초대가 취소됐어요. 새 초대를 받아 주세요.'), {
        status: 410,
        inviteRemoved: true,
      })
    }
    if (result.wrongPinRemaining) {
      fail(400, '확인 번호가 다릅니다. 남은 시도 ' + result.wrongPinRemaining + '회.')
    }
    return result
  }

  claim(pending) {
    return this.#write(now => {
      const entry = this.#sql.pendingByHash.get(hash(pending), now)
      if (!entry) fail(410, '연결 요청이 끝났습니다. 소유자에게 새 초대를 받아 주세요.')
      if (!entry.approved) return { waiting: true }

      const member = this.#inviteMember(entry)
      const memberId = member?.id ?? randomUUID()
      if (!member) this.#sql.addMember.run('friend', memberId, entry.name, null)
      this.#sql.removeInviteById.run(entry.id)
      return this.#newSession(memberId, entry.device_name, now)
    })
  }

  user(session) {
    const device = this.#sql.deviceBySession.get(hash(session), Date.now())
    return device ? { ...device } : null
  }

  device(id) {
    if (typeof id !== 'string') return null
    const device = this.#sql.deviceById.get(id, Date.now())
    return device ? { ...device } : null
  }

  info(user) {
    const now = Date.now()
    this.#owner(user, now)
    const quickInvite = this.#sql.quickInvite.get()
    return {
      friendName: this.#sql.member.get('friend')?.name ?? null,
      devices: this.#sql.devices.all(now).map(row => ({ ...row })),
      requests: this.#sql.requests.all(now).map(row => ({ ...row })),
      invites: this.#sql.invites.all(now).map(row => ({ ...row })),
      quickInvite: quickInvite ? { ...quickInvite } : null,
    }
  }

  friendInviteInfo(user) {
    this.#friend(user, Date.now())
    const active = this.#sql.quickInvite.get()
    return { quickInvite: active ? { id: active.id } : null }
  }

  friendInvite(user, options) {
    return this.#write(now => {
      const friend = this.#friend(user, now)
      const { action, id } = options ?? {}
      if (action === 'create' && Object.keys(options).length === 1) {
        return this.#newQuickInvite(friend.memberId)
      }
      if ((action !== 'replace' && action !== 'revoke') ||
          typeof id !== 'string' || Object.keys(options).length !== 2) {
        fail(400, '관리할 간편 초대와 작업을 확인해 주세요.')
      }
      if (action === 'replace') return this.#newQuickInvite(friend.memberId, id)
      if (!this.#sql.removeMemberQuickInvite.run(id, friend.memberId).changes) {
        fail(409, '간편 초대 상태가 바뀌었어요. 새로 확인해 주세요.')
      }
      return {}
    })
  }

  invite(user, options) {
    return this.#write(now => {
      const owner = this.#owner(user, now)
      const { target, purpose, name, durationMinutes = 10, quick, quickDevice, replaceQuickId } = options ?? {}
      if (quickDevice !== undefined) fail(409, '달력 기능을 업데이트한 뒤 간편 초대를 다시 만들어 주세요.')
      if (quick !== undefined &&
          (quick !== true || target !== 'friend' || purpose !== 'device' || options.durationMinutes !== undefined)) {
        fail(400, '간편 초대는 기존 친구의 기기 추가에만 사용할 수 있습니다.')
      }
      if (replaceQuickId !== undefined && (quick !== true || typeof replaceQuickId !== 'string')) {
        fail(400, '교체할 간편 초대를 확인해 주세요.')
      }
      if (purpose !== 'device' && purpose !== 'join') fail(400, '초대 용도를 선택해 주세요.')
      if (durationMinutes !== 10 && (durationMinutes !== 60 || target !== 'friend' || purpose !== 'device')) {
        fail(400, '1시간 초대는 기존 친구의 기기 추가에서만 선택할 수 있습니다.')
      }
      if (target === 'owner') {
        if (purpose !== 'device') fail(400, '소유자 초대는 기기 추가에만 사용할 수 있습니다.')
        return this.#newInvite(target, purpose, owner.name, now)
      }
      if (target !== 'friend') fail(400, '초대 대상을 선택해 주세요.')

      const friend = this.#sql.member.get('friend')
      if (friend && purpose === 'join') fail(409, '이미 친구가 연결되어 있습니다.')
      if (!friend && purpose === 'device') fail(409, '친구를 먼저 초대해 주세요.')
      const friendName = friend && (name === undefined || name === '')
        ? friend.name
        : label(name, '친구 이름을 80자 이내로 입력해 주세요.')
      if (friend && friendName !== friend.name) fail(409, '등록된 친구 이름을 바꿀 수 없습니다.')
      if (quick === true) return this.#newQuickInvite(friend.id, replaceQuickId)
      return this.#newInvite(target, purpose, friendName, now, { durationMinutes })
    })
  }

  cancel(user, id) {
    return this.#write(now => {
      this.#owner(user, now)
      if (typeof id !== 'string') fail(400, '취소할 초대를 선택해 주세요.')
      if (this.#sql.removeInviteById.run(id).changes) return false
      if (this.#sql.removeQuickInvite.run(id).changes) return true
      fail(410, '초대가 이미 끝났습니다.')
    })
  }

  decide(user, id, approve, code) {
    const mismatch = this.#write(now => {
      this.#owner(user, now)
      if (typeof id !== 'string' || typeof approve !== 'boolean') {
        fail(400, '처리할 연결 요청을 선택해 주세요.')
      }
      const entry = this.#sql.pendingById.get(id, now)
      if (!entry || entry.approved) fail(410, '연결 요청이 이미 끝났습니다.')
      if (!approve || code !== entry.code) {
        this.#sql.removeInviteById.run(id)
        return approve
      }
      this.#inviteMember(entry)
      this.#sql.approve.run(id)
      return false
    })
    if (mismatch) fail(400, '확인 숫자가 다릅니다. 초대를 다시 만들어 주세요.')
  }

  revoke(user, id) {
    this.#write(now => {
      this.#owner(user, now)
      if (typeof id !== 'string') fail(400, '해제할 기기를 선택해 주세요.')
      if (!this.#sql.removeDevice.run(id).changes) fail(410, '기기가 이미 해제되었습니다.')
    })
  }

  removeFriend(user) {
    this.#write(now => {
      this.#owner(user, now)
      this.#sql.removeInviteByTarget.run('friend')
      this.#sql.removeFriend.run()
    })
  }

  logout(user) {
    if (typeof user?.id === 'string') this.#sql.removeDevice.run(user.id)
  }

  recover(recovery, deviceName) {
    deviceName = label(deviceName, '기기 이름을 80자 이내로 입력해 주세요.')
    return this.#write(now => {
      const owner = this.#sql.member.get('owner')
      const recoveryHash = hash(recovery)
      if (!owner || !recoveryHash || recoveryHash !== owner.recovery_hash) {
        fail(410, '복구 코드를 사용할 수 없습니다.')
      }

      this.#sql.removeMemberDevices.run(owner.id)
      this.#sql.clearInvites.run()
      this.#sql.clearQuickInvites.run()
      const nextRecovery = token()
      this.#sql.rotateRecovery.run(hash(nextRecovery))
      return { ...this.#newSession(owner.id, deviceName, now), recovery: nextRecovery }
    })
  }

  invalidateAll() {
    return this.#write(() => {
      if (!this.#sql.member.get('owner')) fail(409, '소유자를 먼저 설정해 주세요.')
      this.#sql.clearDevices.run()
      this.#sql.clearInvites.run()
      this.#sql.clearQuickInvites.run()
      const recovery = token()
      this.#sql.rotateRecovery.run(hash(recovery))
      return { recovery }
    })
  }
}
