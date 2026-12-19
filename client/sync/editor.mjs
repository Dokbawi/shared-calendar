import {today} from '../dates/index.mjs'
import {mountMonth} from '../calendar/month.mjs'
import {forMonth} from '../calendar/occurrences.mjs'
import {deviceReminders} from '../mobile/reminders.mjs'

const dateFormat = new Intl.DateTimeFormat('ko-KR', { dateStyle: 'full', timeZone: 'UTC' })
const dateLabel = date => dateFormat.format(new Date(date + 'T00:00:00Z'))
const scopeLabel = visibility => visibility === 'private' ? '개인 · 나만' : '공유 · 둘이'
const escape = value => String(value ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
})[c])

const markup = `
  <div id="month-host"></div>
  <div id="schedule-detail">
  <header class="schedule-header">
    <h1 id="schedule-heading"><time id="schedule-day"></time></h1>
    <button class="primary" id="schedule-new" type="button"><span aria-hidden="true">＋</span> 일정 추가</button>
  </header>
  <p id="schedule-status" class="schedule-status" role="status"></p>
  <ul id="schedule-list" class="schedule-list" aria-labelledby="schedule-heading schedule-day"></ul>
  <p id="schedule-list-state" class="schedule-empty" role="status"></p>
  <button id="schedule-retry-list" type="button" hidden>목록 다시 불러오기</button>
  </div>
  <dialog id="schedule-editor" aria-labelledby="schedule-editor-heading">
    <header class="schedule-editor-header">
      <h2 id="schedule-editor-heading">일정 편집</h2>
      <p><time id="schedule-editor-date"></time></p>
    </header>
    <form id="schedule-form">
      <p id="schedule-read-only" class="schedule-read-only" role="status" hidden>함께 편집이 꺼져 있어요. 상대가 쓴 일정은 읽기만 할 수 있어요.</p>
      <fieldset id="schedule-fields" class="schedule-fields">
        <label class="schedule-title">제목<input name="title" type="text" required autofocus></label>
        <fieldset class="schedule-scope" id="schedule-scope" aria-describedby="schedule-scope-help">
          <legend>공개 범위</legend>
          <label><input type="radio" name="visibility" value="private">개인 · 나만</label>
          <label><input type="radio" name="visibility" value="shared">공유 · 둘이</label>
        </fieldset>
        <p class="schedule-help" id="schedule-scope-help" hidden>작성자만 공개 범위를 바꿀 수 있어요.</p>
        <div class="schedule-time-grid">
          <label>날짜<input name="date" type="date" required min="0001-01-01" max="9999-12-31"></label>
          <label class="schedule-check"><input name="allDay" type="checkbox">종일</label>
        </div>
        <details id="schedule-options">
          <summary>시간 · 반복 · 알림</summary>
          <div class="schedule-time-grid">
            <label class="schedule-time">시작 시간<input name="startTime" type="time"></label>
            <label class="schedule-time">종료 시간<input name="endTime" type="time"></label>
            <label>반복·기념일<select name="repeat"><option value="none">반복 안 함</option><option value="weekly">매주 반복</option><option value="anniversary">기념일 · D-Day</option></select></label>
            <label id="schedule-alert-field">이 기기 미리 알림<select id="schedule-alert" aria-describedby="schedule-alert-help"></select></label>
          </div>
          <p id="schedule-alert-help" role="status" class="schedule-help"></p>
          <p id="schedule-series" class="schedule-help" hidden>완료는 선택한 날에만 적용됩니다. 제목·시간·메모 변경과 삭제는 매주 반복되는 일정 전체에 적용됩니다.</p>
        </details>
        <label>메모<textarea name="notes" rows="2"></textarea></label>
        <label class="schedule-check"><input name="done" type="checkbox"><span id="schedule-done-label">완료</span></label>
      </fieldset>
      <div id="schedule-people" class="schedule-people"></div>
      <p id="schedule-error" class="schedule-error" role="alert"></p>
      <div id="schedule-conflict" class="schedule-conflict" aria-labelledby="schedule-conflict-title" hidden>
        <h3 id="schedule-conflict-title" tabindex="-1">일정이 변경되었어요</h3>
        <p id="schedule-conflict-message" role="alert"></p>
        <div class="schedule-versions">
          <div><h4>내 입력</h4><dl id="schedule-draft-values"></dl></div>
          <div>
            <h4>서버 일정</h4>
            <dl id="schedule-server-values"></dl>
            <dl id="schedule-server-people" class="schedule-server-people" hidden>
              <div><dt>작성</dt><dd id="schedule-server-author"></dd></div>
              <div><dt>마지막 수정</dt><dd id="schedule-server-editor"></dd></div>
            </dl>
            <p id="schedule-server-error"></p>
          </div>
        </div>
        <div class="schedule-conflict-actions">
          <button id="schedule-recheck" type="button" hidden>서버 일정 다시 확인</button>
          <button id="schedule-use-server" type="button">서버 일정 사용</button>
          <button id="schedule-keep-draft" type="button">내 입력으로 계속</button>
        </div>
      </div>
      <div id="schedule-delete-confirm" class="schedule-delete-confirm" hidden>
        <p id="schedule-delete-message"></p>
        <div class="schedule-conflict-actions">
          <button id="schedule-cancel-delete" type="button">돌아가기</button>
          <button id="schedule-confirm-delete" class="danger" type="button">일정 삭제</button>
        </div>
      </div>
      <footer class="schedule-footer">
        <button id="schedule-delete" class="danger" type="button">삭제</button>
        <div class="schedule-footer-actions">
          <button id="schedule-cancel" type="button">취소</button>
          <button id="schedule-save" class="primary" type="submit">저장</button>
        </div>
      </footer>
    </form>
  </dialog>
`

function comparison(event) {
  const rows = [
    ['제목', event.title || '비어 있음'],
    ['공개 범위', scopeLabel(event.visibility)],
    ['날짜', event.date ? dateLabel(event.date) : '비어 있음'],
    ['종일', event.allDay ? '예' : '아니요'],
    ['시작 시간', event.start ?? '미지정'],
    ['종료 시간', event.end ?? '미지정'],
    ...(event.repeat && event.repeat !== 'none' ? [['종류', event.repeat === 'weekly' ? '매주 반복' : '기념일']] : []),
    ['메모', event.notes || '비어 있음'],
    ['완료', event.done ? '완료' : '미완료'],
  ]
  return rows.map(([label, value]) => `<div><dt>${label}</dt><dd>${escape(value)}</dd></div>`).join('')
}

const isAllDay = event => !event.start && !event.end

function addStylesheet() {
  if (document.querySelector('link[href="/sync/editor.css"]')) return
  const link = document.createElement('link')
  link.rel = 'stylesheet'
  link.href = '/sync/editor.css'
  document.head.append(link)
}

export function mountSchedule(host, user, api, {loadYear, onSharedEditing} = {}) {
  addStylesheet()
  const lifetime = new AbortController()
  const { signal } = lifetime
  host.innerHTML = markup
  const byId = name => host.querySelector('#schedule-' + name)
  const on = (node, type, handler) => node.addEventListener(type, handler, { signal })
  const alertSelect = document.getElementById('device-reminder')
  const alertStatus = document.getElementById('alert-status')
  const editorAlert = byId('alert')
  function syncAlert() {
    if (!alertSelect) return
    editorAlert.value = alertSelect.value
    byId('alert-help').textContent = '이 기기의 모든 시간 일정에 즉시 적용됩니다. ' + alertStatus.textContent
  }
  if (alertSelect) {
    editorAlert.replaceChildren(...Array.from(alertSelect.options, option => option.cloneNode(true)))
    on(alertSelect, 'reminderstate', syncAlert)
    on(editorAlert, 'change', () => {
      alertSelect.value = editorAlert.value
      alertSelect.dispatchEvent(new Event('change'))
    })
  } else {
    byId('alert-field').hidden = true
    byId('alert-help').textContent = '미리 알림은 공유 서버에 연결한 뒤 설정할 수 있어요.'
  }
  const planAlerts = alertSelect ? deviceReminders(alertSelect, alertStatus, user, signal) : () => {}
  const list = byId('list')
  const dialog = byId('editor')
  const form = byId('form')
  const fields = form.elements
  const say = (name, text = '') => { byId(name).textContent = text }
  let selectedDate = today()
  let members = new Map([[user.memberId, user.name]])
  let events = null, occurrenceCache, visibleMonth
  let sharedEditing = true
  const isReadOnly = event => !sharedEditing && event?.visibility === 'shared' && event.authorId !== user.memberId
  const month = mountMonth(host.querySelector('#month-host'), {
    loadYear,
    onSelect: selectDate,
    onDayChange: rollDay,
    onCreate(date, trigger) {
      if (selectedDate !== date) selectDate(date)
      readRequest?.abort()
      showEditor(null, trigger)
    },
    onOpen(id, date, trigger) {
      if (selectedDate !== date) selectDate(date)
      const row = Array.from(list.querySelectorAll('[data-event-id]')).find(r => r.dataset.eventId === id)
      if (row) void openFromList(row, trigger)
    },
    onMore(date) {
      if (selectedDate !== date) selectDate(date)
      byId('detail').scrollIntoView({block:'nearest'})
      const first = list.querySelector('button')
      if (first) first.focus({preventScroll:true})
    },
  })
  let listRequest, readRequest, opener, listTimer
  let base = null
  const editorReadOnly = () => isReadOnly(base && (events?.find(event => event.id === base.id) ?? base))
  let pending = false
  let attempt = null
  let uncertain = false
  let conflict = null
  let confirmingDelete = false

  const people = new Map()
  function person(id) {
    if (people.has(id)) return people.get(id)
    const name = members.get(id) ?? '미확인'
    const owner = (id === user.memberId) === (user.role === 'owner')
    const initial = Array.from(name)[0] ?? '?'
    const sameInitial = [...members.values()].filter(member => Array.from(member)[0] === initial).length > 1
    const letter = members.has(id) ? initial + (sameInitial ? (owner ? '1' : '2') : '') : '?'
    const avatar = `<span class="schedule-avatar${owner ? '' : ' schedule-avatar-friend'}" aria-hidden="true">${escape(letter)}</span>`
    const info = { name, avatar, letter, owner }
    people.set(id, info)
    return info
  }

  function renderPeople() {
    const server = conflict?.server
    byId('people').hidden = Boolean(server)
    byId('server-people').hidden = !server
    say('server-author', server ? person(server.authorId).name : '')
    say('server-editor', server ? person(server.updatedBy).name : '')
    if (server) return
    const participants = [['작성', base?.authorId ?? user.memberId]]
    if (base && !conflict) participants.push(['마지막 수정', base.updatedBy])
    byId('people').innerHTML = participants.map(([label, id]) => {
      const { name, avatar } = person(id)
      return `<span class="schedule-person">${avatar}<span><small>${label}</small> <strong>${escape(name)}</strong></span></span>`
    }).join('')
  }

  function renderList() {
    const focusId = list.contains(document.activeElement) ? document.activeElement.dataset.eventId : null
    const key = visibleMonth || selectedDate.slice(0,7)
    if (occurrenceCache?.key !== key || occurrenceCache.source !== events) {
      occurrenceCache = {key, source: events, rows: forMonth(events ?? [], key + '-01')}
    }
    const agenda = occurrenceCache.rows
    month.update({date: selectedDate, events: agenda, person, visibleMonth:key})
    const visible = agenda.filter(event => event.date === selectedDate)
    byId('day').dateTime = selectedDate
    say('day', dateLabel(selectedDate))
    list.innerHTML = visible.map(event => {
      const { name, avatar } = person(event.authorId)
      const time = isAllDay(event) ? '종일' : event.start
        ? (event.end ? `${event.start}–${event.end}` : event.start) : `${event.end} 종료`
      return `<li><button type="button" data-event-id="${escape(event.id)}" class="schedule-row">
        <span class="schedule-row-time">${time}</span>${avatar}<span class="schedule-sr">작성 ${escape(name)}</span>
        <span class="schedule-row-title${event.done ? ' schedule-row-done' : ''}">${escape(event.displayTitle ?? event.title)}</span>
        <span class="schedule-row-meta">${event.visibility === 'private' ? '개인' : '공유'}${isReadOnly(event) ? ' · 읽기 전용' : ''}${event.done ? ' · ✓ 완료' : ''}</span>
        </button></li>`
    }).join('')
    if (focusId) focusList(focusId)
    if (events && byId('retry-list').hidden) say('list-state', visible.length ? '' : '선택한 날짜에 일정이 없어요.')
  }

  function focusList(id) {
    const row = [...list.querySelectorAll('[data-event-id]')].find(item => item.dataset.eventId === id)
    const target = row ?? byId('new')
    target.focus({preventScroll:true})
  }

  // Merge a burst of stream updates with the local save acknowledgement.
  function refresh() {
    if (signal.aborted || listTimer !== undefined) return
    listTimer = setTimeout(() => {
      listTimer = undefined
      void fetchEvents()
    }, 35)
  }

  function applySharedEditing(value) {
    // Discard a read started before a successful settings write.
    listRequest?.abort()
    const wasReadOnly = dialog.open && editorReadOnly()
    updateSharedEditing(value)
    renderList()
    if (dialog.open && wasReadOnly !== editorReadOnly()) syncEditor()
  }

  function updateSharedEditing(value) {
    sharedEditing = value
    onSharedEditing?.(value)
  }

  async function fetchEvents() {
    if (signal.aborted) return
    listRequest?.abort()
    const request = new AbortController()
    listRequest = request
    try {
      const data = await api('events?members=1', undefined, request.signal)
      if (request.signal.aborted || signal.aborted) return
      const wasReadOnly = dialog.open && editorReadOnly()
      events = data.events
      updateSharedEditing(data.sharedEditing !== false)
      planAlerts(events)
      people.clear()
      members = new Map([[user.memberId, user.name], ...data.members.map(member => [member.memberId, member.name])])
      byId('retry-list').hidden = true
      renderList()
      if (dialog.open) {
        renderPeople()
        if (wasReadOnly !== editorReadOnly()) syncEditor()
      }
    } catch {
      if (request.signal.aborted || signal.aborted) return
      say('list-state', '일정 목록을 불러오지 못했어요.')
      byId('retry-list').hidden = false
    }
  }

  function selectDate(date, gridMonth) {
    readRequest?.abort()
    selectedDate = date
    visibleMonth = gridMonth?.slice(0,7)
    say('status')
    renderList()
  }

  function asOccurrence(event) {
    if (event.repeat !== 'weekly' || selectedDate < event.date ||
        (Date.parse(selectedDate) - Date.parse(event.date)) % 604800000 !== 0) return event
    return {...event, anchor: event.date, date: selectedDate, done: event.completed.includes(selectedDate)}
  }

  function updateEditorDate() {
    const date = fields.date.validity.valid ? fields.date.value : ''
    byId('editor-date').dateTime = date
    say('editor-date', date ? dateLabel(date) : '날짜를 선택해 주세요.')
  }

  function syncEditor() {
    const readOnly = editorReadOnly()
    if (readOnly && !pending && !uncertain) confirmingDelete = false
    const locked = pending || uncertain || Boolean(conflict) || confirmingDelete || readOnly
    say('editor-heading', readOnly ? '일정 보기' : base ? '일정 편집' : '일정 추가')
    byId('read-only').hidden = !readOnly
    byId('fields').disabled = locked
    const canChangeScope = !base || base.authorId === user.memberId
    byId('scope').disabled = !canChangeScope
    byId('scope-help').hidden = canChangeScope || readOnly
    for (const input of [fields.startTime, fields.endTime]) {
      input.disabled = fields.allDay.checked
      input.closest('label').hidden = fields.allDay.checked
    }
    const retrySave = uncertain && attempt.payload.action === 'save'
    byId('save').disabled = readOnly || (locked && !retrySave) || pending
    byId('save').textContent = pending && attempt.payload.action === 'save'
      ? '저장 중…' : retrySave ? '다시 저장' : '저장'
    byId('delete').hidden = !base
    byId('delete').disabled = locked
    byId('cancel').disabled = pending
    byId('cancel').textContent = readOnly ? '닫기' : '취소'
    byId('delete-confirm').hidden = !confirmingDelete || readOnly
    byId('cancel-delete').disabled = pending || uncertain
    byId('confirm-delete').disabled = pending || readOnly
    byId('confirm-delete').textContent = pending ? '삭제 중…' : uncertain ? '다시 삭제' : '일정 삭제'
    byId('conflict').hidden = !conflict
    fields.date.readOnly = base?.repeat === 'weekly'
    fields.repeat.disabled = base?.repeat === 'weekly'
    byId('series').hidden = fields.repeat.value !== 'weekly'
    say('done-label', fields.repeat.value === 'weekly' ? '이번 회차 완료' : '완료')
    updateEditorDate()
  }

  function fillForm(event) {
    fields.title.value = event?.title ?? ''
    fields.date.value = event?.date ?? selectedDate
    fields.visibility.value = event?.visibility ?? 'shared'
    fields.allDay.checked = event?.allDay ?? isAllDay(event ?? {})
    fields.startTime.value = event?.start ?? ''
    fields.endTime.value = event?.end ?? ''
    fields.notes.value = event?.notes ?? ''
    fields.done.checked = Boolean(event?.done)
    fields.repeat.value = event?.repeat ?? 'none'
    byId('options').open = !fields.allDay.checked || fields.repeat.value !== 'none'
    syncAlert()
  }

  function draft() {
    return {
      title: fields.title.value,
      date: fields.date.value,
      start: fields.allDay.checked ? null : fields.startTime.value || null,
      end: fields.allDay.checked ? null : fields.endTime.value || null,
      visibility: fields.visibility.value,
      notes: fields.notes.value,
      done: fields.done.checked,
      repeat: fields.repeat.value,
      allDay: fields.allDay.checked,
    }
  }

  function showEditor(event, trigger) {
    opener = trigger
    base = event
    attempt = null
    uncertain = false
    conflict = null
    confirmingDelete = false
    say('error')
    fillForm(event)
    renderPeople()
    syncEditor()
    dialog.showModal()
  }

  function closeEditor() {
    if (pending) return
    if (uncertain && !window.confirm('저장 또는 삭제 결과를 아직 확인하지 못했어요. 입력을 닫을까요?')) return
    const trigger = opener
    dialog.close()
    base = null
    opener = null
    attempt = null
    uncertain = false
    conflict = null
    confirmingDelete = false
    form.reset()
    byId('draft-values').replaceChildren()
    byId('server-values').replaceChildren()
    say('server-author')
    say('server-editor')
    byId('people').replaceChildren()
    if (trigger?.isConnected) trigger.focus({preventScroll:true})
    else focusList(trigger?.dataset.eventId)
  }

  async function openFromList(row, trigger = row) {
    readRequest?.abort()
    const request = new AbortController()
    readRequest = request
    say('status')
    try {
      const { event } = await api('events/' + encodeURIComponent(row.dataset.eventId), undefined, request.signal)
      if (!request.signal.aborted && !signal.aborted) showEditor(asOccurrence(event), trigger)
    } catch (error) {
      if (request.signal.aborted || signal.aborted) return
      say('status', error.status === 404 ? '이 일정을 더 이상 열 수 없어요.' : '일정을 열지 못했어요. 다시 시도해 주세요.')
      if (error.status === 404) void refresh()
    }
  }

  function renderConflict() {
    const { input, server, problem, loading, message } = conflict
    say('conflict-message', message)
    byId('draft-values').innerHTML = comparison(input)
    byId('server-values').innerHTML = server ? comparison({ ...server, allDay: isAllDay(server) }) : ''
    say('server-error', loading ? '서버에서 최신 일정을 확인하고 있어요.' : problem ?? '')
    byId('recheck').hidden = loading || server !== undefined
    byId('use-server').hidden = loading || server === undefined
    byId('keep-draft').hidden = loading || server === undefined
    say('use-server', server === null ? '목록으로 돌아가기' : '서버 일정 사용')
    say('keep-draft', server === null ? '입력을 새 개인 일정으로 옮기기' : '내 입력으로 계속')
    renderPeople()
    syncEditor()
  }

  async function checkConflict(attemptedConflict) {
    attemptedConflict.loading = true
    renderConflict()
    try {
      const { event } = await api('events/' + encodeURIComponent(base.id), undefined, signal)
      if (conflict !== attemptedConflict || signal.aborted) return
      attemptedConflict.server = asOccurrence(event)
    } catch (error) {
      if (conflict !== attemptedConflict || signal.aborted) return
      if (error.status === 404) attemptedConflict.server = null
      attemptedConflict.problem = error.status === 404
        ? '이 일정이 삭제됐거나 내가 볼 수 없게 바뀌었어요.'
        : '서버 일정을 불러오지 못했어요. 다시 확인해 주세요.'
    }
    attemptedConflict.loading = false
    renderConflict()
    if (document.activeElement === byId('conflict-title')) {
      byId('conflict').scrollIntoView({ block: 'start' })
    }
  }

  async function write(payload, input) {
    if (pending || conflict || editorReadOnly()) return
    const signature = JSON.stringify(payload)
    const replay = attempt?.signature === signature
    if (!replay) {
      attempt = { signature, payload: { ...payload, requestId: crypto.randomUUID() } }
    }
    pending = true
    uncertain = false
    say('error')
    syncEditor()
    try {
      const result = await api('events', attempt.payload, signal)
      if (signal.aborted) return
      pending = false
      closeEditor()
      if (result.event) selectDate(payload.occurrence || result.event.date)
      say('status', result.event ? '저장했어요.' : '일정을 삭제했어요.')
      void refresh()
    } catch (error) {
      if (signal.aborted) return
      pending = false
      const unavailableReplay = !base && replay && error.status === 404
      if (unavailableReplay || (base && (error.status === 409 || error.status === 404))) {
        attempt = null
        confirmingDelete = false
        conflict = {
          input,
          message: error.status === 409
            ? '편집 중에 서버 일정이 바뀌었어요. 두 내용을 확인해 주세요.'
            : '이 일정에 변경을 적용할 수 없어요. 서버 상태를 확인해 주세요.',
        }
        if (unavailableReplay) {
          conflict.server = null
          conflict.problem = '저장했던 일정이 삭제됐거나 내가 볼 수 없게 바뀌었어요.'
          renderConflict()
        } else {
          void checkConflict(conflict)
        }
        byId('conflict-title').focus({ preventScroll: true })
        byId('conflict').scrollIntoView({ block: 'start' })
        void refresh()
        return
      }
      if (error.status === 403) void refresh()
      uncertain = !error.status || error.status >= 500
      say('error', uncertain
        ? '연결 문제로 처리 결과를 확인하지 못했어요. 같은 요청을 다시 보낼 수 있어요.'
        : error.message || '일정을 처리하지 못했어요. 다시 시도해 주세요.')
      syncEditor()
      byId(payload.action === 'delete' ? 'confirm-delete' : 'save').focus()
    }
  }

  function resolveConflict(keepDraft) {
    if (!conflict || conflict.loading || conflict.server === undefined) return
    const { input, server } = conflict
    if (!keepDraft && !server) {
      closeEditor()
      return
    }
    base = server
    conflict = null
    const next = keepDraft
      ? { ...input, visibility: !server ? 'private' : server.authorId === user.memberId ? input.visibility : server.visibility }
      : server
    fillForm(next)
    say('error')
    renderPeople()
    syncEditor()
    fields.title.focus()
  }

  on(fields.repeat, 'change', syncEditor)
  on(byId('retry-list'), 'click', refresh)
  const quickAdd = document.getElementById('month-add')
  if (quickAdd) {
    quickAdd.hidden = false
    on(quickAdd, 'click', () => {
      readRequest?.abort()
      showEditor(null, quickAdd)
    })
  }
  on(byId('new'), 'click', event => {
    readRequest?.abort()
    showEditor(null, event.currentTarget)
  })
  on(list, 'click', event => {
    const row = event.target.closest('[data-event-id]')
    if (row) void openFromList(row)
  })
  on(fields.date, 'change', updateEditorDate)
  on(fields.allDay, 'change', () => {
    if (!fields.allDay.checked) byId('options').open = true
    syncEditor()
  })
  on(form, 'submit', event => {
    event.preventDefault()
    event.stopPropagation()
    if (pending || conflict || confirmingDelete || editorReadOnly()) return
    if (uncertain) return void write(JSON.parse(attempt.signature), draft())
    const { allDay, ...input } = draft()
    if (input.start && input.end && input.end < input.start) {
      say('error', '종료가 시작보다 이릅니다. 종료 시간을 확인해 주세요.')
      byId('options').open = true
      fields.endTime.focus()
      return
    }
    if (!allDay && !input.start && !input.end) {
      say('error', '시작 또는 종료 시간을 입력하거나 종일을 선택해 주세요.')
      byId('options').open = true
      fields.startTime.focus()
      return
    }
    const version = base ? { id: base.id, version: base.version } : {}
    const series = base?.repeat === 'weekly' ? {date: base.anchor || base.date, occurrence: base.date} : {}
    void write({ action: 'save', ...input, ...version, ...series }, { ...input, allDay })
  })
  on(byId('delete'), 'click', () => {
    if (!base || editorReadOnly()) return
    confirmingDelete = true
    say('error')
    say('delete-message', base.repeat === 'weekly'
      ? (base.visibility === 'shared' ? '두 사람의 달력에서 모든 반복 회차를 삭제할까요?' : '모든 반복 회차를 삭제할까요?')
      : base.visibility === 'shared'
      ? '이 공유 일정을 삭제하면 두 사람의 달력에서 사라져요.'
      : '이 개인 일정을 내 달력에서 삭제할까요?')
    syncEditor()
    byId('cancel-delete').focus()
  })
  on(byId('cancel-delete'), 'click', () => {
    confirmingDelete = false
    say('error')
    syncEditor()
    byId('delete').focus()
  })
  on(byId('confirm-delete'), 'click', () => {
    void write({ action: 'delete', id: base.id, version: base.version }, draft())
  })
  on(byId('cancel'), 'click', closeEditor)
  on(dialog, 'cancel', event => {
    event.preventDefault()
    if (confirmingDelete && !pending && !uncertain) byId('cancel-delete').click()
    else closeEditor()
  })
  on(byId('recheck'), 'click', () => { if (conflict) void checkConflict(conflict) })
  on(byId('use-server'), 'click', () => resolveConflict(false))
  on(byId('keep-draft'), 'click', () => resolveConflict(true))

  say('list-state', '일정을 불러오고 있어요.')
  let lastToday = today()
  function rollDay(day) {
    occurrenceCache = null
    if (!dialog.open && selectedDate === lastToday) selectDate(day)
    else renderList()
    lastToday = day
    if (events) planAlerts(events)
  }
  renderList()
  void refresh()
  return {
    refresh,
    applySharedEditing,
    reload() {
      clearTimeout(listTimer)
      listTimer = undefined
      return fetchEvents()
    },
    dispose() {
      clearTimeout(listTimer)
      if (quickAdd) quickAdd.hidden = true
      month.dispose()
      lifetime.abort()
      listRequest?.abort()
      readRequest?.abort()
      host.replaceChildren()
    },
  }
}
