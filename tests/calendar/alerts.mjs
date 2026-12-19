import assert from 'node:assert/strict'
import {X509Certificate, createHash} from 'node:crypto'
import {createRequire} from 'node:module'
import {fixture} from '../access/fixture.mjs'

const {chromium} = createRequire(import.meta.url)('playwright')
const server = await fixture()
const publicKey = new X509Certificate(server.ca).publicKey.export({format:'der',type:'spki'})
const spki = createHash('sha256').update(publicKey).digest('base64')
const date = '2026-12-18'
const noon = Date.parse(date + 'T12:00:00+09:00')
const errors = []
let browser

async function device(viewport) {
  const context = await browser.newContext({viewport})
  context.setDefaultTimeout(5500)
  await context.addInitScript(() => {
    if (!('Notification' in window)) return
    window.sentAlerts = []
    window.reminderStates = []
    if ('ServiceWorkerRegistration' in window) {
      ServiceWorkerRegistration.prototype.showNotification = async (title, options) => {
        window.sentAlerts.push({title, ...options})
      }
    }
    window.Notification = class extends Notification {
      constructor(title, options) {
        window.sentAlerts.push({title, ...options})
        return {}
      }
    }
    document.addEventListener('reminderstate', event => {
      if (event.target.id === 'device-reminder') {
        window.reminderStates.push([event.target.value, document.querySelector('#alert-status').textContent])
      }
    }, true)
  })
  await context.clock.install({time:noon})
  context.on('page', page => page.on('pageerror', error => errors.push(error.message)))
  return context
}

async function invite(page, link, name) {
  await page.goto(server.origin)
  await page.getByLabel('일회용 초대 링크').fill(link)
  await page.locator('#connect input[name=deviceName]').fill(name)
  await page.locator('#connect button').click()
}

const reminder = page => page.locator('#device-reminder')
async function state(page, value, message) {
  try { await page.locator('#alert-status').filter({hasText:message}).waitFor() }
  catch (error) {
    const actual = await page.evaluate(() => ({value:document.querySelector('#device-reminder')?.value,
      status:document.querySelector('#alert-status')?.textContent, permission:Notification.permission,
      states:window.reminderStates}))
    throw new Error(`Expected reminder ${JSON.stringify([value, message])}; got ${JSON.stringify(actual)}`, {cause:error})
  }
  assert.equal(await reminder(page).inputValue(), value)
  const [selected, status] = await page.evaluate(() => window.reminderStates.at(-1))
  assert.equal(selected, value)
  assert.ok(status.includes(message), status)
}

async function permission(page, setting) {
  const cdp = await page.context().newCDPSession(page)
  const {targetInfo} = await cdp.send('Target.getTargetInfo')
  await cdp.send('Browser.setPermission', {origin:server.origin,
    browserContextId:targetInfo.browserContextId, permission:{name:'notifications'}, setting})
  assert.equal(await page.evaluate(() => Notification.permission), setting)
}

try {
  browser = await chromium.launch({channel:'msedge',headless:true,
    args:['--ignore-certificate-errors-spki-list=' + spki]})
  const otherDevice = await device({width:1280,height:880})
  const other = await otherDevice.newPage()
  await invite(other, server.invite, '시험용 PC')
  await other.locator('.calendar-month-grid').waitFor()
  await permission(other, 'granted')
  await reminder(other).selectOption('60')
  await state(other, '60', '실행 중')
  await other.getByRole('button',{name:'기기 초대'}).click()
  await other.getByLabel('친구 이름').fill('다온')
  await other.getByRole('button',{name:'일회용 초대 만들기'}).click()
  await other.locator('#link').waitFor()

  const context = await device({width:390,height:844})
  const page = await context.newPage()
  await invite(page, await other.locator('#link').inputValue(), '시험용 휴대폰')
  await page.locator('.code').waitFor()
  const code = (await page.locator('.code').innerText()).replace(' ', '')
  await other.getByLabel('통화로 확인한 숫자').fill(code)
  await other.getByRole('button',{name:'승인',exact:true}).click()
  await page.locator('.calendar-month-grid').waitFor()
  await permission(page, 'denied')
  await reminder(page).selectOption('10')
  await state(page, '', '알림을 허용한 후 다시 선택')
  const previousDay = page.locator('[data-date="2026-12-17"]')
  await previousDay.click({position:{x:11,y:12}})
  assert.equal(await previousDay.getAttribute('aria-pressed'), 'true')
  await page.locator('#schedule-new').click()
  const editor = page.locator('#schedule-editor')
  assert.equal(await editor.locator('[name=date]').inputValue(), '2026-12-17')
  await editor.locator('[name=title]').fill('권한 거절 상태 일정')
  await page.locator('#schedule-save').click()
  await editor.waitFor({state:'hidden'})
  await page.locator('#schedule-list').getByText('권한 거절 상태 일정').waitFor()
  await state(other, '60', '실행 중')

  await permission(page, 'granted')
  await reminder(page).selectOption('30')
  await state(page, '30', '실행 중')
  await page.reload()
  await state(page, '30', '실행 중')
  await state(other, '60', '실행 중')
  console.log('Denied → calendar date selection/save → grant → reselect/reload; other device keeps 60')

  const tab = await context.newPage()
  await tab.goto(server.origin)
  await state(tab, '30', '실행 중')
  await page.evaluate(async date => {
    for (const [start, title] of [['12:31','알림 동작 일정'],['12:40','알림 취소 일정']]) {
      const res = await fetch('/api/events',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({date,start,title,requestId:crypto.randomUUID()})})
      if (!res.ok) throw Error('alert fixture event: ' + res.status + ' ' + await res.text())
    }
  }, date)
  for (const current of [page, tab]) {
    await current.locator('#schedule-list').getByText('알림 취소 일정').waitFor()
  }
  await context.clock.runFor(60_000)
  for (const current of [page, tab]) {
    const sent = await current.evaluate(() => window.sentAlerts.splice(0))
    assert.equal(sent.length, 1)
    assert.equal(sent[0].tag, 'calendar-' + (noon + 60_000))
  }

  await reminder(tab).selectOption('10')
  await state(tab, '10', '실행 중')
  await state(page, '10', '실행 중')
  await context.clock.runFor(10 * 60_000)
  for (const current of [page, tab]) assert.deepEqual(await current.evaluate(() => window.sentAlerts), [])

  await reminder(page).selectOption('')
  await state(page, '', '꺼져 있어요')
  await state(tab, '', '꺼져 있어요')
  await context.clock.runFor(20 * 60_000)
  for (const current of [page, tab]) assert.deepEqual(await current.evaluate(() => window.sentAlerts), [])
  await tab.reload()
  await state(tab, '', '꺼져 있어요')
  await other.reload()
  await state(other, '60', '실행 중')
  assert.deepEqual(errors, [])
  console.log('Same-device tabs each delivered control alert; reschedule and off canceled both timers (0 alerts); other device still 60')
} finally {
  try { await browser?.close() }
  finally { await server.close() }
}
