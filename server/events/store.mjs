import { createHash, randomUUID } from 'node:crypto'
import { maxImportBytes, maxImportRows, parseCalendarTask } from '../../client/access/calendar-task.mjs'
import { prepare } from './import-source.mjs'

export const calendarTaskPath = '/api/import/calendar-task'

const importOwner = '@import-owner'
const newEvent = { notes: '', done: false, start: null, end: null }

function fail(status, message) {
  throw Object.assign(new Error(message), { status })
}

function fields(input, previous = newEvent) {
  const { date = previous.date, title = previous.title, notes = previous.notes,
    done = Boolean(previous.done), start = previous.start, end = previous.end } = input

  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)
      || date.length !== 10 || date.startsWith('0000')) {
    fail(400, '일정 날짜를 확인해 주세요.')
  }
  const day = new Date(date + 'T00:00:00.000Z')
  if (!Number.isFinite(day.getTime()) || day.toISOString().slice(0, 10) !== date) {
    fail(400, '일정 날짜를 확인해 주세요.')
  }
  if (typeof title !== 'string' || !title.trim() || title.includes('\u0000')) {
    fail(400, '일정 제목을 입력해 주세요.')
  }
  if (typeof notes !== 'string' || notes.includes('\u0000') || typeof done !== 'boolean') {
    fail(400, '메모 또는 완료 상태를 확인해 주세요.')
  }
  for (const time of [start, end]) {
    if (time !== null && (typeof time !== 'string' || time.length !== 5
        || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(time))) {
      fail(400, '일정 시각을 확인해 주세요.')
    }
  }
  if (start && end && end < start) fail(400, '종료가 시작보다 이릅니다.')
  return [date, title, notes, Number(done), start, end]
}

function pattern(input, row, date, done) {
  const repeat = input.repeat ?? row?.repeat ?? 'none'
  if (!['none','weekly','anniversary'].includes(repeat)) fail(400, '반복 설정을 확인해 주세요.')
  if (repeat !== 'weekly') return {repeat, completed: []}
  const day = input.occurrence ?? date
  if (typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !Number.isFinite(Date.parse(day))
      || new Date(day).toISOString().slice(0,10) !== day || day < date
      || (Date.parse(day) - Date.parse(date)) % 604800000 !== 0) fail(400, '반복 날짜를 확인해 주세요.')
  if (row?.repeat === 'weekly' && row.date !== date) fail(400, '매주 반복하는 일정의 시작일은 바꿀 수 없어요.')
  const checked = new Set(row?.completed ? JSON.parse(row.completed) : [])
  if (done) checked.add(day)
  else checked.delete(day)
  return {repeat, completed: [...checked].sort()}
}

function view(row, user) {
  const { id, date, title, notes, visibility, author_id, updated_by, version, done, start, end } = row
  return {
    id, date, title, notes, visibility, version, done: Boolean(done), start, end,
    ...(row.repeat ? {repeat: row.repeat} : {}),
    ...(row.repeat === 'weekly' ? {completed: JSON.parse(row.completed)} : {}),
    authorId: author_id === importOwner ? user.memberId : author_id,
    updatedBy: updated_by === importOwner ? user.memberId : updated_by,
  }
}

function requestKey(input) {
  const { requestId, ...payload } = input
  if (typeof requestId !== 'string' || requestId.length !== 36
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
    fail(400, '일정 요청 식별자를 확인해 주세요.')
  }
  const canonical = JSON.stringify(payload, (_, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value
    return Object.fromEntries(Object.keys(value).sort().map(name => [name, value[name]]))
  })
  return { id: requestId.toLowerCase(), hash: createHash('sha256').update(canonical).digest('hex') }
}

export class Events {
  #db
  #sql

  constructor(db) {
    this.#db = db
    db.exec(`
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY,
        date TEXT NOT NULL,
        title TEXT NOT NULL,
        notes TEXT NOT NULL,
        visibility TEXT NOT NULL DEFAULT 'private' CHECK (visibility IN ('private', 'shared')),
        author_id TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        version INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
        done INTEGER NOT NULL DEFAULT 0 CHECK (done IN (0, 1)),
        start TEXT,
        end TEXT,
        source_key TEXT UNIQUE,
        CHECK (visibility = 'private' OR author_id <> '@import-owner')
      ) STRICT;

      CREATE TABLE IF NOT EXISTS event_import_sources (
        source_key TEXT PRIMARY KEY
      ) STRICT;

      CREATE TABLE IF NOT EXISTS event_patterns (
        event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
        repeat TEXT NOT NULL CHECK (repeat IN ('weekly', 'anniversary')),
        completed TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS event_requests (
        member_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        event_id TEXT NOT NULL,
        PRIMARY KEY (member_id, request_id)
      ) STRICT;

      CREATE TABLE IF NOT EXISTS event_settings (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        shared_editing INTEGER NOT NULL CHECK (shared_editing IN (0, 1))
      ) STRICT;

      CREATE TRIGGER IF NOT EXISTS event_import_remember_source AFTER INSERT ON events
      WHEN NEW.source_key IS NOT NULL
      BEGIN
        INSERT INTO event_import_sources (source_key) VALUES (NEW.source_key);
      END;
    `)

    const columns = 'id, date, title, notes, visibility, author_id, updated_by, version, done, start, end'
    const joined = 'events LEFT JOIN event_patterns ON event_patterns.event_id = events.id'
    const visible = "(visibility = 'shared' OR author_id IN (?, ?))"
    this.#sql = {
      list: db.prepare(`SELECT ${columns}, repeat, completed FROM ${joined} WHERE ${visible} ORDER BY date, start, events.rowid`),
      detail: db.prepare(`SELECT ${columns}, repeat, completed FROM ${joined} WHERE id = ? AND ${visible}`),
      insert: db.prepare(`
        INSERT INTO events (id, date, title, notes, done, start, end, visibility, author_id, updated_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING ${columns}
      `),
      update: db.prepare(`
        UPDATE events SET date = ?, title = ?, notes = ?, done = ?, start = ?, end = ?,
          visibility = ?, author_id = ?, updated_by = ?, version = version + 1
        WHERE id = ? RETURNING ${columns}
      `),
      savePattern: db.prepare('INSERT OR REPLACE INTO event_patterns VALUES (?, ?, ?)'),
      clearPattern: db.prepare('DELETE FROM event_patterns WHERE event_id = ?'),
      remove: db.prepare('DELETE FROM events WHERE id = ?'),
      request: db.prepare('SELECT payload_hash, event_id FROM event_requests WHERE member_id = ? AND request_id = ?'),
      rememberRequest: db.prepare('INSERT INTO event_requests VALUES (?, ?, ?, ?)'),
      settings: db.prepare('SELECT shared_editing FROM event_settings WHERE id = 1'),
      setSharedEditing: db.prepare(`
        INSERT INTO event_settings (id, shared_editing) VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET shared_editing = excluded.shared_editing
      `),
      import: db.prepare(`
        INSERT INTO events (id, date, title, notes, done, start, end, author_id, updated_by, source_key)
        SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
        WHERE NOT EXISTS (SELECT 1 FROM event_import_sources WHERE source_key = ?)
      `),
      countImported: db.prepare(`
        SELECT count(*) AS count FROM json_each(?) AS keys
        JOIN event_import_sources ON source_key = keys.value
      `),
      importCalendarTask: db.prepare(`
        INSERT INTO events (id, date, title, notes, visibility, author_id, updated_by, source_key)
        SELECT value ->> 0, value ->> 1, value ->> 2, '', ?, ?, ?, value ->> 3
        FROM json_each(?)
        WHERE NOT EXISTS (SELECT 1 FROM event_import_sources WHERE source_key = value ->> 3)
        ORDER BY key
      `),
    }
  }

  #write(operation) {
    if (this.#db.transactionSync) return this.#db.transactionSync(operation)
    this.#db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.#db.exec('COMMIT')
      return result
    } catch (error) {
      if (this.#db.isTransaction) this.#db.exec('ROLLBACK')
      throw error
    }
  }

  #authors(user) {
    return [user.memberId, user.role === 'owner' ? importOwner : user.memberId]
  }

  #find(user, id) {
    const row = typeof id === 'string' && this.#sql.detail.get(id, ...this.#authors(user))
    if (!row) fail(404, '찾을 수 없어요.')
    return row
  }

  #checkVersion(row, version) {
    if (!Number.isSafeInteger(version) || version < 1) fail(400, '일정 버전을 확인해 주세요.')
    if (row.version !== version) fail(409, '일정이 바뀌었어요. 다시 열어 확인해 주세요.')
  }

  list(user) {
    return this.#sql.list.all(...this.#authors(user)).map(row => view(row, user))
  }

  detail(user, id) {
    return view(this.#find(user, id), user)
  }

  get sharedEditing() {
    return this.#sql.settings.get()?.shared_editing !== 0
  }

  setSharedEditing(user, enabled) {
    if (user.role !== 'owner') fail(403, '소유자만 관리할 수 있어요.')
    if (typeof enabled !== 'boolean') fail(400, '공동 편집 설정을 확인해 주세요.')
    return this.#write(() => {
      if (this.sharedEditing === enabled) return false
      this.#sql.setSharedEditing.run(Number(enabled))
      return true
    })
  }

  #save(user, input, row) {
    const { visibility = row?.visibility ?? 'shared' } = input
    if (visibility !== 'private' && visibility !== 'shared') fail(400, '공개 범위를 확인해 주세요.')
    if (row) {
      if (visibility !== row.visibility && !this.#authors(user).includes(row.author_id)) {
        fail(403, '작성자만 공개 범위를 바꿀 수 있어요.')
      }
      this.#checkVersion(row, input.version)
    }
    const data = fields(input, row ?? newEvent)
    const {repeat, completed} = pattern(input, row, data[0], data[3])
    if (repeat === 'weekly') data[3] = Number(completed.includes(data[0]))
    const id = row?.id ?? randomUUID()
    if (!row) {
      this.#sql.insert.get(id, ...data, visibility, user.memberId, user.memberId)
    } else {
      const author = visibility === 'shared' && row.author_id === importOwner ? user.memberId : row.author_id
      this.#sql.update.get(...data, visibility, author, user.memberId, id)
    }
    if (repeat !== 'none') this.#sql.savePattern.run(id, repeat, JSON.stringify(completed))
    else if (row?.repeat) this.#sql.clearPattern.run(id)
    return this.detail(user, id)
  }

  mutate(user, input) {
    const removing = input.action === 'delete'
    const key = requestKey(input)
    return this.#write(() => {
      const replay = this.#sql.request.get(user.memberId, key.id)
      if (replay) {
        if (replay.payload_hash !== key.hash) fail(409, '같은 요청 식별자에 다른 내용이 있어요.')
        // Recheck access against the current row without retaining any old event contents.
        const body = removing ? { deleted: true } : { event: this.detail(user, replay.event_id) }
        return { body }
      }

      if (!removing && input.action !== undefined && input.action !== 'save') {
        fail(400, '일정 작업을 확인해 주세요.')
      }
      const row = removing || Object.hasOwn(input, 'id') ? this.#find(user, input.id) : null
      if (row?.visibility === 'shared' && !this.#authors(user).includes(row.author_id) && !this.sharedEditing) {
        fail(403, '공동 편집이 꺼져 있어 상대 일정은 읽기만 할 수 있어요.')
      }
      let body
      if (removing) {
        this.#checkVersion(row, input.version)
        if (row.repeat) this.#sql.clearPattern.run(row.id)
        this.#sql.remove.run(row.id)
        body = { deleted: true }
      } else {
        body = { event: this.#save(user, input, row) }
      }
      this.#sql.rememberRequest.run(user.memberId, key.id, key.hash, body.event?.id ?? row.id)
      const shared = row?.visibility === 'shared' || body.event?.visibility === 'shared'
      return { body, notifyMemberId: shared ? null : user.memberId }
    })
  }

  importPrivate(input) {
    if (typeof input.sourceKey !== 'string' || input.sourceKey.length !== 64
        || !/^[a-f\d]+$/i.test(input.sourceKey)) fail(400, '이전 원본 식별자를 확인해 주세요.')
    const key = input.sourceKey.toLowerCase()
    return this.#sql.import.run(randomUUID(), ...fields(input), importOwner, importOwner, key, key).changes === 1
  }

  importCalendarTask(user, input) {
    if (user?.role !== 'owner') fail(403, '소유자만 일정을 가져올 수 있어요.')
    const {text, action, visibility = 'private'} = input
    if (!['preview','save'].includes(action) || !['private','shared'].includes(visibility)
        || typeof text !== 'string') fail(400, '가져오기 설정을 확인해 주세요.')
    if (new TextEncoder().encode(text).byteLength > maxImportBytes)
      fail(413, '파일이 너무 커요. 기간을 나눠 다시 내보내 주세요.')
    let rows
    try {
      rows = prepare(parseCalendarTask(text, maxImportRows))
    } catch (error) {
      if (error.message === 'TOO_MANY') fail(413, '일정이 너무 많아요. 기간을 나눠 다시 내보내 주세요.')
      fail(400, 'CalendarTask에서 내보낸 UTF-8 텍스트 파일을 확인해 주세요.')
    }
    const inputCount = rows.length
    if (action === 'preview') {
      const {count} = this.#sql.countImported.get(JSON.stringify(rows.map(row => row.sourceKey)))
      return {input:inputCount, added:inputCount - count, skipped:count}
    }
    return this.#write(() => {
      const values = rows.map(row => [randomUUID(), row.date, row.title, row.sourceKey])
      const {changes:added} = this.#sql.importCalendarTask.run(visibility, user.memberId, user.memberId,
        JSON.stringify(values))
      return {input:inputCount, added, skipped:inputCount - added}
    })
  }
}
