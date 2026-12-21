import {maxImportBytes, maxImportRows, parseCalendarTask, splitCalendarTask} from './calendar-task.mjs'
import {today} from '../dates/index.mjs'

export const importPanel = `
<section class="line">
  <p id="calendar-import-live-help" class="muted" hidden></p>
  <div class="calendar-import-buttons">
    <button class="primary" type="button" id="sync-calendar-year" aria-describedby="calendar-import-live-help" hidden>올해 일정 동기화</button>
    <button type="button" id="open-calendar-import">전체 기간 가져오기</button>
  </div>
  <p id="calendar-import-live-status" role="status"></p>
</section>
<dialog id="calendar-import" class="calendar-import" aria-labelledby="calendar-import-title">
  <h2 id="calendar-import-title">기존 캘린더에서 일정 가져오기</h2>
  <p class="muted">내보낸 파일에 있는 모든 연도를 확인하고 아직 가져오지 않은 일정만 추가합니다.</p>
  <ol class="muted">
    <li>CalendarTask에서 <strong>내보내기 → 텍스트 파일 → 항상</strong>을 선택한 뒤 저장하세요.</li>
    <li>방금 내보낸 .txt 파일을 선택하고 중복을 확인하세요.</li>
  </ol>
  <p class="muted" id="calendar-export-status" role="status"></p>
  <label>텍스트 파일<input type="file" id="calendar-import-file" accept=".txt,text/plain"></label>
  <p id="calendar-import-summary" role="status"></p>
  <p class="muted" id="calendar-import-privacy">중복을 확인하면 파일 내용을 이 달력 서버로 보내 기존 일정과 비교합니다. 확인만으로는 일정이 저장되지 않습니다.</p>
  <button type="button" id="calendar-import-preview" aria-describedby="calendar-import-privacy" disabled>서버에서 중복 확인</button>
  <label id="calendar-import-scope" hidden>새 일정 공개 범위
    <select id="calendar-import-visibility">
      <option value="private">개인 · 나만</option>
      <option value="shared">공유 · 둘이</option>
    </select>
  </label>
  <p class="muted">이미 가져온 항목은 중복으로 건너뜁니다. 원본 날짜나 문구가 달라진 항목은 새 일정으로 추가될 수 있습니다.</p>
  <p id="calendar-import-status" role="status" aria-live="polite"></p>
  <div class="actions">
    <button type="button" id="calendar-import-close">닫기</button>
    <button class="primary" type="button" id="calendar-import-save" hidden>가져오기</button>
  </div>
</dialog>`

function desktopBridgeAtLeast(minor) {
  const bridge = window.chrome?.webview
  const version = /^(\d+)\.(\d+)\.(\d+)$/.exec(window.calendarDesktopVersion || '')
  return bridge && version && (Number(version[1]) > 0 || Number(version[2]) >= minor) ? bridge : null
}

async function openCalendarTask(signal) {
  const bridge = desktopBridgeAtLeast(5)
  if (!bridge) return null
  const id = crypto.randomUUID()
  return new Promise(resolve => {
    const stop = AbortSignal.any([signal, AbortSignal.timeout(5000)])
    const receive = event => {
      if (event.data?.id === id) {
        stop.removeEventListener('abort', expired)
        bridge.removeEventListener('message', receive)
        resolve(event.data.ok === true)
      }
    }
    const expired = () => {
      bridge.removeEventListener('message', receive)
      resolve(false)
    }
    stop.addEventListener('abort', expired, {once:true})
    bridge.addEventListener('message', receive)
    try { bridge.postMessage({type:'calendar-desktop',id,action:'calendar-export'}) }
    catch { stop.removeEventListener('abort', expired); expired() }
  })
}

const liveErrors = {
  config: 'CalendarTask에서 설정 복사 후 Windows 트레이의 CalendarTask 연결을 여세요. 연결 토큰은 채팅이나 게시물로 공유하지 마세요.',
  disabled: 'CalendarTask의 AI 작업 플랫폼에서 ‘AI 앱이 일정을 기록하도록 허용’을 켜면 읽기와 쓰기를 함께 허용해요. 원할 때만 켜고 다시 시도하세요. 파일로도 가져올 수 있어요.',
  unsupported: '설치된 CalendarTask 버전을 확인할 수 없어요. 파일로 가져와 주세요.',
  unavailable: 'CalendarTask를 실행한 뒤 다시 시도하세요. 파일로도 가져올 수 있어요.',
  cancelled: 'CalendarTask 일정 읽기를 취소했어요. 원할 때 다시 시도할 수 있어요.',
  busy: 'CalendarTask에서 이전 요청을 처리하고 있어요. 잠시 후 다시 눌러 주세요.',
  timeout: 'CalendarTask 응답이 늦어요. 다시 시도하거나 파일로 가져와 주세요.',
  limit: '일정이 너무 많거나 내용이 너무 커요. 전체 기간 가져오기로 내보낸 파일을 선택해 주세요.',
  format: '일정 형식이나 연도를 확인하지 못했어요. 다시 시도하거나 파일로 가져와 주세요.',
  changed: '읽는 중에 CalendarTask의 달력이 바뀌었어요. 원하는 달력을 선택한 뒤 다시 시도하세요.',
  failed: 'CalendarTask 일정을 읽지 못했어요. 다시 시도하거나 파일로 가져와 주세요.',
}

function readCalendarYear(bridge, lifetime) {
  const id = crypto.randomUUID()
  const signal = AbortSignal.any([lifetime, AbortSignal.timeout(150000)])
  return new Promise(resolve => {
    const finish = result => {
      signal.removeEventListener('abort', expired)
      bridge.removeEventListener('message', receive)
      resolve(result)
    }
    const expired = () => finish({ok:false,error:'timeout'})
    const receive = event => {
      if (event.data?.type === 'calendar-import' && event.data.id === id) finish(event.data)
    }
    signal.addEventListener('abort', expired, {once:true})
    bridge.addEventListener('message', receive)
    // Call synchronously from the trusted click. WebView2 verifies the popup gesture.
    try { window.open('/__calendar-task-import/' + id, '_blank') }
    catch { finish({ok:false,error:'failed'}) }
  })
}

function validateYearText(text, year) {
  if (typeof text !== 'string') return 'format'
  if (text.length > maxImportBytes || new TextEncoder().encode(text).byteLength > maxImportBytes)
    return 'limit'
  if (text.length === 0) return null
  try {
    const rows = parseCalendarTask(text, maxImportRows)
    return rows.every(row => Number(row.date.slice(0,4)) === year) ? null : 'format'
  } catch (error) {
    return error.message === 'TOO_MANY' ? 'limit' : 'format'
  }
}

function mountLiveImport(root, bridge, lifetime, api, onSaved) {
  let pending = false
  if (!bridge) return () => pending
  const button = root.querySelector('#sync-calendar-year')
  const file = root.querySelector('#open-calendar-import')
  const help = root.querySelector('#calendar-import-live-help')
  const status = root.querySelector('#calendar-import-live-status')
  const currentYear = () => Number(today().slice(0,4))
  let year
  const showYear = value => {
    year = value
    help.textContent = year + '년 1월 1일~12월 31일 일정을 CalendarTask에서 이 달력으로만 가져와 두 사람의 공유 일정으로 바로 저장해요. 원본의 날짜나 문구가 바뀌면 새 일정으로 추가될 수 있어요.'
  }
  showYear(currentYear())
  help.hidden = false
  button.hidden = false
  const active = () => !lifetime.aborted && root.isConnected
  const failure = code => Object.hasOwn(liveErrors, code) ? liveErrors[code] : liveErrors.failed
  button.addEventListener('click', async event => {
    if (!event.isTrusted || pending || !active()) return
    const expectedYear = currentYear()
    if (expectedYear !== year) {
      showYear(expectedYear)
      status.textContent = '새로 표시된 연도를 확인한 뒤 다시 눌러 주세요.'
      return
    }
    pending = button.disabled = file.disabled = true
    status.textContent = expectedYear + '년 CalendarTask 일정을 읽고 있어요.'
    try {
      const result = await readCalendarYear(bridge, lifetime)
      if (!active()) return
      if (result.ok !== true) {
        status.textContent = failure(result.error)
        return
      }
      const issue = result.year !== expectedYear || currentYear() !== expectedYear
        ? 'format' : validateYearText(result.text, expectedYear)
      if (issue) {
        status.textContent = failure(issue)
        return
      }
      if (!result.text) {
        status.textContent = expectedYear + '년 CalendarTask 일정이 없어요.'
        return
      }
      status.textContent = '공유 일정으로 저장하고 있어요.'
      const signal = AbortSignal.any([lifetime, AbortSignal.timeout(30000)])
      const saved = await api('import/calendar-task',{text:result.text,action:'save',visibility:'shared'},signal)
      if (!active()) return
      status.textContent = '공유로 가져온 일정 ' + saved.added + '건 · 이미 옮긴 일정 ' + saved.skipped + '건'
      onSaved()
    } catch (error) {
      if (active()) status.textContent = error.status && error.status < 500
        ? error.message : '처리 결과를 확인하지 못했어요. 같은 일정으로 다시 시도할 수 있어요.'
    } finally {
      pending = button.disabled = file.disabled = false
    }
  }, {signal:lifetime})
  return () => pending
}

export function mountCalendarImport(root, api, onSaved) {
  const lifetime = new AbortController()
  const busyWithYear = mountLiveImport(root, desktopBridgeAtLeast(6), lifetime.signal, api, onSaved)
  const find = id => root.querySelector('#' + id)
  const dialog = find('calendar-import'), file = find('calendar-import-file')
  const preview = find('calendar-import-preview'), save = find('calendar-import-save')
  const exit = find('calendar-import-close'), visibility = find('calendar-import-visibility')
  const scope = find('calendar-import-scope'), feedback = find('calendar-import-status')
  const exportStatus = find('calendar-export-status')
  const summary = find('calendar-import-summary')
  let batches = [], checked, attempt, busy = false, saving = false, session
  const display = () => {
    const continuingSave = attempt?.action === 'save'
    file.disabled = busy
    exit.disabled = saving
    visibility.disabled = busy || continuingSave
    preview.disabled = busy || !batches.length || continuingSave
    scope.hidden = save.hidden = !(checked?.added > 0)
    save.disabled = busy
    preview.textContent = attempt?.action === 'preview' ? '중복 확인 이어서' : '서버에서 중복 확인'
    save.textContent = continuingSave ? '가져오기 이어서' : '가져오기'
  }
  const reset = () => {
    batches = []
    checked = attempt = undefined
    file.value = ''
    visibility.value = 'private'
    summary.textContent = feedback.textContent = exportStatus.textContent = ''
  }
  const showImport = async () => {
    if (dialog.open || busyWithYear()) return
    reset()
    const opened = session = new AbortController()
    dialog.showModal()
    display()
    const result = await openCalendarTask(opened.signal)
    if (opened.signal.aborted || !dialog.isConnected || result === null) return
    exportStatus.textContent = result ? 'CalendarTask 화면에서 내보내기 → 텍스트 파일 → 항상으로 저장하세요.'
      : 'CalendarTask의 내보내기 메뉴를 직접 열어 주세요.'
  }
  find('open-calendar-import').addEventListener('click', showImport)
  dialog.addEventListener('cancel', event => {
    if (saving) event.preventDefault()
  })
  dialog.addEventListener('close', () => {
    session?.abort()
    busy = false
    reset()
  })
  exit.addEventListener('click', () => dialog.close())
  file.addEventListener('change', async () => {
    const selected = file.files[0], opened = session
    batches = []
    checked = attempt = undefined
    visibility.value = 'private'
    summary.textContent = feedback.textContent = ''
    busy = true
    display()
    try {
      if (!selected) return
      const text = new TextDecoder('utf-8',{fatal:true}).decode(await selected.arrayBuffer())
      if (opened.signal.aborted) return
      const rows = parseCalendarTask(text)
      batches = splitCalendarTask(rows)
      let first = rows[0].date, last = first
      for (const {date} of rows) {
        if (date < first) first = date
        if (date > last) last = date
      }
      summary.textContent = '기간 ' + first + ' ~ ' + last + ' · ' + rows.length + '건'
      feedback.textContent = '파일에서 ' + rows.length + '건을 읽었어요.'
    } catch (error) {
      if (!opened.signal.aborted) feedback.textContent = error.message === 'DATE_TOO_LARGE'
        ? error.date + ' 하루 일정이 처리 한도를 넘었어요. 어떤 일정도 저장하지 않았어요.'
        : 'CalendarTask에서 내보낸 UTF-8 텍스트 파일을 선택해 주세요.'
    } finally {
      if (session === opened) {
        busy = false
        display()
      }
    }
  })
  const send = async action => {
    if (busy || !batches.length || (action === 'save' && !(checked?.added > 0))) return
    const opened = session
    if (attempt?.action !== action) {
      attempt = {action, next:0, input:0, added:0, skipped:0, visibility:visibility.value}
      if (action === 'preview') checked = undefined
    }
    const progress = attempt
    saving = action === 'save'
    busy = true
    display()
    const active = () => !opened.signal.aborted && dialog.isConnected
    const step = saving ? '저장' : '중복 확인'
    try {
      while (progress.next < batches.length) {
        feedback.textContent = step + ' 중 · ' + progress.input + '건 처리'
        const batch = batches[progress.next]
        const signal = AbortSignal.any([opened.signal, AbortSignal.timeout(30000)])
        const result = await api('import/calendar-task',{action,text:batch.text,visibility:progress.visibility},signal)
        if (!active()) return
        if (result.input !== batch.count || !Number.isInteger(result.added) || result.added < 0 ||
            result.added > batch.count || result.skipped !== batch.count - result.added) {
          throw Error('IMPORT_RESULT')
        }
        progress.input += result.input
        progress.added += result.added
        progress.skipped += result.skipped
        progress.next++
      }
      if (saving) {
        reset()
        feedback.textContent = '가져온 일정 ' + progress.added + '건 · 이미 옮긴 일정 ' + progress.skipped + '건'
      } else {
        checked = progress
        attempt = undefined
        feedback.textContent = '전체 ' + checked.input + '건 · 새 일정 ' + checked.added + '건 · 중복 ' + checked.skipped + '건'
      }
    } catch (error) {
      if (active()) {
        const counts = saving ? ' · 새로 저장 ' + progress.added + '건 · 중복 ' + progress.skipped + '건' : ''
        const reason = error.status === 429 ? '요청이 많아요. 1분 뒤 이어서 눌러 주세요.'
          : error.status && error.status < 500 ? error.message : '남은 처리 결과를 확인하지 못했어요.'
        feedback.textContent = step + ' ' + progress.input + '건 확인' + counts + '. ' + reason +
          ' 같은 파일로 다시 시도할 수 있어요.'
      }
    } finally {
      if (session === opened) {
        if (saving && progress.added > 0 && active()) onSaved()
        busy = saving = false
        display()
      }
    }
  }
  preview.addEventListener('click', () => void send('preview'))
  save.addEventListener('click', () => void send('save'))
  const dispose = () => {
    lifetime.abort()
    session?.abort()
    reset()
  }
  window.addEventListener('pagehide', dispose, {once:true,signal:lifetime.signal})
  return {isBusy:()=>busy || busyWithYear(),dispose}
}
