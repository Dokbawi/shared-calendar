import {version, changes} from '/updates/release.mjs'

const AUTO_KEY = 'calendar.autoUpdate'
const SEEN_KEY = 'calendar.seenUpdate'
const DESKTOP_SEEN_PREFIX = 'calendar.seenDesktopUpdate.'
const APPLIED_KEY = 'calendar.appliedUpdate'
const RESTART_WEB_KEY = 'calendar.webUpdateAfterDesktop'
const WORKER_URL = '/reminders-sw.js'
const MAX_DESKTOP_PACKAGE = 8 * 1024 * 1024
const versionPattern = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/

export const installGuide = `<details id="install-help" class="calendar-install">
  <summary>설치 방법</summary>
  <dl>
    <dt>Android</dt><dd>Chrome에서 달력을 열고 메뉴의 홈 화면에 추가 → 설치를 선택하세요.</dd>
    <dt>iPhone</dt><dd>Safari에서 달력을 열고 공유 → 홈 화면에 추가에서 웹 앱으로 열기를 켜세요.</dd>
    <dt>Windows 웹앱</dt><dd>Edge에서 메뉴 → 추가 도구 → 앱 → 이 사이트를 앱으로 설치를 선택하세요.</dd>
    <dt>Windows 바탕화면 앱</dt><dd><a id="windows-download" href="/api/desktop/install" download hidden>Windows 설치 ZIP 받기</a>
    연결이 승인된 Windows 브라우저에서 ZIP을 받아 모두 풀고 Start-Calendar.cmd를 여세요.</dd>
  </dl>
  <p class="muted">설치한 앱에서 초대 링크를 붙여넣으세요. 간편 초대라면 별도로 받은 6자리 번호를 입력하세요.</p>
</details>`

export const updatePanel = `<section id="calendar-updates" class="line calendar-updates" aria-labelledby="update-heading">
  <h2 id="update-heading">업데이트</h2>
  <dl class="update-versions">
    <div><dt>현재 버전</dt><dd id="update-current"></dd></div>
    <div id="update-available-row" hidden><dt>새 버전</dt><dd id="update-available"></dd></div>
    <div id="desktop-current-row" hidden><dt>Windows 앱 버전</dt><dd id="desktop-current"></dd></div>
    <div id="desktop-available-row" hidden><dt>새 Windows 앱 버전</dt><dd id="desktop-available"></dd></div>
  </dl>
  <p id="update-status" role="status" class="muted"></p>
  <p id="desktop-update-status" role="status" class="muted" hidden></p>
  <details id="update-details"><summary>변경점</summary><ul id="update-changes"></ul></details>
  <div class="update-controls">
    <label id="auto-update-control"><input id="auto-update" type="checkbox" role="switch" aria-describedby="auto-update-note">자동 업데이트</label>
    <button type="button" class="primary" id="update-now">업데이트</button>
  </div>
  <p class="muted" id="auto-update-note">자동 적용은 이 기기에서만 사용하며, 편집과 기기 연결이 끝난 뒤 진행해요.</p>
  <dialog id="desktop-restarting" aria-labelledby="desktop-restart-message">
    <p id="desktop-restart-message" role="status">Windows 앱을 다시 열고 있어요.</p>
  </dialog>
</section>`

function stored(key, value, temporary = false) {
  try {
    const storage = temporary ? sessionStorage : localStorage
    if (value === undefined) return storage.getItem(key)
    storage.setItem(key, value)
  } catch { /* Tracking preferences can be unavailable in private browsing. */ }
}

function newer(candidate, installed = version) {
  if (typeof candidate !== 'string' || !versionPattern.test(candidate) || !versionPattern.test(installed)) return false
  const current = installed.split('.').map(Number)
  const offered = candidate.split('.').map(Number)
  const changed = offered.findIndex((part, index) => part !== current[index])
  return changed !== -1 && offered[changed] > current[changed]
}

function releaseInfo(data) {
  if (typeof data?.version !== 'string' || !versionPattern.test(data.version) ||
      !Array.isArray(data.changes) || data.changes.length > 30 ||
      !data.changes.every(change => typeof change === 'string' && change.length <= 350)) {
    throw new Error('Invalid release metadata')
  }
  return data
}

function send(worker, type, targetVersion, signal, milliseconds) {
  return new Promise((resolve, reject) => {
    const channel = new MessageChannel()
    const timeout = setTimeout(() => finish(reject, new Error('Update timed out')), milliseconds)
    function aborted() { finish(reject, signal.reason) }
    function finish(settle, result) {
      clearTimeout(timeout)
      signal.removeEventListener('abort', aborted)
      channel.port1.close()
      settle(result)
    }
    if (signal.aborted) return aborted()
    signal.addEventListener('abort', aborted, {once:true})
    channel.port1.onmessage = event => finish(resolve, event.data)
    try { worker.postMessage({type, version:targetVersion}, [channel.port2]) }
    catch (error) { finish(reject, error) }
  })
}

function sendDesktop(bridge, action, release, signal, archive) {
  const type = 'calendar-desktop'
  const id = crypto.randomUUID()
  const request = AbortSignal.any([signal, AbortSignal.timeout(action === 'stage' ? 45000 : 8000)])
  return new Promise((resolve, reject) => {
    function receive(event) {
      if (event.data?.type !== type || event.data.id !== id) return
      finish(resolve, event.data)
    }
    function aborted() { finish(reject, request.reason) }
    function finish(settle, result) {
      bridge.removeEventListener('message', receive)
      request.removeEventListener('abort', aborted)
      settle(result)
    }
    if (request.aborted) return aborted()
    request.addEventListener('abort', aborted, {once:true})
    bridge.addEventListener('message', receive)
    try {
      bridge.postMessage({type, action, id, release, ...(archive === undefined ? {} : {package:archive})})
    } catch (error) {
      finish(reject, error)
    }
  })
}

async function fetchDesktopRelease(signal) {
  const response = await fetch('/api/desktop/release', {
    cache:'no-store', redirect:'error', signal:AbortSignal.any([signal, AbortSignal.timeout(10000)]),
  })
  if (response.status === 404) return null
  if (!response.ok) throw new Error('Desktop release request failed')
  const {payload, signature} = await response.json()
  if (typeof payload !== 'string' || !payload || payload.length > 1024 ||
      typeof signature !== 'string' || signature.length !== 88) throw new Error('Invalid desktop release')
  return {payload, signature}
}

async function downloadDesktop(signal) {
  const response = await fetch('/api/desktop/package', {
    cache:'no-store', redirect:'error', signal:AbortSignal.any([signal, AbortSignal.timeout(45000)]),
  })
  if (!response.ok || !response.body) throw new Error('Desktop package unavailable')
  const chunks = []
  const reader = response.body.getReader()
  let length = 0
  try {
    while (true) {
      const {done, value} = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > MAX_DESKTOP_PACKAGE) {
        await reader.cancel()
        throw new Error('Desktop package too large')
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(reader.result.split(',')[1])
    reader.onerror = () => reject(reader.error)
    reader.readAsDataURL(new Blob(chunks))
  })
}

export function mountUpdates(host, alert, canApply) {
  const lifecycle = new AbortController()
  const {signal} = lifecycle
  const element = id => host.querySelector('#' + id)
  const toggle = element('auto-update')
  const button = element('update-now')
  const status = element('update-status')
  const rows = element('update-available-row')
  const available = element('update-available')
  const notes = element('update-changes')
  const autoHelp = element('auto-update-note')
  const desktopStatus = element('desktop-update-status')
  const restartDialog = element('desktop-restarting')
  restartDialog.addEventListener('cancel', event => event.preventDefault(), {signal})
  const installed = window.calendarDesktopVersion
  const webview = window.chrome?.webview
  const bridge = typeof installed === 'string' && versionPattern.test(installed) &&
    typeof webview?.postMessage === 'function' ? webview : null
  const webLabel = bridge ? '달력 기능 ' : ''
  const windows = navigator.userAgentData?.platform === 'Windows' || /\bWindows\b/.test(navigator.userAgent)
  const installDownload = windows && !webview ? element('windows-download') : null
  element('desktop-current-row').hidden = !bridge
  if (bridge) element('desktop-current').textContent = installed
  const workerAvailable = 'serviceWorker' in navigator
  const automaticAvailable = workerAvailable || !!bridge
  let registration = workerAvailable
    ? navigator.serviceWorker.register(WORKER_URL, {updateViaCache:'none'}).catch(() => null)
    : Promise.resolve(null)
  let offered, staged, activated, retryTimer, checking = false, pending = false
  let desktopOffer, desktopStaged, relaunching = false
  const [afterRestartDesktop, restartWebVersion] = bridge ? (stored(RESTART_WEB_KEY) ?? '').split(' ') : []
  let afterRestartWeb = afterRestartDesktop === installed ? restartWebVersion : undefined
  let manual = false
  let announced = stored(SEEN_KEY)
  const announcedDesktop = new Set()
  let wasEnabled = stored(AUTO_KEY) !== 'off'
  const applied = stored(APPLIED_KEY, undefined, true) === version
  if (applied) stored(APPLIED_KEY, '', true)

  function announce(message) {
    if (signal.aborted) return
    alert.hidden = false
    alert.querySelector('span').textContent = message
  }

  function announceUpdates() {
    const versions = []
    if (offered && announced !== offered.version) {
      announced = offered.version
      stored(SEEN_KEY, announced)
      versions.push('달력 새 버전 ' + announced)
    }
    if (desktopOffer) {
      const desktopVersion = desktopOffer.version
      const seenKey = DESKTOP_SEEN_PREFIX + desktopVersion
      if (!announcedDesktop.has(desktopVersion) && !stored(seenKey)) {
        announcedDesktop.add(desktopVersion)
        stored(seenKey, '1')
        versions.push('Windows 앱 새 버전 ' + desktopVersion)
      }
    }
    if (versions.length) announce(versions.join(' · ') + '이 나왔어요.')
  }

  function displayChanges(items) {
    const entries = items.map(item => {
      const paragraph = document.createElement('li')
      paragraph.textContent = item
      return paragraph
    })
    notes.replaceChildren(...entries)
    element('update-details').hidden = !entries.length
  }

  function render() {
    element('update-current').textContent = version
    rows.hidden = !offered
    available.textContent = offered?.version ?? ''
    element('desktop-available-row').hidden = !desktopOffer
    element('desktop-available').textContent = desktopOffer?.version ?? ''
    toggle.checked = wasEnabled && automaticAvailable
    button.setAttribute('aria-busy', String(pending || checking || relaunching))
    displayChanges(offered?.changes ?? changes)
  }

  const showStatus = message => {
    if (!signal.aborted) status.textContent = message
  }
  const showDesktopStatus = message => {
    if (signal.aborted) return
    desktopStatus.hidden = !message
    desktopStatus.textContent = message
  }
  const wanted = () => manual || (workerAvailable && (wasEnabled || afterRestartWeb !== undefined))
  const desktopWanted = () => desktopOffer && (manual || (wasEnabled && !desktopOffer.blocked))
  const idle = () => !signal.aborted && !document.hidden && canApply()
  const defer = (message, display = showStatus) => {
    display(message)
    clearTimeout(retryTimer)
    if (!signal.aborted && !document.hidden) retryTimer = setTimeout(() => { void apply() }, 1600)
  }
  function failed(message) {
    manual = false
    showStatus(message)
  }

  function finishRestartWeb() {
    if (afterRestartWeb === undefined) return
    if (stored(RESTART_WEB_KEY) === afterRestartDesktop + ' ' + afterRestartWeb) stored(RESTART_WEB_KEY, '')
    afterRestartWeb = undefined
  }

  async function checkDesktop() {
    const previous = desktopOffer
    desktopOffer = undefined
    showDesktopStatus('')
    try {
      const release = await fetchDesktopRelease(signal)
      if (!release) return
      const result = await sendDesktop(bridge, 'check', release, signal)
      if (!result.ok) throw new Error('Desktop release unverified')
      if (result.version === null) return
      if (!newer(result.version, installed)) throw new Error('Invalid desktop version')
      const same = previous?.release.payload === release.payload && previous.release.signature === release.signature
      desktopOffer = {release, version:result.version, blocked:result.blocked === true}
      if (same && desktopStaged === previous) desktopStaged = desktopOffer
      if (desktopOffer.blocked) showDesktopStatus('이전 시작에 실패했어요. 업데이트를 눌러 Windows 앱을 다시 시도할 수 있어요.')
      else showDesktopStatus('새 Windows 앱을 설치하려면 업데이트를 누르세요.')
    } catch {
      showDesktopStatus('Windows 앱 새 버전을 확인하지 못했어요. 연결을 확인한 뒤 다시 누르세요.')
    } finally {
      if (desktopStaged !== desktopOffer) desktopStaged = undefined
    }
  }

  function mayApplyDesktop() {
    if (!desktopWanted()) {
      showDesktopStatus('새 Windows 앱을 설치하려면 업데이트를 누르세요.')
      return false
    }
    if (idle()) return true
    defer('현재 작업이 끝나면 Windows 앱을 업데이트해요.', showDesktopStatus)
    return false
  }

  async function applyDesktop(target) {
    if (!mayApplyDesktop()) return
    if (desktopStaged !== target) {
      showDesktopStatus('Windows 앱 업데이트를 내려받고 확인하고 있어요.')
      const archive = await downloadDesktop(signal)
      if (!mayApplyDesktop()) return
      const prepared = await sendDesktop(bridge, 'stage', target.release, signal, archive)
      if (!prepared.ok || prepared.version !== target.version) throw new Error('Desktop preparation failed')
      desktopStaged = target
      if (!mayApplyDesktop()) return
    }
    showDesktopStatus('Windows 앱을 다시 열고 있어요.')
    // Resume the same web update after the new Windows process starts.
    const resume = offered && target.version + ' ' + offered.version
    if (resume) stored(RESTART_WEB_KEY, resume)
    try {
      restartDialog.showModal()
      const applied = await sendDesktop(bridge, 'apply', target.release, signal)
      if (!applied.ok || applied.version !== target.version) throw new Error('Desktop activation failed')
      relaunching = true
    } catch (error) {
      restartDialog.close()
      if (resume && stored(RESTART_WEB_KEY) === resume) stored(RESTART_WEB_KEY, '')
      throw error
    }
  }

  async function apply() {
    if (signal.aborted || pending || checking || relaunching || document.hidden) return
    if (activated) {
      if (!idle()) return defer('입력 중인 작업이 끝나면 새 버전을 열어요.')
      finishRestartWeb()
      stored(APPLIED_KEY, activated, true)
      location.reload()
      return
    }
    if (desktopWanted()) {
      pending = true
      render()
      try {
        await applyDesktop(desktopOffer)
      } catch {
        desktopStaged = undefined
        manual = false
        showDesktopStatus('Windows 앱을 업데이트하지 못했어요. 연결을 확인한 뒤 다시 누르세요.')
      } finally {
        pending = false
        if (!signal.aborted) render()
      }
      return
    }
    const target = offered
    if (!target || !wanted() || document.hidden) return
    pending = true
    try {
      showStatus('업데이트 파일을 준비하고 있어요.')
      render()
      const ready = await registration
      // Without an atomic cache, keep the working tab available if the new page fails.
      if (!ready && manual && !navigator.serviceWorker?.controller) {
        if (!idle()) return defer('편집이나 기기 연결이 끝나면 업데이트해요.')
        manual = false
        const next = window.open('/', '_blank')
        if (!next) return failed('새 창이 차단됐어요. 달력 주소를 새 탭에서 열어 주세요.')
        next.opener = null
        showStatus('새 창에서 달력을 확인한 뒤 이전 창을 닫으세요. 열리지 않으면 다시 눌러 주세요.')
        return
      }
      if (!ready && !signal.aborted) {
        registration = navigator.serviceWorker.register(WORKER_URL, {updateViaCache:'none'}).catch(() => null)
        throw new Error('Update service unavailable')
      }
      if (signal.aborted) return
      const worker = navigator.serviceWorker.controller ?? ready.active
      if (!worker) throw new Error('Update service starting')
      if (staged !== target.version) {
        const prepared = await send(worker, 'calendar-prepare', target.version, signal, 45000)
        if (!prepared?.ok || prepared.version !== target.version) throw new Error('Update preparation failed')
        staged = target.version
      }
      if (offered !== target || !wanted()) return
      if (!idle()) return defer('편집이나 기기 연결이 끝나면 업데이트해요.')
      const response = await send(worker, 'calendar-apply', target.version, signal, 8000)
      if (response?.reason === 'windows') {
        return defer('열려 있는 다른 달력 창을 닫으면 업데이트해요.')
      }
      if (!response?.ok || response.version !== target.version) throw new Error('Update activation failed')
      activated = target.version
      if (idle()) {
        finishRestartWeb()
        stored(APPLIED_KEY, activated, true)
        location.reload()
      } else {
        defer('입력 중인 작업이 끝나면 새 버전을 열어요.')
      }
    } catch {
      staged = undefined
      failed('업데이트를 적용하지 못했어요. 연결을 확인한 뒤 다시 누르세요.')
    } finally {
      pending = false
      if (!signal.aborted) render()
    }
  }

  async function check(force = false) {
    if (signal.aborted || activated || relaunching || document.hidden) return
    if (force) manual = true
    if (pending || checking) return
    clearTimeout(retryTimer)
    checking = true
    showStatus(webLabel + '새 버전을 확인하고 있어요.')
    render()
    const checkingDesktop = bridge ? checkDesktop() : installDownload && fetchDesktopRelease(signal)
      .catch(() => null).then(release => { if (!signal.aborted) installDownload.hidden = !release })
    const request = new AbortController()
    const timeout = setTimeout(() => request.abort(), 10000)
    const abort = () => request.abort()
    signal.addEventListener('abort', abort, {once:true})
    try {
      const response = await fetch('/release.json', {cache:'no-store', signal:request.signal})
      if (!response.ok) throw new Error('Release request failed')
      const release = releaseInfo(await response.json())
      offered = newer(release.version) ? release : undefined
      if (offered?.version !== afterRestartWeb) finishRestartWeb()
      if (offered) {
        showStatus(webLabel + '새 버전을 적용하려면 업데이트를 누르세요.')
      } else if (applied && !force) {
        showStatus(webLabel + '업데이트를 적용했어요.')
      } else {
        showStatus(bridge ? '달력 기능은 최신 버전을 사용 중이에요.' : '최신 버전을 사용 중이에요.')
      }
    } catch {
      offered = undefined
      showStatus(webLabel + '새 버전을 확인하지 못했어요. 연결을 확인한 뒤 다시 누르세요.')
    } finally {
      clearTimeout(timeout)
      signal.removeEventListener('abort', abort)
      await checkingDesktop
      checking = false
    }
    if (signal.aborted) return
    announceUpdates()
    render()
    if (!offered && !desktopOffer) manual = false
    if (desktopWanted() || wanted()) await apply()
  }

  if (!automaticAvailable) {
    element('auto-update-control').hidden = true
    autoHelp.textContent = '업데이트 버튼을 누르면 새 창에서 최신 달력을 열어요.'
  }
  if (applied) announce(webLabel + version + ' 업데이트를 적용했어요.')
  alert.querySelector('button').addEventListener('click', () => {
    host.scrollIntoView({block:'start'})
    button.focus({preventScroll:true})
  }, {signal})
  button.addEventListener('click', () => {
    if (activated) void apply()
    else void check(true)
  }, {signal})
  toggle.addEventListener('change', () => {
    wasEnabled = toggle.checked
    stored(AUTO_KEY, wasEnabled ? 'on' : 'off')
    if (wasEnabled) void check()
    else if (!manual && !activated && offered) showStatus(webLabel + '새 버전을 적용하려면 업데이트를 누르세요.')
  }, {signal})
  window.addEventListener('storage', event => {
    if (event.key !== AUTO_KEY) return
    wasEnabled = event.newValue !== 'off'
    render()
    if (wasEnabled) void check()
  }, {signal})
  window.addEventListener('online', () => { void check() }, {signal})
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) clearTimeout(retryTimer)
    else if (activated) void apply()
    else void check()
  }, {signal})
  const interval = setInterval(() => { void check() }, 60 * 60 * 1000)
  render()
  void check()

  return () => {
    lifecycle.abort()
    clearInterval(interval)
    clearTimeout(retryTimer)
    alert.hidden = true
  }
}
