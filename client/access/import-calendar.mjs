import {maxImportBytes, maxImportRows, parseCalendarTask} from './calendar-task.mjs'
import {today} from '../dates/index.mjs'

export const importPanel = `
<section class="line">
  <div id="calendar-import-live" hidden>
    <p id="calendar-import-live-help" class="muted"></p>
    <div class="calendar-import-buttons">
      <button class="primary" type="button" id="sync-calendar-year" aria-describedby="calendar-import-live-help">올해 일정 동기화</button>
      <button type="button" id="open-calendar-import-alternative">파일로 가져오기</button>
    </div>
    <p id="calendar-import-live-status" role="status"></p>
  </div>
  <button type="button" id="open-calendar-import">기존 캘린더와 데이터 동기화</button>
</section>
<dialog id="calendar-import" class="calendar-import" aria-labelledby="calendar-import-title">
  <h2 id="calendar-import-title">기존 캘린더에서 일정 가져오기</h2>
  <p class="muted">CalendarTask에서 이 달력으로 새 항목만 추가합니다.</p>
  <ol class="muted">
    <li>CalendarTask에서 <strong>내보내기 → 텍스트 파일 → 항상</strong>을 선택한 뒤 저장하세요.</li>
    <li>방금 내보낸 .txt 파일을 선택하고 중복을 확인하세요.</li>
  </ol>
  <p class="muted" id="calendar-export-status" role="status"></p>
  <label>텍스트 파일<input type="file" id="calendar-import-file" accept=".txt,text/plain"></label>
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
  limit: '일정이 너무 많거나 내용이 너무 커요. 기간을 나눈 파일로 가져와 주세요.',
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
  const file = root.querySelector('#open-calendar-import-alternative')
  const help = root.querySelector('#calendar-import-live-help')
  const status = root.querySelector('#calendar-import-live-status')
  const currentYear = () => Number(today().slice(0,4))
  let year
  const showYear = value => {
    year = value
    help.textContent = year + '년 1월 1일~12월 31일 일정을 CalendarTask에서 이 달력으로만 가져와 두 사람의 공유 일정으로 바로 저장해요. 원본의 날짜나 문구가 바뀌면 새 일정으로 추가될 수 있어요.'
  }
  showYear(currentYear())
  root.querySelector('#calendar-import-live').hidden = false
  root.querySelector('#open-calendar-import').hidden = true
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
  let source = '', checked, busy = false, saving = false, session
  const display = () => {
    file.disabled = busy
    exit.disabled = saving
    visibility.disabled = busy
    preview.disabled = busy || !source
    scope.hidden = save.hidden = !(checked?.added > 0)
    save.disabled = busy
  }
  const reset = () => {
    source = ''
    checked = undefined
    file.value = ''
    visibility.value = 'private'
    feedback.textContent = exportStatus.textContent = ''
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
  find('open-calendar-import-alternative').addEventListener('click', showImport)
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
    source = ''
    checked = undefined
    visibility.value = 'private'
    feedback.textContent = ''
    busy = true
    display()
    try {
      if (!selected) return
      if (selected.size > maxImportBytes) throw Error('TOO_MANY')
      const text = new TextDecoder('utf-8',{fatal:true}).decode(await selected.arrayBuffer())
      if (opened.signal.aborted) return
      const rows = parseCalendarTask(text, maxImportRows)
      source = text
      feedback.textContent = '파일에서 ' + rows.length + '건을 읽었어요.'
    } catch (error) {
      if (!opened.signal.aborted) feedback.textContent = error.message === 'TOO_MANY'
        ? '파일이 너무 크거나 일정이 너무 많아요. 기간을 나눠 다시 내보내 주세요.'
        : 'CalendarTask에서 내보낸 UTF-8 텍스트 파일을 선택해 주세요.'
    } finally {
      if (session === opened) {
        busy = false
        display()
      }
    }
  })
  const send = async action => {
    const opened = session
    saving = action === 'save'
    if (!saving) checked = undefined
    busy = true
    display()
    feedback.textContent = saving ? '일정을 가져오고 있어요.' : '기존 일정과 비교하고 있어요.'
    try {
      const signal = AbortSignal.any([opened.signal, AbortSignal.timeout(30000)])
      const result = await api('import/calendar-task',{action,text:source,visibility:visibility.value},signal)
      if (opened.signal.aborted || !dialog.isConnected) return
      if (saving) {
        reset()
        feedback.textContent = '가져온 일정 ' + result.added + '건 · 이미 옮긴 일정 ' + result.skipped + '건'
        onSaved()
      } else {
        checked = result
        feedback.textContent = '전체 ' + result.input + '건 · 새 일정 ' + result.added + '건 · 중복 ' + result.skipped + '건'
      }
    } catch (error) {
      if (!opened.signal.aborted) feedback.textContent = error.status && error.status < 500
        ? error.message : '처리 결과를 확인하지 못했어요. 같은 파일로 다시 시도할 수 있어요.'
    } finally {
      if (session === opened) {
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
  return {isBusy:busyWithYear,dispose}
}
