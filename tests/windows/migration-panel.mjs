import {today} from '/dates/index.mjs'
import {mode, preparing} from '/fixture-config.mjs'
import {version} from '/updates/release.mjs'

const installed = window.calendarDesktopVersion
const trace = label => window.chrome.webview.postMessage({fixture: '/' + label})
window.addEventListener('error', event => trace('error-' + event.message))
window.addEventListener('unhandledrejection', event => trace('error-' + event.reason))

if (preparing && installed === '0.6.0') {
  // One-time fixture provision. Subsequent launches must read the same cookie.
  document.cookie = 'fixture-device=paired; Secure; SameSite=Strict; Path=/; Max-Age=3600'
  localStorage.setItem('calendar.autoUpdate', mode === 'automatic' ? 'on' : 'off')
}
const user = {id:'paired-device', memberId:'fixture-friend', role:'friend', name:'시험 친구'}
const event = {
  id:'migration-event', authorId:user.memberId, updatedBy:user.memberId, title:'갱신 전후 비공개 일정',
  date:today(), visibility:'private', done:false, start:null, end:null, version:1,
}
let markShown
const calendarShown = new Promise(resolve => {markShown = resolve})
const fixtureFetch = window.fetch.bind(window)
window.fetch = (input, options) => {
  const {pathname} = new URL(input, location.href)
  const paired = document.cookie.split('; ').includes('fixture-device=paired')
  if (pathname === '/api/me') return Promise.resolve(Response.json({user:paired ? user : null}))
  if (pathname === '/api/desktop/release' || pathname === '/api/desktop/package') {
    if (!paired || preparing) return Promise.resolve(new Response(null, {status:paired ? 404 : 401}))
    // Let both paths render the original calendar before the server offers a release.
    if (pathname.endsWith('/release')) {
      return calendarShown.then(() => fixtureFetch('/desktop-release.json', options))
    }
    return fixtureFetch('/update.bin', options)
  }
  if (pathname === '/release.json') return Promise.resolve(Response.json({version, changes:[]}))
  if (pathname === '/api/events') return Promise.resolve(paired
    ? Response.json({events:[event], members:[user], sharedEditing:true})
    : new Response(null, {status:401}))
  if (pathname === '/api/holidays') return Promise.resolve(Response.json({days:[], holidays:[], source:'test'}))
  return fixtureFetch(input, options)
}
window.EventSource = class extends EventTarget {
  close() {}
}

await import('/access.mjs')
// Exercise the actual installed bridge and settings controls after updating.
async function verifyFrameSettings() {
  const control = id => document.getElementById('desktop-frame-' + id)
  const wait = async check => {
    for (let i = 0; i < 140; i++) {
      if (check()) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error('Frame settings not ready')
  }
  const change = async (field, value) => {
    const saved = new Promise(resolve => {
      const receive = ({data}) => {
        if (data.type === 'calendar-desktop' && data.ok && String(data[field]) === value) {
          window.chrome.webview.removeEventListener('message', receive)
          resolve()
        }
      }
      window.chrome.webview.addEventListener('message', receive)
    })
    control(field).value = value
    control(field).dispatchEvent(new Event('change', {bubbles:true}))
    await saved
  }
  await wait(() => control('width')?.getClientRects().length && control('width').matches(':enabled'))
  if (control('color').value !== '#24584b' || control('width').value !== '2') throw new Error('Unexpected defaults')
  await change('width', '4')
  await wait(() => control('color').matches(':enabled'))
  await change('color', '#a44826')
  control('reset').scrollIntoView({block:'center'})
  trace('frame-custom')
}

let shown = false
const watch = setInterval(() => {
  if (!shown) {
    const row = document.querySelector('[data-event-id="migration-event"]')
    const desktopVersion = document.getElementById('desktop-current')
    const auto = document.getElementById('auto-update')
    shown = row?.textContent.includes(event.title) && row.getClientRects().length &&
      desktopVersion?.textContent === installed && auto?.checked === (mode === 'automatic')
    if (!shown) return
    if (installed === '0.7.3' && mode === 'manual') void verifyFrameSettings()
    trace('calendar-' + installed)
    markShown()
  }
  if (preparing || installed === '0.7.3') {
    clearInterval(watch)
  } else if (mode === 'manual' && document.getElementById('desktop-available')?.textContent === '0.7.3') {
    document.getElementById('update-now').scrollIntoView({block:'center'})
    trace('manual-ready')
    clearInterval(watch)
  }
}, 50)
