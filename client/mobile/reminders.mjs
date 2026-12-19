import {today} from '../dates/index.mjs'
import {forMonth} from '../calendar/occurrences.mjs'

export function nextAlert(events, minutes, now) {
  const date = today(now)
  let at = Infinity
  for (const event of forMonth(events, date, date)) {
    if (!event.start || event.done) continue
    const due = Date.parse(event.date + 'T' + event.start + ':00+09:00') - minutes * 60000
    if (due > now && due < at) at = due
  }
  return at
}

export function deviceReminders(select, status, user, signal) {
  const key = 'calendar.alert.' + user.id
  const permissionHelp = '이 기기의 브라우저 또는 홈 화면 앱 설정에서 알림을 허용한 후 다시 선택하세요.'
  let timer, events = [], registration, active = '', revision = 0, stored = true
  function explain(text) {
    status.textContent = text
    select.dispatchEvent(new Event('reminderstate'))
  }
  function plan() {
    clearTimeout(timer)
    if (!active || signal.aborted) return
    const now = Date.now()
    const at = nextAlert(events, Number(active), now)
    if (!Number.isFinite(at) || at - now > 86400000) return
    timer = setTimeout(async () => {
      if (signal.aborted) return
      // The due timer may run before this tab handles the storage event.
      if (stored) {
        try { if (localStorage.getItem(key) !== active) return }
        catch {}
      }
      if (Notification.permission !== 'granted') {
        active = select.value = ''
        explain(permissionHelp)
        return
      }
      if (Date.now() >= at && Date.now() - at <= 60000) {
        const options = {body: active + '분 뒤에 일정이 있어요.', tag: 'calendar-' + at}
        const current = revision
        try {
          if (registration) await registration.showNotification('둘이 쓰는 달력', options)
          else new Notification('둘이 쓰는 달력', options)
        } catch { if (current === revision && !signal.aborted) explain(permissionHelp) }
      }
      plan()
    }, at - now)
  }
  async function configure(request) {
    clearTimeout(timer)
    active = ''
    const current = ++revision
    const value = select.value
    if (value) {
      try {
        if (!('Notification' in window)) throw Error()
        if (request && Notification.permission === 'default') await Notification.requestPermission()
        if (Notification.permission !== 'granted') throw Error()
        if ('serviceWorker' in navigator) {
          await navigator.serviceWorker.register('/reminders-sw.js')
          registration = await navigator.serviceWorker.ready
        }
      } catch {
        if (signal.aborted || current !== revision) return
        select.value = ''
        explain(permissionHelp)
        return
      }
    }
    if (signal.aborted || current !== revision) return
    active = value
    let message = value ? '이 기기에서 앱이 실행 중일 때 시간 일정을 알려드려요.' : '이 기기의 알림이 꺼져 있어요.'
    if (request) {
      try {
        localStorage.setItem(key, value)
        stored = true
      } catch {
        stored = false
        message = '이 창이 열려 있는 동안만 적용됩니다.'
      }
    }
    explain(message)
    plan()
  }
  function restore() {
    try {
      select.value = localStorage.getItem(key) || ''
      stored = true
    } catch {}
    void configure(false)
  }
  select.addEventListener('change', () => configure(true), {signal})
  window.addEventListener('storage', event => {
    if ((event.key === key || event.key === null) && event.storageArea === localStorage) restore()
  }, {signal})
  signal.addEventListener('abort', () => clearTimeout(timer), {once:true})
  restore()
  return list => { events = list; plan() }
}
