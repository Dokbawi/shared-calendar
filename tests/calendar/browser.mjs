import {X509Certificate,createHash} from 'node:crypto'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'
import {fixture} from '../access/fixture.mjs'
import {today, addDays} from '../../client/dates/index.mjs'

const {chromium} = createRequire(import.meta.url)('playwright')
const server = await fixture()
// Only the disposable fixture key is accepted by this test browser, including service workers.
const publicKey = new X509Certificate(server.ca).publicKey.export({format:'der',type:'spki'})
const spki = createHash('sha256').update(publicKey).digest('base64')
const browser = await chromium.launch({channel:'msedge',headless:true,
  args:['--ignore-certificate-errors-spki-list='+spki]})
const errors = []
const day = (p, date) => p.locator('[data-date="'+date+'"]')
const field = (p, name) => p.locator('#schedule-form [name="'+name+'"]')
const visible = (p, selector) => p.locator(selector).waitFor({state:'visible'})
const hidden = (p, selector) => p.locator(selector).waitFor({state:'hidden'})
const capture = (p, name) => p.screenshot({path:'process/units/U-003/'+name+'.png'})
async function page(width, device=false) {
  const p = await browser.newPage({viewport:{width,height:device?844:880}, isMobile:device,
    hasTouch:device})
  p.setDefaultTimeout(5500)
  p.on('pageerror',e=>errors.push(e.message))
  await p.goto(server.origin)
  return p
}
async function request(p,invite,name) {
  await p.getByLabel('일회용 초대 링크').fill(invite)
  await p.locator('#connect input[name=deviceName]').fill(name)
  await p.locator('#connect button').click()
}
async function save(p) {
  await p.locator('#schedule-save').click()
  await hidden(p,'#schedule-editor')
}
async function month(p, date) {
  await day(p,date).waitFor()
  assert.equal(await day(p,date).getAttribute('aria-pressed'),'true')
}
async function checkWidth(p) {
  assert.equal(await p.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true)
}
try {
  const pc = await page(1280)
  await request(pc, server.invite,'시험용 PC')
  await visible(pc,'.calendar-month-grid')
  const manifest = await pc.evaluate(async()=>{
    const app = await (await fetch('/manifest.webmanifest')).json()
    const icons = [...app.icons.filter(i=>i.type==='image/png').map(i=>i.src),
      document.querySelector('link[rel=apple-touch-icon]').getAttribute('href')]
    return {display:app.display, sizes:await Promise.all(icons.map(async src=>{
      const img=new Image()
      img.src=src
      await img.decode()
      return [img.naturalWidth,img.naturalHeight]
    }))}
  })
  assert.deepEqual(manifest,{display:'standalone',sizes:[[192,192],[512,512],[180,180]]})
  const date = today()
  await month(pc,date)
  await pc.locator('.calendar-month-prev').click()
  await pc.locator('.calendar-month-next').click()
  await pc.locator('.calendar-month-today').click()
  await month(pc,date)
  await pc.locator('#month-add').click()
  await visible(pc,'#schedule-editor')
  await pc.locator('#schedule-cancel').click()
  await day(pc,date).dblclick({position:{x:11,y:12}})
  await visible(pc,'#schedule-editor')
  assert.equal(await field(pc,'date').inputValue(),date)
  assert.ok(await pc.locator('input[name=visibility][value=shared]').isChecked())
  await field(pc,'title').fill('도서관 책 반납')
  await hidden(pc,'select[name=repeat]')
  await pc.locator('#schedule-options summary').click()
  await visible(pc,'#schedule-alert')
  await field(pc,'allDay').uncheck()
  await field(pc,'startTime').fill('18:00')
  await capture(pc,'editor-pc')
  await field(pc,'allDay').check()
  await field(pc,'repeat').selectOption('weekly')
  await field(pc,'done').check()
  await save(pc)
  await pc.locator('.calendar-month-event-done .calendar-month-check').first().waitFor()
  await pc.locator('#schedule-list').getByText(/✓ 완료/).waitFor()
  assert.equal(await pc.locator('.calendar-month-check').count(),1)
  await month(pc,date)
  await day(pc,date).focus()
  await pc.keyboard.press('Enter')
  await visible(pc,'#schedule-editor')
  await field(pc,'title').fill('함께한 기념일')
  await pc.locator('#schedule-options summary').click()
  await field(pc,'repeat').selectOption('anniversary')
  await save(pc)
  await pc.locator('#schedule-list').getByText(/D-Day/).waitFor()
  const following = addDays(date,7)
  if (following.slice(0,7)!==date.slice(0,7)) await pc.locator('.calendar-month-next').click()
  await day(pc,following).click({position:{x:12,y:12}})
  await pc.locator('#schedule-list button').filter({hasText:'도서관'}).click()
  await visible(pc,'#schedule-editor')
  assert.equal(await field(pc,'done').isChecked(),false)
  await field(pc,'done').check()
  await save(pc)
  await month(pc,following)
  await pc.locator('.calendar-month-today').click()
  await pc.getByRole('button',{name:'기기 초대'}).click()
  await pc.getByLabel('친구 이름').fill('다온')
  await pc.getByRole('button',{name:'일회용 초대 만들기'}).click()
  await visible(pc,'#link')
  const mobile = await page(390,true)
  await request(mobile,await pc.locator('#link').inputValue(),'가상 휴대폰')
  const code=(await mobile.locator('.code').innerText()).replace(' ','')
  await pc.getByLabel('통화로 확인한 숫자').fill(code)
  await pc.getByRole('button',{name:'승인',exact:true}).click()
  await visible(mobile,'.calendar-month-grid')
  await mobile.locator('#schedule-list').getByText(/D-Day/).waitFor()
  const target = addDays(date, date.endsWith('01') ? 1 : -1)
  await day(mobile,target).tap()
  await mobile.locator('#schedule-new').tap()
  await visible(mobile,'#schedule-editor')
  assert.equal(await field(mobile,'date').inputValue(),target)
  await field(mobile,'title').fill('공원 산책')
  await hidden(mobile,'#schedule-alert')
  await mobile.locator('#schedule-options summary').tap()
  await visible(mobile,'select[name=repeat]')
  await field(mobile,'allDay').uncheck()
  await visible(mobile,'input[name=startTime]')
  await mobile.waitForTimeout(350)
  await capture(mobile,'editor-phone')
  assert.ok(await mobile.locator('#schedule-editor').evaluate(el=>el.scrollWidth<=el.clientWidth))
  await field(mobile,'startTime').fill('14:05')
  await save(mobile)
  await month(mobile,target)
  await mobile.locator('#schedule-list').getByText('14:05').waitFor()
  await pc.locator('.calendar-month-event').filter({hasText:'공원 산책'}).waitFor()
  await pc.evaluate(async date=>{
    const data=[['03','택배 받기'],['06','정기 모임'],['09','강변 산책'],['11','마트 장보기'],
      ['15','주간 회의'],['20','부모님 댁'],['23','기차 예매'],['27','저녁 약속'],[date.slice(-2),'티켓 예약'],[date.slice(-2),'팀 미팅'],[date.slice(-2),'가족 모임']]
    for(const [d,title] of data){
      const res=await fetch('/api/events',{method:'POST',headers:{'Content-Type':'application/json'},
        body:JSON.stringify({date:date.slice(0,8)+d,title,requestId:crypto.randomUUID()})})
      if(!res.ok) throw Error('seed '+res.status)
    }
  },date)
  await pc.locator('[data-more="'+date+'"]').waitFor()
  await pc.locator('[data-more="'+date+'"]').click()
  await pc.locator('#schedule-list').getByText('티켓 예약').waitFor()
  await pc.evaluate(()=>scrollTo(0,0))
  await mobile.locator('.calendar-month-today').tap()
  await mobile.locator('#schedule-list').getByText('티켓 예약').waitFor()
  await mobile.evaluate(()=>scrollTo(0,0))
  await checkWidth(pc)
  await checkWidth(mobile)
  await pc.waitForTimeout(320)
  await capture(pc,'month-pc')
  await capture(mobile,'month-phone')
  await pc.locator('.calendar-month-event').filter({hasText:'공원 산책'}).click()
  await visible(pc,'#schedule-editor')
  assert.equal(await field(pc,'title').inputValue(),'공원 산책')
  await pc.locator('#schedule-cancel').click()
  for (const width of [320,360,640,800,1024,1440]) {
    await pc.setViewportSize({width,height:720})
    await checkWidth(pc)
  }
  await pc.context().grantPermissions(['notifications'],{origin:server.origin})
  await pc.locator('#month-add').click()
  await pc.locator('#schedule-options summary').click()
  await pc.locator('#schedule-alert').selectOption('30')
  await pc.locator('#schedule-alert-help').filter({hasText:'실행 중'}).waitFor()
  assert.equal(await pc.locator('#device-reminder').inputValue(),'30')
  await pc.locator('#schedule-cancel').click()
  await pc.locator('#alert-status').filter({hasText:'실행 중'}).waitFor()
  assert.equal(await mobile.locator('#device-reminder').inputValue(),'')
  await mobile.evaluate(()=>Object.defineProperty(window,'Notification',{value:{permission:'denied'}}))
  await mobile.locator('#device-reminder').selectOption('10')
  await mobile.locator('#alert-status').filter({hasText:'허용'}).waitFor()
  assert.equal(await mobile.locator('#device-reminder').inputValue(),'')
  await mobile.reload()
  await mobile.locator('#schedule-list').getByText('티켓 예약').waitFor()
  await pc.reload()
  await visible(pc,'.calendar-month-grid')
  assert.equal(await pc.locator('#device-reminder').inputValue(),'30')
  await pc.locator('#month-add').click()
  await pc.locator('#schedule-options summary').click()
  assert.equal(await pc.locator('#schedule-alert').inputValue(),'30')
  await pc.locator('#schedule-cancel').click()
  await pc.locator('#device-reminder').selectOption('')
  await pc.locator('#schedule-list').getByText('티켓 예약').waitFor()
  await pc.waitForTimeout(500)
  const requests=[]
  pc.on('request',r=>requests.push(r.url().split('?')[0]))
  const client=await pc.context().newCDPSession(pc)
  await client.send('Performance.enable')
  const metrics=async()=>Object.fromEntries((await client.send('Performance.getMetrics')).metrics.map(m=>[m.name,m.value]))
  await pc.evaluate(()=>{
    window.mutations=0
    new MutationObserver(changes=>{window.mutations+=changes.length}).observe(document.querySelector('#app'),
      {childList:true,attributes:true,subtree:true,characterData:true})
  })
  const start=await metrics()
  await pc.waitForTimeout(5500)
  const end=await metrics()
  const mutations=await pc.evaluate(()=>window.mutations)
  console.log(JSON.stringify({idleSeconds:end.Timestamp-start.Timestamp,requests:requests.length,mutations,
    layouts:end.LayoutCount-start.LayoutCount,scriptMilliseconds:1000*(end.ScriptDuration-start.ScriptDuration),
    jsHeapBytes:end.JSHeapUsedSize}))
  assert.equal(mutations,0)
  assert.deepEqual(requests,[])
  assert.deepEqual(errors,[])
  console.log('monthly desktop/mobile, recurring tasks, D-Day, editor sync, device reminder, resize and idle OK')
} finally {
  await browser.close()
  await server.close()
}
